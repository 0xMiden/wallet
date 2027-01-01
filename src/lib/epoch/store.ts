import type {
  CollateralType,
  EpochIntentSDK,
  IntentTransactionStatus,
  SolveIntentParams
} from '@epoch-protocol/epoch-intents-sdk';
import { COMPACT_ADDRESS } from '@epoch-protocol/epoch-intents-sdk/dist/constants.js';
import { decodeFunctionData, erc20Abi, type Address, isAddress, isHash, parseUnits } from 'viem';
import { create } from 'zustand';

import {
  assertBridgeOperationCurrent,
  bridgeOperationOf,
  claimBridgeSourceAttempt,
  hasBridgeOperation,
  recordBridgeSourceAttempt,
  type BridgeOperationSnapshot
} from 'lib/bridge/operation';
import type { BatchCall } from 'lib/evm-relay/batch';
import { openRelayJobError, RelayRefusedError } from 'lib/evm-relay/errors';
import { type OpenRelayJobWatch, watchOpenRelayJobs } from 'lib/evm-relay/open-jobs';
import type { RelaySendFee, RelaySendHooks } from 'lib/evm-relay/provider';
import type { RelayJobRef } from 'lib/evm-relay/types';
import { registerPendingBridgeIn, resolveBridgeInNoteId } from 'lib/miden/activity/bridge-in';
import type { IBridgedReceiveExtraInputs, IEpochLockedDeposit, ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { updateBridgedReceivePhase } from 'lib/miden/transaction/complete';
import { getEpochAllocatorUrl } from 'lib/remote-config/values';
import { type EpochExecutePhase, markReownAbsenceReason, walletRaised } from 'lib/telemetry/bridge-receive-failure';
import { markReownNativeFailure, type ReownNativeFailure } from 'lib/walletconnect/native-request-failure';

import {
  type CrossChainQuote,
  type EVMToMidenQuote,
  buildCrossChainIntent,
  buildEVMToMidenIntent,
  getCrossChainQuote,
  getEVMToMidenQuote,
  getEVMToMidenSendQuote
} from './bridge';
import { type EvmConnection, getEvmConnection, getEvmSourceConnection, switchWebWalletChain } from './client';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';
import { readEpochIntentStatus } from './intent-status';
import { getEpochSdk } from './sdk';
import type { CrossChainIntentParams, EVMToMidenIntentParams, EVMToMidenSendParams, IntentResult } from './types';

export type EpochFlow = 'evm-to-miden' | 'miden-to-evm';

export type EpochStatus = 'idle' | 'quoting' | 'quoted' | 'signing' | 'pending' | 'done' | 'failed';

type Quote = EVMToMidenQuote | CrossChainQuote;

interface EpochState {
  status: EpochStatus;
  flow: EpochFlow | null;
  quote: Quote | null;
  intent: IntentResult | null;
  pollResults: IntentTransactionStatus[] | null;
  /**
   * EVM→Miden: Miden-side note id reported by intent polling once the solver
   * creates the P2ID note. The note is auto-consumed, so this is the wallet's
   * only handle for tagging the resulting consume row as a bridge-in.
   */
  midenNoteId: string | null;
  /** Wall-clock ms when status became pending. */
  pollStartedAt: number | null;
  /**
   * The deposit screen stops its status interval once a solved compact expiry is known and already past
   * while the legs are still not terminal. Elapsed time does not fail the deposit or offer reclaim.
   */
  compactWatchClosed: boolean;
  error: string | null;
  bridgeReceiveTxId: string | null;
  /** The allocator the current intent was submitted to; its status is read from there, not the document's current one. */
  allocatorUrl: string | null;
}

interface MidenExecuteOpts {
  collateralType?: CollateralType;
  midenSourceAccount?: string;
  createMidenP2IDENote?: SolveIntentParams['createMidenP2IDENote'];
}

interface EvmExecuteOpts {
  /**
   * A relay source in `deduct` gas mode: the reviewed fee of each relay send (the Epoch SDK sends `approve` and the
   * deposit as one EIP-5792 batch, which is one relay). Without it, a relay that asks for a fee refuses the send
   * before any signature.
   */
  relayFeeFor?: RelaySendFee;
}

interface EpochActions {
  quoteEVMToMiden(params: EVMToMidenIntentParams, sponsorAddress: string): Promise<void>;
  /**
   * The forward quote of a fixed deposit (`getEVMToMidenSendQuote`), with the state changes and the supersede rule of
   * `quoteEVMToMiden`. The store keeps only the quote to sign, never the discovery quote.
   */
  quoteEVMToMidenSend(params: EVMToMidenSendParams, sponsorAddress: string): Promise<void>;
  executeEVMToMiden(bridgeReceiveTxId?: string, opts?: EvmExecuteOpts): Promise<void>;
  quoteMidenToEVM(params: CrossChainIntentParams, sponsorAddress: string): Promise<void>;
  executeMidenToEVM(opts?: MidenExecuteOpts): Promise<void>;
  poll(): Promise<void>;
  reset(): void;
}

type EpochStore = EpochState & EpochActions;

const INITIAL_STATE: EpochState = {
  status: 'idle',
  flow: null,
  quote: null,
  intent: null,
  pollResults: null,
  midenNoteId: null,
  pollStartedAt: null,
  compactWatchClosed: false,
  error: null,
  bridgeReceiveTxId: null,
  allocatorUrl: null
};

function firstString(source: unknown, keys: string[]): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value: unknown = Reflect.get(source, key);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function isLegDone(result: IntentTransactionStatus): boolean {
  return result.status === 'completed' || result.status === 'success';
}

/**
 * EVM→Miden intents report per-leg statuses, and the source-chain (Sepolia)
 * entry can read `failed` with a null hash even when the deposit landed — e.g.
 *
 *   [{ status: 'success', chainId: 999999999, midenNoteId: '0x…' },
 *    { status: 'failed',  chainId: 11155111, transactionHash: null }]
 *
 * The Miden leg IS the destination fill, so it alone decides "done" for the
 * evm-to-miden flow; requiring every leg would leave the intent pending
 * forever. Other flows keep the all-legs rule.
 */
function isIntentDone(results: IntentTransactionStatus[], flow: EpochFlow | null): boolean {
  if (results.length === 0) return false;
  if (flow === 'evm-to-miden') {
    const midenLeg = results.find(r => r.chainId === MIDEN_DESTINATION_CHAIN_ID);
    if (midenLeg) return isLegDone(midenLeg);
  }
  return results.every(isLegDone);
}

const EPOCH_FAILED_STATUSES = new Set(['failed', 'error', 'expired', 'reverted']);

function isLegFailed(result: IntentTransactionStatus): boolean {
  return EPOCH_FAILED_STATUSES.has(String(result.status ?? '').toLowerCase());
}

/**
 * Terminal-failure detection, mirroring isIntentDone. For evm-to-miden ONLY the
 * Miden destination leg is decisive — the source Sepolia leg can spuriously read
 * `failed` with a null hash even when the deposit landed (see isIntentDone), so a
 * failed source leg must NOT mark the whole intent failed. Without this the
 * deposit screen spins `pending` forever on an expired/reverted intent after the
 * user has signed a real on-chain deposit, with no signal to reclaim.
 */
function isIntentFailed(results: IntentTransactionStatus[], flow: EpochFlow | null): boolean {
  if (results.length === 0) return false;
  if (flow === 'evm-to-miden') {
    const midenLeg = results.find(r => r.chainId === MIDEN_DESTINATION_CHAIN_ID);
    return midenLeg ? isLegFailed(midenLeg) : false;
  }
  return results.some(isLegFailed);
}

/** A decimal-integer compact expiry, in unix seconds, that is already past. Missing or unparseable values are not. */
function compactExpiryElapsed(expires: unknown, nowMs: number): boolean {
  if (typeof expires !== 'string' || !/^[0-9]+$/.test(expires)) return false;
  const seconds = Number(expires);
  if (!Number.isSafeInteger(seconds)) return false;
  const expiryMs = seconds * 1000;
  if (!Number.isSafeInteger(expiryMs)) return false;
  return expiryMs <= nowMs;
}

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    // viem buries the wallet/RPC's real error several layers deep and shows a
    // generic top line (e.g. "An unknown RPC error occurred" — which on native
    // is what every wallet failure collapses to, since the native plugin
    // forwards only the message string and drops the JSON-RPC code). walk()
    // returns the root cause, whose details/shortMessage carry the actual
    // reason (e.g. "execution reverted", "user rejected", relay errors).
    const walk = Reflect.get(err, 'walk');
    if (typeof walk === 'function') {
      const root: unknown = Reflect.apply(walk, err, []);
      const rootMessage = firstString(root, ['details', 'shortMessage', 'message']);
      if (rootMessage) return rootMessage;
    }
    const message = firstString(err, ['details', 'shortMessage', 'message']);
    if (message) return message;
  }
  return err instanceof Error ? err.message : 'Unknown error';
}

