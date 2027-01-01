import {
  Account,
  Endpoint,
  InputNote,
  MidenClient,
  Note,
  NoteArray,
  NoteFile,
  NoteType,
  RpcClient,
  TransactionRequest,
  TransactionSummary
} from '@miden-sdk/miden-sdk/lazy';
import type { AbandonStatus } from '@openzeppelin/guardian-client';
import {
  AccountInspector,
  GuardianExecutionInDoubtError,
  Multisig,
  MultisigClient,
  GuardianHttpClient,
  buildUpdateSignersTransactionRequest,
  executeForSummaryAtTip,
  summaryBoundBlockNum,
  type ProposalExecutionMode,
  type ProposalMetadata,
  type TransactionProposal,
  type Proposal,
  type SyncStateResult
} from '@openzeppelin/miden-multisig-client';

import { signalGuardianStateAdopted } from 'lib/backup/adopt-signal';
import { splitExecutedOutputNotes } from 'lib/miden/activity/fee-notes';
import type { IConsumeClaimPacketLink } from 'lib/miden/claim-links/types';
import type { SubmitEvidenceFields } from 'lib/miden/db/types';
import { getEffectiveDefaultGuardianEndpoint, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { cacheScope, isVerificationBaseFeeKnownAbsent, refreshVerificationBaseFee } from 'lib/miden-chain/native-asset';
import { RpcTimeoutError, withRpcTimeout } from 'lib/miden-chain/rpc-timeout';
import { runningNow } from 'lib/mobile/background-time';
import { sameCommitment } from 'lib/secure-hot-key/commitment';
import { sameGuardianEndpoint } from 'lib/settings/helpers';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import type { AuthScheme, GuardianSignatureSwitchTerms, WalletAccount } from 'lib/shared/types';
import {
  annotateCrash,
  currentProposalServiceLoadObserver,
  withProposalStep,
  type ProposalServiceLoadPhase,
  type ProposalStep,
  type SecurityChangeAction
} from 'lib/telemetry/crash-diagnostics';
import {
  observeProposalCreateRejection,
  proposalCreateApiOfType,
  type ProposalCreateApi
} from 'lib/telemetry/proposal-create-diagnostics';
import {
  annotateChainSyncTimeout,
  annotateSigningTimeout,
  classifySigningTimeoutSource,
  isChainSyncTimeoutError,
  signingStepWaitBucketOf,
  type ChainSyncTimeoutOwner
} from 'lib/telemetry/signing-timeout-diagnostics';
import type { AccountCommitmentRelation } from 'lib/telemetry/state-conflict-diagnostics';
import { isVaultShortfallErrorValue, type VaultShortfallNoteCount } from 'lib/telemetry/vault-shortfall-diagnostics';

import {
  assertGuardianKeyCommitment,
  findOwnSignerCommitment,
  getSignerCommitmentsFromAccount,
  hasSignerCommitment,
  insertGuardianAccountMonotonically,
  resolveGuardianEndpoint
} from './account';
import { readGuardianAuthFacts, withGuardianAuthFacts, type GuardianAuthFacts } from './auth-facts';
import { ClaimStartedElsewhereError, claimNoteKeys, isClaimStartedElsewhere, notesClaimedIn } from './claims-elsewhere';
import { configureGuardianAccount, guardianCosigners, type GuardianRegistration } from './configure';
import { deviceSignersAfterRevocation } from './device-signers';
import { waitForStateOnChain } from './direct-switch';
import {
  GuardianProbeTimeoutError,
  isGuardianAccountAlreadyRegistered,
  OUTGOING_GUARDIAN_DEADLINE_MS,
  withTimeout
} from './discover';
import {
  attachGuardianSubmitEvidence,
  cacheGuardianExecutionDisabled,
  extractBlockingProposalId,
  extractSummaryOutputInfo,
  extractSummarySubmitEvidence,
  fetchGuardianExecutionEnabled,
  getDefaultGuardianExecutionWaitMs,
  GuardianExecutionFailedError,
  inspectNoteFileBytes,
  isConclusiveGuardianExecutionRefusal,
  isGuardianExecutionBusyInDoubt,
  isGuardianExecutionInDoubt,
  isGuardianExecutionNotEnabled,
  isGuardianExecutionNotFound,
  retireTrapForCurrentContext,
  shouldRequestGuardianExecution,
  withNoOpFailedExecutionRollback,
  withYieldedGuardianExecutionHttp,
  type GuardianExecutionResult,
  type GuardianExecutionWaitOptions
} from './execution';
import { abandonCandidateByNonce, guardianPredatesProposalAbandon, legacyAbandonStatus } from './legacy-abandon';
import { registerGuardianOrigin, withGuardianProbe } from './native-http';
import { type RebasedShortfallTarget } from './rebased-proposal';
import {
  GUARDIAN_RETRY_MAX_ATTEMPTS,
  guardianRegisterBackoffMs,
  isGuardianPendingConflict,
  isGuardianStateNotOnChain,
  markNewGuardianAnswer,
  NEW_GUARDIAN_PUBKEY_TIMEOUT_MS
} from './serialize';
import { inspectSignaturePolicy, isQualifiedFalconGuardian } from './signature-switch';
import { normalizeProposalHexWord, WalletSigner, type SignWordFunction } from './signer';
import { readGuardianSyncAccount } from './sync-account-read';
import { assertIgnoredInputNotesConsumed, requireRequestBoundBlockNum } from './tip-execution';
import { midenClientProxy } from '../back/miden-client-proxy';
import { requestOrderOf, type RequestOrder } from '../sdk/apply-after-submit';
import { accountRefToSdk, feeAwareRequestBuilder, randomFeeSalt } from '../sdk/helpers';
import {
  assertWasmHoldCurrent,
  getCurrentWasmLockHold,
  getMidenClient,
  retireWasmClientForCaughtTrap,
  yieldWasmClientLock,
  withWasmClientLock,
  type WasmClientLockOptions,
  type WasmLockHold
} from '../sdk/miden-client';
import type { PswapCancelRequestOptions, PswapConsumeRequestInputs } from '../sdk/miden-client-interface';
import { soleOwnOutputNoteId } from '../sdk/own-output-request';
import {
  errorMessageParts,
  isGuardianCanonicalizationError,
  isKilledPipeline,
  isPipelineKillLink,
  isWasmTrap,
  readWasmHandle,
  rethrowTrapOrKill,
  someInCauseChain
} from '../sdk/sdk-error-code';
import { syncAndRecordFeeFaucet, type FeeFaucetSyncPhase } from '../sdk/sync-and-record-fee-faucet';
import { observeVaultShortfallInHold } from '../sdk/vault-shortfall-observer';
import { WASM_LOCK_SYNC_WATCHDOG_MS, isWasmClientPoisonedError, wasmClientGeneration } from '../sdk/wasm-client-poison';
import { monotonicNowMs } from '../sync-backoff';
import { syncUnderBoundedLock } from '../sync-lock';

export { isGuardianAuthRejection } from './auth-facts';

/**
 * The commitment of the multisig's copy of the account, or null when it cannot
 * be read. A trap or pipeline kill is not a failed read: it escapes to the lock.
 */
function localAccountCommitment(multisig: Multisig): string | null {
  try {
    return readWasmHandle(multisig.account.to_commitment(), word => word.toHex());
  } catch (error) {
    rethrowTrapOrKill(error);
    return null;
  }
}

const STATE_CONFLICT_DIAGNOSTIC_TIMEOUT_MS = 5_000;
const HEX_WORD_INPUT = /^(?:0x|0X)?[0-9a-fA-F]{1,64}$/;
const ZERO_COMMITMENT_WORD = `0x${'0'.repeat(64)}`;

interface LocalAccountSnapshot {
  localCommitment: string;
  localNonce?: bigint;
  rpcUrl?: string;
}

type AdoptNodeHookName = 'getOnChainCommitment' | 'syncChain';
interface SavedAdoptNodeHook {
  hadOwn: boolean;
  descriptor?: PropertyDescriptor;
  original: (...args: unknown[]) => unknown;
}
interface ActiveAdoptSync {
  phase: ProposalSyncPhase;
  hold: object;
  saved: Partial<Record<AdoptNodeHookName, SavedAdoptNodeHook>>;
}
const activeAdoptSyncs = new WeakMap<object, ActiveAdoptSync>();

export interface AccountCommitmentSnapshot {
  localCommitment?: string;
  localNonce?: bigint;
  guardianCommitment?: string;
  guardianNonce?: bigint;
  chainCommitment?: string;
}

const parseCommitmentWord = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !HEX_WORD_INPUT.test(value)) return undefined;
  return normalizeProposalHexWord(value);
};

const parseNonceBigInt = (value: unknown): bigint | undefined => {
  if (typeof value === 'bigint') return value >= 0n ? value : undefined;
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? BigInt(value) : undefined;
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return undefined;
};

/** Compare the pre-submit local commitment against Guardian and chain commitments read on state_conflict rejection. */
export function classifyAccountCommitmentRelation(snapshot: AccountCommitmentSnapshot): AccountCommitmentRelation {
  const local = parseCommitmentWord(snapshot.localCommitment);
  const guardian = parseCommitmentWord(snapshot.guardianCommitment);
  const chain = parseCommitmentWord(snapshot.chainCommitment);
  if (!local || !guardian || !chain || chain === ZERO_COMMITMENT_WORD) return 'unavailable';
  const localMatchesChain = local === chain;
  const guardianMatchesChain = guardian === chain;
  if (localMatchesChain && guardianMatchesChain) return 'matched_before_submit';
  if (!localMatchesChain && guardianMatchesChain) {
    // Non-atomic reads can catch a lagged chain/Guardian pair behind a newer local nonce; never report local behind.
    if (
      snapshot.localNonce !== undefined &&
      snapshot.guardianNonce !== undefined &&
      snapshot.localNonce > snapshot.guardianNonce
    ) {
      return 'unavailable';
    }
    return 'local_behind_chain';
  }
  if (localMatchesChain && !guardianMatchesChain) {
    if (snapshot.localNonce !== undefined && snapshot.guardianNonce !== undefined) {
      if (snapshot.localNonce > snapshot.guardianNonce) return 'local_ahead_of_guardian';
      // Concurrent chain and Guardian reads are non-atomic; avoid labeling a newer Guardian head as behind chain.
      if (snapshot.guardianNonce > snapshot.localNonce) return 'unavailable';
    }
    return 'guardian_behind_chain';
  }
  return 'both_behind_chain';
}

function readLocalAccountSnapshot(account: Account | undefined): LocalAccountSnapshot | undefined {
  if (!account || typeof account.to_commitment !== 'function') return undefined;
  try {
    const localCommitment = parseCommitmentWord(readWasmHandle(account.to_commitment(), word => word.toHex()));
    if (!localCommitment) return undefined;
    const localNonce =
      typeof account.nonce === 'function'
        ? parseNonceBigInt(readWasmHandle(account.nonce(), nonce => nonce.asInt()))
        : undefined;
    const rpcUrl = getEffectiveRpcUrl();
    return {
      localCommitment,
      ...(localNonce !== undefined ? { localNonce } : {}),
      ...(rpcUrl ? { rpcUrl } : {})
    };
  } catch (error) {
    rethrowTrapOrKill(error);
    return undefined;
  }
}

const freeHandleSafely = (handle: { free?: () => void } | undefined, skip: boolean): void => {
  if (skip || !handle || typeof handle.free !== 'function') return;
  try {
    handle.free();
  } catch {
    // Diagnostic cleanup must never throw.
  }
};

async function readAccountDetailsCommitment(accountId: string, expectedRpcUrl?: string): Promise<string | undefined> {
  let rpc: RpcClient | undefined;
  let accountIdHandle: ReturnType<typeof accountRefToSdk> | undefined;
  let request: ReturnType<RpcClient['getAccountDetails']> | undefined;
  let requestSettled = false;
  let fetched: Awaited<ReturnType<RpcClient['getAccountDetails']>> | undefined;
  let commitmentHandle: { toHex: () => string; free?: () => void } | undefined;
  let wasmTrapped = false;
  try {
    const rpcUrl = getEffectiveRpcUrl();
    if (!rpcUrl || (expectedRpcUrl !== undefined && rpcUrl !== expectedRpcUrl)) return undefined;
    rpc = new RpcClient(new Endpoint(rpcUrl));
    fetched = await withRpcTimeout(
      () => {
        try {
          // RpcClient.getAccountDetails borrows AccountId without destroying it (miden-sdk Cargo-CVOmAst7.js:23981-23985).
          accountIdHandle = accountRefToSdk(accountId);
          request = rpc!.getAccountDetails(accountIdHandle);
        } catch (error) {
          if (isWasmTrap(error)) wasmTrapped = true;
          throw error;
        }
        return request;
      },
      'state conflict account commitment',
      { timeoutMs: STATE_CONFLICT_DIAGNOSTIC_TIMEOUT_MS, retries: 0 }
    );
    requestSettled = true;
    if (getEffectiveRpcUrl() !== rpcUrl) return undefined;
    if (!fetched || typeof fetched.commitment !== 'function') return undefined;
    commitmentHandle = fetched.commitment();
    return parseCommitmentWord(commitmentHandle.toHex());
  } catch (error) {
    if (isWasmTrap(error)) wasmTrapped = true;
    return undefined;
  } finally {
    freeHandleSafely(accountIdHandle, wasmTrapped);
    if (request && !requestSettled) {
      freeHandleSafely(commitmentHandle, wasmTrapped);
      freeHandleSafely(fetched, wasmTrapped);
      void request.then(
        lateResult => {
          if (wasmTrapped) return;
          if (lateResult !== fetched) freeHandleSafely(lateResult, false);
          freeHandleSafely(rpc, false);
        },
        lateError => {
          if (wasmTrapped || isWasmTrap(lateError)) return;
          freeHandleSafely(rpc, false);
        }
      );
    } else {
      freeHandleSafely(commitmentHandle, wasmTrapped);
      freeHandleSafely(fetched, wasmTrapped);
      freeHandleSafely(rpc, wasmTrapped);
    }
  }
}

