import { evmChainSlug } from 'lib/remote-config/chains';
import { readReownNativeFailure, type ReownNativeFailure } from 'lib/walletconnect/native-request-failure';

import { rootDiagnosticStore, safeOwnDiagnosticData } from './closed-root-diagnostics';

export {
  REOWN_NATIVE_ORIGINS,
  REOWN_WALLET_RESPONSE_CODES,
  REOWN_REQUEST_AGES,
  REOWN_PUBLICATIONS,
  REOWN_BACKGROUND_ANSWERS,
  type ReownNativeOrigin,
  type ReownWalletResponseCode,
  type ReownRequestAge,
  type ReownPublication,
  type ReownBackgroundAnswer,
  type ReownNativeFailure
} from 'lib/walletconnect/native-request-failure';

/** The routes an inbound bridge's row names as its `provider`. */
export const BRIDGE_RECEIVE_ROUTES = ['epoch', 'agglayer', 'usdcx'] as const;

/** Each step at which a writer fails an inbound bridge's row: the deposit screen's, the Epoch store's, the reconciler's. */
export const BRIDGE_RECEIVE_STEPS = [
  'provider_unavailable',
  'precheck_route',
  'precheck_balance',
  'precheck_session_chain',
  'precheck_allowance',
  'precheck_domain',
  'precheck_quote',
  'wallet_approve',
  'approve_receipt',
  'wallet_deposit',
  'deposit_receipt',
  'epoch_solve',
  'epoch_execute',
  'reconciler_receipt',
  'submission_interrupted',
  'epoch_intent_failed',
  'usdcx_mismatch_domain',
  'usdcx_mismatch_token',
  'usdcx_mismatch_recipient',
  'usdcx_mismatch_amount',
  'delivery_timed_out'
] as const;

export type BridgeReceiveFailureStep = (typeof BRIDGE_RECEIVE_STEPS)[number];

/** Whether the balance check refused the deposit for its amount or could not read the balance at all. */
export const BRIDGE_BALANCE_CHECKS = ['too_low', 'read_failed'] as const;
export type BridgeBalanceCheck = (typeof BRIDGE_BALANCE_CHECKS)[number];

/** How the reconciler knew no flow still owned an interrupted row: the origin-wide lock, or this realm's own count. */
export const BRIDGE_ORPHAN_CHECKS = ['origin_lock', 'realm_idle'] as const;
export type BridgeOrphanCheck = (typeof BRIDGE_ORPHAN_CHECKS)[number];

/** The USDCx route a row recorded; `unrecorded` when it holds none the wallet defines. */
export const BRIDGE_SOURCE_ROUTES = ['xreserve', 'cctp_executor', 'unrecorded'] as const;
export type BridgeSourceRoute = (typeof BRIDGE_SOURCE_ROUTES)[number];

export function readRecordedBridgeSourceRoute(route: unknown): BridgeSourceRoute | undefined {
  if (route === 'xreserve') return 'xreserve';
  return route === 'cctp-executor' ? 'cctp_executor' : undefined;
}

/**
 * The wallet request implementation selected for an inbound bridge approval or deposit. `relay`: the relay address of
 * an account of this wallet sent the deposit through the relay, with no external wallet.
 */
export const BRIDGE_RECEIVE_REQUEST_CLIENTS = ['native_reown', 'wagmi', 'relay'] as const;
export type BridgeReceiveRequestClient = (typeof BRIDGE_RECEIVE_REQUEST_CLIENTS)[number];

/** The wallet's closed phase when an inbound bridge row reaches `delivery_timed_out`. */
export const BRIDGE_TIMEOUT_PHASES = ['submitting', 'delivering', 'ready', 'other'] as const;
export type BridgeTimeoutPhase = (typeof BRIDGE_TIMEOUT_PHASES)[number];

/** Which timestamp field drove the delivery-window cutoff check. */
export const BRIDGE_TIMEOUT_CUTOFF_BASES = [
  'ready_at',
  'reallocated_at',
  'execute_saved_at',
  'reverted_at',
  'initiated_at'
] as const;
export type BridgeTimeoutCutoffBasis = (typeof BRIDGE_TIMEOUT_CUTOFF_BASES)[number];

/** Result of the attested-ready mint-claim check immediately before timing out a row. */
export const BRIDGE_TIMEOUT_MINT_CLAIMS = ['not_checked', 'none', 'read_failed'] as const;
export type BridgeTimeoutMintClaim = (typeof BRIDGE_TIMEOUT_MINT_CLAIMS)[number];

/** Closed presence indicator for optional bridge-row fields at timeout. */
export const BRIDGE_TIMEOUT_PRESENCE = ['present', 'absent'] as const;
export type BridgeTimeoutPresence = (typeof BRIDGE_TIMEOUT_PRESENCE)[number];

/** Closed yes/no indicator for bridge-row ownership at timeout. */
export const BRIDGE_TIMEOUT_YES_NO = ['yes', 'no'] as const;
export type BridgeTimeoutYesNo = (typeof BRIDGE_TIMEOUT_YES_NO)[number];

/** Whether a CCTP leg recorded that the burn paid Circle's forward fee. */
export const BRIDGE_TIMEOUT_CCTP_FORWARDED = ['yes', 'no', 'unrecorded'] as const;
export type BridgeTimeoutCctpForwarded = (typeof BRIDGE_TIMEOUT_CCTP_FORWARDED)[number];

/** Closed classification of Iris's last recorded `forwardState` on a CCTP leg. */
export const BRIDGE_TIMEOUT_CCTP_FORWARD_STATES = ['absent', 'pending', 'complete', 'failed', 'other'] as const;
export type BridgeTimeoutCctpForwardState = (typeof BRIDGE_TIMEOUT_CCTP_FORWARD_STATES)[number];

/** Closed presence summary of CCTP `message` and `attestation` fields at timeout. */
export const BRIDGE_TIMEOUT_CCTP_PROOFS = ['none', 'message_only', 'attestation_only', 'both'] as const;
export type BridgeTimeoutCctpProof = (typeof BRIDGE_TIMEOUT_CCTP_PROOFS)[number];

/** Closed summary of prior reverted or stalled Arc execute hashes recorded on a CCTP leg. */
export const BRIDGE_TIMEOUT_CCTP_REOPENED = ['none', 'reverted', 'stalled', 'both'] as const;
export type BridgeTimeoutCctpReopened = (typeof BRIDGE_TIMEOUT_CCTP_REOPENED)[number];

