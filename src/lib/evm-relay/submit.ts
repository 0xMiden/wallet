/**
 * The relay submitter: the one place where the relay meets a bridge flow. A flow gives the calls that it must send.
 * The submitter puts them in one Calibur batch, has the backend sign it with the relay key (the `signRelay` action),
 * relays it, and follows the job until it is final. It knows no bridge.
 *
 * The submitter never signs a second batch while the first one can still execute: before each POST it gives the job
 * to the caller (`onJob`), and after a POST whose outcome is not known it reads the job instead of signing again.
 */
import { zeroAddress, zeroHash, type Address, type Hash, type Hex } from 'viem';

import type { RelayChainConfig } from 'lib/remote-config/schema';
import type { RelaySignedAuthorization, RelaySignRequest, RelaySignResult } from 'lib/shared/types';

import {
  STANDARD_NONCE_KEY,
  batchDigest,
  batchNonceOf,
  buildFeeCall,
  type BatchCall,
  type BatchEnvelope
} from './batch';
import {
  fetchRelayAccount,
  fetchRelayJob,
  relayCallBody,
  submitRelay,
  type RelayAccountQuery,
  type RelayClientOptions,
  type RelayJobQuery
} from './client';
import {
  RelayApiError,
  RelayExpiredError,
  RelayMismatchError,
  RelayNotSubmittedError,
  RelayRefusedError,
  RelayRevertedError,
  RelayStillPendingError,
  RelayUnknownOutcomeError,
  openRelayJobError,
  relayErrorAction,
  relaySubmitFailure
} from './errors';
import {
  SHIELD_MAX_FEE_MICRO_USD,
  assertFeeWithinCap,
  assertRelayAccountMatches,
  assertRelayJobMatches,
  assertRelayTakesFeeToken,
  deductFeeRecipient,
  relayFeeToken,
  type RelayReviewedFee
} from './guards';
import { reportOpenRelayJob } from './open-jobs';
import { lowerAddress, lowerHash, sameHex } from './parse';
import { createRelayRetrySeries, type RelayRetrySeries } from './retry';
import type { RelayAccount, RelayJob, RelayJobRef, RelayRecoveryClaim, RelayResult, RelaySubmission } from './types';

export type { RelayJobRef, RelayResult } from './types';

/** The most calls in one batch, the fee call included. The relay contract has the same limit. */
export const MAX_RELAY_BATCH_CALLS = 16;
/** The time from the signature to the batch deadline. The relay takes 60 seconds to 24 hours. */
export const RELAY_DEADLINE_SECONDS = 30 * 60;
/** The shortest time to a deadline that the caller gives: the minimum of the relay, and 5 seconds for the POST. */
export const RELAY_MIN_DEADLINE_SECONDS = 65;
/** The time between two reads of an open job. */
export const RELAY_POLL_MS = 5_000;
/** Exponential poll schedule (1.5s -> 2s -> 3s -> 5s) used by Burner Shield interactive jobs. */
export const SHIELD_POLL_SCHEDULE_MS: readonly number[] = [1_500, 2_000, 3_000, 5_000];
/** The longest wait for a job to become final. */
export const RELAY_WAIT_MS = 10 * 60_000;
/** The most times one submit signs again after `stale_request` or a `simulation_failed` with a new sequence. */
export const MAX_STALE_RETRIES = 2;
/**
 * The time after a batch deadline after which a job that the relay does not know can no longer execute: the relay
 * refuses a deadline less than 60 seconds ahead, and Calibur refuses a batch after its deadline.
 */
export const RELAY_RESUME_GRACE_SECONDS = 120;
/**
 * The relay deletes a final job this long after it became final. A read after that can find no job that executed: a
 * caller that knows the earliest time of the POST does not trust `not-submitted` from then plus this time.
 */
export const RELAY_FINAL_JOB_RETENTION_SECONDS = 24 * 60 * 60;
/**
 * An attempt after a wait or a retry asks for a new fee (`renewFee`) when the quote of the reviewed fee ends in less
 * than this time. The relay refuses a quote after its end.
 */
