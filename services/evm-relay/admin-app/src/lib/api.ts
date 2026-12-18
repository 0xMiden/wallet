// The requests of the dashboard API (src/admin/contract.ts) and the checks of their answers. The page uses an answer
// only after it passed these checks, so a broken or changed Worker shows a clear error and not a wrong number.
//
// The types below mirror the wire shapes of src/admin/contract.ts. The app does not import that file: it imports the
// Worker types (Env, @cloudflare/workers-types), which do not mix with the DOM types of the page. The types here are
// the shapes AFTER the readers: for example a chain carries `controlAbsent`, and an address of a target list is lower
// case. Keep both files the same when the contract changes.
import { ApiError } from './errors';
import { ADDRESS_RE, HASH_RE, toBigInt } from './format';

const API = '/admin/api';
/** The sign-out route. It is not under API: the Worker serves the sign-in routes under /admin/auth/. */
const LOGOUT_PATH = '/admin/auth/logout';
/** A job id: the EIP-712 digest of a batch, or a digest that the swap route makes. */
const ID_RE = HASH_RE;

/** The most targets that the dashboard can set for one chain. MAX_TARGETS of src/admin/contract.ts. */
export const MAX_TARGETS = 32;
/** The most characters of the label of a target. MAX_TARGET_LABEL of src/admin/contract.ts. */
export const MAX_TARGET_LABEL = 40;
/**
 * The chain that pays every gas bridge: the relayer sends ETH on Ethereum and NEAR Intents delivers the native coin of
 * another chain. BRIDGE_SOURCE_CHAIN_ID of src/admin/contract.ts.
 */
export const BRIDGE_SOURCE_CHAIN_ID = 1;

const JOB_STATES = ['pending', 'succeeded', 'reverted', 'expired'] as const;
const JOB_KINDS = ['relay', 'approve', 'swap', 'bridge'] as const;
const BRIDGE_STATES = ['waiting', 'processing', 'delivered', 'refunded', 'failed', 'unknown'] as const;
const STEPS = ['reset', 'approve', 'swap'] as const;
const LEVELS = ['ok', 'low', 'critical'] as const;
const REASONS = ['native_is_stable', 'no_uniswap', 'no_stable_token'] as const;
const SOURCES = ['deploy', 'dashboard'] as const;
const PROVIDERS = ['access', 'google'] as const;
const COST_SOURCES = ['history', 'estimate'] as const;
const GAS_MODES = ['sponsor', 'deduct'] as const;

// ---------------------------------------------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------------------------------------------

export type JobState = (typeof JOB_STATES)[number];
export type JobKind = (typeof JOB_KINDS)[number];
/** `reset`: approve 0 first, for a token that refuses a change of a non-zero allowance. */
export type RebalanceStep = (typeof STEPS)[number];
export type FundsLevel = (typeof LEVELS)[number];
/** Why a chain has no rebalance. */
export type SwapUnavailableReason = (typeof REASONS)[number];
export type TargetsSource = (typeof SOURCES)[number];
/** `access`: Cloudflare Access. `google`: the Google sign-in of the Worker; only then the page shows Sign out. */
export type AuthProvider = (typeof PROVIDERS)[number];
export type CostSource = (typeof COST_SOURCES)[number];
/** `sponsor`: the relayer pays the gas. `deduct`: each batch pays a fee to the relayer. One mode for every chain. */
export type GasMode = (typeof GAS_MODES)[number];
/**
 * The state of a gas bridge at NEAR Intents. `waiting`: no deposit seen yet. `processing`: the delivery runs.
 * `delivered`: the relayer has the native coin on the destination chain. `refunded`: the deposit went back to the
 * relayer. `failed`: NEAR Intents reports a failure. `unknown`: the Worker could not read the state now.
 */
export type BridgeState = (typeof BRIDGE_STATES)[number];

/** Who changed the gas mode last on the dashboard, and when (milliseconds). GasModeChange of the contract. */
export interface GasModeChange {
  /** The email of the operator. */
  by: string;
  at: number;
}

/** The gas mode of the Worker (GasModeView of the contract). */
export interface GasModeView {
  /** The mode in effect: the dashboard value when one is set, else `deploy`. */
  effective: GasMode;
  /** GAS_MODE of the deploy config. */
  deploy: GasMode;
  /** `dashboard`: an operator set the mode in effect. `deploy`: GAS_MODE applies. */
  source: TargetsSource;
  /** The last change on the dashboard, a reset included. Null when no operator changed the gas mode. */
  change: GasModeChange | null;
  /** True when the deploy config has every value that `deduct` needs on every served chain. */
  deductAvailable: boolean;
  /** Null when `deductAvailable` is true. Else a sentence that names what `deduct` needs. */
  deductProblem: string | null;
}

/** POST /admin/api/gas-mode. `mode: null` removes the dashboard value, so the deploy config applies again. */
export interface GasModeRequest {
  mode: GasMode | null;
}

/** The answer of a gas mode write: the new view, and whether the change log recorded the change. */
export interface GasModeWrite {
  gasMode: GasModeView;
  /** `logged` of the answer. Null: the Worker sent no such field (not a warning). */
  logged: boolean | null;
}

/** Who set the RPC endpoint of a chain last on the dashboard, and when (milliseconds). */
export interface RpcChange {
  by: string;
  at: number;
}

/**
 * The RPC endpoint of a chain (RpcView of the contract). The Worker never sends the URL: it can hold an API key. The
 * page only knows the host.
 */
export interface RpcView {
  /** The host of the endpoint in effect, for example `base-mainnet.example.org`. */
  host: string;
  /** `dashboard`: an operator set the endpoint here. `deploy`: the deploy config gives it. */
  source: TargetsSource;
  /** True when the deploy config has an endpoint for this chain. */
  hasDeploy: boolean;
  change: RpcChange | null;
}

/** POST /admin/api/rpc. `url: null` removes the endpoint set here. */
export interface RpcRequest {
  chainId: number;
  url: string | null;
}

/** The answer of POST /admin/api/rpc. `rpc: null`: the Worker no longer serves the chain. */
export interface RpcResponse {
  chainId: number;
  rpc: RpcView | null;
  logged: boolean | null;
}

/** The actions of the change log that this page knows. The Worker can add more: the page shows them too. */
export const AUDIT_ACTIONS = [
  'chain_paused',
  'chain_resumed',
  'targets_set',
  'targets_reset',
  'gas_mode_set',
  'gas_mode_reset',
  'rpc_set',
  'rpc_removed',
  'rebalance_started',
  'gas_bridge_started'
] as const;

export type KnownAuditAction = (typeof AUDIT_ACTIONS)[number];

/** One change of the change log (AuditEntry of the contract). */
export interface AuditEntry {
  id: string;
  /** Milliseconds. */
  at: number;
  /** The email of the operator. */
  by: string;
  chainId: number | null;
  chainName: string | null;
  /** A KnownAuditAction, or an action of a newer Worker. */
  action: string;
  before: string | null;
  after: string | null;
  details: string[];
}