/** Closed diagnostics attached to `delivery_timed_out` reports in `walletDiagnostics`. */
export type BridgeTimeoutDiagnostics = {
  bridgeTimeoutPhase?: BridgeTimeoutPhase;
  bridgeTimeoutCutoffBasis?: BridgeTimeoutCutoffBasis;
  bridgeTimeoutMintClaim?: BridgeTimeoutMintClaim;
  bridgeTimeoutSourceHash?: BridgeTimeoutPresence;
  bridgeTimeoutOwned?: BridgeTimeoutYesNo;
  bridgeTimeoutCctpLeg?: BridgeTimeoutPresence;
  bridgeTimeoutCctpForwarded?: BridgeTimeoutCctpForwarded;
  bridgeTimeoutCctpForwardState?: BridgeTimeoutCctpForwardState;
  bridgeTimeoutCctpProof?: BridgeTimeoutCctpProof;
  bridgeTimeoutCctpExecuteHash?: BridgeTimeoutPresence;
  bridgeTimeoutCctpReopened?: BridgeTimeoutCctpReopened;
};

export const BRIDGE_TIMEOUT_DIAGNOSTIC_KEYS = [
  'bridgeTimeoutPhase',
  'bridgeTimeoutCutoffBasis',
  'bridgeTimeoutMintClaim',
  'bridgeTimeoutSourceHash',
  'bridgeTimeoutOwned',
  'bridgeTimeoutCctpLeg',
  'bridgeTimeoutCctpForwarded',
  'bridgeTimeoutCctpForwardState',
  'bridgeTimeoutCctpProof',
  'bridgeTimeoutCctpExecuteHash',
  'bridgeTimeoutCctpReopened'
] as const;

function pickClosed<const T extends readonly string[]>(value: unknown, allowed: T): T[number] | undefined {
  return allowed.find(entry => entry === value);
}

/** Filters an arbitrary timeout diagnostic object down to own data properties in the closed sets. */
export function sanitizeBridgeTimeoutDiagnostics(source: unknown): BridgeTimeoutDiagnostics {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return {};
  const result: BridgeTimeoutDiagnostics = {};
  const phase = pickClosed(safeOwnDiagnosticData(source, 'bridgeTimeoutPhase'), BRIDGE_TIMEOUT_PHASES);
  if (phase !== undefined) result.bridgeTimeoutPhase = phase;
  const cutoffBasis = pickClosed(
    safeOwnDiagnosticData(source, 'bridgeTimeoutCutoffBasis'),
    BRIDGE_TIMEOUT_CUTOFF_BASES
  );
  if (cutoffBasis !== undefined) result.bridgeTimeoutCutoffBasis = cutoffBasis;
  const mintClaim = pickClosed(safeOwnDiagnosticData(source, 'bridgeTimeoutMintClaim'), BRIDGE_TIMEOUT_MINT_CLAIMS);
  if (mintClaim !== undefined) result.bridgeTimeoutMintClaim = mintClaim;
  const sourceHash = pickClosed(safeOwnDiagnosticData(source, 'bridgeTimeoutSourceHash'), BRIDGE_TIMEOUT_PRESENCE);
  if (sourceHash !== undefined) result.bridgeTimeoutSourceHash = sourceHash;
  const owned = pickClosed(safeOwnDiagnosticData(source, 'bridgeTimeoutOwned'), BRIDGE_TIMEOUT_YES_NO);
  if (owned !== undefined) result.bridgeTimeoutOwned = owned;
  const cctpLeg = pickClosed(safeOwnDiagnosticData(source, 'bridgeTimeoutCctpLeg'), BRIDGE_TIMEOUT_PRESENCE);
  if (cctpLeg !== undefined) result.bridgeTimeoutCctpLeg = cctpLeg;
  if (cctpLeg === 'present') {
    const forwarded = pickClosed(
      safeOwnDiagnosticData(source, 'bridgeTimeoutCctpForwarded'),
      BRIDGE_TIMEOUT_CCTP_FORWARDED
    );
    if (forwarded !== undefined) result.bridgeTimeoutCctpForwarded = forwarded;
    const forwardState = pickClosed(
      safeOwnDiagnosticData(source, 'bridgeTimeoutCctpForwardState'),
      BRIDGE_TIMEOUT_CCTP_FORWARD_STATES
    );
    if (forwardState !== undefined) result.bridgeTimeoutCctpForwardState = forwardState;
    const proof = pickClosed(safeOwnDiagnosticData(source, 'bridgeTimeoutCctpProof'), BRIDGE_TIMEOUT_CCTP_PROOFS);
    if (proof !== undefined) result.bridgeTimeoutCctpProof = proof;
    const executeHash = pickClosed(
      safeOwnDiagnosticData(source, 'bridgeTimeoutCctpExecuteHash'),
      BRIDGE_TIMEOUT_PRESENCE
    );
    if (executeHash !== undefined) result.bridgeTimeoutCctpExecuteHash = executeHash;
    const reopened = pickClosed(
      safeOwnDiagnosticData(source, 'bridgeTimeoutCctpReopened'),
      BRIDGE_TIMEOUT_CCTP_REOPENED
    );
    if (reopened !== undefined) result.bridgeTimeoutCctpReopened = reopened;
  }
  return result;
}

function validateBridgeTimeoutDiagnostics(source: unknown): BridgeTimeoutDiagnostics | undefined {
  const safe = sanitizeBridgeTimeoutDiagnostics(source);
  return Object.keys(safe).length > 0 ? safe : undefined;
}

const bridgeTimeoutStore = rootDiagnosticStore(validateBridgeTimeoutDiagnostics);
export const annotateBridgeTimeout = bridgeTimeoutStore.annotate;
export const snapshotBridgeTimeout = bridgeTimeoutStore.snapshot;

/** Which code path reported a failed inbound bridge deposit write. */
export const BRIDGE_RECEIVE_FAILURE_ORIGINS = ['deposit_screen', 'reconciler'] as const;
export type BridgeReceiveFailureOrigin = (typeof BRIDGE_RECEIVE_FAILURE_ORIGINS)[number];

/** Configured EVM source network mapped from chain id; never a raw arbitrary number. */
export const BRIDGE_SOURCE_NETWORKS = [
  'ethereum',
  'optimism',
  'base',
  'arbitrum',
  'polygon',
  'robinhood',
  'arc',
  'sepolia',
  'base_sepolia',
  'arbitrum_sepolia',
  'arc_testnet',
  'other',
  'unrecorded'
] as const;
export type BridgeSourceNetwork = (typeof BRIDGE_SOURCE_NETWORKS)[number];

/** Maps a stored chain id to its closed source network label; never forwards arbitrary numbers. */
export function bridgeSourceNetworkOf(chainId: unknown): BridgeSourceNetwork {
  if (chainId === undefined || chainId === null) return 'unrecorded';
  if (typeof chainId !== 'number' || !Number.isInteger(chainId)) return 'other';
  return pickClosed(evmChainSlug(chainId)?.replace(/-/g, '_'), BRIDGE_SOURCE_NETWORKS) ?? 'other';
}