export const RELAY_FEE_RENEW_MARGIN_SECONDS = 30;

const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const UINT256_LIMIT = 1n << 256n;

export interface RelaySubmitOptions {
  /**
   * Runs immediately before EACH signature request: before the authorization when an attempt signs one, again before
   * its batch signature, and so in each retry. It checks that the user's review (account, route, quote) still holds.
   * A throw ends the submit; nothing new is signed.
   */
  beforeSign?: () => Promise<void>;
  /**
   * Runs after the batch is signed and BEFORE the POST, with the job that the POST will create. The caller stores it
   * durably. A throw ends the submit; nothing is posted.
   */
  onJob?: (job: RelayJobRef) => Promise<void>;
  /**
   * `deduct` mode only: the fee that the user reviewed, from a checked quote (`quoteRelayFee`, `relayQuoteFee`). The
   * submitter signs exactly this fee, on each attempt and each retry, and never a higher one by itself.
   */
  fee?: RelayReviewedFee;
  /**
   * `deduct` mode only: gives a new reviewed fee for the same calls. Before any attempt after a wait or retry, the
   * submitter calls it when the quote of the current fee ends within `RELAY_FEE_RENEW_MARGIN_SECONDS` or names another
   * sequence. The new fee replaces the current reviewed fee for the next attempt. A failure that can pass with time
   * waits in the same retry series, and the account is read again before the next call; any other failure ends the
   * submit.
   */
  renewFee?: () => Promise<RelayReviewedFee>;
  /**
   * The batch is a recovery of locked funds: exactly one call, with no `fee` and no `renewFee` (a `TypeError` before
   * any read otherwise). In `deduct` mode the relay pays the gas, so the batch has no fee call and the submission
   * carries the claim. When the account does not say `sponsorsRecovery: true`, the submit is refused
   * (`recovery-not-sponsored`) and nothing is signed. In `sponsor` mode the claim is not sent: an older service
   * refuses a field that it does not know. Each attempt judges the mode and the flag of the account that it read.
   */
  recovery?: RelayRecoveryClaim;
  /**
   * The latest batch deadline (unix seconds), for calls that revert after a time, such as a burn with a signed Circle
   * quote. The batch takes it when it is earlier than `RELAY_DEADLINE_SECONDS` from now. With less than
   * `RELAY_MIN_DEADLINE_SECONDS` left, an attempt is refused (`quote-expired`) and signs no batch.
   */
  deadline?: number;
}

