// The contract of the operator dashboard (`/admin`): the limits, the request context of its routes and the wire shapes
// of its API. The page (admin-app/) reads these shapes. Every amount on the wire is a decimal string in base units.
import type { RpcCall, RpcOutcome } from '../chain';
import type { GasMode, Hex, RelayConfig } from '../config';
import type { ControlCache } from '../control';
import type { SettingsClient } from '../gas-mode';
import type { PriceSource } from '../prices';
import type { HistoryPage, RelayJob, SenderDirectory, SenderStats } from '../sender';
import type { Env } from '../types';

// ---------------------------------------------------------------------------------------------------------------
// Limits. The Worker applies them; the page only shows them.
// ---------------------------------------------------------------------------------------------------------------

/** A rebalance sells at least this much of a stable token, in whole USD. A stable token counts as 1 USD. */
export const MIN_SWAP_USD = 5n;
/** The lowest accepted output of a swap is the quoted output less this, in basis points. */
export const SWAP_SLIPPAGE_BPS = 50n;
/**
 * A quote is refused when its output is worth less than the input at the Worker's own prices (src/prices.ts) by more
 * than this, in basis points. The lowest accepted output of a swap request has the same floor.
 */
export const MAX_PRICE_DEVIATION_BPS = 300n;
/** The deadline of a swap transaction and of an approve transaction: this many seconds after the submit. */
export const REBALANCE_DEADLINE_SECONDS = 600;
/** The page shows a quote for this many seconds before it reads a new one. */
export const SWAP_QUOTE_SECONDS = 30;
/** The gas balance of a chain is `low` under this many relays left, and `critical` under CRITICAL_RELAYS_LEFT. */
export const LOW_RELAYS_LEFT = 100;
export const CRITICAL_RELAYS_LEFT = 25;
/** The gas of one relay while the history has no succeeded relay to take the mean cost from. */
export const FALLBACK_RELAY_GAS = 250_000n;

// ---------------------------------------------------------------------------------------------------------------
// Request context.
// ---------------------------------------------------------------------------------------------------------------

/**
 * The operator of a request: from the verified Access token (`access` provider), or from the signed session cookie
 * (`google` provider). The email is lower case.
 */
export interface Operator {
  email: string;
}

/**
 * The sign-in provider of the dashboard. `access`: Cloudflare Access signs the operator in and out. `google`: the
 * Worker signs the operator in with Google and keeps its own session; the page shows "Sign out", which calls
 * `POST /admin/auth/logout`.
 */
export type AdminAuthProvider = 'access' | 'google';

/** The sign-in facts that the page reads. */
export interface AdminAuthView {
  provider: AdminAuthProvider;
}

/** One JSON-RPC batch on a served chain: the outcome of each call, in call order. `chainBatch` of chain.ts. */
export type RpcBatch = (chainId: number, calls: RpcCall[]) => Promise<RpcOutcome[]>;

/** The context of a dashboard route. The gate (gate.ts) builds it after the Access check. */
export interface AdminContext {
  request: Request;
  env: Env;
  url: URL;
  operator: Operator;
  /** The sign-in provider that let the request in. */
  auth: AdminAuthView;
  config: RelayConfig;
  /** The relayer address, lower case. */
  relayer: Hex;
  senders: SenderDirectory;
  prices: PriceSource;
  rpc: RpcBatch;
  /**
   * The control cache of the isolate, which the public routes read: the controls of each chain and the gas mode. A
   * control write and a gas mode write update it.
   */
  controls: ControlCache;
  /** The store of the global settings: the gas mode that an operator set (src/gas-mode.ts). */
  settings: SettingsClient;
  /** Milliseconds. */
  now(): number;
}

export type AdminHandler = (context: AdminContext) => Promise<Response>;

// ---------------------------------------------------------------------------------------------------------------
// GET /admin/api/overview
// ---------------------------------------------------------------------------------------------------------------

export type FundsLevel = 'ok' | 'low' | 'critical';

export interface NativeBalance {
  symbol: string;
  decimals: number;
  /** Wei. */
  balance: string;
  /** The USD price of one native coin, a decimal text such as `3456.78`. Null when no price source answers. */
  priceUsd: string | null;
}

/** The balance of one fee token of the chain at the relayer. */
export interface TokenBalance {
  token: Hex;
  symbol: string;
  decimals: number;
  balance: string;
  /** True for a USD stablecoin (price symbol `usd`): a token that a rebalance can sell. */
  stable: boolean;
  /**
   * True when a rebalance of this token can start now: it is stable, the chain has a rebalance (`swap.available`) and
   * the balance is at least MIN_SWAP_USD.
   */
  swappable: boolean;
}

export interface GasStatus {
  level: FundsLevel;
  /** The native balance divided by `costPerRelayWei`, rounded down. Null when the cost is not known. */
  relaysLeft: number | null;
  /** Wei. Null when neither the history nor the fee read gives a cost. */
  costPerRelayWei: string | null;
  /** `history`: the mean cost of the latest succeeded relays. `estimate`: FALLBACK_RELAY_GAS at the current fee. */
  costSource: 'history' | 'estimate' | null;
}