/** Closed error class behind `evm error reverted` on relayed inbound bridge failures. */
export const BRIDGE_RELAY_ERRORS = [
  'relay_reverted',
  'relay_provider_reverted',
  'evm_tx_reverted',
  'viem_reverted',
  'other'
] as const;
export type BridgeRelayError = (typeof BRIDGE_RELAY_ERRORS)[number];

/** Closed relay/source diagnostics attached in `walletDiagnostics` without changing Sentry grouping. */
export type BridgeRelayDiagnostics = {
  bridgeRelayError?: BridgeRelayError;
  bridgeReceiveFailureOrigin?: BridgeReceiveFailureOrigin;
  bridgeSourceNetwork?: BridgeSourceNetwork;
};

export const BRIDGE_RELAY_DIAGNOSTIC_KEYS = [
  'bridgeRelayError',
  'bridgeReceiveFailureOrigin',
  'bridgeSourceNetwork'
] as const;

/** Closed execution phase in `executeEVMToMiden` when an untagged Fast deposit throws at `epoch_execute`. */
export const EPOCH_EXECUTE_PHASES = [
  'precheck',
  'connection',
  'switch_chain',
  'sdk_init',
  'build_intent',
  'persist_failure',
  'persist_delivering',
  'register_pending'
] as const;
export type EpochExecutePhase = (typeof EPOCH_EXECUTE_PHASES)[number];

/** Closed HTTP, fetch, or transport error family classified from an `epoch_execute` failure cause. */
export const EPOCH_EXECUTE_TRANSPORT_ERRORS = [
  'http_4xx',
  'http_429',
  'http_5xx',
  'http_other',
  'network_fetch',
  'timeout_abort',
  'json_parse',
  'relay_unavailable',
  'none',
  'other'
] as const;
export type EpochExecuteTransportError = (typeof EPOCH_EXECUTE_TRANSPORT_ERRORS)[number];

/** Closed Epoch SDK sub-step inferred from fixed wording in `epoch_solve` and `epoch_execute` failures. */
export const EPOCH_SOLVE_SUBSTEPS = [
  'compact_data',
  'forced_withdrawal_check',
  'compact_address',
  'allowance_read',
  'wallet_batch',
  'deposit_simulate',
  'deposit_tx',
  'allocation',
  'unknown'
] as const;
export type EpochSolveSubstep = (typeof EPOCH_SOLVE_SUBSTEPS)[number];

/** Closed revert family inferred from fixed wording or error classes on reverted Epoch failures. */
export const EPOCH_SOLVE_REVERT_FAMILIES = [
  'contract_custom_error',
  'contract_revert_reason',
  'contract_revert_bare',
  'execution_reverted_unknown',
  'execution_reverted_reason',
  'insufficient_balance_or_allowance',
  'receipt_reverted',
  'simulation_reverted',
  'batch_reverted',
  'other'
] as const;
export type EpochSolveRevertFamily = (typeof EPOCH_SOLVE_REVERT_FAMILIES)[number];

/** Closed Fast (Epoch) diagnostics attached in `walletDiagnostics` without changing Sentry grouping. */
export type BridgeEpochDiagnostics = {
  epochExecutePhase?: EpochExecutePhase;
  epochExecuteTransportError?: EpochExecuteTransportError;
  epochSolveSubstep?: EpochSolveSubstep;
  epochSolveRevertFamily?: EpochSolveRevertFamily;
};

export const BRIDGE_EPOCH_DIAGNOSTIC_KEYS = [
  'epochExecutePhase',
  'epochExecuteTransportError',
  'epochSolveSubstep',
  'epochSolveRevertFamily'
] as const;

/** Filters an arbitrary Epoch diagnostic object down to own data properties in the closed sets. */
function sanitizeBridgeEpochDiagnostics(source: unknown): BridgeEpochDiagnostics {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return {};
  const result: BridgeEpochDiagnostics = {};
  const executePhase = pickClosed(safeOwnDiagnosticData(source, 'epochExecutePhase'), EPOCH_EXECUTE_PHASES);
  if (executePhase !== undefined) result.epochExecutePhase = executePhase;
  const transportError = pickClosed(
    safeOwnDiagnosticData(source, 'epochExecuteTransportError'),
    EPOCH_EXECUTE_TRANSPORT_ERRORS
  );
  if (transportError !== undefined) result.epochExecuteTransportError = transportError;
  const solveSubstep = pickClosed(safeOwnDiagnosticData(source, 'epochSolveSubstep'), EPOCH_SOLVE_SUBSTEPS);
  if (solveSubstep !== undefined) result.epochSolveSubstep = solveSubstep;
  const revertFamily = pickClosed(safeOwnDiagnosticData(source, 'epochSolveRevertFamily'), EPOCH_SOLVE_REVERT_FAMILIES);
  if (revertFamily !== undefined) result.epochSolveRevertFamily = revertFamily;
  return result;
}

function validateBridgeEpochDiagnostics(source: unknown): BridgeEpochDiagnostics | undefined {
  const safe = sanitizeBridgeEpochDiagnostics(source);
  return Object.keys(safe).length > 0 ? safe : undefined;
}

const bridgeEpochStore = rootDiagnosticStore(validateBridgeEpochDiagnostics);
export const annotateBridgeEpochDiagnostics = bridgeEpochStore.annotate;
export const snapshotBridgeEpochDiagnostics = bridgeEpochStore.snapshot;

/** Filters an arbitrary relay diagnostic object down to own data properties in the closed sets. */
export function sanitizeBridgeRelayDiagnostics(source: unknown): BridgeRelayDiagnostics {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return {};
  const result: BridgeRelayDiagnostics = {};
  const relayError = pickClosed(safeOwnDiagnosticData(source, 'bridgeRelayError'), BRIDGE_RELAY_ERRORS);
  if (relayError !== undefined) result.bridgeRelayError = relayError;
  const origin = pickClosed(
    safeOwnDiagnosticData(source, 'bridgeReceiveFailureOrigin'),
    BRIDGE_RECEIVE_FAILURE_ORIGINS
  );
  if (origin !== undefined) result.bridgeReceiveFailureOrigin = origin;
  const sourceNetwork = pickClosed(safeOwnDiagnosticData(source, 'bridgeSourceNetwork'), BRIDGE_SOURCE_NETWORKS);
  if (sourceNetwork !== undefined) result.bridgeSourceNetwork = sourceNetwork;
  return result;
}