export interface RelaySubmitterOptions {
  /** The relay entry of the chain in the remote config (`getRelayChain`). */
  chain: RelayChainConfig;
  /** The account's `relayEvmAddress`. */
  address: Address;
  /** Signs through the backend: `request => signRelay(accountPublicKey, request)`. */
  sign: (request: RelaySignRequest) => Promise<RelaySignResult>;
  /** Optional Calibur nonce key (`0n` for Burner Shield). Defaults to `RELAY_NONCE_KEY`. */
  nonceKey?: bigint;
  /** Optional USD fee cap in micro-dollars. Defaults to `$0.50` for `STANDARD_NONCE_KEY`, else `chain.maxFeeMicroUsd`. */
  maxFeeMicroUsd?: bigint;
  /** Optional progressive poll intervals (ms) before capping at the final interval. */
  pollScheduleMs?: readonly number[];
  /** The base URL of each request. Defaults to the one of the deposit relay (`getRelayBaseUrl`). */
  baseUrl?: string;
  /** Tests replace the service calls, the clock (ms) and the wait. */
  fetchAccount?: (query: RelayAccountQuery) => Promise<RelayAccount>;
  postRelay?: (submission: RelaySubmission) => Promise<RelayJob>;
  fetchJob?: (query: RelayJobQuery) => Promise<RelayJob>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * One read of a job that an earlier submit recorded through `onJob`:
 * - `succeeded`, `reverted`, `expired`, `pending`: the relay knows the job. `hash` is the job's last transaction hash
 *   (the mined hash of a final job, the relayer's cancel transaction of an `expired` job).
 * - `unknown`: the outcome is still not known. The relay does not know the job and the deadline plus
 *   `RELAY_RESUME_GRACE_SECONDS` is not past, or the read failed (`cause`). Read again later.
 * - `not-submitted`: the relay does not know the job and the deadline plus `RELAY_RESUME_GRACE_SECONDS` is past. The
 *   batch can no longer execute.
 */
export type RelayJobCheck =
  | { state: 'succeeded'; hash: Hash }
  | { state: 'reverted'; hash: Hex }
  | { state: 'expired'; hash: Hex }
  | { state: 'pending'; hash: Hex }
  | { state: 'unknown'; cause: unknown }
  | { state: 'not-submitted' };

export interface RelaySubmitter {
  readonly chainId: number;
  readonly address: Address;
  /** Relays the calls as ONE batch. Resolves when the job is final and succeeded. */
  submit(calls: BatchCall[], options?: RelaySubmitOptions): Promise<RelayResult>;
  /** Follows a job that an earlier submit recorded through `onJob`. */
  resume(job: RelayJobRef): Promise<RelayResult>;
  /** Reads a job that an earlier submit recorded through `onJob` once, with no wait. It signs nothing. */
  check(job: RelayJobRef): Promise<RelayJobCheck>;
}

/** A POST that the relay refused: the job was not stored. It never leaves this module. */
class RefusedPost extends Error {
  readonly refusal: RelayApiError;

  constructor(refusal: RelayApiError) {
    super(refusal.message);
    this.name = 'RefusedPost';
    this.refusal = refusal;
  }
}

function sleepFor(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

function retryAfterMs(error: unknown): number {
  return error instanceof RelayApiError && error.retryAfter !== undefined ? error.retryAfter * 1000 : 0;
}

function isNotFound(error: unknown): boolean {
  return error instanceof RelayApiError && error.code === 'not_found';
}

/** A relay submitter for one relay address on one chain. See the module comment. */
export function createRelaySubmitter(options: RelaySubmitterOptions): RelaySubmitter {
  const { chain, sign } = options;
  const chainId = chain.chainId;
  const relayAddress = lowerAddress(options.address);
  if (relayAddress === null) throw new TypeError('relay submitter: the relay address is not valid');
  const address: Address = relayAddress;
  const client: [] | [RelayClientOptions] = options.baseUrl === undefined ? [] : [{ baseUrl: options.baseUrl }];
  const fetchAccount = options.fetchAccount ?? (query => fetchRelayAccount(query, ...client));
  const postRelay = options.postRelay ?? (submission => submitRelay(submission, ...client));
  const fetchJob = options.fetchJob ?? (query => fetchRelayJob(query, ...client));
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? sleepFor;
  const nonceKey = options.nonceKey;
  const maxFeeMicroUsd =
    options.maxFeeMicroUsd ?? (options.nonceKey === STANDARD_NONCE_KEY ? SHIELD_MAX_FEE_MICRO_USD : undefined);
  const pollScheduleMs =
    options.pollScheduleMs && options.pollScheduleMs.length > 0 ? options.pollScheduleMs : [RELAY_POLL_MS];
  const accountQuery: RelayAccountQuery = {
    chainId,
    address,
    ...(nonceKey !== undefined ? { nonceKey } : {})
  };

  /** One call as the vault takes it: a target that is not the zero address and not the relay address itself. */
  function checkedCall(call: BatchCall): BatchCall {
    const to = lowerAddress(call.to);
    if (to === null || to === zeroAddress || to === address) {
      throw new TypeError('relay submitter: the call target is not valid');
    }
    if (call.value < 0n || call.value >= UINT256_LIMIT) throw new TypeError('relay submitter: the value is not valid');
    if (!EVEN_HEX.test(call.data)) throw new TypeError('relay submitter: the data is not hex bytes');
    return { to, value: call.value, data: `0x${call.data.slice(2).toLowerCase()}` };
  }

  /** The recovery claim of a submit, checked. A claim that does not fit the submit is a defect of the caller. */
  function assertRecoveryFits(calls: BatchCall[], { recovery, fee, renewFee }: RelaySubmitOptions): void {
    if (recovery === undefined) return;
    if (calls.length !== 1) throw new TypeError('relay submitter: a recovery batch has exactly one call');
    if (fee !== undefined || renewFee !== undefined) {
      throw new TypeError('relay submitter: a recovery batch pays no fee');
    }
    if (recovery.lockId < 0n || recovery.lockId >= UINT256_LIMIT) {
      throw new TypeError('relay submitter: the lock id is not valid');
    }
  }

  /** The deadline of a batch that is signed now. Throws `quote-expired` when the caller's limit is too near. */
  function batchDeadline(limit: number | undefined): number {
    const nowSeconds = Math.floor(now() / 1000);
    const usual = nowSeconds + RELAY_DEADLINE_SECONDS;
    if (limit === undefined) return usual;
    if (limit - nowSeconds < RELAY_MIN_DEADLINE_SECONDS) throw new RelayRefusedError('quote-expired');
    return Math.min(usual, limit);
  }

  /** The job reference that a caller gives to `resume`, checked. A bad reference is a defect of the caller. */
  function checkedRef(job: RelayJobRef): RelayJobRef {
    const id = lowerHash(job.id);
    if (job.chainId !== chainId) throw new TypeError('relay submitter: the job is for another chain');
    if (id === null) throw new TypeError('relay submitter: the job id is not valid');
    if (!Number.isSafeInteger(job.deadline) || job.deadline < 0) {
      throw new TypeError('relay submitter: the job deadline is not valid');
    }
    return { chainId, id, deadline: job.deadline };
  }

  /**
   * The claim that a batch of `account` carries, or undefined. Only a `deduct` account needs one: a `sponsor` relayer
   * pays every batch. Throws `RelayRefusedError` when a `deduct` relayer does not say that it pays a recovery.
   */
  function recoveryClaimFor(
    account: RelayAccount,
    recovery: RelayRecoveryClaim | undefined
  ): RelayRecoveryClaim | undefined {
    if (recovery === undefined) return undefined;
    switch (account.mode) {
      case 'sponsor':
        return undefined;
      case 'deduct':
        if (account.sponsorsRecovery !== true) throw new RelayRefusedError('recovery-not-sponsored');
        return recovery;
    }
  }

  /**
   * The calls with the fee call last in `deduct` mode. The fee call pays exactly the reviewed fee to the configured
   * fee recipient. Throws `RelayRefusedError` when the review and the relayer's terms do not agree.
   */
  function batchWithFee(calls: BatchCall[], account: RelayAccount, fee: RelayReviewedFee | undefined): BatchCall[] {
    switch (account.mode) {
      case 'sponsor':
        if (fee !== undefined) throw new RelayRefusedError('unexpected-fee');
        return calls;
      case 'deduct': {
        if (fee === undefined) throw new RelayRefusedError('no-reviewed-fee');
        const recipient = deductFeeRecipient(account, chain);
        assertRelayTakesFeeToken(account, fee.token);
        assertFeeWithinCap(chain, fee.amount, fee.tokenValue, maxFeeMicroUsd);
        return [...calls, buildFeeCall({ token: fee.token, recipient, amount: fee.amount })];
      }
    }
  }

  function assertTargetsAllowed(calls: BatchCall[], allowedTargets: Address[] | null): void {
    if (allowedTargets === null) return;
    if (!calls.every(call => allowedTargets.some(target => sameHex(target, call.to)))) {
      throw new RelayRefusedError('target-not-allowed');
    }
  }

  async function signAuthorization(nonce: number): Promise<RelaySignedAuthorization> {
    const signed = await sign({ op: 'authorization', chainId, nonce });
    if (
      signed.op !== 'authorization' ||
      !sameHex(signed.authorization.address, chain.calibur.address) ||
      signed.authorization.chainId !== chainId ||
      signed.authorization.nonce !== nonce
    ) {
      throw new RelayMismatchError('relay: the backend signed another authorization');
    }
    return signed.authorization;
  }

  /** `GET /v1/relay/{id}`, and the check that the answer is the asked job. */
  async function readJob(ref: RelayJobRef): Promise<RelayJob> {
    const job = await fetchJob({ id: ref.id, chainId });
    assertRelayJobMatches(job, ref.id);
    return job;
  }

  /**
   * Reads the job until it is final. Resolves with the final hash of a succeeded job. Throws `RelayRevertedError`,
   * `RelayExpiredError`, `RelayStillPendingError` after the wait limit, and `RelayUnknownOutcomeError` when the relay
   * no longer knows the job or a read fails other than in passing.
   */
  async function followJob(ref: RelayJobRef, first: RelayJob): Promise<RelayResult> {
    const started = now();
    let current = first;
    let step = 0;
    const nextPollMs = () => scheduleMs(pollScheduleMs, step);
    let delay = nextPollMs();
    for (;;) {
      switch (current.state) {
        case 'succeeded':
          return { id: ref.id, hash: current.txHash };
        case 'reverted':
          throw new RelayRevertedError(ref.id, current.txHash);
        case 'expired':
          throw new RelayExpiredError(ref.id, current.txHash);
        case 'pending':
          break;
      }
      const left = RELAY_WAIT_MS - (now() - started);
      if (left <= 0) throw new RelayStillPendingError(ref, current.txHash);
      // A retryAfter of the service never stretches the wait past its limit.
      await sleep(Math.min(delay, left));
      step += 1;
      try {
        current = await readJob(ref);
        delay = nextPollMs();
      } catch (error) {
        // The job is stored, so a failed read never ends as a refusal: a passing failure does not end the wait, and
        // any other (not_found included) leaves the outcome unknown. A refusal code here would say that no batch can
        // execute, which is not known.
        if (relayErrorAction(error) !== 'wait') throw new RelayUnknownOutcomeError(ref, error);
        delay = Math.max(nextPollMs(), retryAfterMs(error));
      }
    }
  }

  function scheduleMs(intervals: readonly number[], index: number): number {
    return intervals[Math.min(index, intervals.length - 1)] ?? RELAY_POLL_MS;
  }

  /**
   * Waits until the open job of `busy` is final or gone. Then the address takes a new batch. When the job is still
   * pending after the wait limit, or a read of it fails other than with not_found, it throws the `busy` error: no
   * batch of this submit was stored, and the open job can still execute.
   */
  async function waitForOpenJob(id: Hex, busy: RelayApiError): Promise<void> {
    try {
      await followJob({ chainId, id, deadline: 0 }, { id, state: 'pending', txHash: zeroHash });
    } catch (error) {
      if (error instanceof RelayStillPendingError) throw busy;
      if (error instanceof RelayRevertedError || error instanceof RelayExpiredError) return;
      if (error instanceof RelayUnknownOutcomeError) {
        // Gone only when the relay no longer knows the job.
        if (isNotFound(error.cause)) return;
        throw busy;
      }
      throw error;
    }
  }

  /** The job, or null when the read fails. */
  async function readJobOrNull(ref: RelayJobRef): Promise<RelayJob | null> {
    try {
      return await readJob(ref);
    } catch {
      return null;
    }
  }

  /**
   * POSTs a signed batch and follows its job. Only a refusal of the FIRST POST proves that the relay did not store the
   * job: it throws `RefusedPost`. After a POST that did not prove a refusal, the submitter reads the job and follows it
   * when it is found. Else, after a passing failure, it waits (`series`) and POSTs the SAME signed batch again. The
   * relay answers a batch id that it knows with its job, and the batch has one Calibur nonce, so the batch can never
   * execute two times. The submitter never signs again after such a POST. Any answer of a later POST that is not a job
   * proves nothing either (the relay checks the deadline, the rate limit and the signature before it looks for a known
   * id). When the series ends, the outcome is not known: `RelayUnknownOutcomeError`.
   */
  async function postAndFollow(
    ref: RelayJobRef,
    submission: RelaySubmission,
    series: RelayRetrySeries
  ): Promise<RelayResult> {
    let first = true;
    for (;;) {
      let job: RelayJob;
      try {
        job = await postRelay(submission);
        assertRelayJobMatches(job, ref.id);
      } catch (error) {
        if (first && relaySubmitFailure(error) === 'refused') {
          if (error instanceof RelayApiError) throw new RefusedPost(error);
          throw error;
        }
        first = false;
        const found = await readJobOrNull(ref);
        if (found !== null) return followJob(ref, found);
        const delay = series.next(error);
        if (delay === null) throw new RelayUnknownOutcomeError(ref, error);
        await sleep(delay);
        continue;
      }
      return followJob(ref, job);
    }
  }

  /**
   * One attempt with an account that was just read: the guards, `beforeSign`, the signatures, `onJob`, the POST and
   * the wait. A POST that the relay refused throws `RefusedPost`.
   */
  async function attempt(
    calls: BatchCall[],
    account: RelayAccount,
    submitOptions: RelaySubmitOptions,
    series: RelayRetrySeries
  ): Promise<RelayResult> {
    assertRelayAccountMatches(account, chain, address);
    const { fee } = submitOptions;
    const recovery = recoveryClaimFor(account, submitOptions.recovery);
    // A sponsored recovery has no fee call: the batch is the one call.
    const batch = recovery === undefined ? batchWithFee(calls, account, fee) : calls;
    if (batch.length > MAX_RELAY_BATCH_CALLS) throw new RelayRefusedError('too-many-calls');
    assertTargetsAllowed(calls, account.allowedTargets);
    if (submitOptions.beforeSign !== undefined) await submitOptions.beforeSign();
    if (fee !== undefined && (fee.quote.sequence !== account.sequence || fee.quote.validUntil <= now() / 1000)) {
      throw new RelayRefusedError('quote-expired');
    }
    // Checked before the first signature, and again for the batch, since the authorization takes time.
    batchDeadline(submitOptions.deadline);
    const authorization = account.needsAuthorization ? await signAuthorization(account.authorizationNonce) : undefined;
    // The authorization signature is a round trip, so the review is checked again right before the batch signature.
    if (authorization !== undefined && submitOptions.beforeSign !== undefined) await submitOptions.beforeSign();
    const deadline = batchDeadline(submitOptions.deadline);
    const envelope: BatchEnvelope = {
      chainId,
      evmAddress: address,
      executor: chain.executor,
      batchNonce: batchNonceOf(account.sequence, nonceKey),
      salt: account.salt,
      deadline: BigInt(deadline)
    };
    const digest = batchDigest(chain.calibur, envelope, batch);
    const signed = await sign({
      op: 'batch',
      chainId,
      calls: batch.map(relayCallBody),
      batchNonce: envelope.batchNonce.toString(),
      salt: envelope.salt,
      deadline
    });
    if (signed.op !== 'batch' || !sameHex(signed.digest, digest)) {
      throw new RelayMismatchError('relay: the backend signed another batch');
    }
    const ref: RelayJobRef = { chainId, id: digest, deadline };
    if (submitOptions.onJob !== undefined) await submitOptions.onJob(ref);
    const submission: RelaySubmission = {
      chainId,
      evmAddress: address,
      calls: batch,
      batchNonce: envelope.batchNonce,
      salt: envelope.salt,
      deadline: envelope.deadline,
      signature: signed.signature
    };
    if (authorization !== undefined) submission.authorization = authorization;
    if (fee !== undefined) submission.quote = fee.quote;
    if (recovery !== undefined) submission.recovery = recovery;
    // Only a refusal proves that the relay did not store the job. Else read it; never sign again.
    return postAndFollow(ref, submission, series);
  }

  /** A fresh account read for the `simulation_failed` check, or null when the read fails. */
  async function readAccountOrNull(): Promise<RelayAccount | null> {
    try {
      return await fetchAccount(accountQuery);
    } catch {
      return null;
    }
  }

  /** `GET /v1/account`. After a passing failure it waits (`series`) and reads again. */
  async function readAccount(series: RelayRetrySeries, onWait?: () => void): Promise<RelayAccount> {
    for (;;) {
      try {
        return await fetchAccount(accountQuery);
      } catch (error) {
        const delay = series.next(error);
        if (delay === null) throw error;
        onWait?.();
        await sleep(delay);
      }
    }
  }

  /** True while the reviewed fee can pay a batch of `account`: its quote is for that sequence and does not end soon. */
  function feeHolds(fee: RelayReviewedFee, account: RelayAccount): boolean {
    return (
      fee.quote.sequence === account.sequence && fee.quote.validUntil - RELAY_FEE_RENEW_MARGIN_SECONDS > now() / 1000
    );
  }

  /**
   * The options and the account of an attempt after a wait or retry. In `deduct` mode the reviewed fee is renewed
   * (`renewFee`) when it no longer holds for `account`. A passing renewal failure waits in the same series, reads the
   * account again (another batch of the address can land during the wait, and the next quote is for the sequence of
   * that time) and checks the fee against it before it asks again. Without `renewFee` the attempt refuses an expired
   * fee as before (`quote-expired`).
   */
  async function renewedOptions(
    options: RelaySubmitOptions,
    account: RelayAccount,
    series: RelayRetrySeries
  ): Promise<{ options: RelaySubmitOptions; account: RelayAccount }> {
    const { fee, renewFee } = options;
    let current = account;
    for (;;) {
      if (fee === undefined || renewFee === undefined || feeHolds(fee, current)) return { options, account: current };
      try {
        const renewed = await renewFee();
        return { options: { ...options, fee: { ...renewed, token: relayFeeToken(renewed.token) } }, account: current };
      } catch (error) {
        const delay = series.next(error);
        if (delay === null) throw error;
        await sleep(delay);
        current = await readAccount(series);
      }
    }
  }

  /**
   * One relay with its bounded retries. Each retry reads the account, runs the guards and `beforeSign`, and signs a
   * new batch: after `stale_request`, after `simulation_failed` when the sequence changed, once after `busy` when the
   * open job is final, and after a passing refusal (`series`, with its backoff). A passing failure of an account read
   * also waits and reads again. Before each retry, and before a first attempt whose account read waited, the fee is
   * checked and renewed when it no longer holds (`renewedOptions`). All these waits, the ones of a renewal included,
   * share one series of `RELAY_RETRY_ATTEMPTS` tries.
   */
  async function relay(calls: BatchCall[], submitOptions: RelaySubmitOptions): Promise<RelayResult> {
    const series = createRelayRetrySeries();
    let options = submitOptions;
    let resignRetries = 0;
    let busyWaited = false;
    // The fee is checked before every attempt but a first one that no wait precedes: that one signs the reviewed fee.
    let checkFee = false;
    let account = await readAccount(series, () => {
      checkFee = true;
    });
    for (;;) {
      try {
        if (checkFee) ({ options, account } = await renewedOptions(options, account, series));
        return await attempt(calls, account, options, series);
      } catch (error) {
        if (!(error instanceof RefusedPost)) throw error;
        // Every arm below that does not throw goes on to a retry with a new signature.
        checkFee = true;
        const refusal = error.refusal;
        switch (refusal.code) {
          case 'stale_request':
            if (resignRetries >= MAX_STALE_RETRIES) throw refusal;
            resignRetries += 1;
            account = await readAccount(series);
            break;
          case 'simulation_failed': {
            if (resignRetries >= MAX_STALE_RETRIES) throw refusal;
            // A new sequence means that another batch of the address landed: the batch can pass when signed again.
            const fresh = await readAccountOrNull();
            if (fresh === null || fresh.sequence === account.sequence) throw refusal;
            resignRetries += 1;
            account = fresh;
            break;
          }
          case 'busy':
            if (!busyWaited && refusal.id !== undefined) {
              busyWaited = true;
              await waitForOpenJob(refusal.id, refusal);
              account = await readAccount(series);
              break;
            }
            account = await afterPassingRefusal(refusal, series);
            break;
          default:
            account = await afterPassingRefusal(refusal, series);
            break;
        }
      }
    }
  }

  /**
   * The wait after a refusal of the relay (no job was stored) and a fresh account read. A refusal that cannot pass with
   * time, or the end of the series, gives the refusal to the caller.
   */
  async function afterPassingRefusal(refusal: RelayApiError, series: RelayRetrySeries): Promise<RelayAccount> {
    const delay = series.next(refusal);
    if (delay === null) throw refusal;
    await sleep(delay);
    return readAccount(series);
  }

  // One relay at a time per submitter: two batches of one address would read the same sequence.
  let queue: Promise<unknown> = Promise.resolve();
  function submit(calls: BatchCall[], submitOptions: RelaySubmitOptions = {}): Promise<RelayResult> {
    const run = async (): Promise<RelayResult> => {
      if (calls.length === 0) throw new TypeError('relay submitter: a batch needs a call');
      const checked = calls.map(checkedCall);
      assertRecoveryFits(checked, submitOptions);
      if (submitOptions.deadline !== undefined && !Number.isSafeInteger(submitOptions.deadline)) {
        throw new TypeError('relay submitter: the deadline is not valid');
      }
      const fee = submitOptions.fee;
      const reviewed = fee === undefined ? undefined : { ...fee, token: relayFeeToken(fee.token) };
      return relay(checked, { ...submitOptions, fee: reviewed });
    };
    const result = queue.then(run, run).catch((error: unknown) => {
      // A flow that loses the typed cause reads this broadcast from its watch, filtered to ids its onJob recorded.
      const open = openRelayJobError(error);
      if (open !== undefined) reportOpenRelayJob(address, open.job);
      throw error;
    });
    queue = result.catch(() => undefined);
    return result;
  }

  /**
   * Reads the job by id once. Found: its state and hash. Not found: `unknown` until `RELAY_RESUME_GRACE_SECONDS`
   * after the deadline, then `not-submitted`. Any other failed read, an answer for another job included: `unknown`.
   */
  async function check(job: RelayJobRef): Promise<RelayJobCheck> {
    const ref = checkedRef(job);
    let current: RelayJob;
    try {
      current = await readJob(ref);
    } catch (error) {
      if (isNotFound(error) && now() / 1000 > ref.deadline + RELAY_RESUME_GRACE_SECONDS) {
        return { state: 'not-submitted' };
      }
      return { state: 'unknown', cause: error };
    }
    return { state: current.state, hash: current.txHash };
  }

  /**
   * Reads the job by id (`check`). Found: follows it to a final state. Not found: `RelayUnknownOutcomeError` until
   * `RELAY_RESUME_GRACE_SECONDS` after the deadline, then `RelayNotSubmittedError`. Any other failed read:
   * `RelayUnknownOutcomeError`.
   */
  async function resume(job: RelayJobRef): Promise<RelayResult> {
    const ref = checkedRef(job);
    const checked = await check(ref);
    switch (checked.state) {
      case 'unknown':
        throw new RelayUnknownOutcomeError(ref, checked.cause);
      case 'not-submitted':
        throw new RelayNotSubmittedError(ref);
      default:
        return followJob(ref, { id: ref.id, state: checked.state, txHash: checked.hash });
    }
  }

  return { chainId, address, submit, resume, check };
}