async function readGuardianCanonicalHead(
  guardian: GuardianHttpClient | undefined,
  accountId: string
): Promise<{ commitment: string; nonce?: bigint } | undefined> {
  if (!guardian || typeof guardian.getCanonicalNonce !== 'function') return undefined;
  try {
    const head = await withTimeout(
      guardian.getCanonicalNonce(accountId),
      STATE_CONFLICT_DIAGNOSTIC_TIMEOUT_MS,
      'reading guardian canonical nonce'
    );
    const commitment = parseCommitmentWord(head?.commitment);
    if (!commitment) return undefined;
    const nonce = parseNonceBigInt(head?.nonce);
    return { commitment, ...(nonce !== undefined ? { nonce } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * The chain sync a proposal runs right before it is built failed. That is the node's answer, never
 * evidence about the Guardian, so callers must not route it to the direct on-chain switch. The message
 * carries the cause's, so message-based outage classifiers still read it as an outage.
 */
export class ProposalChainSyncError extends Error {
  constructor(cause: unknown) {
    super(`chain sync before the proposal failed: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause
    });
    this.name = 'ProposalChainSyncError';
  }
}

export function isProposalChainSyncError(err: unknown): boolean {
  return someInCauseChain(err, link => link instanceof ProposalChainSyncError);
}

export class ColdProposalAdoptionError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'ColdProposalAdoptionError';
  }
}

/**
 * The Guardian returned a proposal whose id is not the summary commitment that the wallet derived from the request it
 * proposed. The wallet does not sign this proposal. The message names only the local commitment, so text from the
 * Guardian cannot change how a classifier reads this error.
 */
export class ProposalIdMismatchError extends Error {
  readonly expectedId: string;
  readonly returnedId: string;

  constructor(expectedId: string, returnedId: string) {
    super(`Guardian proposal id is not the summary commitment ${expectedId} of the proposed request`);
    this.name = 'ProposalIdMismatchError';
    this.expectedId = expectedId;
    this.returnedId = returnedId;
  }
}

export function isProposalIdMismatchError(err: unknown): boolean {
  return someInCauseChain(err, link => link instanceof ProposalIdMismatchError);
}

const POST_PUSH_PROPOSAL_VERIFICATION_NAMES = new Set([
  'BoundBlockMismatchError',
  'ProposalSaltMalformedError',
  'ChainBehindBoundBlockError'
]);

// The labels `createCustomProposal` refuses before it derives a summary. A custom proposal uses
// `proposalType: 'custom'` and keeps the caller's label in `rawProposalType`.
const BUILTIN_PROPOSAL_TYPES = new Set([
  'add_signer',
  'remove_signer',
  'change_threshold',
  'update_procedure_threshold',
  'switch_guardian',
  'consume_notes',
  'p2id',
  'custom'
]);

const readErrorName = (link: object): string | undefined => {
  if (!('name' in link)) return undefined;
  const { name } = link;
  return typeof name === 'string' ? name : undefined;
};

/**
 * Whether the SDK rejected proposal metadata after the Guardian had accepted the candidate.
 * A layout error, an id mismatch, a pending conflict, and a request that never decoded are excluded first, so they
 * are not abandoned here.
 */
export function isPostPushProposalVerificationFailure(error: unknown): boolean {
  if (isProposalIdMismatchError(error) || isGuardianPendingConflict(error)) return false;
  if (
    someInCauseChain(error, link => {
      const name = readErrorName(link);
      return name === 'ProposalIdMismatchError' || name === 'TransactionSummaryLayoutError';
    })
  ) {
    return false;
  }

  const messages = errorMessageParts(error);
  if (messages.some(message => message.includes('failed to decode transaction request'))) return false;
  return (
    someInCauseChain(error, link => {
      const name = readErrorName(link);
      return name !== undefined && POST_PUSH_PROPOSAL_VERIFICATION_NAMES.has(name);
    }) ||
    messages.some(message => message.startsWith('Invalid proposal:') || message.includes('malformed boundBlockNum'))
  );
}

export { normalizeProposalHexWord };

// Override methods only for this request. Writes (including the monotonic auth timestamp)
// still reach the SDK instance shared with other requests.
function scopedReceiver<T extends object>(instance: T, overrides: object): T {
  return new Proxy(instance, {
    get: (target, key, receiver) =>
      Object.hasOwn(overrides, key) ? Reflect.get(overrides, key) : Reflect.get(target, key, receiver)
  });
}

function reviewedMultisig(multisig: Multisig, id: string, check: () => void): Multisig {
  const active = () => (multisig as unknown as { guardian?: GuardianHttpClient }).guardian;
  const client = active();
  const dispatch = client && Reflect.get(client, 'fetch');
  // A bound or yielded execution wrapper can ignore the receiver. Never sign through it.
  if (
    !client ||
    typeof dispatch !== 'function' ||
    client.signDeltaProposal !== Object.getPrototypeOf(client).signDeltaProposal ||
    client.pushDelta !== Object.getPrototypeOf(client).pushDelta
  ) {
    throw new Error('Cannot guard the reviewed Guardian request');
  }

  // guardian-client authenticates each attempt, including authentication_replay retries, then
  // calls this.fetch synchronously into the wallet's web or Capacitor transport.
  const transport = scopedReceiver(client, {
    fetch(path: string, init: RequestInit) {
      if (active() !== client) throw new Error('Guardian changed during approval');
      check();
      return dispatch.call(client, path, init);
    }
  });
  // prepareCustomExecution can relay a missing approval, or echo it in pushDelta's pending status.
  const sign = client.signDeltaProposal.bind(transport);
  const guardian = scopedReceiver(client, {
    signDeltaProposal(request: Parameters<typeof sign>[0]) {
      if (
        request.accountId !== multisig.accountId ||
        normalizeProposalHexWord(request.commitment) !== normalizeProposalHexWord(id)
      ) {
        throw new Error('Guardian proposal changed during approval');
      }
      return sign(request);
    },
    pushDelta: client.pushDelta.bind(transport)
  });
  return scopedReceiver(multisig, { guardian });
}

/**
 * Make sure that `proposal.id` is `expectedCommitmentHex`, the summary commitment the wallet derived from the request
 * bytes it proposed. Call this before any signature on the proposal.
 */
export function assertProposalIdIsCommitment(proposal: Proposal, expectedCommitmentHex: string): void {
  const expected = normalizeProposalHexWord(expectedCommitmentHex);
  const returned = typeof proposal.id === 'string' ? normalizeProposalHexWord(proposal.id) : '';
  if (returned !== expected) throw new ProposalIdMismatchError(expected, String(proposal.id));
}

/**
 * Where one proposal attempt's hold stands, for a caller whose own deadline can stop awaiting it: `syncing` is set while
 * its chain sync runs, so a rejection then (a deadline or an eviction) came from inside the sync. A caller that stops
 * awaiting the attempt sets `abandoned` in whatever phase it is, and from then on the hold starts no sync and makes no
 * proposal.
 */
export type ProposalSyncPhase = {
  syncing: boolean;
  abandoned: boolean;
  chainSyncTimeoutOwner?: ChainSyncTimeoutOwner;
};

function setPhaseSyncing(
  phase: ProposalSyncPhase,
  syncing: boolean,
  chainSyncTimeoutOwner: ChainSyncTimeoutOwner | undefined
): void {
  phase.syncing = syncing;
  if (chainSyncTimeoutOwner === undefined) delete phase.chainSyncTimeoutOwner;
  else phase.chainSyncTimeoutOwner = chainSyncTimeoutOwner;
}

function chainSyncTimeoutOwnerOfPhase(syncPhase: FeeFaucetSyncPhase | undefined): ChainSyncTimeoutOwner | undefined {
  if (syncPhase === 'sync_chain') return 'proposal_sync_chain';
  if (syncPhase === 'fee_faucet_read') return 'proposal_fee_faucet_read';
  return undefined;
}

/**
 * `reRegisterCurrentStateOnGuardian` refused to push (#1233): this device's copy of the account is
 * not the on-chain state, or either side could not be read. `/configure` overwrites the guardian's
 * state unconditionally, so pushing a copy that is behind the chain moves the guardian backwards
 * and discards its in-flight update. Nothing was written.
 */
export class GuardianReRegisterRefusedError extends Error {
  constructor(accountId: string, cause: unknown) {
    super(`Not re-registering account ${accountId} on its guardian: its local state is not the on-chain state`, {
      cause
    });
    this.name = 'GuardianReRegisterRefusedError';
  }
}

export const isGuardianReRegisterRefusal = (error: unknown): boolean => error instanceof GuardianReRegisterRefusedError;

/**
 * The highest number of signers a multisig account can hold. This value is the
 * `MAX_SIGNERS` of `@openzeppelin/miden-multisig-client` (`account/layout`).
 * The package does not export it from its root, and its `exports` map does not
 * permit a deep import, so this copy must agree with it.
 */
export const MAX_SIGNERS = 64;

/** `createAddHotKeyProposal` refused: the new hot key is already an on-chain signer. */
export class HotKeyAlreadySignerError extends Error {
  constructor(accountId: string) {
    super(`Not adding the device key to account ${accountId}: it is already an on-chain signer`);
    this.name = 'HotKeyAlreadySignerError';
  }
}

/** `createAddHotKeyProposal` refused: the account already holds `MAX_SIGNERS` signers. */
export class SignerSetFullError extends Error {
  constructor(accountId: string, signerCount: number) {
    super(
      `Not adding the device key to account ${accountId}: it already has ${signerCount} signers, ` +
        `and the limit is ${MAX_SIGNERS}`
    );
    this.name = 'SignerSetFullError';
  }
}

const MAX_SYNC_RETRIES = 30;
const SYNC_RETRY_DELAY_MS = 1000;
// The guardian typically re-canonicalizes an accepted delta within ~2-10 ticks,
// so wait a bounded window (~30s = 30 × SYNC_RETRY_DELAY_MS) before the
// last-resort re-register.
// NOTE: this now equals MAX_SYNC_RETRIES, so the last-resort re-register fires
// at the same point as the full nonce-retry ceiling - the earlier "self-heal
// sooner than the ceiling" property is gone. If that property is still wanted,
// set this strictly below MAX_SYNC_RETRIES (guardian-owner call).
const MAX_GUARDIAN_CANONICALIZE_RETRIES = 30;
// Stage 2's re-register, for every runSync caller: the idle loop reaches it on a timer, runSync's own sync hold
// already takes this ceiling for all of them, and the stage is best-effort, falling through to the original error.
const GUARDIAN_SYNC_REALIGN_LOCK_OPTIONS = { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-sync-realign' };

/**
 * Per-attempt ceiling on the two POST-COMMIT round-trips to the NEW guardian in
 * {@link MultisigService.finalizeGuardianSwitch} - its `GET /pubkey` and each
 * `/configure` attempt.
 *
 * `GuardianHttpClient` passes no `AbortSignal` (the reason
 * `withOutgoingGuardianDeadline` exists for the arms that talk to the OUTGOING
 * operator), so an operator that accepts the connection and then goes silent
 * produces no error until the fetch boundary cuts the request off at
 * GUARDIAN_REQUEST_TIMEOUT_MS, and these two calls sit PAST the on-chain commit:
 * every attempt spent in silence keeps `completeSwitchGuardianTransaction` from
 * its terminal status write, parking a committed rotation at
 * `GeneratingTransaction`, which the routed UI observes, and leaving
 * `registerFailed`, the very flag whose self-heal exists to finish this
 * registration later, unrecorded. The direct path bounds its counterparts more
 * tightly for exactly this reason (F-144 bounded only the endpoint persist beside
 * it).
 *
 * Matched to the direct path's `DIRECT_REGISTER_TIMEOUT_MS` and to the shared
 * `NEW_GUARDIAN_PUBKEY_TIMEOUT_MS` (./serialize), which bounds the pre-sign
 * pubkey check on both switch paths, this file's `createSwitchGuardianProposal`
 * included: generous, because expiring early costs an attempt out of the
 * budget, and its job is only to convert silence into a failure the loop can
 * consume.
 */
export const POST_COMMIT_GUARDIAN_TIMEOUT_MS = 30_000;
// The per-attempt backoff (capped exponential, and Retry-After-aware on 429s)
// lives in `guardianRegisterBackoffMs` (./serialize, #619).

/**
 * Ceiling on the settlement read before a proposal (#312). Short, because it is
 * a hint: no answer only means the proposal goes ahead and meets the Guardian's
 * own 409 if the previous delta is still settling.
 */
export const PRIOR_CANDIDATE_CHECK_TIMEOUT_MS = 10_000;

/**
 * How many of the newest canonical deltas `notesClaimedByAccount` reads. The claim it looks for landed a short time
 * before the read, so it is near the top of the history.
 */
const CLAIMED_NOTES_HISTORY_PAGE = 50;

/**
 * The Guardian's own hold on a candidate that never settles: past it the Guardian has released it (#1317). The
 * production server waits out its 600 s submission grace, then 48 more checks 10 s apart (`CanonicalizationConfig::
 * new(10, 48)` in the server's main.rs), so 1080 s, not the grace alone (#1644).
 */
export const GUARDIAN_CANDIDATE_HOLD_MS = 1_080_000;

/** Where the delta a previous write left stands: still a `candidate`, `settled`, or `unknown`. */
export type PriorCandidateState = 'candidate' | 'settled' | 'unknown';

/**
 * What `MultisigService.abandonCandidate` hands the status poll of that abandon: the commitment of the abandoned delta
 * when the Guardian named one (0.19 does, 0.18 does not), and whether the abandon was the nonce-only request.
 */
export interface AbandonTicket {
  commitment?: string;
  legacy: boolean;
}

/** The Guardian holds no delta at that nonce. Duck-typed like the other Guardian error checks. */
const isGuardianDeltaNotFound = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'code' in err && err.code === 'delta_not_found';

const isGuardianAuthenticationFailed = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'code' in err && err.code === 'authentication_failed';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const EXPORT_P2ID_ATTEMPT_TIMEOUT_MS = 5_000;
const EXPORT_P2ID_TOTAL_BUDGET_MS = 12_000;

/**
 * MultisigService wraps the MultisigClient and Multisig classes from
 * @openzeppelin/miden-multisig-client to provide a simplified interface
 * for Guardian account operations.
 */
export class MultisigService {
  multisig: Multisig;
  client: MultisigClient;
  guardianEndpoint: string;
  executionMode: ProposalExecutionMode;
  syncRetryCount: number = 0;
  // Dedupe overlapping `sync()` calls. The guardian sync fires every ~3s without
  // awaiting prior ticks, and the cached service instance is shared, so two ticks
  // could otherwise drive `syncState()` concurrently and clobber `syncRetryCount`.
  private syncInFlight: Promise<void> | null = null;
  private syncPostSubmit = false;
  private switchProposalId?: string;
  private executionRequestChain: Promise<void> = Promise.resolve();
  private executionModeVersion = 0;
  private readonly boundClientGeneration: number;
  private readonly guardianExecutableProposalIds = new Set<string>();
  /**
   * The Guardian client this account registers on: the one `load` signed, until `finalizeGuardianSwitch` moves it to
   * the new operator. `client.guardianClient` stays on the old one.
   */
  private registrationGuardian: GuardianHttpClient;
  /** The signer facts a Guardian authentication refusal is reported with, read when the service was built. */
  authFacts?: GuardianAuthFacts;
  /** Pre-submit local commitment and nonce used only to compute closed-enum state_conflict diagnostics. */
  private preSubmitAccountSnapshot?: LocalAccountSnapshot;

  constructor(
    multisig: Multisig,
    client: MultisigClient,
    guardianEndpoint: string,
    private readonly requestSigner?: WalletSigner,
    executionMode: ProposalExecutionMode = 'self_executed',
    boundClientGeneration: number = wasmClientGeneration()
  ) {
    this.multisig = multisig;
    this.client = client;
    this.guardianEndpoint = guardianEndpoint;
    this.registrationGuardian = client.guardianClient;
    this.executionMode = executionMode;
    this.boundClientGeneration = boundClientGeneration;
  }

  private assertClientGeneration(context: string): void {
    if (this.boundClientGeneration !== wasmClientGeneration()) {
      const staleError = new Error(`WASM client generation changed ${context}`);
      staleError.name = 'GuardianClientStaleError';
      throw staleError;
    }
  }

  /** {@link withProposalStep}, also naming this service's signer facts on a Guardian authentication refusal. */
  private proposalStep<T>(
    step: ProposalStep,
    operation: () => Promise<T>,
    securityChange?: SecurityChangeAction,
    onReject?: (error: unknown) => void
  ): Promise<T> {
    return withGuardianAuthFacts(this.authFacts, () => withProposalStep(step, operation, securityChange, onReject));
  }

  /**
   * Initialize a MultisigService for an existing Guardian account.
   *
   * `guardianEndpoint` is resolved per-account by the caller (see
   * `resolveGuardianEndpoint`) so accounts on different operators don't collide.
   *
   * `lockOptions` bounds and labels the hold below, and the CADENCE callers have to
   * pass it. This hold - not the account read that precedes it - is the one that
   * parks on the #777 path: it contains the client BUILD, which after any eviction
   * finds an empty singleton slot and sends a fresh genesis fetch to the node that
   * just refused to answer, and then `load()`, a guardian round trip. Left on the
   * default backstop it was five minutes of frozen wallet per lap, and an unlabelled
   * eviction record could not say which flow parked. `getOrCreateMultisigService`'s
   * `boundAtSyncCeiling` bounded only its own read and handed the longer await here
   * unbounded, so the parameter did not buy what its docstring claimed.
   *
   * `onHeld` receives how long that hold lasted, from acquisition, even when the
   * load throws.
   */
  static async init(
    account: Account,
    publicKey: string,
    signerCommitment: string,
    signWordFn: SignWordFunction,
    guardianEndpoint: string,
    lockOptions?: WasmClientLockOptions,
    onHeld?: (ms: number) => void,
    observeServiceLoad = currentProposalServiceLoadObserver()
  ): Promise<MultisigService> {
    let failedLoad: { error: unknown; phase: ProposalServiceLoadPhase } | undefined;
    try {
      const signer = new WalletSigner(publicKey, signerCommitment, signWordFn);
      registerGuardianOrigin(guardianEndpoint);
      const executionEnabled = await fetchGuardianExecutionEnabled(
        new GuardianHttpClient(guardianEndpoint),
        guardianEndpoint
      );
      const executionMode: ProposalExecutionMode = executionEnabled ? 'guardian_executable' : 'self_executed';

      // `load` drives the shared WASM web-client, so it must be serialized with
      // every other client operation via the global mutex - and the client is
      // RESOLVED inside the same hold: resolving it outside left a window where
      // a recovery replaced the singleton between the resolve and the lock, so
      // this caller drove a client that no longer existed (issue #775; the same
      // shape vault already fixed).
      //
      // Reuse the shared singleton client instead of spinning up a fresh
      // WebClient (each new WebClient spawns a ~6MB web-client-methods-worker
      // that is never terminated). Reusing the singleton also lets the multisig
      // lib's rawClientCache WeakMap (keyed by this client instance) hit across
      // every init, so at most ONE shared raw worker is created total.
      const loadUnderHold = async (hold: WasmLockHold) => {
        const acquiringClient = getMidenClient();
        let midenClient: Awaited<ReturnType<typeof getMidenClient>>;
        try {
          midenClient = await acquiringClient;
        } catch (error) {
          failedLoad = { error, phase: 'client_acquire' };
          throw error;
        }
        const webClient = midenClient.client;
        // The build above is an await, and on the #777 path it is the long one: this
        // initializer is reachable from the unattended guardian sync loop, whose whole
        // problem is a client that parks on a node that never answers. If the hold was
        // evicted while it ran, the mutex is already somebody else's and `load()` below -
        // a WASM call on that borrowed client - is the double borrow the lock exists to
        // prevent. Strictly pre-write, so failing here costs a retry and nothing else.
        assertWasmHoldCurrent(hold, 'after the guardian service client build');
        const boundClientGeneration = wasmClientGeneration();
        registerGuardianOrigin(guardianEndpoint);
        const multisigClient = new MultisigClient(webClient, {
          guardianEndpoint,
          midenRpcEndpoint: getEffectiveRpcUrl(),
          executionMode
        });
        const loading = multisigClient.load(account.id().toString(), signer);
        let loaded: Multisig;
        try {
          loaded = await loading;
        } catch (error) {
          failedLoad = { error, phase: 'sdk_load' };
          throw error;
        }
        const preSubmitAccountSnapshot =
          getCurrentWasmLockHold() === hold ? readLocalAccountSnapshot(loaded?.account) : undefined;
        return { multisig: loaded, client: multisigClient, boundClientGeneration, preSubmitAccountSnapshot };
      };
      const { multisig, client, boundClientGeneration, preSubmitAccountSnapshot } = await withWasmClientLock(
        async hold => {
          const heldFrom = monotonicNowMs();
          try {
            return await loadUnderHold(hold);
          } finally {
            try {
              onHeld?.(monotonicNowMs() - heldFrom);
            } catch (error) {
              failedLoad = undefined;
              throw error;
            }
          }
        },
        lockOptions
      );

      const service = new MultisigService(
        multisig,
        client,
        guardianEndpoint,
        signer,
        executionMode,
        boundClientGeneration
      );
      service.preSubmitAccountSnapshot = preSubmitAccountSnapshot;
      return service;
    } catch (error) {
      try {
        if (failedLoad !== undefined && Object.is(failedLoad.error, error))
          observeServiceLoad?.(error, failedLoad.phase);
      } catch {
        // The observer is diagnostic only.
      }
      console.log('Error initializing MultisigService:', error);
      throw error;
    }
  }

  /**
   * Build a transient cold-bound MultisigService for ops that must be cold-signed
   * (switch_guardian co-sign and replace_hot_key). The cold commitment is the
   * on-chain signer whose commitment is the commitment of
   * `walletAccount.coldPublicKey` (`findOwnSignerCommitment`). Do not use a
   * position in the signer list: an add rotation appends a hot key, so the set
   * can have more than two signers and its order is not a contract.
   *
   * Caller is expected to drop the returned service immediately after use so
   * cold key material doesn't outlive the operation.
   *
   * `lockOptions` bounds and labels BOTH holds this takes - the commitment read
   * here and `init`'s below - and the cadence caller (the guardian sync's cold
   * re-register self-heal) passes it for the reason spelled out on `init`.
   */
  static async buildColdMultisigService(
    account: Account,
    walletAccount: WalletAccount,
    signWordFn: SignWordFunction,
    lockOptions?: WasmClientLockOptions
  ): Promise<MultisigService> {
    const observeServiceLoad = currentProposalServiceLoadObserver();
    if (!walletAccount.coldPublicKey) {
      throw new Error(`Guardian account ${walletAccount.publicKey} is missing coldPublicKey - re-create the wallet`);
    }
    // UNDER A HOLD. The signer read walks the account's storage maps, so it is
    // a WASM call and not a field read - and every one of this
    // method's five callers hands in an `account` read under a hold that has
    // already RELEASED, which left this call free to run concurrently with
    // another flow's client operation: the `recursive use of an object ...
    // unsafe aliasing` panic the global mutex exists to prevent. Sequential with
    // `init`'s own hold below, never nested, so the non-reentrant mutex is safe.
    //
    // What this does NOT recover is the handle's provenance: `account` is a
    // borrow of whichever client the caller's earlier hold resolved, so an
    // eviction in the gap leaves these bytes coming from a replaced client. The
    // strictly-correct shape is the one the guardian-sync snapshots use - ONE
    // hold spanning the account read and every read derived from it - but that
    // requires the commitment to be read at all five call sites and threaded in.
    // Serializing here is the part that removes the crash.
    //
    // Left as-is deliberately, on the strength of WHICH field is read: the COLD
    // commitment is a permanent allowlist member, unchanged by any rotation, so a
    // handle from a replaced client yields the same bytes a fresh read would - the
    // guardian-sync caller names its argument `staleAccount` for exactly this
    // reason. What a replaced client can do is DISPOSE the handle, and that
    // surfaces as the SDK's own `isDisposed` throw, i.e. a failed attempt and a
    // retry, not a wrong commitment written to the guardian. Should this method
    // ever read a field that a rotation moves, that reasoning expires and the
    // threading is required. The cold commitment is found by membership
    // (`findOwnSignerCommitment`), not by position, so a rotation that moves the
    // order does not change the result. That lookup parks on a dynamic SDK import
    // after the storage read, and no client call follows it inside this hold, so
    // no ownership re-check is needed after it; add one if a read ever follows.
    const coldPublicKey = walletAccount.coldPublicKey;
    const { commitment, signerCommitments } = await withWasmClientLock(async () => {
      const allCommitments = getSignerCommitmentsFromAccount(account);
      const ownCold = await findOwnSignerCommitment(account, coldPublicKey);
      return { commitment: ownCold, signerCommitments: allCommitments };
    }, lockOptions);
    if (commitment === undefined) {
      throw new Error(
        `Guardian account ${walletAccount.publicKey}: the recovery (cold) key is not an on-chain signer of this account`
      );
    }
    const coldCommitment = commitment.startsWith('0x') ? commitment : `0x${commitment}`;
    const guardianEndpoint = resolveGuardianEndpoint(walletAccount);
    const authFacts = await readGuardianAuthFacts(
      `0x${walletAccount.coldPublicKey}`,
      signerCommitments,
      'cold',
      walletAccount.requiresHotKeyRotation === true
    );
    const service = await withGuardianAuthFacts(authFacts, () =>
      MultisigService.init(
        account,
        `0x${walletAccount.coldPublicKey}`,
        coldCommitment,
        signWordFn,
        guardianEndpoint,
        lockOptions,
        undefined,
        observeServiceLoad
      )
    );
    service.authFacts = authFacts;
    return service;
  }

  static async importAccountFromGuardian(
    publicKey: string,
    signerCommitment: string,
    signWordFn: SignWordFunction,
    accountId: string,
    webClient: MidenClient
  ) {
    // No production callers today. If a future feature wires this into a
    // non-default guardian import, thread the per-account `guardianEndpoint` in
    // (as `MultisigService.init` does); until then this binds to the network
    // default.
    const guardianEndpoint = getEffectiveDefaultGuardianEndpoint();
    const guardian = new GuardianHttpClient(guardianEndpoint);
    const signer = new WalletSigner(publicKey, signerCommitment, signWordFn);
    guardian.setSigner(signer);
    try {
      const { stateJson } = await guardian.getState(accountId);
      const account = Account.deserialize(b64ToU8(stateJson.data));

      // The guardian is an untrusted remote: never overwrite local state with an
      // account whose ID doesn't match the one we requested, or a malicious /
      // misconfigured guardian could clobber a different local account.
      const returnedId = account.id().toString();
      if (returnedId !== accountId) {
        throw new Error(`Guardian returned account ${returnedId} but ${accountId} was requested`);
      }

      await insertGuardianAccountMonotonically(webClient, account);
    } catch (error) {
      console.error('Error fetching account state from Guardian:', error);
      throw error;
    }
  }

  /**
   * Get the account ID for this multisig.
   */
  get accountId(): string {
    return this.multisig.accountId;
  }

  /**
   * Create a send (P2ID) transaction proposal. The multisig client's send
   * proposal has no reclaim-height option, so this is only used for a plain
   * (non-recallable) Guardian send. Anything that needs a recall window or a
   * public, allocator-readable note (recallable send, Epoch bridge, earn
   * deposit) is built as a P2IDE send request and routed through
   * `createCustomProposal`.
   *
   * `noteType` is a required argument rather than a hardcoded Private: the
   * caller resolves it from the row the user actually approved. Defaulting it
   * here is what made a Public guardian send emit a private note the recipient
   * was never sent.
   *
   * Ids go through `accountRefToSdk`, not the bech32-only parser: faucet ids in
   * particular reach the wallet in both hex and bech32 form, and the sibling
   * recallable-send path already accepts both - a hex id that the recallable
   * path sends fine would throw here.
   */
  private async recordProposalVaultShortfall(
    error: unknown,
    hold: WasmLockHold,
    client: MidenClient,
    options?: {
      outgoing?: RebasedShortfallTarget;
      consumeNoteCount?: VaultShortfallNoteCount;
    }
  ): Promise<void> {
    if (!isVaultShortfallErrorValue(error)) return;
    await observeVaultShortfallInHold({
      error,
      hold,
      readAccount: () => client.accounts.get(this.accountId),
      outgoing: options?.outgoing,
      consumeNoteCount: options?.consumeNoteCount
    });
  }

  private async refreshExecutionMode(): Promise<void> {
    const activeGuardian =
      (this.multisig as unknown as { guardian?: GuardianHttpClient }).guardian ?? this.client?.guardianClient;
    if (!activeGuardian || typeof activeGuardian.getStatus !== 'function') return;
    const expectedEndpoint = this.guardianEndpoint;
    const expectedModeVersion = this.executionModeVersion;
    const enabled = await fetchGuardianExecutionEnabled(activeGuardian, expectedEndpoint);
    if (this.guardianEndpoint !== expectedEndpoint || this.executionModeVersion !== expectedModeVersion) return;
    const nextMode: ProposalExecutionMode = enabled ? 'guardian_executable' : 'self_executed';
    if (nextMode !== this.executionMode) {
      this.executionMode = nextMode;
      (this.multisig as unknown as { executionMode?: ProposalExecutionMode }).executionMode = nextMode;
    }
  }

  async createSendProposal(
    recipientId: string,
    faucetId: string,
    amount: bigint,
    noteType: NoteType,
    options?: { selfExecuted?: boolean }
  ): Promise<Proposal> {
    await this.refreshExecutionMode();
    return this.withChainSyncedHold('send proposal', async (hold, client) => {
      try {
        const useSelfExecuted = options?.selfExecuted === true;
        const modeAtCreate: ProposalExecutionMode = useSelfExecuted ? 'self_executed' : this.executionMode;
        const create = () =>
          this.multisig.createP2idProposal(
            accountRefToSdk(recipientId).toString(),
            accountRefToSdk(faucetId).toString(),
            amount,
            {
              noteType
            }
          );
        const proposal = await this.proposalStep(
          'proposal_create',
          () => this.withProposalExecutionMode(modeAtCreate, create),
          undefined,
          error => observeProposalCreateRejection(error, 'send_p2id')
        );
        if (modeAtCreate === 'guardian_executable' && this.executionMode === 'guardian_executable') {
          this.guardianExecutableProposalIds.add(normalizeProposalHexWord(proposal.id));
        }
        return proposal;
      } catch (error) {
        await this.recordProposalVaultShortfall(error, hold, client, {
          outgoing: { faucetId, amount },
          consumeNoteCount: 'not_applicable'
        });
        throw error;
      }
    });
  }

  /**
   * Create a consume notes transaction proposal.
   *
   * `stopIfStartedElsewhere` is the multi-device gate. Each device of an account sees the same note, and the Guardian
   * accepts a proposal from each. With the gate on, a recent pending claim of one of `noteIds` by another device
   * stops this claim with `ClaimStartedElsewhereError` before the hold and before any proposal work
   * (`claimStartedElsewhere`). No answer from the Guardian lets the claim go ahead.
   */
  async createConsumeNotesProposal(
    noteIds: string[],
    gate?: { stopIfStartedElsewhere: boolean },
    options?: { selfExecuted?: boolean }
  ): Promise<Proposal> {
    if (gate?.stopIfStartedElsewhere === true && (await this.claimStartedElsewhere(noteIds))) {
      throw new ClaimStartedElsewhereError(noteIds);
    }
    await this.refreshExecutionMode();
    return this.withChainSyncedHold('consume proposal', async (hold, client) => {
      try {
        const useSelfExecuted = options?.selfExecuted === true;
        const modeAtCreate: ProposalExecutionMode = useSelfExecuted ? 'self_executed' : this.executionMode;
        const create = () => this.multisig.createConsumeNotesProposal(noteIds);
        const proposal = await this.proposalStep(
          'proposal_create',
          () => this.withProposalExecutionMode(modeAtCreate, create),
          undefined,
          observeProposalCreateRejection
        );
        if (modeAtCreate === 'guardian_executable' && this.executionMode === 'guardian_executable') {
          this.guardianExecutableProposalIds.add(normalizeProposalHexWord(proposal.id));
        }
        return proposal;
      } catch (error) {
        await this.recordProposalVaultShortfall(error, hold, client, {
          consumeNoteCount: noteIds.length === 1 ? 'one' : noteIds.length > 1 ? 'multiple' : 'unavailable'
        });
        throw error;
      }
    });
  }

  /** Current on-chain threshold for `procedure`, or undefined if none is set. */
  getProcedureThreshold(procedure: string): number | undefined {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (this.multisig as any).procedureThresholds?.get(procedure);
  }

  /**
   * The account's loaded on-chain auth structure: overall threshold, signer
   * commitments, and per-procedure thresholds. Used by the E2E harness to
   * assert the 3-key shape (e.g. that `update_guardian` is hardened to 2 and
   * the signer set holds the cold key and one or more hot keys, `[hot, cold]`
   * for a new account) - properties the balance-only checks miss.
   */
  getAuthInfo(): { threshold: number; signerCommitments: string[]; procedureThresholds: Record<string, number> } {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = this.multisig as any;
    const procedureThresholds: Record<string, number> = {};
    if (m.procedureThresholds instanceof Map) {
      for (const [proc, threshold] of m.procedureThresholds.entries()) {
        procedureThresholds[String(proc)] = threshold as number;
      }
    }
    return {
      threshold: typeof m.threshold === 'number' ? m.threshold : NaN,
      signerCommitments: Array.isArray(m.signerCommitments) ? m.signerCommitments.map(String) : [],
      procedureThresholds
    };
  }

  /** Create a proposal that sets `procedure`'s signature threshold to `threshold`. */
  async createUpdateProcedureThresholdProposal(procedure: string, threshold: number): Promise<Proposal> {
    return this.withChainSyncedHold('procedure-threshold proposal', () =>
      this.proposalStep(
        'proposal_create',
        () =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (this.multisig as any).createUpdateProcedureThresholdProposal(procedure, threshold),
        'update-procedure-threshold'
      )
    );
  }

  /**
   * Create a custom transaction proposal from a serialized transaction request.
   * This is used for 'execute' type transactions.
   *
   * `proposalType` is a free-form label that @openzeppelin/miden-multisig-client
   * validates as lowercase snake_case (`[a-z0-9_]`) and rejects if it collides
   * with a built-in type - so the default must be snake_case, not `'custom transaction'`.
   */
  private async refreshSummaryFeeScope(): Promise<string | undefined> {
    const chainFee = await refreshVerificationBaseFee();
    return chainFee === null && !isVerificationBaseFeeKnownAbsent() ? undefined : cacheScope();
  }

  async createCustomProposal(requestBytes: Uint8Array, proposalType: string = 'custom_transaction'): Promise<Proposal> {
    const summaryFeeScope = await this.refreshSummaryFeeScope();
    return await this.withChainSyncedHold('custom proposal', (hold, client) =>
      this.proposeCheckedCustomRequest(hold, client, requestBytes, proposalType, 'custom proposal', summaryFeeScope)
    );
  }

  /** The account's next nonce, read from the store in `hold`: the Guardian accepts a proposal only at that nonce. */
  private async nextProposalNonce(hold: WasmLockHold, client: MidenClient, label: string): Promise<number> {
    const storeAccount = await client.accounts.get(this.accountId);
    assertWasmHoldCurrent(hold, `${label}: after reading the proposal nonce account`);
    const nonceAccount = storeAccount ?? this.multisig.account;
    assertWasmHoldCurrent(hold, `${label}: before reading the proposal nonce`);
    const nonceValue = BigInt(nonceAccount.nonce().asInt()) + 1n;
    if (nonceValue > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Guardian proposal nonce is too large to represent safely');
    }
    return Number(nonceValue);
  }

  /**
   * Create a custom proposal from `requestBytes` and make sure that its id is the summary commitment of these bytes.
   * Every custom proposal the wallet creates goes through here, in the chain-synced hold of its caller.
   *
   * The wallet executes the bytes once and sends that summary to `createProposal`. The bytes carry the salt and the
   * bound block, so the summary's commitment is the proposal id. A returned id that is not this commitment fails with
   * `ProposalIdMismatchError`, and the caller does not sign it.
   *
   * The nonce is read here, after that summary, and passed in: `createProposal` pushes the delta before it verifies
   * the metadata, and a throw from that verification does not return `proposal.nonce`. A post-push failure abandons
   * the nonce this call prepared. An id mismatch is abandoned once, inside `requireProposalIdIsCommitment`.
   */
  private async proposeCheckedCustomRequest(
    hold: WasmLockHold,
    client: MidenClient,
    requestBytes: Uint8Array,
    proposalType: string,
    label: string,
    summaryFeeScope?: string,
    shortfallTarget?: RebasedShortfallTarget,
    diagnosticApi?: ProposalCreateApi
  ): Promise<Proposal> {
    const api = diagnosticApi ?? proposalCreateApiOfType(proposalType);
    try {
      return await this.proposalStep(
        'proposal_create',
        async () => {
          const rawProposalType = proposalType.trim().toLowerCase();
          if (rawProposalType.length === 0) {
            throw new Error('proposalType must not be empty');
          }
          if (!/^[a-z0-9_]+$/.test(rawProposalType)) {
            throw new Error(
              `proposalType '${rawProposalType}' must be lowercase snake_case ([a-z0-9_]): ` +
                'no spaces, hyphens, or other characters'
            );
          }
          if (BUILTIN_PROPOSAL_TYPES.has(rawProposalType)) {
            throw new Error(`'${rawProposalType}' is a built-in proposal type; use the typed proposal API instead`);
          }

          const { commitmentHex, summaryBase64, boundBlockNum } = await this.summaryCommitmentOf(
            hold,
            client,
            requestBytes,
            label,
            summaryFeeScope
          );
          const nonce = await this.nextProposalNonce(hold, client, label);
          assertWasmHoldCurrent(hold, `${label}: before creating the proposal`);
          const metadata: ProposalMetadata = {
            boundBlockNum,
            proposalType: 'custom',
            description: '',
            rawProposalType,
            requiredSignatures: this.multisig.getEffectiveThreshold('custom')
          };

          return this.createCheckedProposal(hold, nonce, summaryBase64, metadata, commitmentHex);
        },
        undefined,
        error => observeProposalCreateRejection(error, api)
      );
    } catch (error) {
      await this.recordProposalVaultShortfall(error, hold, client, {
        outgoing: shortfallTarget,
        consumeNoteCount: 'not_applicable'
      });
      throw error;
    }
  }

  /**
   * `createProposal` at `nonce` in `hold`, which it needs because it reads the client store first, and the id check
   * before any signature. A post-push failure abandons `nonce` under `commitmentHex`, the id the proposal should have:
   * the throw returns none. An id mismatch is abandoned once, inside `requireProposalIdIsCommitment`.
   */
  /**
   * Temporarily set `this.multisig.executionMode` inside the caller's WASM lock
   * hold without loading a second `MultisigClient`, and avoid clobbering mode
   * changes (such as `finalizeGuardianSwitch`) or evicted holds in `finally`.
   */
  private async withProposalExecutionMode<T>(mode: ProposalExecutionMode, operation: () => Promise<T>): Promise<T> {
    const target = this.multisig as unknown as { executionMode?: ProposalExecutionMode };
    const previous = target.executionMode;
    if (previous === mode) {
      return operation();
    }
    const hold = getCurrentWasmLockHold();
    const expectedServiceMode = this.executionMode;
    target.executionMode = mode;
    try {
      return await operation();
    } finally {
      if (
        target.executionMode === mode &&
        this.executionMode === expectedServiceMode &&
        (hold === null || getCurrentWasmLockHold() === hold)
      ) {
        target.executionMode = previous;
      }
    }
  }

  private async createCheckedProposal(
    hold: WasmLockHold,
    nonce: number,
    summaryBase64: string,
    metadata: ProposalMetadata,
    commitmentHex: string
  ): Promise<Proposal> {
    try {
      const proposal = await this.withProposalExecutionMode('self_executed', () =>
        this.multisig.createProposal(nonce, summaryBase64, metadata)
      );
      await this.requireProposalIdIsCommitment(proposal, commitmentHex, hold);
      return proposal;
    } catch (error) {
      if (isPostPushProposalVerificationFailure(error)) {
        await this.abandonMismatchCandidate(nonce, commitmentHex, hold);
      }
      throw error;
    }
  }

  /**
   * `assertProposalIdIsCommitment`, and on a mismatch release the delta the Guardian holds for `proposal`, naming the id
   * the Guardian returned for it, before the `ProposalIdMismatchError` goes to the caller. Nothing was signed or
   * submitted, so the abandon is safe. It is best effort and bounded by OUTGOING_GUARDIAN_DEADLINE_MS: a failed abandon
   * is logged, and the mismatch error is thrown in all cases. The abandon makes no WASM call, so the caller yields the
   * shared client lock while awaiting it.
   */
  private async requireProposalIdIsCommitment(
    proposal: Proposal,
    expectedCommitmentHex: string,
    hold: WasmLockHold
  ): Promise<void> {
    try {
      assertProposalIdIsCommitment(proposal, expectedCommitmentHex);
    } catch (mismatch) {
      await this.abandonMismatchCandidate(proposal.nonce, proposal.id, hold);
      throw mismatch;
    }
  }

  private async abandonMismatchCandidate(nonce: number, proposalId: string, hold: WasmLockHold): Promise<void> {
    const abandon = () =>
      withTimeout(
        this.abandonCandidate(nonce, proposalId),
        OUTGOING_GUARDIAN_DEADLINE_MS,
        'abandoning a candidate after proposal verification failed'
      );
    try {
      await yieldWasmClientLock(abandon, hold);
    } catch (abandonError) {
      console.warn(
        `[Guardian] could not abandon the candidate at nonce ${nonce} after proposal verification failed:`,
        abandonError
      );
    }
  }

  /**
   * The summary commitment of `requestBytes`, executed once at the tip on `client` in `hold`, plus the base64 payload
   * and bound block read from that same summary. The commitment word is read with `readWasmHandle`. `summary` and
   * `request` are freed only while the hold is still this flow's and no trap was recorded: after an eviction they
   * belong to an abandoned flow.
   */
  private async summaryCommitmentOf(
    hold: WasmLockHold,
    client: MidenClient,
    requestBytes: Uint8Array,
    label: string,
    summaryFeeScope?: string
  ): Promise<{ commitmentHex: string; summaryBase64: string; boundBlockNum: number }> {
    const request = TransactionRequest.deserialize(requestBytes);
    let summary: Awaited<ReturnType<typeof executeForSummaryAtTip>> | undefined;
    let trapped = false;
    try {
      summary = await executeForSummaryAtTip(client, this.accountId, request);
      assertWasmHoldCurrent(hold, `${label}: after the summary execution`);
      assertIgnoredInputNotesConsumed(request, () => summary!, { ownsExecuted: false, summaryFeeScope });
      const commitmentHex = readWasmHandle(summary.toCommitment(), commitment =>
        normalizeProposalHexWord(commitment.toHex())
      );
      // Commitment, then the payload, then the bound block: the same two serializations `deriveProposalSummary` does,
      // after the commitment this id check compares. A layout error here is still before the push.
      const summaryBase64 = u8ToB64(summary.serialize());
      const boundBlockNum = summaryBoundBlockNum(summary);
      return { commitmentHex, summaryBase64, boundBlockNum };
    } catch (error) {
      trapped = isWasmTrap(error);
      throw error;
    } finally {
      if (!trapped && getCurrentWasmLockHold() === hold) {
        summary?.free();
        request.free();
      }
    }
  }

  /**
   * `createCustomProposal` for a request the wallet built itself, re-bound to the current sync
   * height first. Returns the bytes the proposal was made from; the caller persists them, since
   * custom execution has to rebuild from exactly those.
   *
   * A guarded request's auth args bind the sync height at BUILD, the proposal records that
   * block as `boundBlockNum`, and the request declares it, so every executor reproduces the
   * summary at its own tip. Rebuilding in the same lock hold as the proposal binds the block the
   * proposal is made at, not the one persisted bytes were built at before a sync (a 409 retry,
   * a restart, a slow round trip).
   *
   * Only for requests whose whole content is their own output notes (the wallet's sends,
   * swaps and collateral notes): nothing else survives the rebuild, and a dApp's request is
   * not ours to rebuild. The notes are carried over as they are, so a PSWAP keeps its order id.
   *
   * The request's own expiration delta does not survive either, and a tip execution would count
   * it from the tip anyway. `approvalExpirationDelta` is the bound the proposal keeps instead,
   * counted from the bound block this rebuild takes (#1081).
   *
   * A swap's rebuild also returns `order`, the order read off the rebuilt request whose bytes it returns, for the
   * caller to record in the write that stores them; it is absent when that read named none.
   */
  async createRebasedCustomProposal(
    requestBytes: Uint8Array,
    proposalType: string,
    approvalExpirationDelta?: number,
    /** A swap whose order note is private: its order is read off the private PSWAP note too. */
    {
      privateOrder = false,
      shortfallTarget,
      reviewedBurnNote
    }: {
      privateOrder?: boolean;
      shortfallTarget?: RebasedShortfallTarget;
      reviewedBurnNote?: string;
    } = {}
  ): Promise<{ proposal: Proposal; requestBytes: Uint8Array; order?: RequestOrder }> {
    return await this.withChainSyncedHold('rebased custom proposal', async (hold, client) => {
      const { notes, builder } = await this.proposalStep('rebase_build', async () => ({
        notes: TransactionRequest.deserialize(requestBytes).expectedOutputOwnNotes(),
        builder: await feeAwareRequestBuilder(client, this.accountId, randomFeeSalt(), approvalExpirationDelta)
      }));
      assertWasmHoldCurrent(hold, 'rebased custom proposal: after the fee-aware builder');
      const { rebased, order } = await this.proposalStep('rebase_build', async () => {
        const request = builder.withOwnOutputNotes(new NoteArray(notes)).build();
        if (reviewedBurnNote !== undefined && soleOwnOutputNoteId(request) !== reviewedBurnNote)
          throw new Error('Bridge burn note changed');
        // Read off the request whose bytes are returned, after the hold check above: the notes it was built from may
        // have moved into its NoteArray by value.
        return {
          rebased: request.serialize(),
          order:
            proposalType === 'swap'
              ? requestOrderOf(() => request.expectedOutputOwnNotes(), { includePrivate: privateOrder })
              : undefined
        };
      });
      assertWasmHoldCurrent(hold, 'rebased custom proposal: after the rebuild');
      // The check runs on `rebased`, the bytes this proposal is made from and the caller persists.
      const proposal = await this.proposeCheckedCustomRequest(
        hold,
        client,
        rebased,
        proposalType,
        'rebased custom proposal',
        undefined,
        shortfallTarget
      );
      return { proposal, requestBytes: rebased, ...(order === undefined ? {} : { order }) };
    });
  }

  /**
   * Propose the creator's cancel of a zero-fill PSWAP order, built in the proposal's own chain-synced hold so the
   * request binds the height the proposal is made at. `persistRequest` stores the bytes before the proposal exists,
   * so the row always holds the request a proposal of it was made from, and signing reads them from there.
   *
   * Never `createRebasedCustomProposal`: its rebuild keeps only own output notes, and this request's content is the
   * tip it consumes.
   *
   * `allowNodeNote` is the order's own eligibility: only a recovered order's reclaim names a note this client never
   * tracked, which the build then reads on the node (#1487).
   */
  async createPswapCancelProposal(
    noteId: string,
    persistRequest: (requestBytes: Uint8Array) => Promise<void>,
    { allowNodeNote = false, orderNoteBytes }: PswapCancelRequestOptions = {}
  ): Promise<Proposal> {
    return await this.withChainSyncedHold('PSWAP cancel proposal', async (hold, client) => {
      const requestBytes = await this.proposalStep('reclaim_build', () =>
        midenClientProxy.buildPswapCancelRequest(
          this.accountId,
          noteId,
          step => assertWasmHoldCurrent(hold, 'PSWAP cancel proposal: inside the cancel-request build', step),
          { allowNodeNote, ...(orderNoteBytes === undefined ? {} : { orderNoteBytes }) }
        )
      );
      assertWasmHoldCurrent(hold, 'PSWAP cancel proposal: after the cancel-request build');
      await this.proposalStep('reclaim_persist', () => persistRequest(requestBytes));
      assertWasmHoldCurrent(hold, 'PSWAP cancel proposal: after persisting the request');
      return this.proposeCheckedCustomRequest(
        hold,
        client,
        requestBytes,
        'custom_transaction',
        'PSWAP cancel proposal',
        undefined,
        undefined,
        'pswap_cancel'
      );
    });
  }

  /**
   * Propose the fill of a public PSWAP sale note (an Arcade GC purchase), built in the proposal's own chain-synced
   * hold like `createPswapCancelProposal`, so the request binds the height the proposal is made at. The note is
   * read on the node inside the build; `persistRequest` stores the bytes before the proposal exists, so the row
   * always holds the request a proposal of it was made from, and signing reads them from there. Never
   * `createRebasedCustomProposal`: its rebuild keeps only own output notes, and this request's content is the sale
   * note it consumes.
   */
  async createPswapConsumeProposal(
    inputs: PswapConsumeRequestInputs,
    persistRequest: (requestBytes: Uint8Array) => Promise<void>,
    shortfallTarget?: RebasedShortfallTarget
  ): Promise<Proposal> {
    return await this.withChainSyncedHold('PSWAP consume proposal', async (hold, client) => {
      const requestBytes = await this.proposalStep('purchase_build', () =>
        midenClientProxy.buildPswapConsumeRequest(this.accountId, inputs, step =>
          assertWasmHoldCurrent(hold, 'PSWAP consume proposal: inside the consume-request build', step)
        )
      );
      assertWasmHoldCurrent(hold, 'PSWAP consume proposal: after the consume-request build');
      await this.proposalStep('purchase_persist', () => persistRequest(requestBytes));
      assertWasmHoldCurrent(hold, 'PSWAP consume proposal: after persisting the request');
      return this.proposeCheckedCustomRequest(
        hold,
        client,
        requestBytes,
        'custom_transaction',
        'PSWAP consume proposal',
        undefined,
        shortfallTarget,
        'pswap_consume'
      );
    });
  }

  /**
   * Build and propose a Red Packet consume or reclaim request using `buildClaimPacketConsumeRequest`.
   * Keeps the built bytes strictly in memory (`onBuiltInMemory`) so claim secrets never hit Dexie.
   */
  async createClaimPacketConsumeProposal(
    slots: readonly IConsumeClaimPacketLink[],
    secretWordBytes32?: Uint8Array,
    onBuiltInMemory?: (requestBytes: Uint8Array) => void
  ): Promise<Proposal> {
    const isReclaim = slots.every(slot => slot.isReclaim === true);
    const label = isReclaim ? 'Red Packet reclaim proposal' : 'Red Packet consume proposal';
    const summaryFeeScope = isReclaim ? await this.refreshSummaryFeeScope() : undefined;
    return await this.withChainSyncedHold(label, async (hold, client) => {
      const requestBytes = await this.proposalStep(isReclaim ? 'reclaim_build' : 'custom_request_build', () =>
        midenClientProxy.buildClaimPacketConsumeRequest(this.accountId, slots, secretWordBytes32, step =>
          assertWasmHoldCurrent(hold, `${label}: ${step ?? 'building claim packet request'}`, step)
        )
      );
      assertWasmHoldCurrent(hold, `${label}: after the claim packet request build`);
      onBuiltInMemory?.(requestBytes);
      return this.proposeCheckedCustomRequest(
        hold,
        client,
        requestBytes,
        'custom_transaction',
        label,
        summaryFeeScope,
        undefined,
        isReclaim ? 'claim_packet_reclaim' : 'claim_packet_consume'
      );
    });
  }

  /**
   * Sign a proposal with this service's bound signer. Used by switch_guardian's
   * cold co-sign path where cold contributes a signature without driving the
   * follow-up createTransactionProposalRequest call (hot does that).
   * Sigs accumulate on the Guardian server keyed by proposal id.
   *
   * The WASM hold spans the guardian round trip, so a caller with its own deadline
   * passes `lockOptions` to bound the hold by it.
   *
   * `exportedProposal` is the JSON `exportProposalToJson` returned under the hold that created the
   * proposal. This service imports that string before it signs, and signs the id the import
   * returned, so the SDK finds the proposal in its cache. Without the export the SDK reads the
   * Guardian's full pending list, and one pending proposal that does not parse (a signature from a
   * hot key that a rotation replaced) fails the read and thus the signature (#2225). A call with
   * only an id signs that id and does not import. The adoption and the signature each check that
   * the proposal's metadata binds its summary.
   */
  async signProposal(
    id: string,
    lockOptions?: Parameters<typeof withWasmClientLock>[1],
    exportedProposal?: string,
    phase?: ProposalSyncPhase
  ): Promise<void> {
    const abandoned = (when: string) => {
      if (phase?.abandoned) throw new Error(`guardian proposal signing: abandoned by its caller ${when}`);
    };
    // Signing syncs and previews with the same shared client as account creation.
    await withWasmClientLock(async hold => {
      abandoned('while it waited for the hold');
      let signedId = id;
      if (exportedProposal !== undefined) {
        if (phase) phase.syncing = true;
        try {
          const imported = await this.multisig.importProposal(exportedProposal);
          signedId = imported.id;
        } catch (error) {
          if (error instanceof WebAssembly.RuntimeError) {
            retireWasmClientForCaughtTrap(hold, error);
            throw error;
          }
          if (isPipelineKillLink(error)) throw error;
          throw new ColdProposalAdoptionError(error);
        } finally {
          if (phase) phase.syncing = false;
        }
        assertWasmHoldCurrent(hold, 'guardian proposal signing: after adopting the known proposal');
        abandoned('after adopting the known proposal');
      }
      await withGuardianAuthFacts(this.authFacts, () => this.multisig.signProposal(signedId));
      assertWasmHoldCurrent(hold, 'guardian proposal signing');
    }, lockOptions);
  }

  /**
   * Tell the Guardian that a canonicalization candidate will not be submitted.
   *
   * This records an abandonment intent rather than immediately discarding the
   * candidate. The Guardian first checks that the transaction did not land, so
   * this is safe to call after ambiguous prover/RPC/submit failures. Never call it
   * after a resolved submit (#1233): a transaction still in the mempool passes that
   * check, and a finalized abandon releases the account onto stale state. The one
   * exception is a submit the node then discarded: that transaction is no longer in
   * the mempool and never lands, and the Guardian still refuses the abandon if it did.
   *
   * `proposalId` names the proposal that left the candidate, undefined for a record kept before records carried it.
   * With one the SDK sends the proposal-bound request. A Guardian before 0.19 refuses it with `authentication_failed`
   * (it verifies a body without `proposal_id`), so that refusal alone, from a Guardian whose status reports such a
   * version, retries once with the nonce-only request, signed by this service's request signer. A record without an
   * id sends the nonce-only request directly, so a service built without a request signer refuses it.
   */
  async abandonCandidate(nonce: number, proposalId: string | undefined): Promise<AbandonTicket> {
    if (proposalId !== undefined) {
      try {
        const { commitment } = await this.multisig.abandonCandidate(nonce, proposalId);
        return { commitment, legacy: false };
      } catch (error) {
        if (
          !isGuardianAuthenticationFailed(error) ||
          !(await guardianPredatesProposalAbandon(this.registrationGuardian))
        ) {
          throw error;
        }
      }
    }
    return this.abandonCandidateByNonce(nonce);
  }

  private async abandonCandidateByNonce(nonce: number): Promise<AbandonTicket> {
    if (this.requestSigner === undefined) {
      throw new Error(`No request signer to abandon the candidate at nonce ${nonce} on ${this.guardianEndpoint}`);
    }
    const { commitment } = await abandonCandidateByNonce(
      this.guardianEndpoint,
      this.requestSigner,
      this.accountId,
      nonce
    );
    return { commitment, legacy: true };
  }

  /**
   * Where an abandon asked for with `abandonCandidate` stands (#1081): `'waiting'` while the Guardian's quarantine
   * runs, `'abandoned'` once it released the account, `'landed'` if the transaction landed after all. `ticket` is what
   * that abandon returned. A 0.18 Guardian names no commitment, so the status of the delta it holds at the nonce
   * answers, mapped as the 0.18.1 client did (`legacyAbandonStatus`).
   */
  async abandonStatus(nonce: number, ticket: AbandonTicket): Promise<AbandonStatus> {
    if (ticket.commitment !== undefined) return this.multisig.abandonStatus(nonce, ticket.commitment);
    return legacyAbandonStatus(this.registrationGuardian, this.accountId, nonce);
  }

  /**
   * Hand the guardian this service still talks to the executed switch-guardian delta, as upstream
   * `executeProposal` does after its submit (#1233). Without it that operator keeps the pre-switch
   * state and never releases the account; with it, it canonicalizes the switch once the block lands,
   * releases the account, and keeps serving reads of the post-switch state. Only after the switch's
   * submit resolved, and before `finalizeGuardianSwitch` repoints this service.
   */
  async pushSwitchDelta(proposalId: string): Promise<void> {
    const guardian = this.client.guardianClient;
    const delta = await guardian.getDeltaProposal(this.accountId, proposalId);
    await guardian.pushDelta({ ...delta, deltaPayload: delta.deltaPayload.txSummary });
  }

  /**
   * `pushSwitchDelta` on the one outgoing-guardian budget, outside any lock, and never rejecting:
   * `'pushed'` when it landed in time, `'silent'` when the guardian sat on it for the whole budget (what
   * predicts a parked hold next), and `'refused'` for any other rejection, an unreachable answer
   * included, since that one came back inside the budget (#1233).
   */
  async pushSwitchDeltaBounded(proposalId: string): Promise<'pushed' | 'silent' | 'refused'> {
    try {
      await withTimeout(
        this.pushSwitchDelta(proposalId),
        OUTGOING_GUARDIAN_DEADLINE_MS,
        'pushing the executed switch delta to the outgoing guardian'
      );
      return 'pushed';
    } catch (error) {
      const outcome = error instanceof GuardianProbeTimeoutError ? 'silent' : 'refused';
      console.warn(`[Guardian] the outgoing guardian did not take the executed switch delta (${outcome}):`, error);
      return outcome;
    }
  }

  /**
   * Read this guardian's state for the account over HTTP only, never under the WASM lock (#1233): a
   * caller asks before an adopt, whose hold a silent guardian would park until the fetch boundary cuts
   * each request off a minute in.
   */
  async probeGuardianState(): Promise<void> {
    await this.client.guardianClient.getState(this.accountId);
  }

  /**
   * Where the delta at `nonce` stands on this service's Guardian, for the
   * settlement gate before a proposal (#312): `'candidate'` while the Guardian
   * still holds it as a candidate, `'settled'` once it canonicalized, discarded
   * or retained it or holds no such delta, and `'unknown'` for any other answer,
   * a failed read or no answer within PRIOR_CANDIDATE_CHECK_TIMEOUT_MS. HTTP
   * only, never under the WASM lock, and never rejects.
   */
  async priorCandidateState(nonce: number): Promise<PriorCandidateState> {
    try {
      const delta = await withTimeout(
        this.client.guardianClient.getDelta(this.accountId, nonce),
        PRIOR_CANDIDATE_CHECK_TIMEOUT_MS,
        `reading guardian candidate ${nonce}`
      );
      switch (delta.status.status) {
        case 'candidate':
          return 'candidate';
        case 'canonical':
        case 'discarded':
        case 'retained':
          return 'settled';
        default:
          return 'unknown';
      }
    } catch (error) {
      if (isGuardianDeltaNotFound(error)) return 'settled';
      console.warn(`[Guardian] could not read candidate ${nonce}; the proposal goes ahead`, error);
      return 'unknown';
    }
  }

  /**
   * True when another device of this account has a recent pending claim of one of `noteIds` on this service's
   * Guardian (multi-device). HTTP only, never under the WASM lock, and never rejects: a failed read, no answer
   * within PRIOR_CANDIDATE_CHECK_TIMEOUT_MS, or a service with no request signer answers false, and the claim
   * goes ahead as it did before this check.
   */
  async claimStartedElsewhere(noteIds: readonly string[]): Promise<boolean> {
    const ownCommitment = this.requestSigner?.commitment;
    if (ownCommitment === undefined) return false;
    try {
      const proposals = await withTimeout(
        this.client.guardianClient.getDeltaProposals(this.accountId),
        PRIOR_CANDIDATE_CHECK_TIMEOUT_MS,
        'reading the pending guardian proposals'
      );
      const noteKeys = claimNoteKeys(noteIds);
      const nowMs = Date.now();
      return proposals.some(proposal => isClaimStartedElsewhere(proposal, ownCommitment, noteKeys, nowMs));
    } catch (error) {
      console.warn('[Guardian] could not read the pending proposals; the claim goes ahead', error);
      return false;
    }
  }

  /**
   * The notes that the newest canonical deltas of this account consumed, from one page of the Guardian's history
   * (multi-device). A note in this set is in the account's vault: a device of the account claimed it. Undefined
   * when the Guardian gave no answer within PRIOR_CANDIDATE_CHECK_TIMEOUT_MS. HTTP only, never under the WASM
   * lock, and never rejects.
   */
  async notesClaimedByAccount(): Promise<ReadonlySet<string> | undefined> {
    try {
      const page = await withTimeout(
        this.client.guardianClient.getDeltaHistory(this.accountId, { limit: CLAIMED_NOTES_HISTORY_PAGE }),
        PRIOR_CANDIDATE_CHECK_TIMEOUT_MS,
        'reading the guardian delta history'
      );
      return notesClaimedIn(page.entries);
    } catch (error) {
      console.warn('[Guardian] could not read the delta history for the claimed notes', error);
      return undefined;
    }
  }

  /**
   * Whether `proposal` was built with a Guardian-executable request and Guardian
   * allows server-side execution for it (respecting `localExecutionReason`).
   */
  canExecuteViaGuardian(proposal: Pick<Proposal, 'id' | 'metadata' | 'txSummary'>): boolean {
    if (!this.guardianExecutableProposalIds.has(normalizeProposalHexWord(proposal.id))) {
      return false;
    }
    return shouldRequestGuardianExecution(this.executionMode, proposal);
  }

  async pendingExecutionTransactionId(proposalId: string): Promise<string | null> {
    return withWasmClientLock(
      () => {
        this.assertClientGeneration(`before reading pending execution tx id for ${proposalId}`);
        return this.multisig.pendingExecutionTransactionId(proposalId);
      },
      {
        label: 'guardian-execution-pending-tx'
      }
    );
  }

  async discardFailedExecution(execution: GuardianExecutionResult['execution']): Promise<boolean> {
    return withWasmClientLock(
      async () => {
        if (this.boundClientGeneration !== wasmClientGeneration()) return false;
        return this.multisig.discardFailedExecution(execution);
      },
      {
        label: 'guardian-execution-rollback'
      }
    );
  }

  async discardPendingExecution(proposalId: string): Promise<boolean> {
    return withWasmClientLock(
      async () => {
        if (this.boundClientGeneration !== wasmClientGeneration()) return false;
        return this.multisig.discardPendingExecution(proposalId);
      },
      {
        label: 'guardian-execution-discard'
      }
    );
  }

  /**
   * Execute a Guardian-executable proposal through Guardian delegated proving:
   * 1. Sign under a short WASM lock hold so metadata is verified and threshold is met.
   * 2. Call `requestGuardianExecution`, yielding the WASM lock during Guardian HTTP calls.
   * 3. Poll `waitForGuardianExecution` completely outside `withWasmClientLock`.
   * 4. Handle `failed` attempts and `GuardianExecutionInDoubtError` cleanly.
   * 5. On `committed`, call `midenClient.syncChain()` BEFORE `multisig.syncState()`.
   */
  async executeViaGuardian(
    proposal: Proposal,
    options: {
      waitOptions?: GuardianExecutionWaitOptions;
      lockOptions?: Parameters<typeof withWasmClientLock>[1];
      onRequestingExecution?: () => Promise<void> | void;
      onBeforeExecute?: (evidence: SubmitEvidenceFields | undefined) => Promise<void>;
      onExecuteNotSubmitted?: () => Promise<void>;
    } = {}
  ): Promise<GuardianExecutionResult> {
    const proposalId = proposal.id;

    await withProposalStep('sign_lock', () =>
      withWasmClientLock(async hold => {
        this.assertClientGeneration(`before signing proposal ${proposalId}`);
        await this.proposalStep('proposal_sign', () => this.multisig.signProposal(proposalId));
        assertWasmHoldCurrent(hold, 'guardian execution: after proposal signing');
      }, options.lockOptions)
    );

    await options.onRequestingExecution?.();

    let cachedSummaryEvidence: ReturnType<typeof extractSummarySubmitEvidence> | undefined;
    let initialCommitment: string | undefined;
    let initialNonce: string | undefined;
    let finalCommitment: string | undefined;
    let crossingRecorded = false;
    let crossingRetracted = false;
    let preExecuteFailed = false;
    const retractCrossingOnce = async () => {
      if (!crossingRecorded || crossingRetracted || !options.onExecuteNotSubmitted) return;
      crossingRetracted = true;
      await options.onExecuteNotSubmitted().catch(retractError => {
        console.warn(`[Guardian] Failed to retract submit crossing for ${proposalId}`, retractError);
      });
    };
    const buildSubmitEvidence = (txId: string | null | undefined) => {
      if (cachedSummaryEvidence === undefined) {
        try {
          cachedSummaryEvidence = extractSummarySubmitEvidence(proposal.txSummary, proposal.metadata?.boundBlockNum);
        } catch (evidenceError) {
          retireTrapForCurrentContext(evidenceError);
          console.warn(
            `[Guardian] Failed to extract summary submit evidence for proposal ${proposalId}`,
            evidenceError
          );
          cachedSummaryEvidence = {};
        }
      }
      const evidence = {
        ...cachedSummaryEvidence,
        ...(txId ? { transactionId: txId.toLowerCase() } : {}),
        ...(initialCommitment ? { initialCommitment } : {}),
        ...(txId && finalCommitment ? { finalCommitment } : {}),
        ...(initialNonce !== undefined ? { initialNonce } : {})
      };
      return Object.keys(evidence).length > 0 ? evidence : undefined;
    };

    let pendingTransactionId: string | null = null;
    let requestedAttempt: number | undefined;
    let inDoubtError: unknown;
    let executionRequested = false;
    let requestAborted = false;
    const readAccountSnapshot = () => {
      let commitmentWord: { toHex?: () => string; free?: () => void } | undefined;
      let nonceFelt: { asInt?: () => bigint; free?: () => void } | undefined;
      let skipFree = false;
      try {
        const account = (
          this.multisig as unknown as {
            account?: {
              to_commitment?: () => { toHex?: () => string; free?: () => void };
              nonce?: () => { asInt?: () => bigint; free?: () => void };
            };
          }
        ).account;
        commitmentWord = account?.to_commitment?.();
        nonceFelt = account?.nonce?.();
        const commitment = commitmentWord?.toHex?.().toLowerCase();
        const nonce = nonceFelt?.asInt?.();
        return { commitment, nonce };
      } catch (error) {
        skipFree = isWasmTrap(error);
        retireTrapForCurrentContext(error);
        rethrowTrapOrKill(error);
        return { commitment: undefined, nonce: undefined };
      } finally {
        if (!skipFree) {
          nonceFelt?.free?.();
          commitmentWord?.free?.();
        }
      }
    };
    const lockOptions: WasmClientLockOptions = {
      ...options.lockOptions,
      label: options.lockOptions?.label ?? 'guardian-delegated-execution'
    };
    const runRequest = async () => {
      const activeGuardian =
        (this.multisig as unknown as { guardian?: GuardianHttpClient }).guardian ?? this.client.guardianClient;
      await withWasmClientLock(async hold => {
        this.assertClientGeneration(`before requesting Guardian execution for ${proposalId}`);
        const before = readAccountSnapshot();
        if (before.nonce !== undefined && before.nonce < BigInt(proposal.nonce)) {
          if (before.commitment) initialCommitment = before.commitment;
          initialNonce = before.nonce.toString();
        }
        const captureAfterSnapshot = async () => {
          const after = readAccountSnapshot();
          if (after.commitment && after.nonce === BigInt(proposal.nonce)) {
            finalCommitment = after.commitment;
          }
          if (
            getCurrentWasmLockHold() === hold &&
            this.boundClientGeneration === wasmClientGeneration() &&
            typeof this.multisig.pendingExecutionTransactionId === 'function'
          ) {
            pendingTransactionId = await this.multisig.pendingExecutionTransactionId(proposalId).catch(error => {
              rethrowTrapOrKill(error);
              return null;
            });
          }
        };
        const requested = await withYieldedGuardianExecutionHttp(
          activeGuardian,
          hold,
          () => this.multisig.requestGuardianExecution(proposalId),
          {
            assertGeneration: () => this.assertClientGeneration(`during Guardian execution request for ${proposalId}`),
            onAbort: () => {
              requestAborted = true;
            },
            onPrepareExecute: captureAfterSnapshot,
            ...(options.onBeforeExecute
              ? {
                  onBeforeExecute: async () => {
                    try {
                      await options.onBeforeExecute!(buildSubmitEvidence(pendingTransactionId));
                      crossingRecorded = true;
                    } catch (beforeError) {
                      preExecuteFailed = true;
                      throw beforeError;
                    }
                  }
                }
              : {}),
            onExecuteStart: () => {
              executionRequested = true;
            }
          }
        );
        if (typeof requested?.attempt === 'number') {
          requestedAttempt = requested.attempt;
        }
        if (!pendingTransactionId && getCurrentWasmLockHold() === hold) {
          this.assertClientGeneration(`before reading pending execution tx id for ${proposalId}`);
          pendingTransactionId = await this.multisig.pendingExecutionTransactionId(proposalId).catch(error => {
            rethrowTrapOrKill(error);
            return null;
          });
        }
      }, lockOptions);
    };
    const priorRequest = this.executionRequestChain;
    let releaseRequest!: () => void;
    this.executionRequestChain = new Promise<void>(resolve => {
      releaseRequest = resolve;
    });
    await priorRequest;
    try {
      this.assertClientGeneration(`before requesting Guardian execution for ${proposalId}`);
      await runRequest();
    } catch (error) {
      if (isGuardianExecutionNotEnabled(error)) {
        let discarded = !isGuardianExecutionInDoubt(error);
        if (isGuardianExecutionInDoubt(error) && this.boundClientGeneration === wasmClientGeneration()) {
          discarded = await this.discardPendingExecution(proposalId).catch(discardError => {
            retireTrapForCurrentContext(discardError);
            console.warn(
              `[Guardian] Failed to discard pending execution after proving_unavailable for ${proposalId}`,
              discardError
            );
            return false;
          });
        }
        this.executionModeVersion += 1;
        this.executionMode = 'self_executed';
        (this.multisig as unknown as { executionMode?: ProposalExecutionMode }).executionMode = 'self_executed';
        cacheGuardianExecutionDisabled(this.guardianEndpoint);
        if (isGuardianExecutionInDoubt(error)) {
          if (discarded) {
            await retractCrossingOnce();
            throw error.cause;
          }
          attachGuardianSubmitEvidence(error, buildSubmitEvidence(error.pendingTransactionId));
        } else {
          await retractCrossingOnce();
        }
        throw error;
      }
      if (!executionRequested && preExecuteFailed) {
        const cause = isGuardianExecutionInDoubt(error) ? error.cause : error;
        await retractCrossingOnce();
        if (!isWasmTrap(cause) && !isKilledPipeline(cause) && this.boundClientGeneration === wasmClientGeneration()) {
          await this.discardPendingExecution(proposalId).catch(discardError => {
            retireTrapForCurrentContext(discardError);
            console.warn(
              `[Guardian] Failed to discard pending execution after pre-execute failure for ${proposalId}`,
              discardError
            );
            return false;
          });
        }
        throw cause;
      }
      if (isGuardianExecutionInDoubt(error)) {
        pendingTransactionId = error.pendingTransactionId || pendingTransactionId;
        inDoubtError = error;
        attachGuardianSubmitEvidence(inDoubtError, buildSubmitEvidence(pendingTransactionId));
      } else if (executionRequested && !isConclusiveGuardianExecutionRefusal(error)) {
        inDoubtError = new GuardianExecutionInDoubtError({
          proposalId,
          pendingTransactionId: pendingTransactionId ?? '',
          cause: error
        });
        attachGuardianSubmitEvidence(inDoubtError, buildSubmitEvidence(pendingTransactionId));
      } else {
        await retractCrossingOnce();
        if (
          !executionRequested &&
          (requestAborted || preExecuteFailed) &&
          !isWasmTrap(error) &&
          !isKilledPipeline(error) &&
          this.boundClientGeneration === wasmClientGeneration()
        ) {
          await this.discardPendingExecution(proposalId).catch(discardError => {
            retireTrapForCurrentContext(discardError);
            console.warn(
              `[Guardian] Failed to discard pending execution after pre-request abort for ${proposalId}`,
              discardError
            );
            return false;
          });
        }
        throw error;
      }
      if (requestAborted || isKilledPipeline(error)) {
        // After a hold eviction, withYieldedGuardianExecutionHttp leaves a never-settling
        // promise in multisig.executionRequests and this.multisig is bound to the evicted
        // client, so never poll, roll back, or sync on it.
        throw inDoubtError;
      }
      console.warn(
        `[Guardian] Execution request for ${proposalId} is in doubt (pendingTxId=${pendingTransactionId}); polling status`,
        error
      );
    } finally {
      releaseRequest();
    }

    let execution: GuardianExecutionResult['execution'];
    const waitOptions: GuardianExecutionWaitOptions = {
      ...options.waitOptions,
      deadlineMs: options.waitOptions?.deadlineMs ?? getDefaultGuardianExecutionWaitMs()
    };
    try {
      execution = await withNoOpFailedExecutionRollback(this.multisig, () =>
        this.multisig.waitForGuardianExecution(proposalId, waitOptions)
      );
    } catch (waitError) {
      if (inDoubtError !== undefined) {
        const busyCause = isGuardianExecutionInDoubt(inDoubtError) ? inDoubtError.cause : undefined;
        const blockingProposalId = extractBlockingProposalId(busyCause);
        const sameBlockingProposal =
          blockingProposalId !== undefined &&
          normalizeProposalHexWord(blockingProposalId) === normalizeProposalHexWord(proposalId);
        if (
          proposal.metadata.proposalType === 'consume_notes' &&
          isGuardianExecutionBusyInDoubt(inDoubtError) &&
          isGuardianExecutionNotFound(waitError) &&
          !sameBlockingProposal &&
          this.boundClientGeneration === wasmClientGeneration()
        ) {
          const discarded = await this.discardPendingExecution(proposalId).catch(discardError => {
            retireTrapForCurrentContext(discardError);
            console.warn(`[Guardian] Failed to discard busy pending execution for ${proposalId}`, discardError);
            return false;
          });
          if (discarded && isGuardianExecutionInDoubt(inDoubtError)) {
            await retractCrossingOnce();
            throw inDoubtError.cause;
          }
        }
        attachGuardianSubmitEvidence(inDoubtError, buildSubmitEvidence(pendingTransactionId));
        throw inDoubtError;
      }
      if (executionRequested) {
        if (isGuardianExecutionInDoubt(waitError)) {
          attachGuardianSubmitEvidence(waitError, buildSubmitEvidence(waitError.pendingTransactionId));
          throw waitError;
        }
        const wrapped = new GuardianExecutionInDoubtError({
          proposalId,
          pendingTransactionId: pendingTransactionId ?? '',
          cause: waitError
        });
        attachGuardianSubmitEvidence(wrapped, buildSubmitEvidence(pendingTransactionId));
        throw wrapped;
      }
      throw waitError;
    }

    if (execution.state === 'failed') {
      let rolledBack = false;
      if (this.boundClientGeneration === wasmClientGeneration()) {
        let stillPending: string | null | undefined;
        try {
          stillPending = await this.pendingExecutionTransactionId(proposalId);
        } catch (readError) {
          retireTrapForCurrentContext(readError);
          console.warn(`[Guardian] Failed to read pending execution transaction id for ${proposalId}`, readError);
          stillPending = undefined;
        }
        if (stillPending === null) {
          rolledBack =
            inDoubtError === undefined &&
            execution.attempt != null &&
            (requestedAttempt === undefined || execution.attempt >= requestedAttempt);
        } else {
          if (stillPending !== undefined) {
            pendingTransactionId = stillPending;
          }
          rolledBack = await this.discardFailedExecution(execution).catch(discardError => {
            retireTrapForCurrentContext(discardError);
            console.warn(`[Guardian] Failed to roll back failed execution for ${proposalId}`, discardError);
            return false;
          });
        }
      }
      const failed = new GuardianExecutionFailedError({
        proposalId,
        execution,
        pendingTransactionId,
        rolledBack
      });
      if (rolledBack) {
        await retractCrossingOnce();
      } else {
        attachGuardianSubmitEvidence(failed, buildSubmitEvidence(pendingTransactionId));
      }
      throw failed;
    }

    const executionCommitted = execution.state === 'committed';
    // Per Guardian v0.22.0 SDK upgrade notes: syncChain() must run BEFORE
    // multisig.syncState() so the locally recorded pending transaction commits.
    try {
      await withWasmClientLock(async hold => {
        const { client } = await getMidenClient();
        assertWasmHoldCurrent(hold, 'guardian execution: before post-commit chain sync');
        await syncAndRecordFeeFaucet(
          client,
          () => client.syncChain(),
          () => assertWasmHoldCurrent(hold, 'guardian execution: post-commit chain sync')
        );
        assertWasmHoldCurrent(hold, 'guardian execution: before post-commit guardian sync');
        if (this.boundClientGeneration === wasmClientGeneration()) {
          await this.multisig.syncState();
        }
      }, lockOptions);
    } catch (syncError) {
      if (!executionCommitted) {
        throw syncError;
      }
      console.warn(
        `[Guardian] Post-commit sync failed for proposal ${proposalId}; returning committed result for next sync lap`,
        syncError
      );
    }

    this.guardianExecutableProposalIds.delete(normalizeProposalHexWord(proposalId));
    await refreshVerificationBaseFee().catch(() => null);
    let summaryInfo: ReturnType<typeof extractSummaryOutputInfo> = { outputNoteIds: [] };
    try {
      summaryInfo = extractSummaryOutputInfo(proposal.txSummary);
    } catch (summaryError) {
      if (!executionCommitted) throw summaryError;
      console.warn(
        `[Guardian] Failed to inspect committed proposal summary for ${proposalId}; returning committed result`,
        summaryError
      );
    }
    const { outputNoteIds, feeAmount, feeFaucetId } = summaryInfo;
    console.log(
      `[Guardian] Executed proposal ${proposalId} via Guardian delegated proving (attempt=${execution.attempt ?? 'unknown'}, state=${execution.state})`
    );
    return {
      execution,
      pendingTransactionId,
      outputNoteIds,
      ...(feeAmount !== undefined && feeFaucetId !== undefined ? { feeAmount, feeFaucetId } : {})
    };
  }

  /**
   * Export a P2ID proposal's output note as serialized `NoteFile` bytes.
   * Retries briefly when RPC note indexing lags just behind Guardian reporting
   * `committed`, so callers receive an authenticated `NoteFile` carrying an
   * inclusion proof whenever available.
   */
  async exportP2idNoteToBytes(proposal: Proposal, options?: { maxAttempts?: number }): Promise<Uint8Array> {
    const retryDelaysMs = [500, 1000, 1500, 2000, 3000];
    const maxAttempts = Math.max(
      1,
      Math.min(retryDelaysMs.length + 1, options?.maxAttempts ?? retryDelaysMs.length + 1)
    );
    const deadlineMs = Date.now() + EXPORT_P2ID_TOTAL_BUDGET_MS;
    const hasLocalRebuild =
      typeof (this.multisig as unknown as { rebuildP2idNote?: unknown }).rebuildP2idNote === 'function' &&
      Boolean(proposal.txSummary);
    if (hasLocalRebuild) {
      const fallback = this.exportP2idNoteFallback(proposal);
      if (fallback) {
        let note: Note | undefined;
        let noteIdHandle: ReturnType<Note['id']> | undefined;
        let rpc: RpcClient | undefined;
        let skipFree = false;
        let pendingLookups = 0;
        let closing = false;
        let rpcFreed = false;
        const releaseRpcIfIdle = () => {
          if (rpcFreed || skipFree || !closing || pendingLookups > 0 || !rpc) return;
          rpcFreed = true;
          try {
            rpc.free?.();
          } catch (freeError) {
            console.warn('[Guardian] Could not free export RPC client', freeError);
          }
        };
        const trackRpcLookup = (rawLookup: Promise<unknown>) => {
          pendingLookups += 1;
          void rawLookup.then(
            () => {
              pendingLookups -= 1;
              releaseRpcIfIdle();
            },
            lookupError => {
              pendingLookups -= 1;
              if (isWasmTrap(lookupError) || isKilledPipeline(lookupError)) {
                skipFree = true;
                return;
              }
              releaseRpcIfIdle();
            }
          );
        };
        try {
          note = Note.deserialize(b64ToU8(fallback.noteB64));
          noteIdHandle = note.id();
          const expectedId = noteIdHandle.toString();
          noteIdHandle.free?.();
          noteIdHandle = undefined;
          rpc = new RpcClient(new Endpoint(getEffectiveRpcUrl()));
          let lastError: unknown;
          let hasError = false;
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const remainingMs = deadlineMs - Date.now();
            if (attempt > 0 && remainingMs <= 0) break;
            const timeoutMs = Math.max(1, Math.min(EXPORT_P2ID_ATTEMPT_TIMEOUT_MS, remainingMs));
            let inclusionProof: ReturnType<NoteFile['inclusionProof']>;
            let inputNote: InputNote | undefined;
            let noteFile: NoteFile | undefined;
            let attemptSkipFree = false;
            try {
              // getNotesById moves each NoteId into Rust, so allocate a fresh handle per attempt.
              const attemptNoteId = note.id();
              const rawLookup = rpc.getNotesById([attemptNoteId]);
              trackRpcLookup(rawLookup);
              const fetched = await withRpcTimeout(() => rawLookup, 'exportDelegatedP2idNote', {
                timeoutMs,
                retries: 0
              });
              const entry = fetched.find(item => String(item.noteId) === expectedId);
              inclusionProof = entry?.inclusionProof;
              if (inclusionProof) {
                inputNote = InputNote.authenticated(note, inclusionProof);
                noteFile = NoteFile.fromInputNote(inputNote);
                return noteFile.serialize();
              }
            } catch (error) {
              if (isWasmTrap(error) || isKilledPipeline(error)) {
                attemptSkipFree = true;
                skipFree = true;
                retireTrapForCurrentContext(error);
                throw error;
              }
              lastError = error;
              hasError = true;
              if (error instanceof RpcTimeoutError) {
                break;
              }
            } finally {
              if (!attemptSkipFree) {
                noteFile?.free?.();
                inputNote?.free?.();
                inclusionProof?.free?.();
              }
            }
            if (attempt < maxAttempts - 1) {
              const waitMs = Math.min(retryDelaysMs[attempt]!, Math.max(0, deadlineMs - Date.now()));
              if (waitMs <= 0) break;
              await delay(waitMs);
            }
          }
          if (hasError) throw lastError;
          return new Uint8Array();
        } finally {
          closing = true;
          releaseRpcIfIdle();
          if (!skipFree) {
            noteIdHandle?.free?.();
            note?.free?.();
          }
        }
      }
    }
    let lastBytes: Uint8Array | undefined;
    let lastError: unknown;
    let hasError = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const remainingMs = deadlineMs - Date.now();
      if (attempt > 0 && remainingMs <= 0) break;
      const timeoutMs = Math.max(1, Math.min(EXPORT_P2ID_ATTEMPT_TIMEOUT_MS, remainingMs));
      let bytes: Uint8Array | undefined;
      try {
        bytes = await withRpcTimeout(() => this.multisig.exportP2idNoteToBytes(proposal), 'exportDelegatedP2idNote', {
          timeoutMs,
          retries: 0
        });
      } catch (error) {
        if (isWasmTrap(error) || isKilledPipeline(error)) {
          retireTrapForCurrentContext(error);
          throw error;
        }
        lastError = error;
        hasError = true;
        if (error instanceof RpcTimeoutError) {
          break;
        }
      }
      if (bytes !== undefined) {
        lastBytes = bytes;
        if (inspectNoteFileBytes(bytes).authenticated) {
          return bytes;
        }
      }
      if (attempt < maxAttempts - 1) {
        const waitMs = Math.min(retryDelaysMs[attempt]!, Math.max(0, deadlineMs - Date.now()));
        if (waitMs <= 0) break;
        await delay(waitMs);
      }
    }
    if (lastBytes !== undefined) return lastBytes;
    if (hasError) throw lastError;
    return new Uint8Array();
  }

  exportP2idNoteFallback(proposal: Proposal): { noteId: string; noteB64: string } | undefined {
    const rebuild = (
      this.multisig as unknown as {
        rebuildP2idNote?: (
          p: Proposal,
          caller: string
        ) => { id: () => { toString: () => string }; serialize: () => Uint8Array; free?: () => void };
      }
    ).rebuildP2idNote;
    if (typeof rebuild !== 'function' || !proposal.txSummary) return undefined;
    let summary: TransactionSummary | undefined;
    let summaryCommitmentWord: { toHex: () => string; free?: () => void } | undefined;
    let note:
      | { id: () => { toString: () => string; free?: () => void }; serialize: () => Uint8Array; free?: () => void }
      | undefined;
    let noteIdHandle: { toString: () => string; free?: () => void } | undefined;
    let skipFree = false;
    try {
      summary = TransactionSummary.deserialize(b64ToU8(proposal.txSummary));
      summaryCommitmentWord = summary.toCommitment();
      const summaryCommitment = normalizeProposalHexWord(summaryCommitmentWord.toHex());
      if (summaryCommitment !== normalizeProposalHexWord(proposal.id)) {
        return undefined;
      }
      note = rebuild.call(this.multisig, proposal, 'exportP2idNoteFallbackB64');
      noteIdHandle = note.id();
      const noteId = noteIdHandle.toString();
      const { userNotes } = splitExecutedOutputNotes(summary, 'recorded');
      const matched = userNotes.some(outputNote => {
        const outputNoteId = outputNote.id() as { toString: () => string; free?: () => void };
        try {
          return outputNoteId.toString() === noteId;
        } finally {
          outputNoteId.free?.();
        }
      });
      if (!matched) {
        return undefined;
      }
      return { noteId, noteB64: u8ToB64(note.serialize()) };
    } catch (error) {
      skipFree = isWasmTrap(error);
      retireTrapForCurrentContext(error);
      rethrowTrapOrKill(error);
      return undefined;
    } finally {
      if (!skipFree) {
        noteIdHandle?.free?.();
        note?.free?.();
        summaryCommitmentWord?.free?.();
        summary?.free?.();
      }
    }
  }

  exportP2idNoteFallbackB64(proposal: Proposal): string | undefined {
    return this.exportP2idNoteFallback(proposal)?.noteB64;
  }

  async signAndCreateTransactionRequest(
    id: string,
    requestBytes?: Uint8Array,
    lockOptions?: Parameters<typeof withWasmClientLock>[1],
    beforeSign?: () => void
  ): Promise<TransactionRequest> {
    this.preSubmitAccountSnapshot = undefined;
    const lockStartedAt = runningNow();
    const observeTimeout = (startedAt: number) => (error: unknown) => {
      const signingTimeoutSource = classifySigningTimeoutSource(error);
      if (signingTimeoutSource === undefined) return;
      annotateSigningTimeout(error, {
        signingTimeoutSource,
        signingStepWaitBucket: signingStepWaitBucketOf(runningNow() - startedAt)
      });
    };
    return withProposalStep(
      'sign_lock',
      () =>
        withWasmClientLock(async hold => {
          let requestMultisig = this.multisig;
          const signStartedAt = runningNow();
          const proposal = await this.proposalStep(
            'proposal_sign',
            () => {
              if (!beforeSign) return requestMultisig.signProposal(id);
              const check = () => {
                assertWasmHoldCurrent(hold, 'before signing the reviewed Guardian proposal');
                beforeSign();
              };
              check();
              if (!this.requestSigner) throw new Error('Missing reviewed Guardian signer');
              requestMultisig = reviewedMultisig(requestMultisig, id, check);
              return this.requestSigner.withApprovalGuard(id, check, () => requestMultisig.signProposal(id));
            },
            undefined,
            observeTimeout(signStartedAt)
          );
          assertWasmHoldCurrent(hold, 'guardian request: after proposal signing');
          if (proposal.metadata.proposalType === 'custom') {
            if (!requestBytes) {
              throw new Error('Request Bytes are required for custom execution');
            }
            const adviceStartedAt = runningNow();
            const advice = await withProposalStep(
              'custom_advice',
              () => requestMultisig.prepareCustomExecution(id, requestBytes),
              undefined,
              observeTimeout(adviceStartedAt)
            );
            assertWasmHoldCurrent(hold, 'guardian request: after custom advice preparation');
            this.preSubmitAccountSnapshot = readLocalAccountSnapshot(this.multisig.account);
            return withProposalStep('custom_request_build', async () => {
              const request = TransactionRequest.deserialize(requestBytes);
              return request.extendAdviceMap(advice);
            });
          }
          const requestStartedAt = runningNow();
          const request = await withProposalStep(
            'proposal_request',
            () => requestMultisig.createTransactionProposalRequest(id),
            undefined,
            observeTimeout(requestStartedAt)
          );
          assertWasmHoldCurrent(hold, 'guardian request: after proposal request preparation');
          this.preSubmitAccountSnapshot = readLocalAccountSnapshot(this.multisig.account);
          if (proposal.metadata.proposalType === 'switch_guardian') this.switchProposalId = id;
          return request;
        }, lockOptions),
      undefined,
      observeTimeout(lockStartedAt)
    );
  }

  /**
   * Import the GUARDIAN's stored state into the local client - once, no retries,
   * and NO re-register fallback.
   *
   * `sync()` is the wrong tool when the caller is still deciding whether to push:
   * its last-resort stage re-registers local state at a lagging guardian. This is
   * the read half on its own, for a caller that needs the guardian's own view
   * before it can tell a stale allowlist from a device that has been rotated out.
   * `multisig.syncState()` only overwrites local when the guardian is genuinely
   * AHEAD, so this cannot pull a good local account backwards. `onHeld` receives
   * how long the hold lasted, from acquisition, even when the read throws.
   */
  async adoptGuardianStateOnce(
    onHeld?: (ms: number) => void,
    phase?: ProposalSyncPhase,
    abandonLabel = 'guardian-adopt'
  ): Promise<void> {
    const adopted = await withWasmClientLock(
      async hold => {
        if (phase?.abandoned) {
          throw new Error(`${abandonLabel}: abandoned by its caller before guardian adopt`);
        }
        const heldFrom = monotonicNowMs();
        const target = this.multisig as unknown as Record<string, unknown>;
        let activeEntry: ActiveAdoptSync | undefined;
        if (phase) {
          const existing = activeAdoptSyncs.get(target);
          if (existing && existing.phase !== phase) {
            setPhaseSyncing(existing.phase, false, undefined);
          }
          const saved = existing?.saved ?? {};
          activeEntry = { phase, hold, saved };
          activeAdoptSyncs.set(target, activeEntry);
          const installNodeHook = (methodName: AdoptNodeHookName) => {
            if (methodName in saved) return;
            const original = target[methodName];
            if (typeof original !== 'function') return;
            const hadOwn = Object.prototype.hasOwnProperty.call(target, methodName);
            const descriptor = hadOwn ? Object.getOwnPropertyDescriptor(target, methodName) : undefined;
            saved[methodName] = { hadOwn, descriptor, original: original as (...callArgs: unknown[]) => unknown };
            target[methodName] = async (...args: unknown[]) => {
              const activeAtCall = activeAdoptSyncs.get(target);
              if (!activeAtCall || getCurrentWasmLockHold() !== activeAtCall.hold) {
                return await (original as (...callArgs: unknown[]) => unknown).apply(target, args);
              }
              const wasSyncing = activeAtCall.phase.syncing;
              const previousOwner = activeAtCall.phase.chainSyncTimeoutOwner;
              const owner: ChainSyncTimeoutOwner =
                methodName === 'getOnChainCommitment' ? 'adopt_commitment_read' : 'adopt_sync_chain';
              setPhaseSyncing(activeAtCall.phase, true, owner);
              try {
                return await (original as (...callArgs: unknown[]) => unknown).apply(target, args);
              } catch (error) {
                if (isWasmTrap(error) || isPipelineKillLink(error)) throw error;
                const failed = new ProposalChainSyncError(error);
                annotateCrash(failed, { proposalStep: 'chain_sync' });
                if (isChainSyncTimeoutError(error)) {
                  annotateChainSyncTimeout(failed, { chainSyncTimeoutOwner: owner });
                }
                throw failed;
              } finally {
                if (activeAdoptSyncs.get(target) === activeAtCall) {
                  setPhaseSyncing(activeAtCall.phase, wasSyncing, previousOwner);
                }
              }
            };
          };
          installNodeHook('getOnChainCommitment');
          installNodeHook('syncChain');
        }
        try {
          // As in runSync: a Guardian-sourced sync that changed the local copy is an adoption.
          const before = localAccountCommitment(this.multisig);
          const result: SyncStateResult | undefined = await this.multisig.syncState();
          if (phase?.abandoned || result?.source !== 'guardian' || getCurrentWasmLockHold() !== hold) return false;
          const after = localAccountCommitment(this.multisig);
          return after !== null && after !== before;
        } finally {
          if (activeEntry && activeAdoptSyncs.get(target) === activeEntry) {
            activeAdoptSyncs.delete(target);
            for (const methodName of Object.keys(activeEntry.saved) as AdoptNodeHookName[]) {
              const hook = activeEntry.saved[methodName];
              if (!hook) continue;
              if (hook.hadOwn && hook.descriptor) {
                Object.defineProperty(target, methodName, hook.descriptor);
              } else {
                delete target[methodName];
              }
            }
          }
          onHeld?.(monotonicNowMs() - heldFrom);
        }
      },
      { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-adopt' }
    );
    // Outside the hold, as runSync does: another device made a transaction, so the backup reads the
    // history. Without it the next runSync sees no change and the read waits for another trigger.
    if (adopted && !phase?.abandoned) signalGuardianStateAdopted();
  }

  sync({
    reuseLocalAccount = false,
    postSubmit = false
  }: { reuseLocalAccount?: boolean; postSubmit?: boolean } = {}): Promise<void> {
    this.syncPostSubmit ||= postSubmit;
    // Coalesce overlapping ticks onto a single in-flight run so the retry
    // counter and `syncState` aren't driven concurrently. Not `async`: return
    // the cached promise itself so concurrent callers share one identity.
    if (this.syncInFlight) {
      return this.syncInFlight;
    }
    this.syncInFlight = this.runSync(reuseLocalAccount).finally(() => {
      this.syncInFlight = null;
      this.syncPostSubmit = false;
    });
    return this.syncInFlight;
  }

  private async runSync(reuseLocalAccount: boolean): Promise<void> {
    // Iterative retry (not recursion): the WASM mutex is non-reentrant, so a
    // recursive `await this.sync()` while holding it would deadlock. We lock
    // around each `syncState` attempt and release during the back-off wait so
    // other client operations can proceed between retries.
    this.syncRetryCount = 0;
    // Consecutive "guardian still canonicalizing" failures this run (Stage 1 below).
    let canonicalizeRetryCount = 0;
    // The last-resort re-register (Stage 2 below) runs at most once per run so a
    // genuinely stuck guardian doesn't loop re-registering every tick.
    let realignAttempted = false;
    for (;;) {
      try {
        // Bounded like every other pure-sync hold (#777): it is reached from the
        // idle loop, and the fetch boundary lets each guardian request in it run up
        // to GUARDIAN_REQUEST_TIMEOUT_MS, so one unresponsive guardian holds the
        // whole app's WASM access for that minute once per retry in this loop; the
        // ceiling bounds the hold as a whole.
        const adopted = await withWasmClientLock(
          async hold => {
            // The SDK does not say whether it overwrote the local account, so compare the
            // commitment of the local copy before and after the sync (architecture doc 10).
            const before = localAccountCommitment(this.multisig);
            const multisig = this.multisig;
            const result: SyncStateResult | undefined = reuseLocalAccount
              ? await multisig.syncState((client, cachedAccount, accountId, readFullAccount) =>
                  readGuardianSyncAccount(
                    client.accounts,
                    cachedAccount,
                    accountId,
                    () => multisig.account,
                    readFullAccount,
                    step => assertWasmHoldCurrent(hold, 'guardian periodic sync', step)
                  )
                )
              : await multisig.syncState();
            // Only a Guardian-sourced result can overwrite local. The sync parked: an evicted
            // hold reads nothing more, since its caller already saw the eviction.
            if (result?.source !== 'guardian' || getCurrentWasmLockHold() !== hold) return false;
            const after = localAccountCommitment(this.multisig);
            return after !== null && after !== before;
          },
          {
            watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
            label: 'guardian-sync',
            queueKind: () => (this.syncPostSubmit ? 'guardian-post-submit' : undefined)
          }
        );
        this.syncRetryCount = 0; // Reset retry count on successful sync
        // Outside the hold: a newer state from the Guardian means another device made a
        // transaction, so the backup reads the history. Never throws, never waits.
        if (adopted) signalGuardianStateAdopted();
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isNonceTooLow = message.includes('nonce') && message.includes('too low');
        if (isNonceTooLow) {
          if (this.syncRetryCount >= MAX_SYNC_RETRIES) {
            throw new Error('Max sync retries reached: local state is ahead of on-chain state');
          }
          this.syncRetryCount++;
          console.warn(
            'Nonce is too low, local state is ahead of on-chain state, retrying sync...',
            this.syncRetryCount
          );
          await delay(SYNC_RETRY_DELAY_MS);
          continue;
        }

        // Auth rejections (401 / authentication_failed / signer_not_authorized)
        // are NOT self-healed here: never push local state to a guardian that
        // just refused our signer - if our binding is the stale side, the
        // caller-level cache eviction (guardian-sync) rebuilds it; if the
        // guardian is the stale side, that's an operator/registration problem
        // to surface, not overwrite. Rethrow like any other error.

        // `multisig.syncState` refuses to overwrite local state ("Refusing to overwrite
        // local state ...") when the guardian's state has local's nonce with another
        // commitment, or is ahead of local (or local has none) but does not match the
        // chain: typically a guardian still canonicalizing the latest delta, whose stored
        // blob lags the on-chain account. A guardian merely behind local is kept quietly
        // and never reaches here. The lag is usually transient - the guardian catches up
        // within ~2-10 ticks - so handle it in two stages, all silently in the background
        // (this runs only under the AutoSync / post-tx bookkeeping paths, never a UI flow).
        // The refusal alone (#1233): a broader "commitment ... match" test also caught the
        // re-register guard's own mismatch and the SDK's import mismatch, neither a lag.
        const isGuardianCanonicalizing = isGuardianCanonicalizationError(error);
        if (isGuardianCanonicalizing) {
          // Stage 1: WAIT it out with a bounded back-off (its own, shorter ceiling
          // so a real divergence doesn't stall for the full nonce-retry window).
          if (canonicalizeRetryCount < MAX_GUARDIAN_CANONICALIZE_RETRIES) {
            canonicalizeRetryCount++;
            console.warn(
              'Guardian still canonicalizing (its state lags on-chain), retrying sync...',
              canonicalizeRetryCount
            );
            await delay(SYNC_RETRY_DELAY_MS);
            continue;
          }

          // Stage 2 (last resort): the guardian never caught up within the
          // canonicalization window, so treat it as a genuine guardian-blob divergence
          // and re-register our current on-chain state ONCE, then retry the sync. For a
          // same-guardian rotation this realigns the guardian; after a switch the cached
          // service is normally already replaced (via getOrCreateMultisigService's
          // endpoint drift-check) before we get here, so this rarely fires for switches.
          // Best-effort: if the re-register itself fails, fall through to the original
          // error and let the next background tick reconcile.
          // The push happens only when local IS the on-chain state (#1233); otherwise it is
          // refused and this falls through the same way.
          if (!realignAttempted) {
            realignAttempted = true;
            try {
              console.warn(
                'Guardian still lagging after canonicalization window; re-registering current state as a last resort'
              );
              await this.reRegisterCurrentStateOnGuardian(undefined, GUARDIAN_SYNC_REALIGN_LOCK_OPTIONS, true);
              continue;
            } catch (realignError) {
              // AN EVICTION IS NOT "non-fatal", AND IT IS NOT ABOUT THE GUARDIAN.
              // `reRegisterCurrentStateOnGuardian` takes a hold whose first act is a
              // `syncState()` round trip and re-checks ownership twice, so poison is
              // one of the shapes this catch actually receives. Swallowed here, what
              // reached the caller was `error` - the canonicalization failure - so
              // `syncGuardianAccounts`' poison arm read false, the pass did NOT break,
              // and it went on to take fresh holds for the remaining accounts while
              // the abandoned call was still inside WASM. Worse than the double
              // borrow: the fall-through then books `noteNonEvictionSyncFailure`,
              // which ZEROES this account's eviction count, so the lap that parked us
              // withdrew the fuse's evidence for the park. Stage 2 is reached after
              // ~30s of ordinary post-rotation operator lag, on a ~3s cadence.
              //
              // Identical to the defect the adopt arm carries a rethrow for; this is
              // the same rule one function over.
              if (isWasmClientPoisonedError(realignError)) throw realignError;
              console.warn('Last-resort guardian re-registration failed (non-fatal):', realignError);
            }
          }
          throw error;
        }

        throw error; // Rethrow other errors (caller logs per-account)
      }
    }
  }

  async getConsumableNotes() {
    return withWasmClientLock(() => this.multisig.getConsumableNotes());
  }

  /**
   * Compare the captured pre-submit local commitment against the Guardian canonical head and a single
   * bounded `getAccountDetails` RPC read on `state_conflict`. Always resolves to a closed enum value.
   */
  async observeAccountCommitmentRelation(): Promise<AccountCommitmentRelation> {
    const local = this.preSubmitAccountSnapshot;
    if (!local?.localCommitment) return 'unavailable';
    if (this.boundClientGeneration !== wasmClientGeneration()) return 'unavailable';
    const activeRpcUrl = getEffectiveRpcUrl();
    if (!activeRpcUrl || (local.rpcUrl !== undefined && local.rpcUrl !== activeRpcUrl)) return 'unavailable';
    try {
      const guardian = this.registrationGuardian ?? this.client?.guardianClient;
      const [chainCommitment, head] = await Promise.all([
        readAccountDetailsCommitment(this.accountId, local.rpcUrl),
        readGuardianCanonicalHead(guardian, this.accountId)
      ]);
      return classifyAccountCommitmentRelation({
        localCommitment: local.localCommitment,
        localNonce: local.localNonce,
        guardianCommitment: head?.commitment,
        guardianNonce: head?.nonce,
        chainCommitment
      });
    } catch {
      return 'unavailable';
    }
  }

  /**
   * Build a switch-guardian proposal pointing at `newGuardianEndpoint`.
   * Caller is responsible for signing/submitting the proposal AND for
   * calling `finalizeGuardianSwitch` + persisting the endpoint only
   * after the on-chain switch commits.
   */
  async createSwitchGuardianProposal(
    newGuardianEndpoint: string,
    syncPhase?: ProposalSyncPhase
  ): Promise<{ proposal: Proposal; exportedProposal: string; newEndpoint: string }> {
    try {
      // Not yet known to be a Guardian: on mobile its origin routes through native HTTP only while it is checked.
      const commitment = await withGuardianProbe(newGuardianEndpoint, async () => {
        const newGuardian = new GuardianHttpClient(newGuardianEndpoint);
        // Fetch the new guardian's ECDSA commitment to match the account's scheme.
        // Validated before use: the SDK interpolates this wire value into
        // transaction-script SOURCE, and `normalizeHexWord` checks neither charset
        // nor length. Same boundary the direct-switch path applies.
        // Every probed check carries its own deadline: a caller's deadline abandons it without cancelling it.
        // A rejection of this fetch is the NEW guardian's answer, not the outgoing one's. It is marked and
        // rethrown as the same object, so the switch pipeline does not start the direct switch for its 4xx.
        const pubkeyFetch = newGuardian.getPubkey('ecdsa').catch(error => {
          markNewGuardianAnswer(error);
          throw error;
        });
        const answer = await withTimeout(
          pubkeyFetch,
          NEW_GUARDIAN_PUBKEY_TIMEOUT_MS,
          `New guardian ${newGuardianEndpoint} pubkey fetch`
        );
        const ack = assertGuardianKeyCommitment(answer.commitment, newGuardianEndpoint);
        if (this.requestSigner?.scheme === 'falcon' && !isQualifiedFalconGuardian(newGuardianEndpoint, ack)) {
          throw new Error('The new Guardian has not been verified for Falcon Wallet keys');
        }
        return ack;
      });
      // Sync chain and adopt newer Guardian state after the new Guardian key check so new-Guardian errors
      // are never masked and outgoing Guardian sync failures still trigger the direct switch cleanly.
      await this.syncBeforeRotationBuild('switch-guardian-sync', syncPhase, 'switch-guardian proposal');
      // `createSwitchGuardianProposal` already creates and returns the proposal;
      // calling `createProposal` again would duplicate it (nonce collision).
      // The export is read on this same hold, before the callback returns: the SDK cache that
      // `exportProposalToJson` reads belongs to the multisig that just created the proposal.
      const { proposal, exportedProposal } = await this.withChainSyncedHold(
        'switch-guardian proposal',
        async hold => {
          const created = await this.proposalStep(
            'proposal_create',
            () => this.multisig.createSwitchGuardianProposal(newGuardianEndpoint, commitment),
            'switch-guardian'
          );
          assertWasmHoldCurrent(hold, 'switch-guardian proposal: after creating the proposal');
          const exported = this.multisig.exportProposalToJson(created.id);
          return { proposal: created, exportedProposal: exported };
        },
        syncPhase
      );
      return { proposal, exportedProposal, newEndpoint: newGuardianEndpoint };
    } catch (error) {
      console.error('Error creating switch-guardian proposal:', error);
      throw error;
    }
  }

  /**
   * Build a proposal that replaces this account's hot signer in-place. Constructs an
   * `update_signers` proposal whose target list is `[newHotCommit, coldCommit]` from the
   * commitment it is given. The cold commitment is the on-chain signer of this service's
   * request signer (the recovery key, `buildColdMultisigService`), found by membership in a
   * fresh read of the account after the sync: a revoke re-packs the set, so slot 1 can hold
   * another device's hot key, and a Replace that read it would remove the recovery key.
   *
   * Bypasses the SDK's createAddSignerProposal/createRemoveSignerProposal
   * convenience wrappers (those compute different target lists). At execution
   * time, multisig.ts's buildTransactionRequestFromMetadata treats all three
   * `update_signers` variants identically and uses metadata.targetSignerCommitments
   * directly - so labeling this as 'add_signer' is cosmetic.
   *
   * Sign + submit this proposal with a cold-bound MultisigService - replacing
   * the hot key cannot itself require the hot key (recovery-friendly). Default
   * threshold for update_signers is 1, so cold alone satisfies it.
   *
   * The caller mints the key and owns its persistence (see
   * `generateGuardianTransaction`), so a retried call proposes the same key.
   * Each call first runs `syncBeforeRotationBuild`, so a retry after a
   * pending-delta 409 builds on the settled state.
   */
  async createReplaceHotKeyProposal(
    _account: Account,
    newHotCommitmentHex: string,
    signatureSwitch?: GuardianSignatureSwitchTerms & { targetScheme: AuthScheme }
  ): Promise<Proposal> {
    const coldPublicKey = this.requestSigner?.publicKey;
    if (!coldPublicKey) {
      throw new Error(
        `Account ${this.accountId}: a Replace needs the cold-bound service, which holds the recovery key`
      );
    }
    await this.syncBeforeRotationBuild();
    const ensure0x = (h: string): string => (h.startsWith('0x') ? h : `0x${h}`);
    // After the sync on purpose: the adopt refreshes the loaded config from the adopted account.
    const targetThreshold = this.multisig.threshold;

    const proposal = await withWasmClientLock(
      async hold => {
        const webClient = (await getMidenClient()).client;
        // An eviction ABANDONS this callback rather than cancelling it, so every
        // WASM call after a parking await needs the ownership re-check - the build,
        // the account read, the request construction, and the summary execution can
        // each park on the network, and past an eviction the mutex (and the client)
        // belong to a successor. All of them are pre-sign/pre-submit: stopping costs
        // the user a retry and nothing else.
        assertWasmHoldCurrent(hold, 'replace-hot-key: after the client build');
        const freshAccount = await midenClientProxy.getAccount(this.accountId);
        assertWasmHoldCurrent(hold, 'replace-hot-key: after the account read');
        if (!freshAccount) {
          throw new Error(`Account ${this.accountId} is missing from local client`);
        }
        const coldCommitment = await findOwnSignerCommitment(freshAccount, coldPublicKey);
        assertWasmHoldCurrent(hold, 'replace-hot-key: after the recovery key read');
        if (!coldCommitment) {
          throw new Error(`Account ${this.accountId}: the recovery (cold) key is not an on-chain signer`);
        }
        const targetSignerCommitments = [ensure0x(newHotCommitmentHex), ensure0x(coldCommitment)];
        if (signatureSwitch) {
          const current = inspectSignaturePolicy(freshAccount);
          const { initialCommitment, guardianCommitment, oldSignerCommitments, newHotCommitment, newColdCommitment } =
            signatureSwitch;
          const sourceScheme = signatureSwitch.targetScheme === 'falcon' ? 'ecdsa' : 'falcon';
          if (
            !newHotCommitment ||
            !newColdCommitment ||
            this.requestSigner?.scheme !== sourceScheme ||
            !sameCommitment(newHotCommitment, newHotCommitmentHex) ||
            sameCommitment(newHotCommitment, newColdCommitment) ||
            !sameGuardianEndpoint(this.guardianEndpoint, signatureSwitch.guardianEndpoint) ||
            !isQualifiedFalconGuardian(this.guardianEndpoint, guardianCommitment) ||
            !sameCommitment(current.commitment, initialCommitment) ||
            !sameCommitment(current.guardianCommitment, guardianCommitment) ||
            current.threshold !== targetThreshold ||
            current.signers.length !== oldSignerCommitments.length ||
            current.signers.some(
              (signer, index) =>
                signer.scheme !== sourceScheme ||
                !sameCommitment(signer.commitment, oldSignerCommitments[index]!) ||
                sameCommitment(signer.commitment, newHotCommitment) ||
                sameCommitment(signer.commitment, newColdCommitment)
            )
          ) {
            throw new Error('The Guardian account no longer matches the reviewed signature change');
          }
          targetSignerCommitments[1] = ensure0x(newColdCommitment);
        }
        const targetScheme = signatureSwitch?.targetScheme;
        const targets = targetScheme
          ? targetSignerCommitments.map(commitment => ({ commitment, scheme: targetScheme }))
          : targetSignerCommitments;
        const { request, salt } = await buildUpdateSignersTransactionRequest(
          webClient,
          targetThreshold,
          targets,
          // This site drives the low-level builder directly (it needs the request AND
          // salt back to build the proposal by hand), so it names the account the
          // multisig auth args are committed for. That account id is what selects the
          // fee-aware builder: without it the request carries no fee conversion info
          // and `fee::pay_fee` aborts with ERR_FEE_CONVERSION_INFO_MISSING. The bound
          // block defaults to the sync height; the proposal records it as
          // `boundBlockNum` and a rebuild pins it.
          {
            accountId: this.accountId,
            signatureScheme: this.requestSigner?.scheme ?? 'ecdsa'
          }
        );
        assertWasmHoldCurrent(hold, 'replace-hot-key: after the update-signers request build');
        const boundBlockNum = requireRequestBoundBlockNum(request, this.accountId, 'update-signers');
        const summary = await executeForSummaryAtTip(webClient, this.accountId, request);
        // `summary` and `salt` are borrows of the client's RefCell, so touching them
        // past an eviction IS the double borrow.
        assertWasmHoldCurrent(hold, 'replace-hot-key: after the summary execution');
        const summaryCommitmentHex = readWasmHandle(summary.toCommitment(), commitment =>
          normalizeProposalHexWord(commitment.toHex())
        );
        const summaryBase64 = u8ToB64(summary.serialize());
        const saltHex = salt.toHex();
        const nonce = await this.nextProposalNonce(hold, webClient, 'replace-hot-key');
        assertWasmHoldCurrent(hold, 'replace-hot-key: before creating the proposal');
        const metadata: ProposalMetadata = {
          proposalType: 'add_signer',
          targetThreshold,
          targetSignerCommitments,
          ...(targetScheme && { targetSignerSchemes: [targetScheme, targetScheme] }),
          saltHex,
          boundBlockNum,
          requiredSignatures: this.multisig.getEffectiveThreshold('add_signer'),
          description: targetScheme
            ? `Switch Wallet keys to ${targetScheme === 'ecdsa' ? 'ECDSA' : 'Falcon'}`
            : 'Replace device (hot) signer'
        };

        return this.proposalStep(
          'proposal_create',
          () => this.createCheckedProposal(hold, nonce, summaryBase64, metadata, summaryCommitmentHex),
          signatureSwitch ? 'switch-signature-scheme' : 'replace-hot-key'
        );
      },
      { label: 'replace-hot-key-build' }
    );
    console.log('Created replace-hot-key proposal:', proposal.id);
    return proposal;
  }

  /**
   * Build a proposal that adds a hot signer and keeps every current signer. It is
   * an `update_signers` proposal whose target list is the current on-chain set
   * followed by `newHotCommit`, with the threshold unchanged. The other devices'
   * hot keys continue to work.
   *
   * The current set is read in the build hold from a fresh read of the account,
   * after `syncBeforeRotationBuild`. Do not read it from `account`: that copy was
   * read before the sync and the guardian adopt, so a signer that another device
   * added since then is not in it, and the update would remove that signer. Do not
   * use the SDK's `createAddSignerProposal` either: it reads a cached list and it
   * does not give the salt back.
   *
   * Refuses with `HotKeyAlreadySignerError` when the new commitment is already a
   * signer, and with `SignerSetFullError` when the set holds `MAX_SIGNERS`. Both
   * refusals occur before a sign or a submit.
   *
   * Sign and submit this proposal with a cold-bound MultisigService, as for
   * `createReplaceHotKeyProposal`. The first parameter is kept for call-site parity
   * with it and is not read, for the reason above.
   */
  async createAddHotKeyProposal(_account: Account, newHotCommitmentHex: string): Promise<Proposal> {
    await this.syncBeforeRotationBuild();
    const ensure0x = (h: string): string => (h.startsWith('0x') ? h : `0x${h}`);
    const newHotCommitment = ensure0x(newHotCommitmentHex);
    // After the sync on purpose: the adopt refreshes the loaded config from the adopted account.
    const targetThreshold = this.multisig.threshold;

    const proposal = await withWasmClientLock(
      async hold => {
        const webClient = (await getMidenClient()).client;
        // An eviction ABANDONS this callback rather than cancelling it, so every
        // WASM call after a parking await needs the ownership re-check. All the
        // transitions here are pre-sign and pre-submit: stopping costs the user a
        // retry and nothing else.
        assertWasmHoldCurrent(hold, 'add-hot-key: after the client build');
        const freshAccount = await midenClientProxy.getAccount(this.accountId);
        assertWasmHoldCurrent(hold, 'add-hot-key: after the account read');
        if (!freshAccount) {
          throw new Error(`Account ${this.accountId} is missing from local client`);
        }
        const currentSigners = getSignerCommitmentsFromAccount(freshAccount).map(ensure0x);
        if (currentSigners.length === 0) {
          throw new Error(`Account ${this.accountId}: its on-chain signer set cannot be read`);
        }
        if (hasSignerCommitment(freshAccount, newHotCommitment)) {
          throw new HotKeyAlreadySignerError(this.accountId);
        }
        if (currentSigners.length >= MAX_SIGNERS) {
          throw new SignerSetFullError(this.accountId, currentSigners.length);
        }
        const targets = [...currentSigners, newHotCommitment];
        const { request, salt } = await buildUpdateSignersTransactionRequest(webClient, targetThreshold, targets, {
          // The account id selects the fee-aware builder (see createReplaceHotKeyProposal).
          accountId: this.accountId,
          signatureScheme: this.requestSigner?.scheme ?? 'ecdsa'
        });
        assertWasmHoldCurrent(hold, 'add-hot-key: after the update-signers request build');
        const boundBlockNum = requireRequestBoundBlockNum(request, this.accountId, 'update-signers');
        const summary = await executeForSummaryAtTip(webClient, this.accountId, request);
        // `summary` and `salt` are borrows of the client's RefCell, so touching them
        // past an eviction IS the double borrow.
        assertWasmHoldCurrent(hold, 'add-hot-key: after the summary execution');
        const summaryCommitmentHex = readWasmHandle(summary.toCommitment(), commitment =>
          normalizeProposalHexWord(commitment.toHex())
        );
        const summaryBase64 = u8ToB64(summary.serialize());
        const saltHex = salt.toHex();
        const nonce = await this.nextProposalNonce(hold, webClient, 'add-hot-key');
        assertWasmHoldCurrent(hold, 'add-hot-key: before creating the proposal');
        const metadata: ProposalMetadata = {
          proposalType: 'add_signer',
          targetThreshold,
          targetSignerCommitments: targets,
          saltHex,
          boundBlockNum,
          requiredSignatures: this.multisig.getEffectiveThreshold('add_signer'),
          description: 'Add device (hot) signer'
        };

        // The id of the proposal must be the commitment of the summary this device derived and sent, before any
        // signature.
        return this.proposalStep(
          'proposal_create',
          () => this.createCheckedProposal(hold, nonce, summaryBase64, metadata, summaryCommitmentHex),
          'replace-hot-key'
        );
      },
      { label: 'add-hot-key-build' }
    );
    console.log('Created add-hot-key proposal:', proposal.id);
    return proposal;
  }

  /** Remove one device after a fresh state read. Keep this device and the recovery key. */
  async createRevokeDeviceProposal(target: string, hotPublicKey: string, coldPublicKey: string): Promise<Proposal> {
    await this.syncBeforeRotationBuild();
    const targetThreshold = this.multisig.threshold;
    return withWasmClientLock(
      async hold => {
        const webClient = (await getMidenClient()).client;
        assertWasmHoldCurrent(hold, 'revoke device', 'after client read');
        const account = await midenClientProxy.getAccount(this.accountId);
        assertWasmHoldCurrent(hold, 'revoke device', 'after account read');
        if (!account) throw new Error('Account is unavailable');
        const own = await findOwnSignerCommitment(account, hotPublicKey);
        assertWasmHoldCurrent(hold, 'revoke device', 'after device key read');
        const cold = await findOwnSignerCommitment(account, coldPublicKey);
        assertWasmHoldCurrent(hold, 'revoke device', 'after recovery key read');
        if (!own || !cold) throw new Error('Device or recovery key is not a signer');
        const targetSignerCommitments = deviceSignersAfterRevocation(
          getSignerCommitmentsFromAccount(account),
          target,
          own,
          cold,
          targetThreshold
        );
        const { request, salt } = await buildUpdateSignersTransactionRequest(
          webClient,
          targetThreshold,
          targetSignerCommitments,
          { accountId: this.accountId, signatureScheme: this.requestSigner?.scheme ?? 'ecdsa' }
        );
        assertWasmHoldCurrent(hold, 'revoke device', 'after request build');
        const boundBlockNum = requireRequestBoundBlockNum(request, this.accountId, 'update-signers');
        const summary = await executeForSummaryAtTip(webClient, this.accountId, request);
        assertWasmHoldCurrent(hold, 'revoke device', 'after summary execution');
        const summaryCommitmentHex = readWasmHandle(summary.toCommitment(), commitment =>
          normalizeProposalHexWord(commitment.toHex())
        );
        const summaryBase64 = u8ToB64(summary.serialize());
        const saltHex = salt.toHex();
        const nonce = await this.nextProposalNonce(hold, webClient, 'revoke-device');
        assertWasmHoldCurrent(hold, 'revoke device', 'before creating the proposal');
        const metadata: ProposalMetadata = {
          proposalType: 'remove_signer',
          targetThreshold,
          targetSignerCommitments,
          saltHex,
          boundBlockNum,
          requiredSignatures: this.multisig.getEffectiveThreshold('remove_signer'),
          description: 'Revoke device'
        };
        // The id of the proposal must be the commitment of the summary this device derived and sent, before any
        // signature.
        return this.proposalStep(
          'proposal_create',
          () => this.createCheckedProposal(hold, nonce, summaryBase64, metadata, summaryCommitmentHex),
          'replace-hot-key'
        );
      },
      { label: 'revoke-device-build' }
    );
  }

  /**
   * A proposal's summary executes at the store's sync height and loads the fee faucet as a foreign
   * account there; the node serves account state only 50 blocks back, so a height left stale by a
   * 409 retry loop or a paused WebView fails `before_foreign_load` (#1442). So every proposal takes
   * its hold here and syncs in it, right before `body` builds on the client it is handed.
   */
  private withChainSyncedHold<T>(
    label: string,
    body: (hold: WasmLockHold, client: MidenClient) => Promise<T>,
    phase?: ProposalSyncPhase
  ): Promise<T> {
    // Nobody awaits an abandoned attempt, and a delta it pushed would make a later coordinated switch 409 and cancel.
    const assertNotAbandoned = (when: string) => {
      if (phase?.abandoned) throw new Error(`${label}: abandoned by its caller ${when}`);
    };
    return withWasmClientLock(async hold => {
      assertNotAbandoned('while it waited for the hold');
      const { client } = await getMidenClient();
      assertWasmHoldCurrent(hold, `${label}: before the chain sync`);
      assertNotAbandoned('during the client build');
      const wasSyncing = phase?.syncing ?? false;
      const previousOwner = phase?.chainSyncTimeoutOwner;
      if (phase) setPhaseSyncing(phase, true, undefined);
      let syncPhase: FeeFaucetSyncPhase | undefined;
      try {
        await syncAndRecordFeeFaucet(
          client,
          () => client.syncChain(),
          () => assertWasmHoldCurrent(hold, `${label}: chain sync`),
          innerPhase => {
            syncPhase = innerPhase;
            if (phase) setPhaseSyncing(phase, true, chainSyncTimeoutOwnerOfPhase(innerPhase));
          }
        );
      } catch (error) {
        // A caught trap is retired in its own hold and rethrown raw: neither it nor a killed pipeline is the
        // node's answer. Only a plain sync failure is tagged, never body's errors.
        if (error instanceof WebAssembly.RuntimeError) {
          retireWasmClientForCaughtTrap(hold, error);
          throw error;
        }
        if (isPipelineKillLink(error)) throw error;
        const failed = new ProposalChainSyncError(error);
        annotateCrash(failed, { proposalStep: 'chain_sync' });
        const chainSyncTimeoutOwner = chainSyncTimeoutOwnerOfPhase(syncPhase);
        if (chainSyncTimeoutOwner !== undefined && isChainSyncTimeoutError(error)) {
          annotateChainSyncTimeout(failed, { chainSyncTimeoutOwner });
        }
        throw failed;
      } finally {
        if (phase) setPhaseSyncing(phase, wasSyncing, previousOwner);
      }
      assertNotAbandoned('during the chain sync');
      return body(hold, client);
    });
  }

  /**
   * Bring the local copy of this private account up to date before a rotation is
   * built on it: the chain for a current reference block, then the guardian for the
   * account state, which only the guardian holds. After a seed recovery the local
   * copy is whatever was adopted at recovery, and the old device's last transaction
   * may have settled since; a summary built on the older state is refused by the
   * node (#904).
   *
   * The adopt keeps local state quietly when the guardian is behind local. It throws
   * the SDK's "Refusing to overwrite local state" when the guardian's state has local's
   * nonce but another commitment, or does not match the chain. Those two are answers,
   * not failures, and must not escape: letting one out would fail a rotation that can
   * still build on local state.
   */
  private async syncBeforeRotationBuild(
    label = 'replace-hot-key-sync',
    phase?: ProposalSyncPhase,
    abandonLabel = label
  ): Promise<void> {
    if (phase?.abandoned) {
      throw new Error(`${abandonLabel}: abandoned by its caller before chain sync`);
    }
    if (phase) {
      await withWasmClientLock(
        async () => {
          if (phase.abandoned) {
            throw new Error(`${abandonLabel}: abandoned by its caller while waiting for chain sync`);
          }
          const wasSyncing = phase.syncing;
          const previousOwner = phase.chainSyncTimeoutOwner;
          setPhaseSyncing(phase, true, 'switch_guardian_sync_state');
          try {
            await midenClientProxy.syncState();
          } catch (error) {
            if (isWasmTrap(error) || isPipelineKillLink(error)) throw error;
            const failed = new ProposalChainSyncError(error);
            annotateCrash(failed, { proposalStep: 'chain_sync' });
            if (isChainSyncTimeoutError(error)) {
              annotateChainSyncTimeout(failed, { chainSyncTimeoutOwner: 'switch_guardian_sync_state' });
            }
            throw failed;
          } finally {
            setPhaseSyncing(phase, wasSyncing, previousOwner);
          }
        },
        { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label }
      );
    } else {
      await syncUnderBoundedLock(label);
    }
    if (phase?.abandoned) {
      throw new Error(`${abandonLabel}: abandoned by its caller during chain sync`);
    }
    await this.adoptGuardianStateOnce(undefined, phase, abandonLabel).catch((error: unknown) => {
      if (!isGuardianCanonicalizationError(error)) throw error;
      console.warn(
        `[Guardian] ${label}: guardian state refused (same nonce, other commitment; or not on chain); ` +
          'building on local state',
        error
      );
    });
    if (phase?.abandoned) {
      throw new Error(`${abandonLabel}: abandoned by its caller during guardian adopt`);
    }
  }

  /**
   * Post-submit finalization for a switch-guardian proposal. Mirrors the
   * block that upstream's `multisig.executeProposal` runs when it detects
   * a `switch_guardian` metadata type. Must be called AFTER the on-chain
   * switch lands - `client.load(...)` against the new guardian will fail
   * until the account is registered there.
   *
   * By the time this runs the on-chain guardian has already been switched, so
   * the old guardian no longer has authority over the account. Registration on
   * the new guardian is therefore retried with back-off: a transient blip must
   * not be the difference between a usable account and one stranded between
   * guardians.
   */
  async finalizeGuardianSwitch(newGuardianEndpoint: string): Promise<void> {
    // Beside the registration, never ahead of it: the old operator is often why the switch was made. Awaited before
    // returning all the same: a cold signer's authority ends with the pipeline that awaits this.
    const recorded = this.recordCommittedGuardianSwitch();
    try {
      console.log('Finalizing guardian switch to new endpoint:', newGuardianEndpoint);
      const signer = this.requestSigner;
      if (signer === undefined) {
        throw new Error(`No request signer to register account ${this.accountId} on ${newGuardianEndpoint}`);
      }
      const { registration, stateCommitment } = await withWasmClientLock(async hold => {
        await midenClientProxy.syncState();
        // The sync is the canonical parking await (a node that never answers),
        // and an eviction during it hands the mutex to a successor without
        // stopping this callback - the account read below would then be an
        // unmutexed call into a client somebody else is inside. Pre-registration,
        // so failing here just re-runs the (retried) finalize.
        assertWasmHoldCurrent(hold, 'finalize-switch: after the state sync');
        const account = await midenClientProxy.getAccount(this.accountId);
        if (!account) {
          throw new Error(`Updated account ${this.accountId} is missing from local client`);
        }
        // serialize() reads through the Account's borrow of the client's
        // RefCell, so the read await needs its own re-check.
        assertWasmHoldCurrent(hold, 'finalize-switch: after the account read');
        // The allowlist the new operator installs comes from the same post-switch account as the
        // state, never the cached config, and an incomplete read refuses before any POST.
        const signers = guardianCosigners(AccountInspector.fromAccount(account));
        return {
          registration: { accountIdHex: this.accountId, stateBase64: u8ToB64(account.serialize()), signers },
          // The commitment of those bytes, which the node has to hold before a 0.19 Guardian stores them.
          stateCommitment: account.to_commitment().toHex()
        };
      });

      // Past the hold, so no WASM lock is held while the node is read. A miss registers anyway: a 0.18 Guardian
      // accepts the state, and a 0.19 refusal leaves `registerFailed` for the self-heal.
      if (!(await waitForStateOnChain(this.accountId, stateCommitment))) {
        console.warn('[Guardian] the node did not show the switched state within its wait; registering anyway');
      }

      registerGuardianOrigin(newGuardianEndpoint);
      const nextGuardian = new GuardianHttpClient(newGuardianEndpoint);
      const pubkeyResponse = await withTimeout(
        nextGuardian.getPubkey('ecdsa'),
        POST_COMMIT_GUARDIAN_TIMEOUT_MS,
        `New guardian ${newGuardianEndpoint} pubkey fetch`
      );
      // The last `/pubkey` consumer that took the field on trust. The guardian
      // client returns it off an unchecked `response.json()` cast, so its type is
      // whatever the endpoint served, and this assigned it straight into the
      // multisig config. Throwing is safe here even though the rotation has
      // committed: the caller books `registerFailed` and the self-heal retries,
      // which is strictly better than a config holding a non-commitment.
      const commitment = assertGuardianKeyCommitment(pubkeyResponse?.commitment, newGuardianEndpoint);

      this.multisig.setGuardianClient(nextGuardian);
      // `/configure` authenticates, so the client it posts on carries this service's signer, whatever else
      // `setGuardianClient` does with it.
      nextGuardian.setSigner(signer);
      this.registrationGuardian = nextGuardian;
      this.multisig.guardianPublicKey = commitment;
      this.guardianEndpoint = newGuardianEndpoint;
      this.guardianExecutableProposalIds.clear();
      const executionEnabled = await fetchGuardianExecutionEnabled(nextGuardian, newGuardianEndpoint, {
        skipCache: true
      });
      this.executionModeVersion += 1;
      this.executionMode = executionEnabled ? 'guardian_executable' : 'self_executed';
      (this.multisig as { executionMode?: ProposalExecutionMode }).executionMode = this.executionMode;
      await this.registerOnGuardianWithRetry(this.registrationGuardian, registration);
    } catch (error) {
      console.error('Error finalizing guardian switch:', error);
      throw error;
    } finally {
      await recorded;
    }
  }

  // Everything is taken before the first await: finalize moves guardianEndpoint on, and the id is cleared so the
  // history is pushed at most once, whatever the push's outcome.
  private async recordCommittedGuardianSwitch(): Promise<void> {
    if (!this.switchProposalId || !this.requestSigner) return;
    const proposalId = this.switchProposalId;
    this.switchProposalId = undefined;
    try {
      const guardian = new GuardianHttpClient(this.guardianEndpoint);
      guardian.setSigner(this.requestSigner);
      // Switch requests do not push a delta before submission. Record the
      // committed switch on the old operator before changing endpoints.
      await withTimeout(
        (async () => {
          const delta = await guardian.getDeltaProposal(this.accountId, proposalId);
          await guardian.pushDelta({ ...delta, deltaPayload: delta.deltaPayload.txSummary });
        })(),
        POST_COMMIT_GUARDIAN_TIMEOUT_MS,
        'Recording the committed Guardian switch'
      );
    } catch (error) {
      // The switch has committed. A history failure must not stop registration.
      console.warn('[Guardian] Failed to retain committed switch history on the old operator:', error);
    }
  }

  // Never through `multisig.registerOnGuardian`, which reads the WASM client store first from multisig-client 0.19.
  // `stopAtStateNotOnChain`: a caller whose next lap asks again ends at the first `state_not_on_chain`, which stored
  // nothing.
  private async registerOnGuardianWithRetry(
    guardian: GuardianHttpClient,
    registration: GuardianRegistration,
    stopAtStateNotOnChain = false
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= GUARDIAN_RETRY_MAX_ATTEMPTS; attempt++) {
      try {
        await withTimeout(
          configureGuardianAccount(guardian, registration),
          POST_COMMIT_GUARDIAN_TIMEOUT_MS,
          'New guardian registration'
        );
        return;
      } catch (error) {
        // The operator already holds the account: the goal state, so it must not
        // be retried into a failure. Newly reachable now that an attempt can
        // TIME OUT - a `/configure` the server applied and answered too late
        // leaves the account registered, and the next attempt says so. Reporting
        // `registerFailed` for that arms a self-heal against a state that needs
        // no healing. (Not proof the held state is the state THIS rotation
        // intended; that comparison belongs elsewhere, as on the direct path.)
        if (isGuardianAccountAlreadyRegistered(error)) {
          console.warn('New guardian already holds this account; registration is a no-op.');
          return;
        }
        lastError = error;
        console.warn(`Guardian registration failed (attempt ${attempt}/${GUARDIAN_RETRY_MAX_ATTEMPTS})`, error);
        if (stopAtStateNotOnChain && isGuardianStateNotOnChain(error)) break;
        if (attempt < GUARDIAN_RETRY_MAX_ATTEMPTS) {
          // #619 - on a 429 this honours the guardian's own Retry-After instead
          // of the blind exponential backoff (which just earns another 429).
          await delay(guardianRegisterBackoffMs(error, attempt));
        }
      }
    }
    throw new Error('Failed to register account on the new guardian after switching', { cause: lastError });
  }

  /**
   * Push this account's CURRENT on-chain state to its (unchanged) guardian, so the
   * guardian's stored blob tracks structural rotations.
   *
   * Upstream `multisig.executeProposal` only re-registers the post-execution state
   * on the guardian for `switch_guardian` proposals; for `update_signers`
   * (replace-hot-key) and `update_procedure_threshold` it submits the tx on-chain
   * but never updates the guardian. Without this push, the guardian's `getState`
   * keeps serving the pre-rotation blob, so the next `multisig.syncState` sees
   * guardian-commitment != on-chain-commitment and throws on
   * `ensureSafeToOverwriteLocalState` every ~3s tick - permanently, until a full
   * reinstall re-registers the account. Mirrors `finalizeGuardianSwitch`'s
   * registration step but keeps the same guardian endpoint. Idempotent: if the
   * guardian already has this state, re-registering is a no-op.
   *
   * Called explicitly by those completion handlers, and as the Stage-2 last resort
   * in `runSync` once a lagging guardian fails to canonicalize within the retry
   * window (NOT on the first sign of lag - see `runSync`).
   *
   * Pushes only when the local account is the on-chain state; otherwise it refuses
   * with `GuardianReRegisterRefusedError` and writes nothing (#1233).
   *
   * `onBeforeRegister` fires immediately before the first `/configure` goes out, and
   * exists so a caller that keeps an attempt budget can tell the two halves of this
   * method apart. Everything above that point is a local WASM hold containing a
   * `syncState()` - a network round trip, and the likeliest await in the whole method
   * to park - so a caller that flipped its "attempted" flag before calling this
   * charged the operator for a request that was never issued. That is the same
   * which-side-of-the-POST distinction `attemptColdReRegisterSelfHeal` already makes
   * for its own eviction bookkeeping; it just could not see this far in. It receives
   * the signer set this push registers, derived from the account
   * `verifyStateCommitment` matched against the chain in the same hold: the chain's
   * signer set.
   *
   * `lockOptions` bounds and labels the hold below, and the CADENCE caller has to pass
   * it for the same reason `init` documents: the hold contains a `syncState()`, so on
   * the #777 path it parks on a node that never answers. Reached from `runSync`'s
   * stage-2 last resort, which the ~3 s guardian sync drives - left on the default
   * five-minute backstop that was a frozen wallet per lap, and unlabelled the eviction
   * record could not say which of the loop's holds it was.
   *
   * `stopAtStateNotOnChain` is for those cadence callers too: their next lap asks
   * again, so the push ends at a Guardian's first `state_not_on_chain`.
   */
  async reRegisterCurrentStateOnGuardian(
    onBeforeRegister?: (signerCommitments: readonly string[]) => void,
    lockOptions?: WasmClientLockOptions,
    stopAtStateNotOnChain = false
  ): Promise<void> {
    const { stateBase64, signers } = await withWasmClientLock(async hold => {
      await midenClientProxy.syncState();
      // Reachable from the BACKGROUND runSync stage-2 last resort - exactly the
      // unattended loop whose failure mode is a sync parked on a dead node, i.e.
      // the population the watchdog eviction exists for. An abandoned callback
      // must not carry on into the reads below (each a borrow of a client a
      // successor now owns); everything here is pre-registration, so stopping is
      // strictly cheaper.
      assertWasmHoldCurrent(hold, 're-register: after the state sync');
      // Push only the on-chain state (#1233). `/configure` overwrites the guardian unconditionally,
      // and runSync's Stage 2 reaches here when the guardian is AHEAD of a stale local copy (another
      // device's newer state it is still canonicalizing): pushing local would move the guardian
      // backwards and discard its in-flight update. So compare local with a fresh chain read first,
      // and refuse, writing nothing, when they differ or either side cannot be read.
      try {
        await this.multisig.verifyStateCommitment();
      } catch (error) {
        throw new GuardianReRegisterRefusedError(this.accountId, error);
      }
      // The chain read parked, and the account read below is a borrow of the client this hold owns.
      assertWasmHoldCurrent(hold, 're-register: after the chain commitment check');
      const account = await midenClientProxy.getAccount(this.accountId);
      if (!account) {
        throw new Error(`Account ${this.accountId} is missing from local client`);
      }
      // The inspector walks account storage and serialize() reads through the
      // same RefCell - both are borrows, so the read await gets its own re-check.
      assertWasmHoldCurrent(hold, 're-register: after the account read');
      // #619 gap (3): derive the guardian allowlist (`auth.cosigner_commitments`)
      // from the SAME freshly-synced on-chain account as the state blob, not the cached
      // `multisig.signerCommitments`, which `client.load` set from the guardian's
      // stored blob and can still be the PRE-rotation [old-hot, cold]. Without this, a
      // re-register after a hot-key rotation could re-push the old hot key and re-arm
      // the permanent 401 this method exists to prevent. The inspector skips what it
      // cannot read, so an incomplete read refuses here, before any POST: the
      // cached set is no fallback, since the server refuses a set that is not the chain's.
      const signers = guardianCosigners(AccountInspector.fromAccount(account));
      return { stateBase64: u8ToB64(account.serialize()), signers };
      // Bounded and labelled BY THE CALLER, because both callers are on the ~3s
      // guardian cadence: `runSync`'s stage-2 last resort and the cold
      // re-register self-heal. This was the one hold left in the file on the
      // 5-minute default backstop, which on a 3s loop is a hundred dead laps -
      // and, unlabelled, its eviction record could not say which of the two
      // flows had parked. The sibling holds here already make this argument for
      // themselves (`guardian-adopt`, `guardian-sync`).
    }, lockOptions);
    const signerCommitments = signers.map(signer => signer.commitment);
    this.multisig.signerCommitments = signerCommitments;
    // The POST is now unavoidable from the caller's point of view: past this line a
    // `/configure` may land even if the retry loop then throws or is torn down.
    onBeforeRegister?.(signerCommitments);
    await this.registerOnGuardianWithRetry(
      this.registrationGuardian,
      { accountIdHex: this.accountId, stateBase64, signers },
      stopAtStateNotOnChain
    );
  }
}

// Re-export types that may be needed by consumers
export type { TransactionProposal, ProposalMetadata };