function validateBridgeRelayDiagnostics(source: unknown): BridgeRelayDiagnostics | undefined {
  const safe = sanitizeBridgeRelayDiagnostics(source);
  return Object.keys(safe).length > 0 ? safe : undefined;
}

const bridgeRelayStore = rootDiagnosticStore(validateBridgeRelayDiagnostics);
export const annotateBridgeRelayDiagnostics = bridgeRelayStore.annotate;
export const snapshotBridgeRelayDiagnostics = bridgeRelayStore.snapshot;

/** What failed an inbound bridge's row, as its writer knows it. Only the row's crash report reads it; it is never stored. */
export interface BridgeReceiveFailureSource {
  step: BridgeReceiveFailureStep;
  /** The error the step failed with, read for its library identity alone; a failure the wallet raised has none. */
  cause?: unknown;
  balanceCheck?: BridgeBalanceCheck;
  orphanCheck?: BridgeOrphanCheck;
  sourceRoute?: BridgeSourceRoute;
  sourceNetwork?: BridgeSourceNetwork;
  origin?: BridgeReceiveFailureOrigin;
  requestClient?: BridgeReceiveRequestClient;
  epochExecutePhase?: EpochExecutePhase;
  timeout?: BridgeTimeoutDiagnostics;
}

/** What a failed inbound bridge's crash report adds: the row's route and what its writer said failed it. */
export interface BridgeReceiveFailure extends Partial<BridgeReceiveFailureSource> {
  route?: string;
}

// A registered symbol rather than a module-local set: every copy of this module in a realm reads the same mark, and a
// failure's write and its report run in one realm.
const WALLET_RAISED = Symbol.for('miden.bridge-receive.wallet-raised');

/** Marks an error raised in the wallet's own words, never an answer's: the report reads only the answer it wraps. */
export function walletRaised<E extends Error>(error: E): E {
  Object.defineProperty(error, WALLET_RAISED, { value: true });
  return error;
}

/** Closed reason why a `native_reown` bridge failure carried no `reown*` native diagnostic snapshot. */
export const REOWN_ABSENCE_REASONS = [
  'terms_changed',
  'invalid_tx_hash',
  'wallet_raised',
  'string_rejection',
  'non_object_rejection',
  'unmarked_object'
] as const;
export type ReownAbsenceReason = (typeof REOWN_ABSENCE_REASONS)[number];
type MarkedReownAbsenceReason = 'terms_changed' | 'invalid_tx_hash';

const REOWN_ABSENCE_MARKS = new WeakMap<object, MarkedReownAbsenceReason>();
const reownAbsenceStore = rootDiagnosticStore(value => pickClosed(value, REOWN_ABSENCE_REASONS));
export const annotateReownAbsenceReason = reownAbsenceStore.annotate;
export const snapshotReownAbsenceReason = reownAbsenceStore.snapshot;

/** Records a closed non-native failure reason on `error` by identity without adding enumerable fields. */
export function markReownAbsenceReason<E extends Error>(error: E, reason: MarkedReownAbsenceReason): E {
  REOWN_ABSENCE_MARKS.set(error, reason);
  return error;
}

/** Classifies why a `native_reown` bridge failure had no boundary-marked native snapshot, without reading free text. */
export function classifyReownAbsenceReason(cause: unknown): ReownAbsenceReason {
  return inspectCause(cause).reownAbsenceReason;
}

/** The library errors the report can name; `http_` is followed by the HTTP status. */
export const BRIDGE_RECEIVE_LIBRARY_ERRORS = [
  'user_rejected',
  'session_deleted',
  'no_session',
  'request_expired',
  'insufficient_funds',
  'reverted',
  'receipt_timeout',
  'timeout',
  'chain_mismatch',
  'chain_unconfigured',
  'provider_unauthorized',
  'method_unsupported',
  'provider_disconnected',
  'chain_disconnected',
  'chain_switch_failed',
  'request_invalid',
  'rpc_internal',
  'rpc_unavailable',
  'transaction_rejected',
  'rpc_limited',
  'cctp_quote_refused',
  'http_',
  'invalid_permissions',
  'unknown_rpc_error'
] as const;

type LibraryError = (typeof BRIDGE_RECEIVE_LIBRARY_ERRORS)[number];

interface Link {
  name?: string;
  code?: unknown;
  status?: unknown;
  reason?: unknown;
  text: string;
}

const MAX_LINKS = 8;
const TEXT_LIMIT = 16_384;

const REVERTED_ERRORS = new Set<unknown>([
  'RelayRevertedError',
  'ExecutionRevertedError',
  'ContractFunctionRevertedError',
  'EvmTransactionRevertedError'
]);
const TIMEOUT_ERRORS = new Set<unknown>(['TimeoutError', 'WaitForTransactionReceiptTimeoutError', 'RpcTimeoutError']);

// viem 2.55.4's chain, provider and RPC classes, each by its exact name or the EIP-1193 or JSON-RPC code it carries.
const PROVIDER_ERROR_RULES: ReadonlyArray<readonly [LibraryError, ReadonlyArray<string>, ReadonlyArray<number>]> = [
  ['chain_mismatch', ['ChainMismatchError'], []],
  ['chain_unconfigured', ['ChainNotFoundError', 'ClientChainNotConfiguredError', 'InvalidChainIdError'], []],
  ['provider_unauthorized', ['UnauthorizedProviderError'], [4100]],
  [
    'method_unsupported',
    ['UnsupportedProviderMethodError', 'MethodNotFoundRpcError', 'MethodNotSupportedRpcError'],
    [4200, -32601, -32004]
  ],
  ['provider_disconnected', ['ProviderDisconnectedError'], [4900]],
  ['chain_disconnected', ['ChainDisconnectedError'], [4901]],
  ['chain_switch_failed', ['SwitchChainError'], [4902]],
  // Not -32000: nodes answer every server fault with it, so only viem's class names invalid input.
  [
    'request_invalid',
    ['ParseRpcError', 'InvalidRequestRpcError', 'InvalidParamsRpcError', 'InvalidInputRpcError'],
    [-32700, -32600, -32602]
  ],
  ['rpc_internal', ['InternalRpcError'], [-32603]],
  ['rpc_unavailable', ['ResourceNotFoundRpcError', 'ResourceUnavailableRpcError'], [-32001, -32002]],
  ['transaction_rejected', ['TransactionRejectedRpcError'], [-32003]],
  ['rpc_limited', ['LimitExceededRpcError'], [-32005]]
];

// A wallet's own answer is read loosely, since every wallet words it its own way; a library's only as it writes it.
const USER_REJECTED =
  /\buser (?:rejected|denied|declined|cancell?ed)\b|\b(?:rejected|denied|declined|cancell?ed) by (?:the )?user\b/i;