/** One page of the change log, newest first. */
export interface AuditPage {
  entries: AuditEntry[];
  /** The cursor of the next page, or null on the last page. */
  nextCursor: string | null;
}

/** The Google account that sends the alerts, and when an operator connected it (milliseconds). */
export interface AlertsSender {
  email: string;
  at: number;
}

/** The low-gas email alerts of the signed-in operator (AlertsView of the contract). */
export interface AlertsView {
  /** A sender is connected: the Worker can send alerts. Equal to `sender !== null`. */
  available: boolean;
  /** The choice of this operator. True by default. */
  enabled: boolean;
  /** An alert goes out when a chain has gas for this many relays or fewer. */
  thresholdRelays: number;
  /** The address that gets the alerts. */
  email: string;
  sender: AlertsSender | null;
  /** False: the Worker cannot connect a sender (it does not use Google sign-in). */
  senderSupported: boolean;
}

/** POST /admin/api/alerts. It changes only the choice of the signed-in operator. */
export interface AlertsRequest {
  enabled: boolean;
}

/** The route that connects the Google account of the signed-in operator as the sender. A top-level navigation. */
export const SENDER_LOGIN_PATH = '/admin/auth/sender/login';

export interface Auth {
  provider: AuthProvider;
}

export interface Job {
  id: string;
  state: JobState;
  txHash: string;
}

export interface Counts {
  succeeded: number;
  reverted: number;
  expired: number;
}

/** The fee terms of a relay in `deduct` mode. Amounts in base units. */
export interface Charge {
  token: string;
  amount: string;
  quotedGas: string;
  estimatedGas: string;
  estimatedCostWei: string;
}

/** The fee totals of a chain. */
export interface ChargeTotals {
  relays: number;
  estimatedCostWei: string;
  usedCostWei: string;
  taken: { token: string; amount: string }[];
}

/** Who changed a control last, and when (milliseconds). */
export interface ControlChange {
  operator: string;
  at: number;
}

/** One address that a call of a batch can go to. The address is lower case. */
export interface TargetEntry {
  address: string;
  /** 1 to MAX_TARGET_LABEL characters. Null when the operator gave none. */
  label: string | null;
}

/** The targets of a chain (ChainControlView.targets). */
export interface TargetsView {
  source: TargetsSource;
  /** True when the chain has call rules: the list can hold only addresses of `deploy`. */
  rules: boolean;
  /** The list in effect. Empty only when `deploy` is empty. */
  list: TargetEntry[];
  /** The targets of the deploy config, lower case. */
  deploy: string[];
  change: ControlChange | null;
}

/** The run-time controls of a chain (ChainControlView). */
export interface ChainControl {
  paused: boolean;
  pausedChange: ControlChange | null;
  targets: TargetsView;
}

export interface NativeBalance {
  symbol: string;
  decimals: number;
  /** Wei. */
  balance: string;
  /** The USD price of one native coin, a decimal text such as `3456.78`. Null when no price source answers. */
  priceUsd: string | null;
}

export interface TokenBalance {
  token: string;
  symbol: string;
  decimals: number;
  balance: string;
  /** A USD stablecoin: a token that a rebalance can sell. */
  stable: boolean;
  /** A rebalance of this token can start now. */
  swappable: boolean;
}

export interface GasStatus {
  level: FundsLevel;
  /** Null when the cost is not known. */
  relaysLeft: number | null;
  /** Wei. Null when neither the history nor the fee read gives a cost. */
  costPerRelayWei: string | null;
  costSource: CostSource | null;
}

export interface ChainStats {
  pending: number;
  relays: Counts;
  rebalances: Counts;
  relaysLast24h: number;
  gasSpentWei: string;
  recentRelayCostWei: string | null;
  /** Null when the Worker has no such field (older version). */
  charges: ChargeTotals | null;
}

export interface SwapAvailability {
  available: boolean;
  /** Null when `available` is true. */
  reason: SwapUnavailableReason | null;
}

interface ChainBase {
  chainId: number;
  name: string;
  /** The URL of a transaction on the explorer, without the hash. Use explorerUrl() of format.ts to make a link. */
  explorerTxUrl: string | null;
  /** The URL of an address on the explorer, without the address. */
  explorerAddressUrl: string | null;
  /**
   * Null when the Worker could not read the controls, when the control comes from a Worker older than the call
   * rules, or when the field is absent (see `controlAbsent`).
   */
  control: ChainControl | null;
  /** True when the Worker sent no `control` field (a Worker older than the controls): the page hides the controls. */
  controlAbsent: boolean;
  /** The RPC endpoint. Null: the Worker sent no `rpc` field (a Worker that cannot change endpoints). */
  rpc: RpcView | null;
}

/** A chain whose RPC or Sender did not answer. The page shows "could not check", never zero. */
export interface ChainUnavailable extends ChainBase {
  status: 'unavailable';
  unavailable: true;
}

/** A chain whose reads answered. */
export interface ChainOk extends ChainBase {
  status: 'ok';
  unavailable: false;
  native: NativeBalance;
  tokens: TokenBalance[];
  gas: GasStatus;
  stats: ChainStats;
  swap: SwapAvailability;
  /**
   * True when the native coin of the chain can be the source or the destination of a gas bridge (NEAR Intents lists
   * it and the Worker has its price). False also when the Worker sent no such field (a Worker older than the bridge).
   */
  gasBridge: boolean;
}

export type Chain = ChainOk | ChainUnavailable;

export interface Limits {
  minSwapUsd: number;
  /** The most that one gas bridge moves, in whole USD. Null: the Worker sent no such field (no gas bridge). */
  maxBridgeUsd: number | null;
  slippageBps: number;
  maxPriceDeviationBps: number;
  lowRelaysLeft: number;
  criticalRelaysLeft: number;
  quoteSeconds: number;
}

export interface Overview {
  auth: Auth;
  /** The email of the operator, lower case. */
  operator: string;
  /** The gas mode: `deduct` or `sponsor` today. Any other text is shown as it is. Equal to `gasMode.effective`. */
  mode: string;
  /** The gas mode, its source and its rules. Null: the Worker sent no `gasMode` field (a Worker that cannot change it). */
  gasMode: GasModeView | null;
  /** The low-gas email alerts of this operator. Null: the Worker sent no `alerts` field (no alerts). */
  alerts: AlertsView | null;
  relayer: string;
  revision: string;
  /** Milliseconds. */
  generatedAt: number;
  limits: Limits;
  /** Every served chain, in chain id order. */
  chains: Chain[];
}

/** The terms of a rebalance step (`approve` or `swap`). */
export interface HistoryRowDetail {
  token: string;
  amountIn: string;
  minAmountOut: string | null;
}

/** The terms of a gas bridge transfer (`bridge`, BridgeDetail of the contract). Amounts in wei. */
export interface BridgeRowDetail {
  /** The chain that receives its native coin at the relayer. */
  toChainId: number;
  /** The amount that the relayer sent, in wei of the native coin of the chain of the row. */
  amountIn: string;
  /** The lowest output of the deposit quote, in wei of the native coin of `toChainId`. */
  minAmountOut: string;
  /** The deposit address of NEAR Intents: the `to` of the transaction. */
  depositAddress: string;
}

