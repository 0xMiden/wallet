import {
  CollateralType,
  EpochIntentSDK,
  IntentQuoteResult,
  SolveIntentParams,
  TaskType
} from '@epoch-protocol/epoch-intents-sdk';

import { updateEarnDepositStatus } from 'lib/miden/activity';
import { readTransactionIndexChunks, statusTypeIndexSpecs } from 'lib/miden/db/index-query';
import { type IEarnDepositExtraInputs, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import type { SpendingLimitAuthorization } from 'lib/miden/spending-limits/types';
import type { MidenUsdc } from 'lib/remote-config/e2e-overrides';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { EarnVaultProtocol } from 'lib/remote-config/schema';
import {
  BridgeConfigUnavailableError,
  type EarnMarket,
  getEvmChainId,
  selectEpochAllocator
} from 'lib/remote-config/values';
import { awaitWithAbort, isAbortError, throwIfAborted, toAbortError } from 'lib/shared/abort';

import { normalizeMidenIdToHex } from './bridge';
import { getCurrentMidenBlock, MIDEN_MIN_RECLAIM_BLOCKS, MIDEN_RECLAIM_BUFFER_BLOCKS } from './chain';
import { collateralNoteMismatch, EpochCollateralNoteMismatchError } from './collateral-guard';
import { createEarnP2IDENote } from './earn-note';
import { isEvmAddress } from './evm-address';
import { earnDepositPollKey, matchesEarnDepositIntent, type ExpectedEarnDepositIntent } from './intent-key';
import { readEpochIntentStatus } from './intent-status';
import { marketUidChainId } from './market-uid';
import { ifHextoBech32, type BridgeNoteDeps } from './miden-note';
import { startIntentPoll } from './poll-registry';
import { parseEpochTokenOutBaseUnits } from './quote-output';
import { getEpochReadOnlySdk } from './sdk';
import type { IntentResult } from './types';

/**
 * Epoch "Earn" — open a lending position by depositing reviewed Miden collateral into a
 * protocol market. Structurally this is the Miden→EVM `bridgeEpochSend` flow:
 * collateral is `CollateralType.Miden` (a recallable P2IDE note to the solver's
 * allocator), the EVM lending leg is solver-fulfilled, and the typed EVM address
 * is the position owner / intent sponsor — so NO connected EVM wallet is needed
 * (read-only SDK). The earn-specific bits are `TaskType.ProtocolInteraction`, the
 * `marketUid`/`action`/`payAsset` extraData, and a non-zero `protocolHashIdentifier`.
 */

/** The collateral faucet as the wallet's spending-limit and history code keys it (bech32). */
export function earnCollateralFaucetId(collateral: MidenUsdc): string {
  return ifHextoBech32(collateral.faucetId);
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export interface EarnIntentParams {
  /** Sender's Miden account (bech32 or hex). */
  midenSourceAccount: string;
  /** Miden faucet of the collateral token. */
  midenFaucetId: string;
  /** Collateral amount in the collateral faucet's base units, as a string. */
  depositAmount: string;
  /** 0x EVM address that owns the resulting lending position (intent sponsor). */
  evmRecipient: `0x${string}`;
  /**
   * Mandate-only reclaim-height estimate (hashed into the witness). The note's
   * real reclaim height derives from the SDK callback's `recallBlocks` instead.
   */
  midenReclaimHeight: number;
  /** The lending market the bridge config names. */
  market: EarnMarket;
  /**
   * The least the market may credit, in the underlying token's base units. A quote that only reads the credit sends
   * '0'; the deposit sends the floor of the quote the user reviewed.
   */
  minTokenOut: string;
}

export interface EarnQuote {
  taskTypeString: string;
  intentData: Record<string, unknown>;
  quoteResult: IntentQuoteResult;
  params: EarnIntentParams;
}

/**
 * Build the Epoch `ProtocolInteraction` (lending deposit) mandate. Mirrors
 * `buildEpochTaskDataParams` but adds the market/action/payAsset extraData and a
 * non-zero `protocolHashIdentifier`, with `outputTokenAddress` = the market underlying.
 */
export function buildEarnTaskDataParams(params: EarnIntentParams) {
  const midenSourceHex = normalizeMidenIdToHex(params.midenSourceAccount);
  const midenFaucetHex = normalizeMidenIdToHex(params.midenFaucetId);

  return {
    taskType: TaskType.ProtocolInteraction,
    intentData: {
      isNative: false,
      depositTokenAddress: ZERO_ADDRESS,
      tokenInAmount: params.depositAmount,
      outputTokenAddress: params.market.underlying,
      minTokenOut: params.minTokenOut,
      destinationChainId: String(params.market.chainId),
      protocolHashIdentifier: params.market.protocolHash,
      recipient: params.evmRecipient
    },
    extraDataTypestring:
      'string marketUid,string action,string payAsset,uint256 midenReclaimHeight,' +
      'string midenSourceAccount,string midenFaucetId,string midenNoteType,string midenNoteId',
    extraData: {
      marketUid: params.market.marketUid,
      action: 'deposit',
      payAsset: params.market.underlying,
      midenSourceAccount: midenSourceHex,
      midenFaucetId: midenFaucetHex,
      midenNoteType: 'P2IDE',
      midenNoteId: '',
      midenReclaimHeight: String(params.midenReclaimHeight)
    }
  };
}

/** Step 1: quote the lending deposit for the provided collateral amount. */
export async function getEarnQuote(
  sdk: EpochIntentSDK,
  params: EarnIntentParams,
  sponsorAddress: `0x${string}`,
  signal?: AbortSignal
): Promise<EarnQuote> {
  throwIfAborted(signal);
  const taskDataParams = buildEarnTaskDataParams(params);
  try {
    const { taskTypeString, intentData } = await awaitWithAbort(sdk.getTaskData(taskDataParams), signal);
    throwIfAborted(signal);

    const quoteResult = await awaitWithAbort(
      sdk.getIntentQuote({
        sponsorAddress,
        taskTypeString,
        intentData,
        isNative: false
      }),
      signal
    );
    throwIfAborted(signal);
    if (!quoteResult.success) {
      throw new Error(quoteResult.error ?? 'Quote failed');
    }

    return { taskTypeString, intentData, quoteResult, params };
  } catch (err) {
    throwIfAborted(signal);
    throw err;
  }
}

/** The floor below the quoted credit that a deposit accepts: 1%, the same as Epoch's own withdraw helper. */
const EARN_DEPOSIT_SLIPPAGE_BPS = 100n;
const BPS_DENOMINATOR = 10_000n;
/** How long the review shows one quote before it asks for a new one. */
export const EARN_DEPOSIT_REVIEW_TTL_MS = 60_000;

/**
 * What the deposit review showed: the credit the market quoted and the floor the deposit intent carries. It is a
 * display snapshot, not an authorization; `openEarnPosition` quotes again and refuses a credit below the floor.
 */
export interface EarnDepositReview {
  /** Collateral amount in the collateral faucet's base units. */
  amountAtomic: string;
  /** The collateral faucet, as hex. */
  collateralFaucetId: string;
  marketUid: string;
  allocatorUrl: string;
  /** The decimals of the market's underlying token, the unit of the two amounts below. */
  outputDecimals: number;
  /** The quoted credit to the position, in the underlying token's base units. */
  expectedAtomic: string;
  /** The least the deposit accepts: the quoted credit less 1%. */
  minimumAtomic: string;
  expiresAt: number;
}

/** The quote changed under the review, or the review no longer matches the deposit. Nothing was submitted. */
export class EarnDepositReviewChangedError extends Error {
  constructor() {
    super('earnDepositRefresh');
    this.name = 'EarnDepositReviewChangedError';
  }
}

/** The quoted credit in base units. Epoch can give it as base units or as a decimal amount. */
function quotedOutputBaseUnits(quote: IntentQuoteResult, decimals: number): bigint | null {
  if (!quote.success) return null;
  return parseEpochTokenOutBaseUnits(quote.tokenOut, decimals);
}

interface EarnDepositTarget {
  /** Collateral amount in `collateral`'s base units. */
  amount: bigint;
  collateral: MidenUsdc;
  market: EarnMarket;
  /** 0x EVM address that will own the lending position. */
  evmAddress: string;
  /** Sender's Miden account (bech32). */
  senderPublicKey: string;
}

async function prepareEarnDeposit(target: EarnDepositTarget, minTokenOut: string, signal?: AbortSignal) {
  throwIfAborted(signal);
  if (target.amount <= 0n) {
    throw new Error('Deposit amount must be greater than zero.');
  }
  if (!isEvmAddress(target.evmAddress)) {
    throw new Error('Enter a valid EVM address (0x followed by 40 hex characters).');
  }
  const allocator = selectEpochAllocator(getBridgeConfigSnapshot());
  if (allocator === null) {
    throw new BridgeConfigUnavailableError('epoch.allocatorUrl');
  }
  const evmRecipient = target.evmAddress;
  try {
    const sdk = await awaitWithAbort(getEpochReadOnlySdk(evmRecipient, allocator.allocatorUrl), signal);
    throwIfAborted(signal);
    const currentBlock = await awaitWithAbort(getCurrentMidenBlock(), signal);
    throwIfAborted(signal);
    const params: EarnIntentParams = {
      midenSourceAccount: target.senderPublicKey,
      midenFaucetId: target.collateral.faucetId,
      depositAmount: target.amount.toString(),
      evmRecipient,
      // Mandate-only estimate (hashed into the witness, echoed back by the
      // allocator). The NOTE's actual reclaim height is NOT derived from this —
      // it uses the SDK-supplied `recallBlocks` from the mint callback (allocator
      // minimum + SDK buffer); the allocator validates the note's REMAINING
      // window against its own chain head, not this exact height.
      midenReclaimHeight: currentBlock + MIDEN_MIN_RECLAIM_BLOCKS + MIDEN_RECLAIM_BUFFER_BLOCKS,
      market: target.market,
      minTokenOut
    };
    return { allocator, sdk, params, evmRecipient };
  } catch (err) {
    throwIfAborted(signal);
    throw err;
  }
}

/**
 * Quote a deposit for its review: what the market will credit and the floor the deposit will carry. Nothing is
 * submitted. Fails with `earnDepositQuoteUnavailable` when Epoch gives no usable credit.
 */
export async function quoteEarnDeposit(
  target: EarnDepositTarget & { outputDecimals: number }
): Promise<EarnDepositReview> {
  const { allocator, sdk, params, evmRecipient } = await prepareEarnDeposit(target, '0');
  const quote = await getEarnQuote(sdk, params, evmRecipient).catch((error: unknown) => {
    console.warn('[epoch] earn deposit quote failed', error);
    throw new Error('earnDepositQuoteUnavailable');
  });
  const expected = quotedOutputBaseUnits(quote.quoteResult, target.outputDecimals);
  const minimum = expected === null ? 0n : (expected * (BPS_DENOMINATOR - EARN_DEPOSIT_SLIPPAGE_BPS)) / BPS_DENOMINATOR;
  // A zero floor would accept any credit, which is what this review exists to prevent.
  if (expected === null || minimum <= 0n) throw new Error('earnDepositQuoteUnavailable');
  return {
    amountAtomic: target.amount.toString(),
    collateralFaucetId: normalizeMidenIdToHex(target.collateral.faucetId),
    marketUid: target.market.marketUid,
    allocatorUrl: allocator.allocatorUrl,
    outputDecimals: target.outputDecimals,
    expectedAtomic: expected.toString(),
    minimumAtomic: minimum.toString(),
    expiresAt: Date.now() + EARN_DEPOSIT_REVIEW_TTL_MS
  };
}

/** Step 2: submit the lending intent, locking Miden collateral via `createMidenP2IDENote`. */
export async function buildEarnIntent(
  sdk: EpochIntentSDK,
  params: EarnIntentParams & {
    createMidenP2IDENote?: SolveIntentParams['createMidenP2IDENote'];
    /** Pre-fetched quote from `getEarnQuote` — skips the getTaskData step. */
    preFetchedQuote?: EarnQuote;
    /**
     * Persist the intent nonce onto the activity row the instant it is known,
     * before this function returns. The collateral note is already on-chain and
     * the intent already submitted by the time `solveIntent` resolves, so waiting
     * to record the nonce until the caller resumes leaves a window where a
     * process teardown strands the row un-reconcilable (see the `reconcile` bail
     * on a missing `intentNonce`). Errors are the callback's responsibility.
     */
    persistIntentNonce?: (intentNonce: string) => Promise<void>;
    /** Pre-row cancellation signal. */
    signal?: AbortSignal;
  }
): Promise<IntentResult> {
  throwIfAborted(params.signal);
  const midenFaucetHex = normalizeMidenIdToHex(params.midenFaucetId);
  const midenSourceHex = normalizeMidenIdToHex(params.midenSourceAccount);

  let taskTypeString: string;
  let intentData: Record<string, unknown>;
  let quoteResult: IntentQuoteResult | undefined;

  if (params.preFetchedQuote) {
    ({ taskTypeString, intentData, quoteResult } = params.preFetchedQuote);
  } else {
    const taskDataParams = buildEarnTaskDataParams(params);
    try {
      ({ taskTypeString, intentData } = await awaitWithAbort(sdk.getTaskData(taskDataParams), params.signal));
      throwIfAborted(params.signal);
    } catch (err) {
      throwIfAborted(params.signal);
      throw err;
    }
  }

  try {
    const solveResult = await awaitWithAbort(
      sdk.solveIntent({
        isNative: false,
        sponsorAddress: params.evmRecipient,
        taskTypeString,
        intentData,
        quoteResult,
        collateralType: CollateralType.Miden,
        midenFaucetId: midenFaucetHex,
        midenSourceAccount: midenSourceHex,
        createMidenP2IDENote: params.createMidenP2IDENote
      }),
      params.signal
    );
    throwIfAborted(params.signal);
    // The nonce lands on one of several fields depending on the solve path.
    const nonce =
      solveResult?.nonce ?? solveResult?.submittedIntentData?.nonce ?? solveResult?.allocationResponse?.nonce;
    const intentNonce = nonce != null ? String(nonce) : undefined;
    // Record the nonce before returning: the intent is already submitted, so a
    // torn-down process must still leave a row the reconciler can query. A
    // persistence failure must NOT be mistaken for a solve failure — the intent
    // has landed — so swallow it here rather than let it hit the catch below.
    if (intentNonce && params.persistIntentNonce) {
      await params
        .persistIntentNonce(intentNonce)
        .catch((err: unknown) => console.warn('[epoch] persistIntentNonce failed', err));
    }
    return { taskTypeString, intentData, solveResult, intentNonce };
  } catch (err) {
    throwIfAborted(params.signal);
    if (isAbortError(err)) throw err;
    console.error('[epoch] earn solveIntent failed:', err);
    return {
      taskTypeString,
      intentData,
      error: err instanceof Error ? err.message : 'Failed to open lending position'
    };
  }
}

// Epoch `getIntentStatus` terminal states for the lending leg.
export const EARN_DONE_STATUSES = new Set(['completed', 'finalized', 'success', 'filled', 'settled']);
export const EARN_FAILED_STATUSES = new Set(['failed', 'error', 'expired', 'reverted']);

/**
 * Minimal shape of one `getIntentStatus` entry. Epoch returns ONE entry per chain
 * leg of an intent (source + destination), so the SDK's `IntentTransactionStatus`
 * is structurally assignable to this.
 */
export interface EpochLegStatus {
  chainId?: number;
  status?: string;
  // The SDK reports null for a leg the chain has not recorded yet.
  transactionHash?: string | null;
}

export type EarnIntentOutcome = 'pending' | 'done' | 'failed';

/**
 * Collapse Epoch's per-chain status entries into a single intent outcome.
 *
 * The gating is deliberately ASYMMETRIC, and this is the whole point of the
 * helper (mirrors `pollEpochIntentFill`'s destination-leg preference):
 *
 *  - `done` requires the DESTINATION leg (`destinationChainId`) to report a
 *    terminal success. A completed SOURCE leg only means the collateral was
 *    picked up — the deposit/delivery it pays for may still be pending or may
 *    yet fail, so it must never be read as success.
 *  - `failed` is decided by the destination leg first, but a terminal failure on
 *    ANY leg is also fatal: if the source leg reverted, the destination leg will
 *    never land, so there is nothing left to wait for.
 *  - everything else is `pending` (including "no destination entry yet").
 */
export function resolveEarnIntentOutcome(
  results: readonly EpochLegStatus[],
  destinationChainId: number
): { outcome: EarnIntentOutcome; destination?: EpochLegStatus; source?: EpochLegStatus } {
  const destination = results.find(entry => entry.chainId === destinationChainId);
  const source = results.find(entry => entry.chainId !== destinationChainId);
  const destinationStatus = (destination?.status ?? '').toLowerCase();

  if (EARN_DONE_STATUSES.has(destinationStatus)) return { outcome: 'done', destination, source };
  if (EARN_FAILED_STATUSES.has(destinationStatus)) return { outcome: 'failed', destination, source };
  if (results.some(entry => EARN_FAILED_STATUSES.has((entry.status ?? '').toLowerCase()))) {
    return { outcome: 'failed', destination, source };
  }
  return { outcome: 'pending', destination, source };
}

interface EarnDepositPollDeps {
  getSdk?: typeof getEpochReadOnlySdk;
  updateStatus?: typeof updateEarnDepositStatus;
  startPoll?: typeof startIntentPoll;
}

async function isLiveDeposit(txId: string, expected: ExpectedEarnDepositIntent): Promise<boolean> {
  const row = await Repo.transactions.where({ id: txId }).first();
  return (
    row?.type === 'earn-deposit' &&
    row.status === ITransactionStatus.Completed &&
    !row.restoredFromBackup &&
    row.extraInputs?.epochStatus !== 'confirmed' &&
    row.extraInputs?.epochStatus !== 'failed' &&
    matchesEarnDepositIntent(row, expected)
  );
}

/** Poll the destination leg under shared ownership, retaining bounded retry bursts. */
export function pollEarnIntentStatus(args: {
  sponsorAddress: `0x${string}`;
  nonce: string;
  txId?: string;
  intervalMs?: number;
  maxAttempts?: number;
  immediate?: boolean;
  deps?: EarnDepositPollDeps;
}): void {
  const { sponsorAddress, nonce, txId, intervalMs = 3000, maxAttempts = 100, immediate, deps = {} } = args;
  if (!isEvmAddress(sponsorAddress) || !nonce) return;
  const getSdk = deps.getSdk ?? getEpochReadOnlySdk;
  const updateStatus = deps.updateStatus ?? updateEarnDepositStatus;
  const startPoll = deps.startPoll ?? startIntentPoll;
  const expected: ExpectedEarnDepositIntent = { owner: sponsorAddress, nonce };
  startPoll({
    key: earnDepositPollKey(sponsorAddress, nonce),
    intervalMs,
    maxAttempts,
    immediate,
    tick: async context => {
      // A config that names no chain throws here, before any read, and the poll retries: the row is never failed for it.
      const row = txId ? await Repo.transactions.where({ id: txId }).first() : undefined;
      const marketUid = row?.type === 'earn-deposit' ? row.extraInputs.marketUid : undefined;
      const destinationChainId = (marketUid ? marketUidChainId(marketUid) : undefined) ?? getEvmChainId();
      const stillLive = async () => txId === undefined || isLiveDeposit(txId, expected);
      if (!(await stillLive())) {
        context.markTerminal();
        return;
      }
      if (!context.isCurrent()) return;
      const sdk = await getSdk(
        sponsorAddress,
        row?.type === 'earn-deposit' ? row.extraInputs.epochAllocatorUrl : undefined
      );
      if (!context.isCurrent()) return;
      if (!(await stillLive())) {
        context.markTerminal();
        return;
      }
      if (!context.isCurrent()) return;
      const results = await readEpochIntentStatus(sdk, sponsorAddress, nonce);
      if (!context.isCurrent()) return;
      if (!(await stillLive())) {
        context.markTerminal();
        return;
      }
      if (!context.isCurrent()) return;
      const { outcome, destination, source } = resolveEarnIntentOutcome(results, destinationChainId);
      if (outcome === 'pending') return;
      context.markTerminal();
      const evmTxHash = destination?.transactionHash || source?.transactionHash || undefined;
      if (txId) {
        await updateStatus(
          txId,
          outcome === 'done' ? 'confirmed' : 'failed',
          evmTxHash ? { evmTxHash } : undefined,
          expected
        );
      }
    }
  });
}

export interface OpenEarnPositionArgs {
  /** Collateral amount in `collateral`'s base units. */
  amount: bigint;
  /** The collateral the deposit was reviewed with (`selectEarnCollateral` in the frontend). */
  collateral: MidenUsdc;
  /** 0x EVM address that will own the lending position. */
  evmAddress: string;
  /** The market of the vault the user chose (`earnMarketForVault`). The deposit names its uid and protocol hash. */
  market: EarnMarket;
  /** The protocol string the document lists the vault with, the same string the market's protocol hash is of. */
  protocol: EarnVaultProtocol;
  /** Sender's Miden account (bech32). */
  senderPublicKey: string;
  deps: BridgeNoteDeps;
  /** Pre-commit live validation run inside queueOutgoingTransaction Dexie transaction. */
  beforeCommit?: () => void;
  /** Fired once Dexie `Repo.transactions.add` finishes before transaction completion settles. */
  onRowCommitting?: () => void;
  /** Fired once if `onRowCommitting` locked a commit that later failed before `onRowCreated`. */
  onRowCommitFailed?: () => void;
  /** Fired once the `earn-deposit` row is created (mid-solve, before it proves + submits). */
  onRowCreated?: (txId: string) => void;
  spendingLimitAuthorization?: SpendingLimitAuthorization;
  /** The quote the user reviewed (`quoteEarnDeposit`). Its floor becomes the intent's `minTokenOut`. */
  review: EarnDepositReview;
  /** Pre-row cancellation signal. Disarmed once `onRowCreated` marks the collateral row committed. */
  signal?: AbortSignal;
}

/**
 * Open an Epoch lending position. Needs only the typed EVM address — the lending
 * deposit is solver-fulfilled against a Miden-side P2IDE collateral note, so the
 * user signs nothing on EVM and no wallet connection is required. Drives the SDK
 * directly via the read-only client.
 *
 * There is exactly ONE on-chain transaction: the recallable P2IDE note created by
 * the `createMidenP2IDENote` callback (`createEarnP2IDENote`). That note IS the
 * `earn-deposit` activity row — created, proved, and submitted by the normal send
 * pipeline, then marked "Deposited to lending".
 */
export async function openEarnPosition(args: OpenEarnPositionArgs): Promise<{ txId?: string }> {
  const { review, market, signal } = args;
  throwIfAborted(signal);
  const minimum = /^[1-9]\d*$/.test(review.minimumAtomic) ? BigInt(review.minimumAtomic) : 0n;
  // The floor applies only to the deposit it was quoted for.
  if (
    minimum <= 0n ||
    review.amountAtomic !== args.amount.toString() ||
    review.collateralFaucetId !== normalizeMidenIdToHex(args.collateral.faucetId) ||
    review.marketUid !== market.marketUid
  ) {
    throw new EarnDepositReviewChangedError();
  }

  const { allocator, sdk, params, evmRecipient } = await prepareEarnDeposit(args, review.minimumAtomic, signal);
  throwIfAborted(signal);
  const { allocatorUrl, accountId } = allocator;
  if (allocatorUrl !== review.allocatorUrl) throw new EarnDepositReviewChangedError();

  let earnTxId: string | undefined;
  let noteError: unknown;
  let quote: EarnQuote;
  try {
    quote = await getEarnQuote(sdk, params, evmRecipient, signal);
  } catch (quoteError) {
    if (isAbortError(quoteError)) throw quoteError;
    // Epoch refuses a minTokenOut floor it can no longer meet; probe with '0' to distinguish
    // a moved floor from a genuine allocator outage before asking for a new review.
    const probe = await getEarnQuote(sdk, { ...params, minTokenOut: '0' }, evmRecipient, signal).catch(
      (probeError: unknown) => {
        if (isAbortError(probeError)) throw probeError;
        return undefined;
      }
    );
    throwIfAborted(signal);
    if (probe !== undefined) {
      const liveOutput = quotedOutputBaseUnits(probe.quoteResult, review.outputDecimals);
      if (liveOutput === null || liveOutput < minimum) throw new EarnDepositReviewChangedError();
    }
    throw quoteError;
  }
  throwIfAborted(signal);
  // Refuse before the collateral note exists: a credit below the reviewed floor moves no funds.
  const output = quotedOutputBaseUnits(quote.quoteResult, review.outputDecimals);
  if (output === null || output < minimum) throw new EarnDepositReviewChangedError();
  // Forward `signal` only until the collateral row is committed (`onRowCreated`),
  // so a navigation-triggered abort cannot interrupt post-row completion, nonce
  // persistence, or status polling.
  let preRowLocked = false;
  const preRowController = signal ? new AbortController() : undefined;
  const preRowSignal = preRowController?.signal;
  const onParentAbort = () => {
    if (!preRowLocked) {
      preRowController?.abort(signal?.reason);
    }
  };
  const disarmPreRowAbort = () => {
    signal?.removeEventListener('abort', onParentAbort);
  };
  const unlockFailedCommit = () => {
    if (preRowLocked) {
      preRowLocked = false;
      args.onRowCommitFailed?.();
    }
    if (signal?.aborted) {
      preRowController?.abort(signal.reason);
    }
  };
  signal?.addEventListener('abort', onParentAbort, { once: true });
  const intent = await buildEarnIntent(sdk, {
    ...params,
    preFetchedQuote: quote,
    signal: preRowSignal,
    // Persist the nonce onto the row the moment `solveIntent` yields it — before
    // control returns here — so a WebView teardown in that window still leaves a
    // reconcilable row. `earnTxId` is already set by then (the collateral-note
    // callback below runs during `solveIntent`).
    persistIntentNonce: async intentNonce => {
      if (!earnTxId) return;
      await updateEarnDepositStatus(earnTxId, 'pending', { intentNonce }).catch((err: unknown) =>
        console.warn('[epoch] updateEarnDepositStatus(pending) failed', err)
      );
    },
    createMidenP2IDENote: async (faucet, amount, allocatorId, recallBlocks, bindingAttachmentFelts) => {
      if (preRowSignal?.aborted) {
        noteError = toAbortError(preRowSignal);
        return { success: false };
      }
      // Build the note only for the reviewed collateral and amount, and only for the allocator account that the
      // configuration names.
      const mismatch = collateralNoteMismatch(
        { faucetId: faucet, amount, allocatorId },
        {
          faucetId: args.collateral.faucetId,
          amount: args.amount,
          allocatorAccountId: accountId
        }
      );
      if (mismatch !== null) {
        noteError = new EpochCollateralNoteMismatchError(mismatch);
        return { success: false };
      }
      try {
        const res = await createEarnP2IDENote({
          senderAccountId: args.senderPublicKey,
          faucetId: faucet,
          amount,
          allocatorId,
          recallBlocks,
          bindingAttachmentFelts,
          evmRecipient,
          marketUid: market.marketUid,
          protocol: args.protocol,
          chainId: market.chainId,
          allocatorUrl,
          deps: args.deps,
          beforeCommit: () => {
            preRowLocked = false;
            if (signal?.aborted) {
              preRowController?.abort(signal.reason);
              throwIfAborted(preRowSignal);
            }
            args.beforeCommit?.();
          },
          onRowCommitting: () => {
            preRowLocked = true;
            args.onRowCommitting?.();
          },
          onRowCreated: txId => {
            earnTxId = txId;
            disarmPreRowAbort();
            args.onRowCreated?.(txId);
          },
          spendingLimitAuthorization: args.spendingLimitAuthorization,
          signal: preRowSignal
        });
        earnTxId = res.txId ?? earnTxId;

        return { success: res.success, noteId: res.noteId };
      } catch (error) {
        noteError = error;
        return { success: false };
      } finally {
        if (!earnTxId) {
          unlockFailedCommit();
          if (signal?.aborted) {
            noteError = toAbortError(preRowSignal);
          }
        }
      }
    }
  }).finally(disarmPreRowAbort);

  if (!earnTxId) {
    throwIfAborted(signal);
  }

  if (noteError !== undefined) throw noteError;

  if (intent.error) {
    if (earnTxId) {
      await updateEarnDepositStatus(earnTxId, 'failed').catch((err: unknown) =>
        console.warn('[epoch] updateEarnDepositStatus(failed) failed', err)
      );
    }
    throw new Error(intent.error);
  }

  if (!earnTxId) {
    throw new Error('Epoch did not request the Miden collateral note.');
  }

  if (earnTxId && !intent.intentNonce) {
    await updateEarnDepositStatus(earnTxId, 'failed').catch((err: unknown) =>
      console.warn('[epoch] updateEarnDepositStatus(failed) failed', err)
    );
    throw new Error('Epoch accepted the collateral note but did not return an intent nonce.');
  }

  // The intent nonce was already persisted inside `buildEarnIntent`
  // (`persistIntentNonce`) the instant it was known. Here we only kick off the
  // background poll that flips `epochStatus` pending → confirmed/failed.
  if (earnTxId && intent.intentNonce) {
    pollEarnIntentStatus({ sponsorAddress: evmRecipient, nonce: intent.intentNonce, txId: earnTxId });
  }

  return { txId: earnTxId };
}

interface ReconcileEarnDepositsDeps extends EarnDepositPollDeps {
  startStatusPoll?: typeof pollEarnIntentStatus;
}

/** Restart eligible deposits through the same owned polling path as initiation. */
export async function reconcileEarnDeposits(deps: ReconcileEarnDepositsDeps = {}): Promise<void> {
  const startStatusPoll = deps.startStatusPoll ?? pollEarnIntentStatus;
  const rows = await readTransactionIndexChunks(
    Repo.transactions,
    statusTypeIndexSpecs([[ITransactionStatus.Completed, 'earn-deposit']]),
    tx => !tx.restoredFromBackup
  );
  for (const row of rows) {
    if (row.type !== 'earn-deposit' || row.status !== ITransactionStatus.Completed || row.restoredFromBackup) continue;
    const inputs: IEarnDepositExtraInputs | undefined = row.extraInputs;
    if (!inputs || inputs.epochStatus === 'confirmed' || inputs.epochStatus === 'failed') continue;
    if (!inputs.intentNonce || !isEvmAddress(inputs.evmRecipient)) continue;
    startStatusPoll({
      sponsorAddress: inputs.evmRecipient,
      nonce: inputs.intentNonce,
      txId: row.id,
      immediate: true,
      deps
    });
  }
}