const INSUFFICIENT_FUNDS =
  /insufficient funds|exceeds transaction sender account balance|exceeds the balance of the account/i;
const TIMED_OUT =
  /The request took too long to respond\.|Timed out while waiting for transaction with hash|^RPC "[^"\n]{0,200}" timed out after \d{1,9}ms|Transaction simulation failed after \d{1,9}ms/m;

function isRevertedLink(link: Link): boolean {
  return (
    REVERTED_ERRORS.has(link.name) ||
    /\breverted\b/i.test(link.text) ||
    (link.name === 'RelayProviderRpcError' && link.code === 3)
  );
}

// viem 2.55.4's classes and wording, the native Reown plugins' rejections, the wallet's RPC timeout and the Epoch SDK's
// simulation timeout. A user rejection comes first: viem wraps one that carries no code, as the native plugins send it,
// in an unknown RPC error.
const LIBRARY_ERROR_RULES: ReadonlyArray<readonly [LibraryError, (link: Link) => boolean]> = [
  ['cctp_quote_refused', link => link.name === 'CctpQuoteRefusedError'],
  [
    'user_rejected',
    link => link.code === 4001 || link.name === 'UserRejectedRequestError' || USER_REJECTED.test(link.text)
  ],
  ['session_deleted', link => link.text.includes('WalletConnect session was deleted')],
  ['no_session', link => link.text.includes('No WalletConnect session is connected')],
  ['request_expired', link => /\bRequest expired\b/.test(link.text)],
  ['insufficient_funds', link => link.name === 'InsufficientFundsError' || INSUFFICIENT_FUNDS.test(link.text)],
  ['reverted', isRevertedLink],
  ['receipt_timeout', link => link.name === 'WaitForTransactionReceiptTimeoutError'],
  ['timeout', link => TIMEOUT_ERRORS.has(link.name) || TIMED_OUT.test(link.text)],
  ...PROVIDER_ERROR_RULES.map(
    ([identity, names, codes]) =>
      [
        identity,
        (link: Link) =>
          (link.name !== undefined && names.includes(link.name)) ||
          (typeof link.code === 'number' && codes.includes(link.code))
      ] as const
  ),
  ['http_', link => link.name === 'HttpRequestError' || /^HTTP request failed\.$/m.test(link.text)],
  ['invalid_permissions', link => /^Invalid permissions for call\.$/m.test(link.text)],
  ['unknown_rpc_error', link => link.name === 'UnknownRpcError' || link.text.includes('An unknown RPC error occurred.')]
];

function readLink(source: object): Link {
  const field = (key: string): unknown => Reflect.get(source, key);
  const name = field('name');
  const safeName = typeof name === 'string' ? name : undefined;
  return {
    name: safeName,
    code: field('code'),
    status: field('status'),
    reason: safeName === 'RelayUnavailableError' ? safeOwnDiagnosticData(source, 'reason') : undefined,
    text: ['message', 'shortMessage', 'details']
      .map(field)
      .filter((value): value is string => typeof value === 'string')
      .join('\n')
      .slice(0, TEXT_LIMIT)
  };
}

// The cause chain, objects included: an EIP-1193 rejection's code sits on the provider's plain error object. A link the
// wallet raised is no answer, so only what it wraps is read.
function inspectCause(error: unknown): {
  chain: Link[];
  precheck: NativeSessionPrecheck | undefined;
  nativeFailure: ReownNativeFailure | undefined;
  reownAbsenceReason: ReownAbsenceReason;
} {
  const chain: Link[] = [];
  let precheck: NativeSessionPrecheck | undefined;
  let nativeFailure: ReownNativeFailure | undefined;
  let absenceMark: MarkedReownAbsenceReason | undefined;
  let absenceLeaf: Exclude<ReownAbsenceReason, MarkedReownAbsenceReason> | undefined;
  let stillUnwrapping = true;
  let readLinks = true;
  const seen = new Set<unknown>();
  let current = error;
  while (seen.size < MAX_LINKS && !seen.has(current)) {
    seen.add(current);
    if (current === null || (typeof current !== 'object' && typeof current !== 'function')) {
      if (typeof current === 'string' && readLinks && current !== '')
        chain.push({ text: current.slice(0, TEXT_LIMIT) });
      if (stillUnwrapping) {
        absenceLeaf = typeof current === 'string' ? 'string_rejection' : 'non_object_rejection';
        stillUnwrapping = false;
      }
      break;
    }
    // A thrown function can carry a WeakMap precheck mark, while link extraction stops at non-objects.
    if (typeof current === 'function') {
      readLinks = false;
      if (stillUnwrapping) {
        absenceLeaf = 'non_object_rejection';
        stillUnwrapping = false;
      }
    }
    if (precheck === undefined) precheck = SESSION_PRECHECKS.get(current);
    if (nativeFailure === undefined) nativeFailure = readReownNativeFailure(current);
    if (readLinks && absenceMark === undefined) absenceMark = REOWN_ABSENCE_MARKS.get(current);
    let raised = false;
    try {
      raised = Reflect.get(current, WALLET_RAISED) === true;
      if (readLinks && !raised) chain.push(readLink(current));
    } catch {
      // A throwing display or marker accessor skips this link without hiding an inner cause mark.
    }
    let next: unknown;
    try {
      next = Reflect.get(current, 'cause');
    } catch {
      // A throwing cause accessor ends the chain, not the report.
      if (stillUnwrapping) {
        absenceLeaf = raised ? 'wallet_raised' : 'unmarked_object';
        stillUnwrapping = false;
      }
      break;
    }
    if (stillUnwrapping) {
      if (raised) {
        absenceLeaf = 'wallet_raised';
        if (next === undefined) stillUnwrapping = false;
      } else {
        absenceLeaf = 'unmarked_object';
        stillUnwrapping = false;
      }
    }
    current = next;
  }
  return { chain, precheck, nativeFailure, reownAbsenceReason: absenceMark ?? absenceLeaf ?? 'unmarked_object' };
}

function linksOf(error: unknown): Link[] {
  return inspectCause(error).chain;
}