export interface HistoryRow {
  id: string;
  kind: JobKind;
  state: JobState;
  evmAddress: string;
  txHash: string;
  nonce: number;
  attempts: number;
  createdAt: number;
  finishedAt: number | null;
  gasUsed: string | null;
  feeWei: string | null;
  operator: string | null;
  charge: Charge | null;
  /** The terms of a rebalance step. Null for any other row. */
  detail: HistoryRowDetail | null;
  /** The terms of a gas bridge transfer (the `detail` of a `bridge` row on the wire). Null for any other row. */
  bridge: BridgeRowDetail | null;
}

export interface TransactionsPage {
  chainId: number;
  pending: HistoryRow[];
  rows: HistoryRow[];
  /** The cursor of the next page, or null on the last page. */
  nextBefore: number | null;
}

export interface Quote {
  chainId: number;
  token: string;
  tokenSymbol: string;
  tokenDecimals: number;
  nativeSymbol: string;
  amountIn: string;
  amountOut: string;
  minAmountOut: string;
  poolFee: number;
  referenceOut: string;
  deviationBps: number;
  gas: { units: string; feeWei: string } | null;
  /** The last step is always `swap`. */
  steps: RebalanceStep[];
  /** Unix seconds. */
  validUntil: number;
}

export interface SwapResult {
  chainId: number;
  step: RebalanceStep;
  job: Job;
  /** `logged` of the answer. Null: no such field. */
  logged: boolean | null;
}

export interface SwapStatus {
  chainId: number;
  job: Job;
}

export interface ControlResponse {
  chainId: number;
  control: ChainControl;
  /** `logged` of the answer. Null: no such field. */
  logged: boolean | null;
}

export interface SwapQuoteRequest {
  chainId: number;
  token: string;
  amountIn: string;
}

export interface SwapRequest extends SwapQuoteRequest {
  minAmountOut: string;
}

export interface PauseRequest {
  chainId: number;
  paused: boolean;
}

export interface TargetsRequest {
  chainId: number;
  /** Null removes the list of the operators, so the deploy config applies again. */
  targets: TargetEntry[] | null;
}

/** POST /admin/api/bridge/quote. The relayer is always the recipient: no request names an address. */
export interface BridgeQuoteRequest {
  /** The chain that pays: the relayer sends its native coin there. */
  fromChainId: number;
  /** The chain that receives its native coin at the relayer. Not `fromChainId`. */
  toChainId: number;
  /** In wei of the native coin of `fromChainId`. */
  amountIn: string;
}

/** The quote of a gas bridge (BridgeQuoteResponse of the contract). */
export interface BridgeQuote {
  fromChainId: number;
  toChainId: number;
  fromSymbol: string;
  toSymbol: string;
  amountIn: string;
  /** The quoted output, in wei of the native coin of `toChainId`. */
  amountOut: string;
  /** The lowest output that NEAR Intents delivers for this quote, in wei. The bridge request sends it back. */
  minAmountOut: string;
  /** The output that the Worker's own prices give for `amountIn`, in wei of the native coin of `toChainId`. */
  referenceOut: string;
  /** `amountOut` against `referenceOut`, in basis points. Negative: the bridge pays less than the reference. */
  deviationBps: number;
  /** The time that NEAR Intents expects for the delivery, in seconds. */
  timeEstimateSeconds: number;
  /** The gas of the transfer on `fromChainId` and its cost at the current fee, in wei. Null with no estimate. */
  gas: { units: string; feeWei: string } | null;
  /** Unix seconds. The page reads a new quote after it. */
  validUntil: number;
}

/** POST /admin/api/bridge. `minAmountOut`: the minimum of the quote that the operator saw. */
export interface BridgeRequest extends BridgeQuoteRequest {
  minAmountOut: string;
}

/** The answer of POST /admin/api/bridge (BridgeResponse of the contract). */
export interface BridgeResult {
  fromChainId: number;
  toChainId: number;
  /** The address on `fromChainId` that NEAR Intents gave for this bridge. The transfer of the relayer goes there. */
  depositAddress: string;
  /** The lowest output of the deposit quote, in wei of the native coin of `toChainId`. */
  minAmountOut: string;
  /** The transfer of the relayer on `fromChainId`. fetchSwapStatus reads its state. */
  job: Job;
  /** `logged` of the answer. Null: no such field. */
  logged: boolean | null;
}

/** The answer of GET /admin/api/bridge/status (BridgeStatusResponse of the contract). */
export interface BridgeStatus {
  depositAddress: string;
  state: BridgeState;
  /** The delivered amount, in wei of the native coin of the destination chain. Null until NEAR Intents reports it. */
  amountOut: string | null;
  /** The hash of the delivery on the destination chain. Null until NEAR Intents reports one. */
  destinationTxHash: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Readers.
// ---------------------------------------------------------------------------------------------------------------

/** An answer with a field that the readers refuse. `message` is the path of the field. */
export class ShapeError extends Error {}

/**
 * The control of a Worker older than the call rules: its targets have no `rules`, and a null list meant "any
 * contract". The page cannot show such a control correctly, so it shows that it could not read the control.
 */
class OldControlError extends ShapeError {}

/** True after the console got the OldControlError message once: the overview comes again every few seconds. */
let oldControlReported = false;

function check(condition: boolean, path: string): asserts condition {
  if (!condition) throw new ShapeError(path);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!isObject(value)) throw new ShapeError(path);
  return value;
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new ShapeError(path);
  return value;
}

function amount(value: unknown, path: string): string {
  if (typeof value !== 'string' || toBigInt(value) === null) throw new ShapeError(path);
  return value;
}

function amountOrNull(value: unknown, path: string): string | null {
  return value === null ? null : amount(value, path);
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new ShapeError(path);
  return value;
}

function integer(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new ShapeError(path);
  return value;
}

function decimals(value: unknown, path: string): number {
  const result = integer(value, path);
  check(result >= 0 && result <= 36, path);
  return result;
}

function hex(value: unknown, pattern: RegExp, path: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new ShapeError(path);
  return value;
}

function urlOrNull(value: unknown, path: string): string | null {
  if (value === null) return null;
  return text(value, path);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  const found = allowed.find(item => item === value);
  if (found === undefined) throw new ShapeError(path);
  return found;
}

function readJob(value: unknown, path: string): Job {
  const job = object(value, path);
  return {
    id: hex(job.id, ID_RE, `${path}.id`),
    state: oneOf(job.state, JOB_STATES, `${path}.state`),
    txHash: hex(job.txHash, HASH_RE, `${path}.txHash`)
  };
}

function readCounts(value: unknown, path: string): Counts {
  const counts = object(value, path);
  return {
    succeeded: integer(counts.succeeded, `${path}.succeeded`),
    reverted: integer(counts.reverted, `${path}.reverted`),
    expired: integer(counts.expired, `${path}.expired`)
  };
}