/** Why a chain has no rebalance. */
export type SwapUnavailableReason = 'native_is_stable' | 'no_uniswap' | 'no_stable_token';

export type SwapAvailability = { available: true } | { available: false; reason: SwapUnavailableReason };

interface ChainIdentity {
  chainId: number;
  name: string;
  /** The URL of a transaction on the chain's explorer, without the hash. Null when the Worker knows no explorer. */
  explorerTxUrl: string | null;
  /** The URL of an address on the chain's explorer, without the address. Null as for `explorerTxUrl`. */
  explorerAddressUrl: string | null;
}

/** The most targets that the dashboard can set for one chain. */
export const MAX_TARGETS = 32;
/** The most characters of the label of a target. */
export const MAX_TARGET_LABEL = 40;
/** How long an isolate keeps the control of a chain before it reads the Sender again, in milliseconds. */
export const CONTROL_CACHE_MS = 10_000;

/** Who changed a control last, and when (milliseconds). */
export interface ControlChange {
  operator: string;
  at: number;
}

/** One address that a call of a batch can go to, with the name that the operator gave it. */
export interface TargetEntry {
  address: Hex;
  /** 1 to MAX_TARGET_LABEL printable characters, for the page only. Null when the operator gave none. */
  label: string | null;
}

/**
 * The run-time controls of one chain. The Sender of the chain stores them, so they survive a deploy.
 *
 * `paused`: the public routes answer `unsupported_chain` for the chain and `GET /v1/chains` does not list it. A
 * pending relay still finishes, `GET /v1/relay/{id}` still answers, and the dashboard and the rebalance still work.
 *
 * `targets`: the target list of the operator for the chain. Its effect depends on the deploy config of the chain:
 * - The chain has call rules (`rules` is true: its `allowedCalls`, else the default rules). A call must match a rule
 *   and go to an address of the list. The list can only narrow the rules: each address must be a target of a rule.
 * - The chain has `allowedTargets` (`rules` is false). The list takes the place of `allowedTargets`.
 */
export interface ChainControlView {
  paused: boolean;
  /** Null when no operator changed the switch. */
  pausedChange: ControlChange | null;
  targets: {
    /** `deploy`: the deploy config applies. `dashboard`: the list that an operator set applies. */
    source: 'deploy' | 'dashboard';
    /** True when the chain has call rules. Then the list can hold only addresses of `deploy`. */
    rules: boolean;
    /**
     * The list in effect: the operator's list, else `deploy` with no labels. Empty only when `deploy` is empty: the
     * chain has no rule and relays no call.
     */
    list: TargetEntry[];
    /**
     * The targets of the deploy config, which a reset returns to: the `allowedTargets` of the chain, else the distinct
     * targets of its call rules in rule order.
     */
    deploy: Hex[];
    /** Null when no operator changed the list. */
    change: ControlChange | null;
  };
}

/** A chain whose reads answered. */
export interface ChainOverviewOk extends ChainIdentity {
  status: 'ok';
  native: NativeBalance;
  tokens: TokenBalance[];
  gas: GasStatus;
  stats: SenderStats;
  swap: SwapAvailability;
  control: ChainControlView;
}

/** A chain whose RPC or Sender did not answer. The page shows "could not check", never zero. */
export interface ChainOverviewUnavailable extends ChainIdentity {
  status: 'unavailable';
  /** Null when the Sender did not answer. Else the operator can still pause or resume the chain. */
  control: ChainControlView | null;
}

export type ChainOverview = ChainOverviewOk | ChainOverviewUnavailable;

export interface OverviewResponse {
  operator: string;
  /** The sign-in provider. The page shows "Sign out" only for `google`. */
  auth: AdminAuthView;
  /** The gas mode in effect: the same value as `gasMode.effective`. */
  mode: GasMode;
  /** The gas mode in effect, its source, and whether an operator can set `deduct`. */
  gasMode: GasModeView;
  relayer: Hex;
  revision: string;
  /** Milliseconds. */
  generatedAt: number;
  limits: {
    minSwapUsd: number;
    slippageBps: number;
    maxPriceDeviationBps: number;
    lowRelaysLeft: number;
    criticalRelaysLeft: number;
    quoteSeconds: number;
  };
  /** Every served chain, in chain id order. */
  chains: ChainOverview[];
}

// ---------------------------------------------------------------------------------------------------------------
// POST /admin/api/chains/pause     { chainId, paused }
// POST /admin/api/chains/targets   { chainId, targets }
// ---------------------------------------------------------------------------------------------------------------

export interface PauseRequest {
  chainId: number;
  paused: boolean;
}

/**
 * Set the targets of a chain. `targets: null` removes the operator's list, so the deploy config applies again. A list
 * has 1 to MAX_TARGETS distinct addresses, none of them the zero address. On a chain with call rules, each address
 * must be a target of a rule (`400 invalid_request` else).
 */