function parseHttpStatusNumber(link: Link): number | undefined {
  const raw =
    typeof link.status === 'number'
      ? link.status
      : (/^Status: (\d{1,3})$/m.exec(link.text)?.[1] ?? EPOCH_HEALTH_HTTP_STATUS.exec(link.text)?.[1]);
  if (raw === undefined) return undefined;
  const status = typeof raw === 'number' ? raw : Number(raw);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

function httpStatus(link: Link): string {
  const status = parseHttpStatusNumber(link);
  return status === undefined ? 'other' : String(status);
}

function relayErrorFromLinks(chain: readonly Link[]): BridgeRelayError | undefined {
  const revertedLinks = chain.filter(isRevertedLink);
  if (revertedLinks.length === 0) return undefined;
  if (revertedLinks.some(link => link.name === 'RelayRevertedError')) return 'relay_reverted';
  if (revertedLinks.some(link => link.name === 'RelayProviderRpcError' && link.code === 3)) {
    return 'relay_provider_reverted';
  }
  if (revertedLinks.some(link => link.name === 'EvmTransactionRevertedError')) return 'evm_tx_reverted';
  if (
    revertedLinks.some(link => link.name === 'ExecutionRevertedError' || link.name === 'ContractFunctionRevertedError')
  ) {
    return 'viem_reverted';
  }
  return 'other';
}

function libraryErrorFromLinks(chain: readonly Link[]): string {
  if (chain.length === 0) return 'none';
  for (const [identity, matches] of LIBRARY_ERROR_RULES) {
    const link = chain.find(matches);
    if (link !== undefined) return identity === 'http_' ? `http_${httpStatus(link)}` : identity;
  }
  return 'other';
}

const EPOCH_JSON_PARSE_TEXT =
  /\b(?:unexpected token|unexpected end of json|invalid json|json\.parse|is not valid json)\b/i;
const EPOCH_INVALID_HEALTH_TEXT = /invalid \/health response/i;
const EPOCH_PATCH_TIMEOUT_TEXT = /^Timed out (?:after \d{1,9} ms|waiting for relay (?:response from |job result ))/m;
const EPOCH_TIMEOUT_ABORT_TEXT = /\b(?:request aborted|operation was aborted|signal is aborted|etimedout)\b/i;
const EPOCH_NETWORK_FETCH_TEXT =
  /\b(?:failed to fetch|load failed|networkerror when attempting to fetch resource|fetch failed|socket hang up|econnreset|econnrefused|enotfound|eai_again|err_network)\b|Failed to fetch configuration from the API service/i;
const EPOCH_HEALTH_HTTP_STATUS = /^API service configuration lookup failed \(HTTP (\d{1,3})\)$/m;

const EPOCH_SOLVE_SUBSTEP_RULES: ReadonlyArray<
  readonly [Exclude<EpochSolveSubstep, 'unknown'>, (link: Link) => boolean]
> = [
  [
    'forced_withdrawal_check',
    link =>
      link.text.includes('Cannot solve intent: forced withdrawal status is "') ||
      /\bgetForcedWithdrawalStatus\b/.test(link.text)
  ],
  [
    'compact_address',
    link =>
      link.text.includes('API service /health has no Compact address') ||
      link.text.includes('API service /health returned an invalid Compact address') ||
      link.text.includes('No Compact address configured for chain')
  ],
  [
    'compact_data',
    link =>
      link.text.includes('Failed to fetch configuration from the API service') ||
      link.text.includes('API service configuration lookup failed') ||
      link.text.includes('API service returned an invalid /health response') ||
      link.text.includes('API service is unhealthy; configuration lookup failed') ||
      link.text.includes('API service /health has no allocator address') ||
      link.text.includes('API service /health has no arbiter address') ||
      link.text.includes('API service /health returned invalid ') ||
      link.text.includes('API service /health returned an invalid address') ||
      link.text.includes('Failed to get suggested nonce') ||
      link.text.includes('Missing nonce in response')
  ],
  [
    'allowance_read',
    link =>
      /contract function "allowance"/i.test(link.text) ||
      /\bfunctionName["']?\s*[:=]\s*["']?allowance\b/i.test(link.text)
  ],
  [
    'wallet_batch',
    link =>
      link.text.includes('executeWalletBatch requires at least one call') ||
      link.text.includes('Chain ID not supported for batching') ||
      link.text.includes('Wallet batch completed without receipts') ||
      link.text.includes('User rejected wallet batch') ||
      link.text.includes('Wallet batch failed') ||
      link.text.includes('Wallet call batch failed with status') ||
      link.text.includes('Call bundle failed with status:') ||
      /\bwallet_(?:sendCalls|getCallsStatus|getCapabilities)\b/.test(link.text)
  ],
  [
    'deposit_simulate',
    link =>
      link.name === 'EstimateGasExecutionError' ||
      /Transaction simulation failed after \d{1,9}ms:/.test(link.text) ||
      /\b(?:unable to estimate gas|gas estimation failed|eth_estimateGas)\b/i.test(link.text)
  ],
  [
    'deposit_tx',
    link =>
      link.name === 'TransactionError' ||
      link.name === 'TransactionReceiptRevertedError' ||
      link.name === 'WaitForTransactionReceiptTimeoutError' ||
      link.text.includes('walletClient.account is required for local transaction signing') ||
      /contract function "(?:approve|depositERC20AndRegister|depositNativeAndRegister)"/i.test(link.text) ||
      /\b(?:depositERC20AndRegister|depositNativeAndRegister|sendTransactionSync|waitForTransactionReceipt)\b/.test(
        link.text
      ) ||
      link.text.includes('Timed out while waiting for transaction with hash') ||
      RECEIPT_REVERTED_TEXT.test(link.text)
  ],
  [
    'allocation',
    link => link.text.includes('Failed to create allocation') || /\bNonce has already been used\b/i.test(link.text)
  ]
];

const INSUFFICIENT_BALANCE_OR_ALLOWANCE =
  /\b(?:ERC20InsufficientBalance|ERC20InsufficientAllowance|InsufficientBalance|SafeERC20FailedOperation)\b|\b(?:transfer amount exceeds (?:balance|allowance)|insufficient (?:balance|allowance))\b/i;
const COMPACT_CUSTOM_ERROR_REASON =
  /reverted with the following reason:\s{0,8}(?:AllocatedAmountExceeded|BalanceOverflow|ChainIndexOutOfRange|EmissaryAssignmentUnavailable|Expired|ForcedWithdrawalAlreadyDisabled|ForcedWithdrawalFailed|InconsistentAllocators|InsufficientPermission|InvalidAllocation|InvalidBatchAllocation|InvalidBatchDepositStructure|InvalidDepositBalanceChange|InvalidDepositTokenOrdering|InvalidEmissaryAssignment|InvalidLockTag|InvalidRegistrationProof|InvalidScope|InvalidSignature|InvalidToken|NoIdsAndAmountsProvided|Permit2CallFailed|PrematureWithdrawal|ReentrantCall|TStoreAlreadyActivated|TStoreNotSupported|TloadTestContractDeploymentFailed|UnallocatedTransfer)\b/;
const CONTRACT_REVERT_BARE = /^The contract function "[^"\n]{0,120}" reverted\.$/m;
const RECEIPT_REVERTED_TEXT = /^Transaction with hash "[^"\n]{0,80}" reverted\.$/m;
const EXECUTION_REVERTED_REASON = /Execution reverted with reason:|\bexecution reverted:\s{0,8}\S/i;
const EXECUTION_REVERTED_UNKNOWN =
  /Execution reverted for an unknown reason\.|^\s*(?:Details:\s*)?execution reverted\.?\s*$/im;