/** The fee terms of a relay in `deduct` mode. A Worker without the field gives none. */
function readCharge(value: unknown, path: string): Charge | null {
  if (value === null || value === undefined) return null;
  const charge = object(value, path);
  return {
    token: hex(charge.token, ADDRESS_RE, `${path}.token`),
    amount: amount(charge.amount, `${path}.amount`),
    quotedGas: amount(charge.quotedGas, `${path}.quotedGas`),
    estimatedGas: amount(charge.estimatedGas, `${path}.estimatedGas`),
    estimatedCostWei: amount(charge.estimatedCostWei, `${path}.estimatedCostWei`)
  };
}

/** The fee totals of a chain. A Worker without the field gives none. */
function readChargeTotals(value: unknown, path: string): ChargeTotals | null {
  if (value === null || value === undefined) return null;
  const totals = object(value, path);
  return {
    relays: integer(totals.relays, `${path}.relays`),
    estimatedCostWei: amount(totals.estimatedCostWei, `${path}.estimatedCostWei`),
    usedCostWei: amount(totals.usedCostWei, `${path}.usedCostWei`),
    taken: list(totals.taken, `${path}.taken`).map((item, i) => {
      const entry = object(item, `${path}.taken[${i}]`);
      return {
        token: hex(entry.token, ADDRESS_RE, `${path}.taken[${i}].token`),
        amount: amount(entry.amount, `${path}.taken[${i}].amount`)
      };
    })
  };
}

function readChange(value: unknown, path: string): ControlChange | null {
  if (value === null) return null;
  const change = object(value, path);
  return { operator: text(change.operator, `${path}.operator`), at: integer(change.at, `${path}.at`) };
}

/** An address of a target list. The Worker stores it in lower case; the page compares it in lower case. */
function target(value: unknown, path: string): string {
  return hex(value, ADDRESS_RE, path).toLowerCase();
}

/**
 * The run-time controls of a chain (ChainControlView). Every field must be there: a broken answer raises an error.
 * A control with no `rules` comes from a Worker older than the call rules: it raises OldControlError.
 */
export function readControl(value: unknown, path = 'control'): ChainControl {
  const control = object(value, path);
  check(typeof control.paused === 'boolean', `${path}.paused`);
  const targets = object(control.targets, `${path}.targets`);
  if (!('rules' in targets) || targets.rules === undefined) throw new OldControlError(`${path}.targets.rules`);
  check(typeof targets.rules === 'boolean', `${path}.targets.rules`);
  const source = oneOf(targets.source, SOURCES, `${path}.targets.source`);
  const entries = list(targets.list, `${path}.targets.list`).map((item, i) => {
    const entry = object(item, `${path}.targets.list[${i}]`);
    const label = entry.label === null ? null : text(entry.label, `${path}.targets.list[${i}].label`);
    check(label === null || label.length > 0, `${path}.targets.list[${i}].label`);
    return { address: target(entry.address, `${path}.targets.list[${i}].address`), label };
  });
  const deploy = list(targets.deploy, `${path}.targets.deploy`).map((item, i) =>
    target(item, `${path}.targets.deploy[${i}]`)
  );
  // The list in effect is empty only when the deploy config has no target. The dashboard sets 1 to MAX_TARGETS.
  check(entries.length > 0 || deploy.length === 0, `${path}.targets.list`);
  check(source !== 'dashboard' || (entries.length > 0 && entries.length <= MAX_TARGETS), `${path}.targets.list`);
  return {
    paused: control.paused === true,
    pausedChange: readChange(control.pausedChange, `${path}.pausedChange`),
    targets: {
      source,
      rules: targets.rules === true,
      list: entries,
      deploy,
      change: readChange(targets.change, `${path}.targets.change`)
    }
  };
}

/**
 * The control of an overview chain. A Worker without the field (an older version) gives none, and the page hides the
 * controls. Null: the Worker could not read the controls of the chain, or the control comes from a Worker older than
 * the call rules. The page then says that it could not read the controls.
 */
function readChainControl(
  chain: Record<string, unknown>,
  path: string
): { control: ChainControl | null; controlAbsent: boolean } {
  if (!('control' in chain) || chain.control === undefined) return { control: null, controlAbsent: true };
  if (chain.control === null) return { control: null, controlAbsent: false };
  try {
    return { control: readControl(chain.control, path), controlAbsent: false };
  } catch (error) {
    if (!(error instanceof OldControlError)) throw error;
    if (!oldControlReported) {
      oldControlReported = true;
      console.error(`The control of the Worker has no call rules field (${error.message}). Deploy the new Worker.`);
    }
    return { control: null, controlAbsent: false };
  }
}

/** `logged` of a write answer: true or false, else null (the field is not there). */
export function readLogged(body: Record<string, unknown>): boolean | null {
  return typeof body.logged === 'boolean' ? body.logged : null;
}

/**
 * The RPC endpoint of a chain (RpcView). The host is not empty, and an endpoint from the deploy config needs a deploy
 * endpoint.
 */
export function readRpcView(value: unknown, path = 'rpc'): RpcView {
  const view = object(value, path);
  const host = text(view.host, `${path}.host`);
  check(host.length > 0, `${path}.host`);
  const source = oneOf(view.source, SOURCES, `${path}.source`);
  check(typeof view.hasDeploy === 'boolean', `${path}.hasDeploy`);
  const hasDeploy = view.hasDeploy === true;
  check(source === 'dashboard' || hasDeploy, `${path}.hasDeploy`);
  let change: RpcChange | null = null;
  if (view.change !== null) {
    const raw = object(view.change, `${path}.change`);
    const by = text(raw.by, `${path}.change.by`);
    check(by.length > 0, `${path}.change.by`);
    change = { by, at: integer(raw.at, `${path}.change.at`) };
  }
  return { host, source, hasDeploy, change };
}

/** The `rpc` field of an overview chain. No field: a Worker older than the endpoint setting (null). */
function readChainRpc(chain: Record<string, unknown>, path: string): RpcView | null {
  if (!('rpc' in chain) || chain.rpc === undefined) return null;
  return readRpcView(chain.rpc, path);
}

/** The answer of POST /admin/api/rpc. */
export function readRpcResponse(value: unknown): RpcResponse {
  const body = object(value, 'rpcResponse');
  return {
    chainId: integer(body.chainId, 'rpcResponse.chainId'),
    rpc: body.rpc === null ? null : readRpcView(body.rpc, 'rpcResponse.rpc'),
    logged: readLogged(body)
  };
}

function readAuditEntry(value: unknown, path: string): AuditEntry {
  const entry = object(value, path);
  const id = text(entry.id, `${path}.id`);
  check(id.length > 0, `${path}.id`);
  const action = text(entry.action, `${path}.action`);
  check(action.length > 0, `${path}.action`);
  return {
    id,
    at: integer(entry.at, `${path}.at`),
    by: text(entry.by, `${path}.by`),
    chainId: entry.chainId === null ? null : integer(entry.chainId, `${path}.chainId`),
    chainName: entry.chainName === null ? null : text(entry.chainName, `${path}.chainName`),
    action,
    before: entry.before === null ? null : text(entry.before, `${path}.before`),
    after: entry.after === null ? null : text(entry.after, `${path}.after`),
    details: list(entry.details, `${path}.details`).map((item, i) => text(item, `${path}.details[${i}]`))
  };
}