// The deposit screen re-quotes on every debounced amount change and polls a pending deposit every 3 s,
// so a response can land after a newer quote request, or a reset, has replaced what it was for. Only
// the latest request writes: an older quote left in the store keeps Fast unconfirmable until the
// amount is edited, and a stale poll would put a reset screen back into a deposit it no longer shows.
let latestRequest = 0;
// The request whose status read is running: the screen's interval must not start a second read of it,
// and a read that a reset replaced must not hold up the next request's.
let pollInFlight: number | undefined;

/**
 * The `getEpochSdk` options of a relay source: the SDK is then bound to the relay address on the source chain and
 * needs no external wallet. Empty for an external wallet, so the SDK getter keeps its connected-wallet rules.
 */
function relaySdkAccount(connection: EvmConnection, sourceAddress: string): { account?: Address; chainId?: number } {
  if (!connection.isRelay || !isAddress(sourceAddress, { strict: false })) return {};
  return { account: sourceAddress, chainId: connection.chainId };
}

/**
 * The send hooks of a relay source's SDK: `onJob` of this attempt, the fee of each send in `deduct` mode, and the check
 * of the calls of each send. Empty when the SDK is not bound to the relay address (`relaySdkAccount`), so an external
 * wallet's SDK gets none.
 *
 * The check is a security rule. The Epoch SDK takes the Compact address of its calls from the allocator's `/health`
 * answer, and the relay key signs with no prompt. So each send is refused (`target-not-allowed`), before a fee quote
 * and before any signature, unless every call goes to the Compact address that the wallet itself knows for the chain
 * (`COMPACT_ADDRESS`) or is an ERC-20 `approve` of that address on the quoted token. The gas mode plays no part.
 */