function isStructuralJsonParseLink(link: Link): boolean {
  return (
    link.name === 'SyntaxError' ||
    link.name === 'ParseRpcError' ||
    (link.name === 'RelayUnavailableError' && link.reason === 'bad_response') ||
    EPOCH_INVALID_HEALTH_TEXT.test(link.text)
  );
}

function isEpochTimeoutAbortLink(link: Link): boolean {
  return (
    TIMEOUT_ERRORS.has(link.name) ||
    link.name === 'AbortError' ||
    (link.name === 'RelayUnavailableError' && link.reason === 'timeout') ||
    TIMED_OUT.test(link.text) ||
    EPOCH_PATCH_TIMEOUT_TEXT.test(link.text) ||
    EPOCH_TIMEOUT_ABORT_TEXT.test(link.text)
  );
}

function isEpochNetworkFetchLink(link: Link): boolean {
  return (
    (link.name === 'RelayUnavailableError' && link.reason === 'network') || EPOCH_NETWORK_FETCH_TEXT.test(link.text)
  );
}

function epochExecuteTransportErrorFromLinks(chain: readonly Link[]): EpochExecuteTransportError {
  if (chain.length === 0) return 'none';
  if (chain.some(link => link.name === 'RelayUnavailableError' && link.reason === 'timeout')) return 'timeout_abort';
  if (chain.some(isStructuralJsonParseLink)) return 'json_parse';
  let hasOtherHttpStatus = false;
  for (const link of chain) {
    const status = parseHttpStatusNumber(link);
    if (status === 504 && EPOCH_PATCH_TIMEOUT_TEXT.test(link.text)) return 'timeout_abort';
    if (status === 429) return 'http_429';
    if (status !== undefined && status >= 400 && status <= 499) return 'http_4xx';
    if (status !== undefined && status >= 500 && status <= 599) return 'http_5xx';
    if (status !== undefined || typeof link.status === 'number') hasOtherHttpStatus = true;
  }
  if (chain.some(isEpochTimeoutAbortLink)) return 'timeout_abort';
  if (chain.some(link => EPOCH_JSON_PARSE_TEXT.test(link.text))) return 'json_parse';
  if (chain.some(isEpochNetworkFetchLink)) return 'network_fetch';
  if (chain.some(link => link.name === 'RelayUnavailableError')) return 'relay_unavailable';
  if (
    hasOtherHttpStatus ||
    chain.some(
      link =>
        link.name === 'HttpRequestError' ||
        /^HTTP request failed\.$/m.test(link.text) ||
        ((link.name === 'APIError' || link.name === 'RelayApiError') &&
          link.status !== undefined &&
          link.status !== null)
    )
  ) {
    return 'http_other';
  }
  return 'other';
}

function epochSolveSubstepFromLinks(chain: readonly Link[]): EpochSolveSubstep {
  for (const [substep, matches] of EPOCH_SOLVE_SUBSTEP_RULES) {
    if (chain.some(matches)) return substep;
  }
  return 'unknown';
}

function epochSolveRevertFamilyFromLinks(chain: readonly Link[]): EpochSolveRevertFamily {
  if (chain.some(link => INSUFFICIENT_BALANCE_OR_ALLOWANCE.test(link.text))) {
    return 'insufficient_balance_or_allowance';
  }
  if (
    chain.some(
      link =>
        link.text.includes('reverted with the following signature:') || COMPACT_CUSTOM_ERROR_REASON.test(link.text)
    )
  ) {
    return 'contract_custom_error';
  }
  if (
    chain.some(
      link =>
        link.name === 'EstimateGasExecutionError' || /Transaction simulation failed after \d{1,9}ms:/.test(link.text)
    )
  ) {
    return 'simulation_reverted';
  }
  if (
    chain.some(
      link =>
        link.text.includes('Call bundle failed with status:') ||
        link.text.includes('Wallet call batch failed with status')
    )
  ) {
    return 'batch_reverted';
  }
  if (chain.some(link => link.name === 'TransactionReceiptRevertedError' || RECEIPT_REVERTED_TEXT.test(link.text))) {
    return 'receipt_reverted';
  }
  if (chain.some(link => link.text.includes('reverted with the following reason:'))) {
    return 'contract_revert_reason';
  }
  if (chain.some(link => CONTRACT_REVERT_BARE.test(link.text))) {
    return 'contract_revert_bare';
  }
  if (chain.some(link => EXECUTION_REVERTED_REASON.test(link.text))) {
    return 'execution_reverted_reason';
  }
  if (chain.some(link => link.name === 'ExecutionRevertedError' || EXECUTION_REVERTED_UNKNOWN.test(link.text))) {
    return 'execution_reverted_unknown';
  }
  return 'other';
}

/** Classifies the error class behind a reverted inbound bridge failure without forwarding error text. */
export function classifyBridgeRelayError(error: unknown): BridgeRelayError | undefined {
  return relayErrorFromLinks(linksOf(error));
}

/** The library error a failure names, matched against fixed wording and error classes; its text is never returned. */
export function bridgeReceiveLibraryError(error: unknown): string {
  return libraryErrorFromLinks(linksOf(error));
}

/** The nearest boundary-marked native snapshot, independently of wallet-authored display text. */
export function bridgeReceiveNativeFailure(cause: unknown): ReownNativeFailure | undefined {
  return inspectCause(cause).nativeFailure;
}

/** Why a native session precheck refused the bridge network. Closed; never a chain id, topic, or message. */
export const NATIVE_SESSION_PRECHECK_FAILURES = ['state_unread', 'session_missing', 'chain_unapproved'] as const;

/**
 * What the add-and-switch attempt did before that refusal. Closed. `not_attempted` is no request,
 * `unsupported` is a network that could not be proposed, `rejected` is a refused request whose session state was read
 * again, `rejected_unread` is a refused request whose session state could not be read again, `unconfirmed` is requests
 * that returned while the session still had not approved the network, and `unconfirmed_unread` is those requests when
 * the session state could not be read.
 */
export const NATIVE_SESSION_PRECHECK_RECOVERIES = [
  'not_attempted',
  'unsupported',
  'rejected',
  'rejected_unread',
  'unconfirmed',
  'unconfirmed_unread'
] as const;