/** The answer of GET /admin/api/audit. */
export function readAuditPage(value: unknown): AuditPage {
  const body = object(value, 'audit');
  const cursor = body.nextCursor === null ? null : text(body.nextCursor, 'audit.nextCursor');
  check(cursor === null || cursor.length > 0, 'audit.nextCursor');
  return {
    entries: list(body.entries, 'audit.entries').map((item, i) => readAuditEntry(item, `audit.entries[${i}]`)),
    nextCursor: cursor
  };
}

/** The low-gas email alerts (AlertsView). */
export function readAlertsView(value: unknown, path = 'alerts'): AlertsView {
  const view = object(value, path);
  check(typeof view.available === 'boolean', `${path}.available`);
  check(typeof view.enabled === 'boolean', `${path}.enabled`);
  const thresholdRelays = integer(view.thresholdRelays, `${path}.thresholdRelays`);
  check(thresholdRelays >= 0, `${path}.thresholdRelays`);
  check(typeof view.senderSupported === 'boolean', `${path}.senderSupported`);
  let sender: AlertsSender | null = null;
  if (view.sender !== null) {
    const raw = object(view.sender, `${path}.sender`);
    const email = text(raw.email, `${path}.sender.email`);
    check(email.length > 0, `${path}.sender.email`);
    sender = { email, at: integer(raw.at, `${path}.sender.at`) };
  }
  // A sender is there exactly when the Worker can send alerts.
  check((view.available === true) === (sender !== null), `${path}.available`);
  return {
    available: view.available === true,
    enabled: view.enabled === true,
    thresholdRelays,
    email: text(view.email, `${path}.email`),
    sender,
    senderSupported: view.senderSupported === true
  };
}

/** The `alerts` field of the overview. No field: a Worker older than the alerts (null). */
function readOverviewAlerts(body: Record<string, unknown>): AlertsView | null {
  if (!('alerts' in body) || body.alerts === undefined) return null;
  return readAlertsView(body.alerts, 'overview.alerts');
}

/** The answer of POST /admin/api/alerts. */
export function readAlertsResponse(value: unknown): AlertsView {
  const body = object(value, 'alertsResponse');
  return readAlertsView(body.alerts, 'alertsResponse.alerts');
}

function readChain(value: unknown, path: string): Chain {
  const chain = object(value, path);
  const identity = {
    chainId: integer(chain.chainId, `${path}.chainId`),
    name: text(chain.name, `${path}.name`),
    explorerTxUrl: urlOrNull(chain.explorerTxUrl, `${path}.explorerTxUrl`),
    explorerAddressUrl: urlOrNull(chain.explorerAddressUrl, `${path}.explorerAddressUrl`),
    ...readChainControl(chain, `${path}.control`),
    rpc: readChainRpc(chain, `${path}.rpc`)
  };
  if (chain.status === 'unavailable') return { ...identity, status: 'unavailable', unavailable: true };
  check(chain.status === 'ok', `${path}.status`);
  const native = object(chain.native, `${path}.native`);
  const gas = object(chain.gas, `${path}.gas`);
  const stats = object(chain.stats, `${path}.stats`);
  const swap = object(chain.swap, `${path}.swap`);
  const tokens = list(chain.tokens, `${path}.tokens`).map((item, i) => {
    const token = object(item, `${path}.tokens[${i}]`);
    return {
      token: hex(token.token, ADDRESS_RE, `${path}.tokens[${i}].token`),
      symbol: text(token.symbol, `${path}.tokens[${i}].symbol`),
      decimals: decimals(token.decimals, `${path}.tokens[${i}].decimals`),
      balance: amount(token.balance, `${path}.tokens[${i}].balance`),
      stable: token.stable === true,
      swappable: token.swappable === true
    };
  });
  check(swap.available === true || swap.available === false, `${path}.swap.available`);
  return {
    ...identity,
    status: 'ok',
    unavailable: false,
    native: {
      symbol: text(native.symbol, `${path}.native.symbol`),
      decimals: decimals(native.decimals, `${path}.native.decimals`),
      balance: amount(native.balance, `${path}.native.balance`),
      priceUsd: native.priceUsd === null ? null : text(native.priceUsd, `${path}.native.priceUsd`)
    },
    tokens,
    gas: {
      level: oneOf(gas.level, LEVELS, `${path}.gas.level`),
      relaysLeft: gas.relaysLeft === null ? null : integer(gas.relaysLeft, `${path}.gas.relaysLeft`),
      costPerRelayWei: amountOrNull(gas.costPerRelayWei, `${path}.gas.costPerRelayWei`),
      costSource: gas.costSource === null ? null : oneOf(gas.costSource, COST_SOURCES, `${path}.gas.costSource`)
    },
    stats: {
      pending: integer(stats.pending, `${path}.stats.pending`),
      relays: readCounts(stats.relays, `${path}.stats.relays`),
      rebalances: readCounts(stats.rebalances, `${path}.stats.rebalances`),
      relaysLast24h: integer(stats.relaysLast24h, `${path}.stats.relaysLast24h`),
      gasSpentWei: amount(stats.gasSpentWei, `${path}.stats.gasSpentWei`),
      recentRelayCostWei: amountOrNull(stats.recentRelayCostWei, `${path}.stats.recentRelayCostWei`),
      charges: readChargeTotals(stats.charges, `${path}.stats.charges`)
    },
    swap: {
      available: swap.available === true,
      reason: swap.available === true ? null : oneOf(swap.reason, REASONS, `${path}.swap.reason`)
    },
    gasBridge: readGasBridge(chain, `${path}.gasBridge`)
  };
}

/** `gasBridge` of an overview chain. No field: a Worker older than the gas bridge (false). */
function readGasBridge(chain: Record<string, unknown>, path: string): boolean {
  if (!('gasBridge' in chain) || chain.gasBridge === undefined) return false;
  check(typeof chain.gasBridge === 'boolean', path);
  return chain.gasBridge === true;
}

/** `limits.maxBridgeUsd` of the overview. No field: a Worker older than the gas bridge (null). */
function readMaxBridgeUsd(limits: Record<string, unknown>): number | null {
  if (!('maxBridgeUsd' in limits) || limits.maxBridgeUsd === undefined) return null;
  const value = integer(limits.maxBridgeUsd, 'limits.maxBridgeUsd');
  check(value > 0, 'limits.maxBridgeUsd');
  return value;
}

/**
 * The sign-in provider of the session. A Worker older than Google sign-in has no `auth` field: its provider is
 * Cloudflare Access. When the field is there, it must have a known provider.
 */
export function readAuth(value: unknown, path = 'auth'): Auth {
  if (value === undefined) return { provider: 'access' };
  const auth = object(value, path);
  return { provider: oneOf(auth.provider, PROVIDERS, `${path}.provider`) };
}