export interface TargetsRequest {
  chainId: number;
  targets: TargetEntry[] | null;
}

/** The answer of both routes: the controls of the chain after the change. */
export interface ChainControlResponse {
  chainId: number;
  control: ChainControlView;
}

// ---------------------------------------------------------------------------------------------------------------
// POST /admin/api/gas-mode   { mode }
// ---------------------------------------------------------------------------------------------------------------

/** Who changed the gas mode last from the dashboard, and when (milliseconds). */
export interface GasModeChange {
  /** The email of the operator. */
  by: string;
  at: number;
}

/**
 * The gas mode of the Worker. One value applies to every chain. The deploy value is GAS_MODE; an operator can set a
 * value from the dashboard in its place, which lasts across deploys until an operator removes it.
 */
export interface GasModeView {
  /** The gas mode in effect: the dashboard value when one is set, else `deploy`. */
  effective: GasMode;
  /** GAS_MODE of the deploy. */
  deploy: GasMode;
  /** `dashboard`: an operator set the value in effect. `deploy`: GAS_MODE applies. */
  source: 'deploy' | 'dashboard';
  /** The last change from the dashboard, a reset included. Null when no operator changed the gas mode. */
  change: GasModeChange | null;
  /** True when the deploy config has every value that `deduct` mode needs on every served chain. */
  deductAvailable: boolean;
  /**
   * Null when `deductAvailable` is true. Else a sentence that names the settings and the chain ids that `deduct` mode
   * needs, never a value. When the dashboard value is `deduct` and this is not null, the public routes answer
   * `503 service_unavailable` until an operator sets `sponsor` or a deploy adds the values.
   */
  deductProblem: string | null;
}

/**
 * Set the gas mode. `mode: null` removes the dashboard value, so GAS_MODE applies again. `deduct` is refused with
 * `400 invalid_request` while `deductAvailable` is false; the message is `deductProblem`.
 */
export interface GasModeRequest {
  mode: GasMode | null;
}

/** The answer of the route: the gas mode after the change. */
export interface GasModeResponse {
  gasMode: GasModeView;
}

// ---------------------------------------------------------------------------------------------------------------
// GET /admin/api/transactions?chainId=<id>&limit=<1..100>&before=<cursor>
// ---------------------------------------------------------------------------------------------------------------

export interface TransactionsResponse extends HistoryPage {
  chainId: number;
}

// ---------------------------------------------------------------------------------------------------------------
// POST /admin/api/swap/quote   { chainId, token, amountIn }
// ---------------------------------------------------------------------------------------------------------------

export interface SwapQuoteRequest {
  chainId: number;
  /** The stable token to sell. */
  token: Hex;
  amountIn: string;
}

/** `reset`: approve 0 first, for a token that refuses a change of a non-zero allowance. */
export type RebalanceStep = 'reset' | 'approve' | 'swap';

export interface SwapQuoteResponse {
  chainId: number;
  token: Hex;
  tokenSymbol: string;
  tokenDecimals: number;
  nativeSymbol: string;
  amountIn: string;
  /** The quoted output, in wei of the native coin. */
  amountOut: string;
  /**
   * `amountOut` less SWAP_SLIPPAGE_BPS, but never under the price floor (`referenceOut` less
   * MAX_PRICE_DEVIATION_BPS), so the swap route accepts every `minAmountOut` that a quote gives. The swap request
   * sends it back, and the swap reverts under it.
   */
  minAmountOut: string;
  /** The fee tier of the pool, in hundredths of a basis point (500 is 0.05 %). */
  poolFee: number;
  /** The output that the Worker's own prices give for `amountIn`, in wei. */
  referenceOut: string;
  /** `amountOut` against `referenceOut`, in basis points. Negative: the pool pays less than the reference. */
  deviationBps: number;
  /** The gas of the swap transaction and its cost at the current fee, in wei. Null when no estimate is possible yet. */
  gas: { units: string; feeWei: string } | null;
  /** The transactions that the rebalance still needs, in order. The last one is always `swap`. */
  steps: RebalanceStep[];
  /** Unix seconds. The page reads a new quote after it. */
  validUntil: number;
}

// ---------------------------------------------------------------------------------------------------------------
// POST /admin/api/swap   { chainId, token, amountIn, minAmountOut }
// ---------------------------------------------------------------------------------------------------------------

/**
 * Run the next transaction of a rebalance. The page sends the same request again after each transaction is mined,
 * until the answer has the step `swap`. The output always goes to the relayer: the request names no recipient.
 */
export interface SwapRequest {
  chainId: number;
  token: Hex;
  amountIn: string;
  /** The `minAmountOut` of the quote that the operator saw. */
  minAmountOut: string;
}

export interface SwapResponse {
  chainId: number;
  step: RebalanceStep;
  job: RelayJob;
}

// ---------------------------------------------------------------------------------------------------------------
// GET /admin/api/swap/status?chainId=<id>&id=<job id>
// ---------------------------------------------------------------------------------------------------------------

export interface SwapStatusResponse {
  chainId: number;
  job: RelayJob;
}