export type NativeSessionPrecheckFailure = (typeof NATIVE_SESSION_PRECHECK_FAILURES)[number];
export type NativeSessionPrecheckRecovery = (typeof NATIVE_SESSION_PRECHECK_RECOVERIES)[number];

export interface NativeSessionPrecheck {
  failure: NativeSessionPrecheckFailure;
  recovery: NativeSessionPrecheckRecovery;
}

// Keyed by identity, so the refusal's own fields stay the message the user sees and no caller can forge the mark.
const SESSION_PRECHECKS = new WeakMap<object, NativeSessionPrecheck>();

function readOwn(source: object, key: string): unknown {
  try {
    return Reflect.get(source, key);
  } catch {
    return undefined;
  }
}

function validateNativeSessionPrecheck(value: unknown): NativeSessionPrecheck | undefined {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const failure = NATIVE_SESSION_PRECHECK_FAILURES.find(entry => entry === readOwn(value, 'failure'));
    const recovery = NATIVE_SESSION_PRECHECK_RECOVERIES.find(entry => entry === readOwn(value, 'recovery'));
    if (failure === undefined || recovery === undefined) return undefined;
    return { failure, recovery };
  } catch {
    return undefined;
  }
}

/** Records the closed precheck fact on `error`. A second mark, or a fact outside the lists, is ignored. */
export function markNativeSessionPrecheck(error: object, fact: NativeSessionPrecheck): boolean {
  try {
    if (SESSION_PRECHECKS.has(error)) return false;
    const validated = validateNativeSessionPrecheck(fact);
    if (validated === undefined) return false;
    SESSION_PRECHECKS.set(error, Object.freeze(validated));
    return true;
  } catch {
    return false;
  }
}

/** The nearest closed precheck fact on `cause`, or none. Own properties and free text are not a fact. */
export function readNativeSessionPrecheck(cause: unknown): NativeSessionPrecheck | undefined {
  const seen = new Set<object>();
  let current = cause;
  // A thrown function is a markable object. `typeof` reports it as `function`, not `object`.
  while (
    current !== null &&
    (typeof current === 'object' || typeof current === 'function') &&
    seen.size < MAX_LINKS &&
    !seen.has(current)
  ) {
    seen.add(current);
    const fact = SESSION_PRECHECKS.get(current);
    if (fact !== undefined) return fact;
    try {
      current = Reflect.get(current, 'cause');
    } catch {
      break;
    }
  }
  return undefined;
}

const listed = (value: unknown, allowed: readonly string[]): string => pickClosed(value, allowed) ?? 'other';

/** True for the four inbound bridge steps that issue an external wallet request. */
export function isWalletRequestBridgeStep(step: string | undefined): boolean {
  return step === 'wallet_approve' || step === 'wallet_deposit' || step === 'epoch_solve' || step === 'epoch_execute';
}

function formatBridgeReceiveIdentity(
  failure: BridgeReceiveFailure,
  error: string,
  precheck: NativeSessionPrecheck | undefined
): string {
  const route = listed(failure.route, BRIDGE_RECEIVE_ROUTES);
  const step = listed(failure.step, BRIDGE_RECEIVE_STEPS);
  // Never the row's stored text: for a failure the wallet raised, that is the App's own words, not an answer.
  const requestClient =
    failure.requestClient === undefined || !isWalletRequestBridgeStep(step)
      ? ''
      : ` wallet request client ${listed(failure.requestClient, BRIDGE_RECEIVE_REQUEST_CLIENTS)};`;
  // `recovery` would drop the report: it is mnemonic context, and this sentence already holds wordlist words such as
  // `session`. The attempt's value is the recovery outcome. Labels stay outside a four-word run (redact.ts).
  const attempt =
    precheck === undefined
      ? ''
      : ` precheck ${listed(precheck.failure, NATIVE_SESSION_PRECHECK_FAILURES)}; attempt ${listed(
          precheck.recovery,
          NATIVE_SESSION_PRECHECK_RECOVERIES
        )};`;
  return `via ${route}; failed at ${step};${attempt}${requestClient} evm error ${error}`;
}

function epochDiagnosticsFromLinks(
  failure: BridgeReceiveFailure,
  chain: readonly Link[],
  libraryError: string
): BridgeEpochDiagnostics | undefined {
  if (failure.route !== 'epoch') return undefined;
  const result: BridgeEpochDiagnostics = {};
  if (failure.step === 'epoch_execute') {
    const phase = pickClosed(failure.epochExecutePhase, EPOCH_EXECUTE_PHASES);
    if (phase !== undefined) result.epochExecutePhase = phase;
    result.epochExecuteTransportError = epochExecuteTransportErrorFromLinks(chain);
    const substep = epochSolveSubstepFromLinks(chain);
    if (substep !== 'unknown') result.epochSolveSubstep = substep;
    if (libraryError === 'reverted') result.epochSolveRevertFamily = epochSolveRevertFamilyFromLinks(chain);
    return result;
  }
  if (failure.step === 'epoch_solve') {
    if (chain.length > 0) result.epochSolveSubstep = epochSolveSubstepFromLinks(chain);
    if (libraryError === 'reverted') result.epochSolveRevertFamily = epochSolveRevertFamilyFromLinks(chain);
    return Object.keys(result).length > 0 ? result : undefined;
  }
  return undefined;
}

/** Walks `failure.cause` once to produce the identity sentence and any closed relay, Epoch, or native diagnostics. */
export function describeBridgeReceiveFailure(failure: BridgeReceiveFailure): {
  identity: string;
  relayError?: BridgeRelayError;
  epochDiagnostics?: BridgeEpochDiagnostics;
  nativeFailure?: ReownNativeFailure;
  reownAbsenceReason: ReownAbsenceReason;
} {
  const { chain, precheck, nativeFailure, reownAbsenceReason } = inspectCause(failure.cause);
  const libraryError = libraryErrorFromLinks(chain);
  return {
    identity: formatBridgeReceiveIdentity(failure, libraryError, precheck),
    relayError:
      failure.requestClient === 'relay' && libraryError === 'reverted' ? relayErrorFromLinks(chain) : undefined,
    epochDiagnostics: epochDiagnosticsFromLinks(failure, chain, libraryError),
    nativeFailure,
    reownAbsenceReason
  };
}

/** `via <route>; failed at <step>; evm error <error>`, each from its closed list; the error from the cause alone. */
export function bridgeReceiveIdentity(failure: BridgeReceiveFailure): string {
  const { chain, precheck } = inspectCause(failure.cause);
  return formatBridgeReceiveIdentity(failure, libraryErrorFromLinks(chain), precheck);
}