function readGasModeChange(value: unknown, path: string): GasModeChange | null {
  if (value === null) return null;
  const change = object(value, path);
  const by = text(change.by, `${path}.by`);
  check(by.length > 0, `${path}.by`);
  return { by, at: integer(change.at, `${path}.at`) };
}

/**
 * The gas mode of the Worker (GasModeView). Every field must be there, and the fields must agree: a mode from the
 * deploy config is the deploy value, and `deductProblem` is there exactly when `deduct` is not available.
 */
export function readGasModeView(value: unknown, path = 'gasMode'): GasModeView {
  const view = object(value, path);
  const effective = oneOf(view.effective, GAS_MODES, `${path}.effective`);
  const deploy = oneOf(view.deploy, GAS_MODES, `${path}.deploy`);
  const source = oneOf(view.source, SOURCES, `${path}.source`);
  check(source === 'dashboard' || effective === deploy, `${path}.effective`);
  check(typeof view.deductAvailable === 'boolean', `${path}.deductAvailable`);
  const deductAvailable = view.deductAvailable === true;
  const deductProblem = view.deductProblem === null ? null : text(view.deductProblem, `${path}.deductProblem`);
  check(deductAvailable === (deductProblem === null), `${path}.deductProblem`);
  check(deductProblem === null || deductProblem.length > 0, `${path}.deductProblem`);
  return {
    effective,
    deploy,
    source,
    change: readGasModeChange(view.change, `${path}.change`),
    deductAvailable,
    deductProblem
  };
}

/**
 * The gas mode of the overview. A Worker with no `gasMode` field is older than the gas mode setting: null, and the
 * page shows the mode without a change. With the field, `mode` must be the mode in effect.
 */
function readOverviewGasMode(body: Record<string, unknown>): GasModeView | null {
  if (!('gasMode' in body) || body.gasMode === undefined) return null;
  const view = readGasModeView(body.gasMode, 'overview.gasMode');
  check(body.mode === view.effective, 'overview.mode');
  return view;
}

/** The answer of POST /admin/api/gas-mode (GasModeResponse). */
export function readGasModeResponse(value: unknown): GasModeView {
  const body = object(value, 'gasModeResponse');
  return readGasModeView(body.gasMode, 'gasModeResponse.gasMode');
}

/** The answer of POST /admin/api/gas-mode with its `logged` field. */
export function readGasModeWrite(value: unknown): GasModeWrite {
  const body = object(value, 'gasModeResponse');
  return { gasMode: readGasModeResponse(body), logged: readLogged(body) };
}

export function readOverview(value: unknown): Overview {
  const body = object(value, 'overview');
  const limits = object(body.limits, 'overview.limits');
  return {
    auth: readAuth(body.auth, 'overview.auth'),
    operator: text(body.operator, 'overview.operator'),
    mode: text(body.mode, 'overview.mode'),
    gasMode: readOverviewGasMode(body),
    alerts: readOverviewAlerts(body),
    relayer: hex(body.relayer, ADDRESS_RE, 'overview.relayer'),
    revision: text(body.revision, 'overview.revision'),
    generatedAt: integer(body.generatedAt, 'overview.generatedAt'),
    limits: {
      minSwapUsd: integer(limits.minSwapUsd, 'limits.minSwapUsd'),
      maxBridgeUsd: readMaxBridgeUsd(limits),
      slippageBps: integer(limits.slippageBps, 'limits.slippageBps'),
      maxPriceDeviationBps: integer(limits.maxPriceDeviationBps, 'limits.maxPriceDeviationBps'),
      lowRelaysLeft: integer(limits.lowRelaysLeft, 'limits.lowRelaysLeft'),
      criticalRelaysLeft: integer(limits.criticalRelaysLeft, 'limits.criticalRelaysLeft'),
      quoteSeconds: integer(limits.quoteSeconds, 'limits.quoteSeconds')
    },
    chains: list(body.chains, 'overview.chains').map((chain, i) => readChain(chain, `overview.chains[${i}]`))
  };
}

/** The detail of a rebalance step (RebalanceDetail of the contract). */
function readRebalanceDetail(detail: Record<string, unknown>, path: string): HistoryRowDetail {
  return {
    token: hex(detail.token, ADDRESS_RE, `${path}.token`),
    amountIn: amount(detail.amountIn, `${path}.amountIn`),
    minAmountOut: amountOrNull(detail.minAmountOut, `${path}.minAmountOut`)
  };
}

/** The detail of a gas bridge transfer (BridgeDetail of the contract). */
function readBridgeDetail(detail: Record<string, unknown>, path: string): BridgeRowDetail {
  return {
    toChainId: integer(detail.toChainId, `${path}.toChainId`),
    amountIn: amount(detail.amountIn, `${path}.amountIn`),
    minAmountOut: amount(detail.minAmountOut, `${path}.minAmountOut`),
    depositAddress: hex(detail.depositAddress, ADDRESS_RE, `${path}.depositAddress`)
  };
}

function readRow(value: unknown, path: string): HistoryRow {
  const row = object(value, path);
  const kind = oneOf(row.kind, JOB_KINDS, `${path}.kind`);
  const detail = row.detail === null || row.detail === undefined ? null : object(row.detail, `${path}.detail`);
  // The wire has one `detail` field: a BridgeDetail for a `bridge` row, else a RebalanceDetail.
  const bridge = kind === 'bridge' && detail !== null ? readBridgeDetail(detail, `${path}.detail`) : null;
  const rebalance = kind !== 'bridge' && detail !== null ? readRebalanceDetail(detail, `${path}.detail`) : null;
  return {
    id: hex(row.id, ID_RE, `${path}.id`),
    kind,
    state: oneOf(row.state, JOB_STATES, `${path}.state`),
    evmAddress: hex(row.evmAddress, ADDRESS_RE, `${path}.evmAddress`),
    txHash: hex(row.txHash, HASH_RE, `${path}.txHash`),
    nonce: integer(row.nonce, `${path}.nonce`),
    attempts: integer(row.attempts, `${path}.attempts`),
    createdAt: integer(row.createdAt, `${path}.createdAt`),
    finishedAt: row.finishedAt === null ? null : integer(row.finishedAt, `${path}.finishedAt`),
    gasUsed: amountOrNull(row.gasUsed, `${path}.gasUsed`),
    feeWei: amountOrNull(row.feeWei, `${path}.feeWei`),
    operator: row.operator === null ? null : text(row.operator, `${path}.operator`),
    charge: readCharge(row.charge, `${path}.charge`),
    detail: rebalance,
    bridge
  };
}

export function readTransactions(value: unknown): TransactionsPage {
  const body = object(value, 'transactions');
  return {
    chainId: integer(body.chainId, 'transactions.chainId'),
    pending: list(body.pending, 'transactions.pending').map((row, i) => readRow(row, `pending[${i}]`)),
    rows: list(body.rows, 'transactions.rows').map((row, i) => readRow(row, `rows[${i}]`)),
    nextBefore: body.nextBefore === null ? null : integer(body.nextBefore, 'transactions.nextBefore')
  };
}