function relaySdkHooks(
  connection: EvmConnection,
  sourceAddress: string,
  chainId: number,
  tokenAddress: string,
  feeFor: RelaySendFee | undefined,
  onJob: NonNullable<RelaySendHooks['onJob']>
): { relayHooks?: RelaySendHooks } {
  if (relaySdkAccount(connection, sourceAddress).account === undefined) return {};
  const compact = COMPACT_ADDRESS[chainId];
  const checkCalls = (calls: BatchCall[]) => {
    if (compact === undefined || !calls.every(call => isEpochDepositCall(call, compact, tokenAddress))) {
      throw new RelayRefusedError('target-not-allowed');
    }
  };
  return { relayHooks: { onJob, checkCalls, ...(feeFor === undefined ? {} : { feeFor }) } };
}

/** A call to `compact`, or an ERC-20 `approve` of `compact` on the token of the quoted Epoch request. */
function isEpochDepositCall(call: BatchCall, compact: string, tokenAddress: string): boolean {
  if (call.to.toLowerCase() === compact.toLowerCase()) return true;
  if (call.to.toLowerCase() !== tokenAddress.toLowerCase() || call.value !== 0n) return false;
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
    return decoded.functionName === 'approve' && decoded.args[0].toLowerCase() === compact.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * The relay job that a relay send of this attempt left open (`RelayUnknownOutcomeError`, `RelayStillPendingError`), or
 * undefined. Only a job that this attempt sent counts (`attemptJobIds`, from its `onJob`): another send from the same
 * relay address reports to the same watch. The cause chain of `err` is read first. The Epoch SDK gives a send error
 * back as a new error with the text alone, so the open-job reports of the attempt's watch are read next, the last one
 * first.
 */
function openRelayJobOf(
  err: unknown,
  watch: OpenRelayJobWatch | undefined,
  attemptJobIds: ReadonlySet<string>
): RelayJobRef | undefined {
  const typed = openRelayJobError(err);
  if (typed !== undefined && attemptJobIds.has(typed.job.id)) return typed.job;
  const jobs = watch?.jobs() ?? [];
  return [...jobs].reverse().find(job => attemptJobIds.has(job.id));
}

/**
 * The body of the EVM→Miden quote actions: `fetchQuote` gets the quote, and the store keeps it only while it is the
 * answer of the latest request. A relay source quotes with no external wallet: its SDK is bound to the relay address.
 */
async function quoteEvmToMidenWith<P extends EVMToMidenIntentParams | EVMToMidenSendParams>(
  set: (partial: Partial<EpochState>) => void,
  action: string,
  params: P,
  sponsorAddress: string,
  fetchQuote: (sdk: EpochIntentSDK, params: P, sponsorAddress: string) => Promise<EVMToMidenQuote>
): Promise<void> {
  const request = ++latestRequest;
  set({
    status: 'quoting',
    flow: 'evm-to-miden',
    error: null,
    intent: null,
    pollResults: null,
    midenNoteId: null,
    bridgeReceiveTxId: null,
    allocatorUrl: null,
    compactWatchClosed: false
  });
  try {
    const source = await getEvmSourceConnection(params.evmSourceAddress, params.sourceChainId);
    const sdk = await getEpochSdk({
      chainId: params.sourceChainId,
      ...relaySdkAccount(source, params.evmSourceAddress)
    });
    if (!sdk) throw new Error('Connect an EVM wallet first');
    const quote = await fetchQuote(sdk, params, sponsorAddress);
    const superseded = request !== latestRequest;
    console.log(`[epoch] EVM→Miden quote${superseded ? ' (superseded)' : ''}`, quote);
    if (superseded) return;
    set({ status: 'quoted', quote });
  } catch (err) {
    const superseded = request !== latestRequest;
    console.error(
      `[epoch] ${action} failed${superseded ? ' (superseded)' : ''}`,
      { intent: params, sponsorAddress },
      err
    );
    if (superseded) return;
    set({ status: 'failed', error: errorMessage(err) });
  }
}

function assertOwnedEpochQuote(row: ITransaction, operation: BridgeOperationSnapshot, quote: Quote): void {
  assertBridgeOperationCurrent(row, operation);
  const { review } = operation;
  const source = review.route.source;
  const destination = review.route.destination;
  if (
    review.route.provider !== 'epoch' ||
    review.route.mode !== 'receive' ||
    !review.quote ||
    source.kind === 'miden' ||
    destination.kind !== 'miden' ||
    !('sourceChainId' in quote.params)
  )
    throw new Error('Bridge operation terms changed');
  const params = quote.params;
  const chain = review.route.recovery.config.supportedEvmChains[source.network];
  const token = source.kind === 'erc20' ? source.address : '0x0000000000000000000000000000000000000000';
  if (
    !quote.quoteResult.success ||
    params.sourceChainId !== chain?.chainId ||
    params.destinationChainId !== MIDEN_DESTINATION_CHAIN_ID ||
    params.evmSourceAddress.toLowerCase() !== review.accounts.evmAddress.toLowerCase() ||
    params.evmTokenAddress.toLowerCase() !== token.toLowerCase() ||
    !sameWalletAccountId(params.midenRecipientId, review.accounts.midenAccount) ||
    !sameWalletAccountId(params.midenFaucetId, destination.faucetId) ||
    (params.isNative === true) !== (source.kind === 'native') ||
    !/^\d+$/.test(params.minTokenOut) ||
    BigInt(params.minTokenOut) !== parseUnits(review.quote.received, destination.decimals) ||
    typeof quote.quoteResult.tokenIn !== 'string' ||
    !/^\d+$/.test(quote.quoteResult.tokenIn) ||
    BigInt(quote.quoteResult.tokenIn) !== parseUnits(review.amount, source.decimals)
  )
    throw new Error('Bridge operation terms changed');
}

export const useEpochStore = create<EpochStore>((set, get) => ({
  ...INITIAL_STATE,

  quoteEVMToMiden(params, sponsorAddress) {
    return quoteEvmToMidenWith(set, 'quoteEVMToMiden', params, sponsorAddress, getEVMToMidenQuote);
  },

  quoteEVMToMidenSend(params, sponsorAddress) {
    return quoteEvmToMidenWith(set, 'quoteEVMToMidenSend', params, sponsorAddress, getEVMToMidenSendQuote);
  },

  async executeEVMToMiden(bridgeReceiveTxId, opts) {
    const row = bridgeReceiveTxId ? await Repo.transactions.get(bridgeReceiveTxId) : undefined;
    if (bridgeReceiveTxId !== undefined && (!bridgeReceiveTxId.trim() || !row)) return;
    const tagged = row !== undefined && hasBridgeOperation(row);
    const operation = row && bridgeOperationOf(row);
    const { status, flow, quote } = get();
    if (
      tagged &&
      (!row ||
        !operation ||
        row.restoredFromBackup ||
        row.recovered ||
        row.type !== 'bridged-receive' ||
        row.extraInputs?.provider !== 'epoch' ||
        operation.sourceAttempt ||
        status !== 'quoted')
    )
      return;
    if (flow !== 'evm-to-miden' || status !== 'quoted' || !quote || !('sourceChainId' in quote.params)) {
      throw new Error('executeEVMToMiden requires a quoted EVM→Miden flow');
    }
    const sourceChainId = quote.params.sourceChainId;
    const request = latestRequest;
    let claimedOperation: BridgeOperationSnapshot | undefined;
    let relayWatch: OpenRelayJobWatch | undefined;
    let activeConnection: EvmConnection | undefined;
    let epochExecutePhase: EpochExecutePhase = 'precheck';
    let beforeSolveTermsChanged = false;
    const attemptJobIds = new Set<string>();
    try {
      if (tagged && row && operation) {
        assertOwnedEpochQuote(row, operation, quote);
        if ((await claimBridgeSourceAttempt(operation.operationId, operation.revision)) !== 'claimed') return;
        const claimedRow = await Repo.transactions.get(row.id);
        const claimed = claimedRow && bridgeOperationOf(claimedRow);
        const claimedInputs: IBridgedReceiveExtraInputs | undefined = claimedRow?.extraInputs;
        if (
          !claimedRow ||
          !claimed ||
          claimed.operationId !== operation.operationId ||
          claimed.revision === operation.revision ||
          claimed.sourceAttempt?.phase !== 'running' ||
          claimedInputs?.phase !== 'submitting' ||
          claimedInputs.evmTxHash ||
          claimedInputs.intentNonce
        )
          return;
        assertOwnedEpochQuote(claimedRow, operation, quote);
        claimedOperation = { ...operation, revision: claimed.revision };
      }
      if (tagged && request !== latestRequest) throw new Error('Bridge operation terms changed');
      set({ status: 'signing', error: null, bridgeReceiveTxId: bridgeReceiveTxId ?? null, compactWatchClosed: false });
      const inputs: IBridgedReceiveExtraInputs | undefined = row?.extraInputs;
      const reviewedAddress = operation?.review.accounts.evmAddress ?? quote.params.evmSourceAddress;
      const matchesReviewedAddress = (address: string | undefined) =>
        address?.toLowerCase() === reviewedAddress.toLowerCase();
      if (inputs?.sourceAddress !== undefined && !matchesReviewedAddress(inputs.sourceAddress)) {
        throw walletRaised(new Error('Bridge operation terms changed'));
      }
      // viem's writeContract rejects when walletClient.chain.id (Sepolia)
      // doesn't match the wallet's currently-selected chain. The WC session
      // namespace declares Sepolia but MetaMask's active chain can still be
      // anything (often mainnet) — our store's chainId mirrors the session,
      // NOT the wallet's eth_chainId. So on web we verify the active chain
      // before continuing. The native Reown session carries the target chain
      // id in every signing request, so there is no active-chain to guard.
      // A relay source (the relay address of an account of this wallet) has no external wallet and no wallet chain:
      // the relay provider sends on the source chain.
      const reviewedSource = quote.params.evmSourceAddress;
      epochExecutePhase = 'connection';
      let connection = await getEvmSourceConnection(reviewedSource, sourceChainId);
      activeConnection = connection.address && matchesReviewedAddress(connection.address) ? connection : undefined;
      // A USDCx deposit switches the web wallet to Arc or Base, so switch it back before the checks below.
      if (
        matchesReviewedAddress(connection.address) &&
        !connection.isRelay &&
        !connection.isNative &&
        connection.chainId !== sourceChainId
      ) {
        epochExecutePhase = 'switch_chain';
        await switchWebWalletChain(sourceChainId);
        epochExecutePhase = 'connection';
        connection = await getEvmSourceConnection(reviewedSource, sourceChainId);
        activeConnection = connection.address && matchesReviewedAddress(connection.address) ? connection : undefined;
      }
      if (!connection.address) {
        throw walletRaised(new Error('Connect an EVM wallet first'));
      }
      if (!matchesReviewedAddress(connection.address)) throw walletRaised(new Error('Bridge operation terms changed'));
      const sourceAddress = connection.address;
      if (!connection.isNative && connection.chainId !== sourceChainId) {
        throw walletRaised(
          new Error(
            `Wallet did not switch to the source chain (currently ${connection.chainId}). Please switch the network in your wallet and try again.`
          )
        );
      }
      epochExecutePhase = 'sdk_init';
      const allocatorUrl = inputs?.epochAllocatorUrl ?? getEpochAllocatorUrl();
      let nativeSendFailure: ReownNativeFailure | undefined;
      // Epoch SDK 2.0.1 drops the native rejection's cause when it wraps the error.
      const onNativeSendFailure = (failure: ReownNativeFailure | undefined | null) => {
        if (failure === undefined) {
          nativeSendFailure = undefined;
          return;
        }
        if (failure === null) {
          if (nativeSendFailure?.nativeOrigin !== 'request_expired') {
            nativeSendFailure = undefined;
          }
          return;
        }
        // Keep an unresolved request_expired safety state if a later request fails differently before succeeding.
        if (failure.nativeOrigin === 'request_expired' || nativeSendFailure?.nativeOrigin !== 'request_expired') {
          nativeSendFailure = failure;
        }
      };
      const sdk = await getEpochSdk({
        chainId: sourceChainId,
        allocatorUrl,
        account: reviewedAddress as `0x${string}`,
        ...relaySdkAccount(connection, reviewedSource),
        // Each relay send gives its job here before its POST: an untagged row keeps it, so a realm that closes before
        // the solve settles leaves the job for the reconciler. A write that fails stops the send before the POST.
        ...relaySdkHooks(
          connection,
          reviewedSource,
          sourceChainId,
          quote.params.evmTokenAddress,
          opts?.relayFeeFor,
          async job => {
            attemptJobIds.add(job.id);
            if (bridgeReceiveTxId && !tagged) {
              await updateBridgedReceivePhase(bridgeReceiveTxId, 'submitting', { relayJob: job });
            }
          }
        ),
        ...(connection.isNative ? { onNativeSendFailure } : {})
      });
      if (!sdk) {
        activeConnection = undefined;
        throw walletRaised(new Error('Connect an EVM wallet first'));
      }
      const assertOwnedCurrent = async () => {
        if (!claimedOperation || !row) throw new Error('Bridge operation terms changed');
        connection = await getEvmSourceConnection(reviewedSource, sourceChainId);
        const currentRow = await Repo.transactions.get(row.id);
        const currentOperation = currentRow && bridgeOperationOf(currentRow);
        const currentInputs: IBridgedReceiveExtraInputs | undefined = currentRow?.extraInputs;
        if (
          !currentRow ||
          !currentOperation ||
          currentOperation.revision !== claimedOperation.revision ||
          currentOperation.sourceAttempt?.phase !== 'running' ||
          currentInputs?.phase !== 'submitting' ||
          currentInputs.evmTxHash ||
          currentInputs.intentNonce ||
          request !== latestRequest ||
          connection.address?.toLowerCase() !== claimedOperation.review.accounts.evmAddress.toLowerCase() ||
          (!connection.isNative && connection.chainId !== sourceChainId)
        )
          throw new Error('Bridge operation terms changed');
        assertOwnedEpochQuote(currentRow, claimedOperation, quote);
      };
      if (claimedOperation) await assertOwnedCurrent();
      const buildParams = {
        ...quote.params,
        preFetchedQuote: { ...quote, params: quote.params }
      };
      // The SDK gives a send error back as its own text, so the open relay job of a send comes from this watch.
      if (connection.isRelay && isAddress(sourceAddress, { strict: false })) {
        relayWatch = watchOpenRelayJobs(sourceChainId, sourceAddress);
      }
      const assertReviewedSigner = async () => {
        beforeSolveTermsChanged = false;
        connection = await getEvmSourceConnection(reviewedSource, sourceChainId);
        if (
          !matchesReviewedAddress(connection.address) ||
          (!connection.isNative && connection.chainId !== sourceChainId)
        ) {
          activeConnection = undefined;
          beforeSolveTermsChanged = true;
          nativeSendFailure = undefined;
          throw walletRaised(new Error('Bridge operation terms changed'));
        }
        activeConnection = connection;
      };
      epochExecutePhase = 'build_intent';
      const intent = await buildEVMToMidenIntent(
        sdk,
        buildParams,
        claimedOperation ? assertOwnedCurrent : assertReviewedSigner
      );
      const nonce = intent.intentNonce ?? intent.solveResult?.nonce;
      const evmTxHash = intent.solveResult?.depositResult?.transactionHash ?? intent.solveResult?.hash;
      if (claimedOperation) {
        if (evmTxHash !== undefined && !isHash(evmTxHash)) throw new Error('Invalid bridge source identity');
        const known: Parameters<typeof recordBridgeSourceAttempt>[2] = {
          hash: evmTxHash,
          intentNonce: nonce,
          phase: evmTxHash || nonce ? undefined : 'uncertain'
        };
        const saved = await recordBridgeSourceAttempt(claimedOperation.operationId, claimedOperation.revision, known);
        if (!saved) throw new Error('Bridge source attempt changed');
        if (!intent.error && !evmTxHash && !nonce) throw new Error('Bridge source outcome is uncertain');
      }
      const solveError = intent.error;
      const nativeFailure = solveError ? nativeSendFailure : undefined;
      const unconfirmed = nativeFailure?.nativeOrigin === 'request_expired';
      if (!tagged && !unconfirmed) console.log('[epoch] EVM→Miden intent', intent);
      if (solveError) {
        const errorId = 'bridgeWalletReplyUnconfirmed';
        if (!tagged || request === latestRequest) {
          const error = unconfirmed ? errorId : solveError;
          set({ status: 'failed', intent: unconfirmed ? { ...intent, error, nativeFailure } : intent, error });
        }
        if (bridgeReceiveTxId && !tagged) {
          epochExecutePhase = 'persist_failure';
          const stranded = intent.strandedDeposit;
          // A relay send whose outcome is not known can still execute, so the row keeps its job and stays open. A
          // deposit that the lock already shows is stranded, and the stranded rule below decides.
          const openJob = stranded ? undefined : openRelayJobOf(undefined, relayWatch, attemptJobIds);
          if (openJob !== undefined) {
            await updateBridgedReceivePhase(bridgeReceiveTxId, 'submitting', { relayJob: openJob });
            return;
          }
          const params = quote.params;
          // The deposit landed but has no allocation: keep what the sponsor needs to register it again or to
          // withdraw it, so the row offers recovery instead of a plain failure (#2120).
          const epochLockedDeposit: IEpochLockedDeposit | undefined = stranded && {
            sponsorAddress: params.evmSourceAddress,
            chainId: sourceChainId,
            lockId: stranded.lockId,
            tokenAddress: stranded.tokenAddress,
            isNative: params.isNative === true,
            amount: stranded.amount,
            taskTypeString: intent.taskTypeString,
            intentData: intent.intentData,
            lockedAt: Math.floor(Date.now() / 1000)
          };
          // Keep the SDK's flattened answer and the native boundary's allowlisted observations for the crash report.
          let diagnosticCause: string | Error | undefined = solveError;
          if (nativeFailure) {
            const marked = new Error(solveError);
            if (markReownNativeFailure(marked, nativeFailure)) diagnosticCause = marked;
          } else if (beforeSolveTermsChanged) {
            diagnosticCause = walletRaised(new Error(solveError));
          } else if (intent.errorAbsenceReason === 'terms_changed' || intent.errorAbsenceReason === 'invalid_tx_hash') {
            diagnosticCause = markReownAbsenceReason(walletRaised(new Error(solveError)), intent.errorAbsenceReason);
          } else if (intent.errorAbsenceReason === 'wallet_raised') {
            diagnosticCause = walletRaised(new Error(solveError));
          } else if (intent.errorAbsenceReason === 'unmarked_object') {
            diagnosticCause = new Error(solveError);
          } else if (intent.errorAbsenceReason === 'non_object_rejection') {
            diagnosticCause = undefined;
          }
          await updateBridgedReceivePhase(bridgeReceiveTxId, 'failed', {
            ...(unconfirmed ? { errorId } : { error: solveError }),
            ...(epochLockedDeposit ? { epochLockedDeposit, epochAllocatorUrl: allocatorUrl } : {}),
            failure: {
              step: 'epoch_solve',
              origin: 'deposit_screen',
              // A relay source has no external wallet request client.
              ...(activeConnection && !activeConnection.isRelay
                ? { requestClient: activeConnection.isNative ? 'native_reown' : 'wagmi' }
                : {}),
              cause: diagnosticCause
            }
          });
        }
        return;
      }
      if (!tagged || request === latestRequest)
        set({ status: 'pending', intent, pollStartedAt: Date.now(), allocatorUrl });

      // Park the intent metadata in storage NOW — if the user closes the
      // deposit screen before its polling loop ever reports the Miden note id,
      // the consume-completion hook does a one-shot poll against this record
      // and still tags the auto-consumed note as a bridge-in.
      if (bridgeReceiveTxId) {
        epochExecutePhase = 'persist_delivering';
        await updateBridgedReceivePhase(bridgeReceiveTxId, 'delivering', {
          intentNonce: nonce,
          evmTxHash,
          ...(inputs?.epochAllocatorUrl ? {} : { epochAllocatorUrl: allocatorUrl })
        });
      }
      if (nonce) {
        epochExecutePhase = 'register_pending';
        // Amount and symbol come from the tracking row, which the deposit screen
        // wrote from the quote (the exact EVM `tokenIn`) and the token the
        // user picked. The quote's `tokenInSymbol` is the allocator's own `name`
        // for the token, and for Sepolia USDC that is the contract address.
        const trackingRow = bridgeReceiveTxId ? await Repo.transactions.get(bridgeReceiveTxId) : undefined;
        const trackingInputs: IBridgedReceiveExtraInputs | undefined =
          trackingRow?.type === 'bridged-receive' ? trackingRow.extraInputs : undefined;
        await registerPendingBridgeIn(sourceAddress, nonce, {
          provider: 'epoch',
          sourceAmount: trackingInputs?.sourceAmount,
          sourceSymbol: trackingInputs?.sourceSymbol,
          intentNonce: nonce,
          evmTxHash,
          bridgeReceiveTxId,
          epochAllocatorUrl: allocatorUrl
        }).catch(err => console.warn('[epoch] registerPendingBridgeIn failed', err));
      }
    } catch (err) {
      if (!tagged) console.error('[epoch] executeEVMToMiden failed', err);
      const message = errorMessage(err);
      if (!tagged || request === latestRequest) set({ status: 'failed', error: message });
      if (tagged) {
        if (claimedOperation)
          await recordBridgeSourceAttempt(claimedOperation.operationId, claimedOperation.revision, {
            phase: 'uncertain'
          }).catch(() => undefined);
        return;
      }
      if (bridgeReceiveTxId) {
        // A relay send whose outcome is not known can still execute: the row keeps its job and stays open, as a
        // tagged attempt does.
        const openJob = openRelayJobOf(err, relayWatch, attemptJobIds);
        if (openJob !== undefined) {
          await updateBridgedReceivePhase(bridgeReceiveTxId, 'submitting', { relayJob: openJob }).catch(
            () => undefined
          );
          return;
        }
        await updateBridgedReceivePhase(bridgeReceiveTxId, 'failed', {
          error: message,
          failure: {
            step: 'epoch_execute',
            origin: 'deposit_screen',
            epochExecutePhase,
            // A relay source has no external wallet request client.
            ...(activeConnection && !activeConnection.isRelay
              ? { requestClient: activeConnection.isNative ? 'native_reown' : 'wagmi' }
              : {}),
            cause: err
          }
        }).catch(() => undefined);
      }
    } finally {
      relayWatch?.stop();
    }
  },

  async quoteMidenToEVM(params, sponsorAddress) {
    const request = ++latestRequest;
    set({
      status: 'quoting',
      flow: 'miden-to-evm',
      error: null,
      intent: null,
      pollResults: null,
      midenNoteId: null,
      allocatorUrl: null,
      compactWatchClosed: false
    });
    try {
      const sdk = await getEpochSdk({ forMidenFlow: true });
      if (!sdk) throw new Error('Connect an EVM wallet first');
      const quote = await getCrossChainQuote(sdk, params, sponsorAddress);
      const superseded = request !== latestRequest;
      console.log(`[epoch] Miden→EVM quote${superseded ? ' (superseded)' : ''}`, quote);
      if (superseded) return;
      set({ status: 'quoted', quote });
    } catch (err) {
      const superseded = request !== latestRequest;
      console.error(`[epoch] quoteMidenToEVM failed${superseded ? ' (superseded)' : ''}`, err);
      if (superseded) return;
      set({ status: 'failed', error: errorMessage(err) });
    }
  },

  async executeMidenToEVM(opts) {
    const { status, flow, quote } = get();
    if (flow !== 'miden-to-evm' || status !== 'quoted' || !quote) {
      throw new Error('executeMidenToEVM requires a quoted Miden→EVM flow');
    }
    set({ status: 'signing', error: null, compactWatchClosed: false });
    try {
      const allocatorUrl = getEpochAllocatorUrl();
      const sdk = await getEpochSdk({ forMidenFlow: true, allocatorUrl });
      if (!sdk) throw new Error('Connect an EVM wallet first');
      const intent = await buildCrossChainIntent(sdk, {
        ...(quote as CrossChainQuote).params,
        preFetchedQuote: quote as CrossChainQuote,
        collateralType: opts?.collateralType,
        midenSourceAccount: opts?.midenSourceAccount,
        createMidenP2IDENote: opts?.createMidenP2IDENote
      });
      console.log('[epoch] Miden→EVM intent', intent);
      if (intent.error) {
        set({ status: 'failed', intent, error: intent.error });
        return;
      }
      set({ status: 'pending', intent, pollStartedAt: Date.now(), allocatorUrl });
    } catch (err) {
      console.error('[epoch] executeMidenToEVM failed', err);
      set({ status: 'failed', error: errorMessage(err) });
    }
  },

  async poll() {
    const request = latestRequest;
    if (pollInFlight === request) return;
    const { intent, flow, allocatorUrl, quote } = get();
    // The sponsor of an EVM→Miden intent is its reviewed source. A relay source has no external wallet to read.
    const source = flow === 'evm-to-miden' && quote && 'sourceChainId' in quote.params ? quote.params : undefined;
    const connection = source
      ? await getEvmSourceConnection(source.evmSourceAddress, source.sourceChainId)
      : await getEvmConnection();
    const { address } = connection;
    const nonce = intent?.intentNonce ?? intent?.solveResult?.nonce;
    if (!address || !nonce) return;
    try {
      const sdk = await getEpochSdk({
        allocatorUrl: allocatorUrl ?? undefined,
        ...relaySdkAccount(connection, source?.evmSourceAddress ?? '')
      });
      if (!sdk) return;
      // Held only across the bounded read, so a connection or SDK setup that never settles cannot hold it. A
      // poll that a reset or a quote replaced while it set up neither reads nor takes the slot.
      if (request !== latestRequest || pollInFlight === request) return;
      pollInFlight = request;
      try {
        const results = await readEpochIntentStatus(sdk, address, nonce);
        console.log('[epoch] poll', results);
        const allDone = isIntentDone(results, flow);
        // EVM→Miden fills carry the Miden-side note id as an extra field the SDK
        // type doesn't declare (the allocator JSON passes through untouched).
        const discoveredNoteId = results.map(r => firstString(r, ['midenNoteId'])).find(Boolean);
        if (flow === 'evm-to-miden' && discoveredNoteId && discoveredNoteId !== get().midenNoteId) {
          // Opportunistic: record the note id on the parked intent (and tag the
          // consume row if auto-consume already claimed it). A fact about the
          // intent, so it is recorded even when a reset replaced this poll.
          resolveBridgeInNoteId(address, nonce, discoveredNoteId).catch(err =>
            console.warn('[epoch] resolveBridgeInNoteId failed', err)
          );
        }
        if (request !== latestRequest) return;
        const failed = !allDone && isIntentFailed(results, flow);
        // A known compact expiry that is already past stops the screen's watch. It does not fail the deposit
        // or offer reclaim; a destination-chain failure still does, even while the compact can still settle.
        const compactWatchClosed = !allDone && !failed && compactExpiryElapsed(intent?.compactExpires, Date.now());
        set({
          pollResults: results,
          midenNoteId: discoveredNoteId ?? get().midenNoteId,
          status: allDone ? 'done' : failed ? 'failed' : 'pending',
          error: failed ? 'The bridge intent failed on the destination chain. Your deposit can be reclaimed.' : null,
          compactWatchClosed
        });
      } finally {
        if (pollInFlight === request) pollInFlight = undefined;
      }
    } catch (err) {
      // No answer says nothing about the intent: the deposit stays pending for the next tick.
      console.error('[epoch] poll failed', err);
    }
  },

  reset() {
    latestRequest += 1;
    set({ ...INITIAL_STATE });
  }
}));