export function readQuote(value: unknown): Quote {
  const body = object(value, 'quote');
  const gas = body.gas === null ? null : object(body.gas, 'quote.gas');
  const steps = list(body.steps, 'quote.steps').map((step, i) => oneOf(step, STEPS, `quote.steps[${i}]`));
  check(steps.length > 0 && steps[steps.length - 1] === 'swap', 'quote.steps');
  return {
    chainId: integer(body.chainId, 'quote.chainId'),
    token: hex(body.token, ADDRESS_RE, 'quote.token'),
    tokenSymbol: text(body.tokenSymbol, 'quote.tokenSymbol'),
    tokenDecimals: decimals(body.tokenDecimals, 'quote.tokenDecimals'),
    nativeSymbol: text(body.nativeSymbol, 'quote.nativeSymbol'),
    amountIn: amount(body.amountIn, 'quote.amountIn'),
    amountOut: amount(body.amountOut, 'quote.amountOut'),
    minAmountOut: amount(body.minAmountOut, 'quote.minAmountOut'),
    poolFee: integer(body.poolFee, 'quote.poolFee'),
    referenceOut: amount(body.referenceOut, 'quote.referenceOut'),
    deviationBps: integer(body.deviationBps, 'quote.deviationBps'),
    gas:
      gas === null
        ? null
        : { units: amount(gas.units, 'quote.gas.units'), feeWei: amount(gas.feeWei, 'quote.gas.feeWei') },
    steps,
    validUntil: integer(body.validUntil, 'quote.validUntil')
  };
}

export function readSwap(value: unknown): SwapResult {
  const body = object(value, 'swap');
  return {
    chainId: integer(body.chainId, 'swap.chainId'),
    step: oneOf(body.step, STEPS, 'swap.step'),
    job: readJob(body.job, 'swap.job'),
    logged: readLogged(body)
  };
}

export function readSwapStatus(value: unknown): SwapStatus {
  const body = object(value, 'status');
  return { chainId: integer(body.chainId, 'status.chainId'), job: readJob(body.job, 'status.job') };
}

/** The answer of POST /admin/api/bridge/quote. The two chains must differ, and the minimum is not above the output. */
export function readBridgeQuote(value: unknown): BridgeQuote {
  const body = object(value, 'bridgeQuote');
  const gas = body.gas === null ? null : object(body.gas, 'bridgeQuote.gas');
  const fromChainId = integer(body.fromChainId, 'bridgeQuote.fromChainId');
  const toChainId = integer(body.toChainId, 'bridgeQuote.toChainId');
  check(fromChainId !== toChainId, 'bridgeQuote.toChainId');
  const amountOut = amount(body.amountOut, 'bridgeQuote.amountOut');
  const minAmountOut = amount(body.minAmountOut, 'bridgeQuote.minAmountOut');
  check(BigInt(minAmountOut) <= BigInt(amountOut), 'bridgeQuote.minAmountOut');
  const timeEstimateSeconds = integer(body.timeEstimateSeconds, 'bridgeQuote.timeEstimateSeconds');
  check(timeEstimateSeconds >= 0, 'bridgeQuote.timeEstimateSeconds');
  return {
    fromChainId,
    toChainId,
    fromSymbol: text(body.fromSymbol, 'bridgeQuote.fromSymbol'),
    toSymbol: text(body.toSymbol, 'bridgeQuote.toSymbol'),
    amountIn: amount(body.amountIn, 'bridgeQuote.amountIn'),
    amountOut,
    minAmountOut,
    referenceOut: amount(body.referenceOut, 'bridgeQuote.referenceOut'),
    deviationBps: integer(body.deviationBps, 'bridgeQuote.deviationBps'),
    timeEstimateSeconds,
    gas:
      gas === null
        ? null
        : {
            units: amount(gas.units, 'bridgeQuote.gas.units'),
            feeWei: amount(gas.feeWei, 'bridgeQuote.gas.feeWei')
          },
    validUntil: integer(body.validUntil, 'bridgeQuote.validUntil')
  };
}

/** The answer of POST /admin/api/bridge. */
export function readBridgeResult(value: unknown): BridgeResult {
  const body = object(value, 'bridge');
  return {
    fromChainId: integer(body.fromChainId, 'bridge.fromChainId'),
    toChainId: integer(body.toChainId, 'bridge.toChainId'),
    depositAddress: hex(body.depositAddress, ADDRESS_RE, 'bridge.depositAddress'),
    minAmountOut: amount(body.minAmountOut, 'bridge.minAmountOut'),
    job: readJob(body.job, 'bridge.job'),
    logged: readLogged(body)
  };
}

/** The answer of GET /admin/api/bridge/status. */
export function readBridgeStatus(value: unknown): BridgeStatus {
  const body = object(value, 'bridgeStatus');
  return {
    depositAddress: hex(body.depositAddress, ADDRESS_RE, 'bridgeStatus.depositAddress'),
    state: oneOf(body.state, BRIDGE_STATES, 'bridgeStatus.state'),
    amountOut: amountOrNull(body.amountOut, 'bridgeStatus.amountOut'),
    destinationTxHash:
      body.destinationTxHash === null ? null : hex(body.destinationTxHash, HASH_RE, 'bridgeStatus.destinationTxHash')
  };
}

/** The answer of both control routes (ChainControlResponse). */
export function readControlResponse(value: unknown): ControlResponse {
  const body = object(value, 'controlResponse');
  return {
    chainId: integer(body.chainId, 'controlResponse.chainId'),
    control: readControl(body.control, 'controlResponse.control'),
    logged: readLogged(body)
  };
}

/** Read the ErrorBody of a failed answer. */
export function errorFromBody(status: number, body: unknown): ApiError {
  if (status === 401 || status === 403) return new ApiError({ kind: 'session', status });
  if (!isObject(body) || typeof body.error !== 'string') return new ApiError({ kind: 'shape', status });
  const retryAfter = typeof body.retryAfter === 'number' && body.retryAfter > 0 ? Math.ceil(body.retryAfter) : null;
  const id = typeof body.id === 'string' && ID_RE.test(body.id) ? body.id : null;
  return new ApiError({
    kind: 'api',
    status,
    code: body.error,
    message: typeof body.message === 'string' ? body.message : '',
    ...(retryAfter === null ? {} : { retryAfter }),
    ...(id === null ? {} : { id })
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Requests.
// ---------------------------------------------------------------------------------------------------------------

interface CallOptions {
  body?: object;
  signal?: AbortSignal;
}

/** One request to the API. It throws an ApiError for every failure, and the AbortError of an aborted request. */
async function call<T>(path: string, reader: (body: unknown) => T, options: CallOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      method: options.body ? 'POST' : 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : null,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'follow',
      signal: options.signal ?? null
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    // Cloudflare Access sends an ended session to its login origin, which connect-src refuses: that also lands here.
    throw new ApiError({ kind: 'network' });
  }
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) {
    // An HTML answer after a redirect is the Access login page.
    if (response.redirected || response.status === 401 || response.status === 403) {
      throw new ApiError({ kind: 'session', status: response.status });
    }
    throw new ApiError({ kind: response.ok ? 'shape' : 'network', status: response.status });
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiError({ kind: 'shape', status: response.status });
  }
  if (!response.ok) throw errorFromBody(response.status, body);
  try {
    return reader(body);
  } catch (error) {
    if (error instanceof ShapeError) {
      console.error(`The answer of ${path} has an unexpected field: ${error.message}`);
      throw new ApiError({ kind: 'shape', status: response.status });
    }
    throw error;
  }
}

export function fetchOverview(signal?: AbortSignal): Promise<Overview> {
  return call('/overview', readOverview, signal ? { signal } : {});
}

export interface TransactionsOptions {
  /** 1 to 100. */
  limit: number;
  /** The cursor of the page (`nextBefore` of the page before), or null for the first page. */
  before: number | null;
  signal?: AbortSignal;
}

export function fetchTransactions(chainId: number, options: TransactionsOptions): Promise<TransactionsPage> {
  const query = new URLSearchParams({ chainId: String(chainId), limit: String(options.limit) });
  if (options.before !== null) query.set('before', String(options.before));
  return call(`/transactions?${query}`, readTransactions, options.signal ? { signal: options.signal } : {});
}

export function fetchQuote(request: SwapQuoteRequest, signal?: AbortSignal): Promise<Quote> {
  return call('/swap/quote', readQuote, signal ? { body: request, signal } : { body: request });
}

/** Run the next transaction of a rebalance. Send the same request again after each transaction is mined. */
export function postSwap(request: SwapRequest): Promise<SwapResult> {
  return call('/swap', readSwap, { body: request });
}

export function fetchSwapStatus(chainId: number, id: string): Promise<SwapStatus> {
  const query = new URLSearchParams({ chainId: String(chainId), id });
  return call(`/swap/status?${query}`, readSwapStatus);
}

export function fetchBridgeQuote(request: BridgeQuoteRequest, signal?: AbortSignal): Promise<BridgeQuote> {
  return call('/bridge/quote', readBridgeQuote, signal ? { body: request, signal } : { body: request });
}

/**
 * Start a gas bridge: the Worker gets a deposit address from NEAR Intents and sends the transfer of the relayer to it.
 * Follow the transfer with fetchSwapStatus(fromChainId, job.id), then the delivery with fetchBridgeStatus.
 */
export function postBridge(request: BridgeRequest): Promise<BridgeResult> {
  return call('/bridge', readBridgeResult, { body: request });
}

export function fetchBridgeStatus(depositAddress: string, signal?: AbortSignal): Promise<BridgeStatus> {
  const query = new URLSearchParams({ depositAddress });
  return call(`/bridge/status?${query}`, readBridgeStatus, signal ? { signal } : {});
}

/** Pause or resume a chain. */
export function postPause(request: PauseRequest, signal?: AbortSignal): Promise<ControlResponse> {
  return call('/chains/pause', readControlResponse, signal ? { body: request, signal } : { body: request });
}

/** Set the targets of a chain. `targets: null` removes the list of the operators. */
export function postTargets(request: TargetsRequest, signal?: AbortSignal): Promise<ControlResponse> {
  return call('/chains/targets', readControlResponse, signal ? { body: request, signal } : { body: request });
}

/**
 * Set the gas mode of the Worker. `mode: null` removes the value set on the dashboard. The Worker refuses `deduct`
 * with `400 invalid_request` while `deductAvailable` is false.
 */
export function postGasMode(request: GasModeRequest, signal?: AbortSignal): Promise<GasModeWrite> {
  return call('/gas-mode', readGasModeWrite, signal ? { body: request, signal } : { body: request });
}

/**
 * Set or remove the RPC endpoint of a chain. The Worker calls `eth_chainId` on the endpoint first, so the answer can
 * take about 6 s. `url` is a secret: never log it or show it.
 */
export function postRpc(request: RpcRequest, signal?: AbortSignal): Promise<RpcResponse> {
  return call('/rpc', readRpcResponse, signal ? { body: request, signal } : { body: request });
}

export interface AuditOptions {
  /** 1 to 100. */
  limit: number;
  /** `nextCursor` of the page before, or null for the first page. */
  cursor: string | null;
  signal?: AbortSignal;
}

/** One page of the change log, newest first. A Worker older than the change log answers 404. */
export function fetchAudit(options: AuditOptions): Promise<AuditPage> {
  const query = new URLSearchParams({ limit: String(options.limit) });
  if (options.cursor !== null) query.set('cursor', options.cursor);
  return call(`/audit?${query}`, readAuditPage, options.signal ? { signal: options.signal } : {});
}

/** Turn the low-gas email alerts of the signed-in operator on or off. */
export function postAlerts(request: AlertsRequest, signal?: AbortSignal): Promise<AlertsView> {
  return call('/alerts', readAlertsResponse, signal ? { body: request, signal } : { body: request });
}

/** Disconnect the sender of the alerts. The relay sends no alert until an operator connects an account again. */
export function postDisconnectSender(signal?: AbortSignal): Promise<AlertsView> {
  const body = { connected: false };
  return call('/alerts/sender', readAlertsResponse, signal ? { body, signal } : { body });
}

/** The answer of POST /admin/api/alerts/test. */
export function readTestEmail(value: unknown): { sent: true } {
  const body = object(value, 'testEmail');
  check(body.sent === true, 'testEmail.sent');
  return { sent: true };
}

/** Send one test email from the sender to the signed-in operator. */
export function postTestEmail(signal?: AbortSignal): Promise<{ sent: true }> {
  return call('/alerts/test', readTestEmail, signal ? { body: {}, signal } : { body: {} });
}

/** The fields of a sign-out answer that logoutOutcome reads. `type` is the `Response.type` of the fetch. */
export interface LogoutAnswer {
  status: number;
  type: string;
}

/**
 * The result of a sign-out request, from its answer. `signed_out`: the Worker cleared the session (204), or the
 * session had already ended (401, 403, or a redirect to a sign-in page). `failed`: the session can still be valid.
 */
export function logoutOutcome(answer: LogoutAnswer): 'signed_out' | 'failed' {
  if (answer.type === 'opaqueredirect') return 'signed_out';
  switch (answer.status) {
    case 204:
    case 401:
    case 403:
      return 'signed_out';
    default:
      return 'failed';
  }
}

/** Sign out of the Google session. It throws an ApiError when the Worker did not clear the session. */
export async function postLogout(): Promise<void> {
  let response: Response;
  try {
    response = await fetch(LOGOUT_PATH, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: '{}',
      credentials: 'same-origin',
      cache: 'no-store',
      // A redirect is an answer to a request with no session. The page does not follow it.
      redirect: 'manual'
    });
  } catch {
    throw new ApiError({ kind: 'network' });
  }
  if (logoutOutcome(response) === 'signed_out') return;
  throw new ApiError({ kind: 'api', status: response.status, code: 'logout_failed' });
}
