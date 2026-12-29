// The contract of the operator dashboard (`/admin`): the limits, the request context of its routes and the wire shapes
// of its API. The page (admin-app/) reads these shapes. Every amount on the wire is a decimal string in base units.
import type { GmailFetch } from '../alerts/gmail';
import type { AlertStoreClient } from '../alerts/store';
import type { RpcCall, RpcOutcome } from '../chain';
import type { AdminGoogleAuth, GasMode, Hex, RelayConfig } from '../config';
import type { ControlCache } from '../control';
import type { SettingsClient } from '../gas-mode';
import type { PriceSource } from '../prices';
import type { HistoryPage, RelayJob, SenderDirectory, SenderStats } from '../sender';
import type { Env } from '../types';
import type { NearFetch } from './near';

// ---------------------------------------------------------------------------------------------------------------
// Limits. The Worker applies them; the page only shows them.
// ---------------------------------------------------------------------------------------------------------------

/** The L1 chains: Ethereum and Sepolia. A swap costs more gas there, so its minimum is higher. */
const L1_CHAIN_IDS: ReadonlySet<number> = new Set([1, 11155111]);
/** A rebalance on an L1 chain sells at least this much of a stable token, in whole USD (a stable token is 1 USD). */
export const MIN_SWAP_USD_L1 = 5n;
/** The same minimum on every other chain. */
export const MIN_SWAP_USD_L2 = 2n;

/** The least that a rebalance on this chain sells, in whole USD. */
export function minSwapUsd(chainId: number): bigint {
  return L1_CHAIN_IDS.has(chainId) ? MIN_SWAP_USD_L1 : MIN_SWAP_USD_L2;
}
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
/** A gas bridge moves at most this much of the native coin of the source chain, in whole USD at the Worker's price. */
export const MAX_BRIDGE_USD = 100n;
/** The slippage tolerance that a gas bridge gives to NEAR Intents, in basis points. */
export const BRIDGE_SLIPPAGE_BPS = 100;
/**
 * The deposit quote of a gas bridge can give this much less than the `minAmountOut` that the operator saw, in basis
 * points. The price of a pair of two different coins moves between the two quotes (10 basis points in 20 seconds was
 * measured for ETH to POL). The price check against the Worker's own prices still applies to the deposit quote.
 */
export const BRIDGE_QUOTE_DRIFT_BPS = 50n;
/** The funding deadline that a gas bridge asks NEAR Intents for: this many seconds after the quote. */
export const BRIDGE_DEADLINE_SECONDS = 1800;
/** The one source chain of a gas bridge: the relayer sends ETH on Ethereum and disperses gas to the other chains. */
export const BRIDGE_SOURCE_CHAIN_ID = 1;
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
  /**
   * The store of the global settings (src/gas-mode.ts): the gas mode and the RPC endpoints that an operator set, and
   * the change log.
   */
  settings: SettingsClient;
  /**
   * The env of the deploy, with no dashboard endpoint. `env` is the env in effect: this env with the `RPC_URL_<id>`
   * values of the dashboard on top (src/rpc-settings.ts).
   */
  deployEnv: Env;
  /** The store of the low-gas alerts (src/alerts/store.ts), in the settings instance. */
  alerts: AlertStoreClient;
  /** The sign-in settings of the `google` provider, or null with the `access` provider. */
  google: AdminGoogleAuth | null;
  /** The fetch of the Google endpoints of the alerts (token refresh, Gmail send, revocation). */
  googleFetch: GmailFetch;
  /** The fetch of the NEAR Intents 1Click requests of the gas bridge (near.ts). */
  nearFetch: NearFetch;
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
   * the balance is at least the minimum of the chain (`minSwapUsd`).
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
  /** The JSON-RPC endpoint in effect of the chain. Only its host: never a URL, a path or a query. */
  rpc: RpcView;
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
  /** The least that a rebalance on this chain sells, in whole USD. It replaces `limits.minSwapUsd` for the chain. */
  minSwapUsd: number;
  /**
   * True when the native coin of the chain can be the source or the destination of a gas bridge: NEAR Intents lists
   * it (src/admin/near.ts) and the Worker has a price symbol of it.
   */
  gasBridge: boolean;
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
    /** MAX_BRIDGE_USD: the most that one gas bridge moves, in whole USD. */
    maxBridgeUsd: number;
    slippageBps: number;
    maxPriceDeviationBps: number;
    lowRelaysLeft: number;
    criticalRelaysLeft: number;
    quoteSeconds: number;
  };
  /** Every served chain, in chain id order. */
  chains: ChainOverview[];
  /**
   * The low-gas email alerts of the signed-in operator. Absent only when the alert storage did not answer: the rest of
   * the overview stays useful, and the page shows no alert controls.
   */
  alerts?: AlertsView;
}

// ---------------------------------------------------------------------------------------------------------------
// The low-gas email alerts: the `alerts` field of the overview, and
// POST /admin/api/alerts          { enabled }
// POST /admin/api/alerts/sender   { connected: false }
// POST /admin/api/alerts/test     {}
// GET  /admin/auth/sender/login   (a top-level navigation; the `google` provider only)
// ---------------------------------------------------------------------------------------------------------------

/** The most test emails of one operator in ALERT_TEST_WINDOW_MS. */
export const ALERT_TEST_LIMIT = 5;
/** The window of ALERT_TEST_LIMIT, in milliseconds: one hour. */
export const ALERT_TEST_WINDOW_MS = 60 * 60 * 1000;

/** The Google account that sends the alerts, and when an operator connected it (milliseconds). */
export interface AlertsSender {
  email: string;
  at: number;
}

/** The low-gas email alerts of the signed-in operator. */
export interface AlertsView {
  /** True exactly when a sender is connected (`sender` is not null): the Worker can send alerts. */
  available: boolean;
  /** The choice of the signed-in operator. True for an operator who never changed it. */
  enabled: boolean;
  /** A chain is low at this many relays left or fewer (ALERT_THRESHOLD_RELAYS). */
  thresholdRelays: number;
  /** The email of the signed-in operator: the address that gets the alerts. */
  email: string;
  sender: AlertsSender | null;
  /** True only with the `google` provider: only then can an operator connect a sender. */
  senderSupported: boolean;
}

/** Turn the alerts of the signed-in operator on or off. It changes no other operator. */
export interface AlertsRequest {
  enabled: boolean;
}

/** Remove the sender. `connected: true` is refused: a sender is connected only through GET /admin/auth/sender/login. */
export interface AlertsSenderRequest {
  connected: false;
}

/** The answer of POST /admin/api/alerts and POST /admin/api/alerts/sender. */
export interface AlertsResponse {
  alerts: AlertsView;
}

/** The answer of POST /admin/api/alerts/test. */
export interface AlertsTestResponse {
  sent: true;
}

/**
 * The code in `/admin/?sender=<code>#configuration` after a sender connection. `connected`: the sender is stored.
 * `denied`: Google gave no permission to send email (the operator cancelled, did not grant the Gmail scope, or Google
 * gave no refresh token). `mismatch`: the Google account is not the account of the session. `failed`: each other
 * failure, also when another operator is the sender.
 */
export type SenderReturnCode = 'connected' | 'denied' | 'mismatch' | 'failed';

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
  /**
   * True when the change log has the entry of this change. False: the change is applied, but the entry could not be
   * written (the change log is in another Durable Object instance than the control).
   */
  logged: boolean;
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
  /** Always true: the change and its change log entry are written in one storage transaction. */
  logged: true;
}

// ---------------------------------------------------------------------------------------------------------------
// POST /admin/api/rpc   { chainId, url }
// ---------------------------------------------------------------------------------------------------------------

/** The most JSON-RPC endpoints that the dashboard can set, for all chains together. */
export const MAX_DASHBOARD_RPC = 32;
/** The most characters of an endpoint URL. */
export const MAX_RPC_URL_LENGTH = 2048;
/** The time budget of the `eth_chainId` check of a new endpoint, in milliseconds. */
export const RPC_CHECK_TIMEOUT_MS = 5_000;

/** Who changed the endpoint of a chain last from the dashboard, and when (milliseconds). */
export interface RpcChange {
  /** The email of the operator. */
  by: string;
  at: number;
}

/**
 * The JSON-RPC endpoint in effect of a chain. The deploy value is the secret `RPC_URL_<chainId>`; an operator can set
 * an endpoint from the dashboard in its place, or for a chain with no secret. The URL is never sent: it usually holds
 * an API key. The page gets the host only.
 */
export interface RpcView {
  /** The host name of the endpoint in effect. */
  host: string;
  /** `dashboard`: an operator set the endpoint in effect. `deploy`: the secret applies. */
  source: 'deploy' | 'dashboard';
  /** True when the secret `RPC_URL_<chainId>` exists. A removal of the dashboard endpoint then goes back to it. */
  hasDeploy: boolean;
  /** The last dashboard change of the endpoint of this chain, a removal included. Null when no operator changed it. */
  change: RpcChange | null;
}

/**
 * Set the endpoint of a chain, or remove it with `url: null`. A new URL must be `https:`, at most MAX_RPC_URL_LENGTH
 * characters, with no user name, no password and no fragment, and a DNS host name (no IP address, no local name). The
 * Worker then sends `eth_chainId` to it, which must answer `chainId` in RPC_CHECK_TIMEOUT_MS. A chain with no secret
 * becomes a served chain; the config parser must accept it in the gas mode in effect. A removal on a chain with no
 * secret stops the service of the chain, and is refused with `409 busy` while its Sender holds a pending relay.
 */
export interface RpcRequest {
  chainId: number;
  url: string | null;
}

export interface RpcResponse {
  chainId: number;
  /** The endpoint after the change. Null when the chain is no longer served. */
  rpc: RpcView | null;
  /** Always true: the change and its change log entry are written in one storage transaction. */
  logged: true;
}

// ---------------------------------------------------------------------------------------------------------------
// GET /admin/api/audit?limit=<1..100>&cursor=<opaque>
// ---------------------------------------------------------------------------------------------------------------

/** The most entries that the change log keeps. A new entry removes the oldest entry past this count. */
export const AUDIT_MAX_ENTRIES = 1000;
/** The largest page of the change log, and the page size when the query has no `limit`. */
export const AUDIT_PAGE_MAX = 100;
export const AUDIT_PAGE_DEFAULT = 25;
/** The most characters of `before` and `after`, and of each line of `details`. */
export const AUDIT_VALUE_MAX = 120;
/** The most lines of `details`. */
export const AUDIT_DETAILS_MAX = 40;

/** An operator action that changes how the relay works. */
export type AuditAction =
  | 'chain_paused'
  | 'chain_resumed'
  | 'targets_set'
  | 'targets_reset'
  | 'gas_mode_set'
  | 'gas_mode_reset'
  | 'rpc_set'
  | 'rpc_removed'
  | 'rebalance_started'
  | 'gas_bridge_started'
  | 'alert_sender_connected'
  | 'alert_sender_disconnected';

/** One entry of the change log. It never holds a secret, a URL, a token, a cookie or a request body. */
export interface AuditEntry {
  id: string;
  /** Milliseconds. */
  at: number;
  /**
   * The verified email of the operator's session. `relay` when the Worker made the change itself (it removed the alert
   * sender after Google refused the permission).
   */
  by: string;
  /** Null for an action on every chain (the gas mode, the alert sender). */
  chainId: number | null;
  /** The name of a known chain. Null for an unknown chain, or with no chain. */
  chainName: string | null;
  action: AuditAction;
  before: string | null;
  after: string | null;
  details: string[];
}

export interface AuditResponse {
  /** Newest first. */
  entries: AuditEntry[];
  /** The `cursor` of the next (older) page. Null on the last page. */
  nextCursor: string | null;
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
  /**
   * False only when the route had to write the `rebalance_started` entry of the change log (the Sender accepted the
   * `swap` transaction of the rebalance) and could not. The transaction is then still sent. Else true.
   */
  logged: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// GET /admin/api/swap/status?chainId=<id>&id=<job id>
// ---------------------------------------------------------------------------------------------------------------

export interface SwapStatusResponse {
  chainId: number;
  job: RelayJob;
}

// ---------------------------------------------------------------------------------------------------------------
// The gas bridge. An operator moves the native coin of the relayer from one served chain to the native coin of the
// relayer on another served chain through NEAR Intents (1Click), so the relayer can pay gas there. The relayer is
// always the recipient and the refund address: no request names an address.
// ---------------------------------------------------------------------------------------------------------------

// POST /admin/api/bridge/quote   { fromChainId, toChainId, amountIn }

export interface BridgeQuoteRequest {
  /** The chain that pays: the relayer sends its native coin there. */
  fromChainId: number;
  /** The chain that receives its native coin at the relayer. Not `fromChainId`. */
  toChainId: number;
  /** In wei of the native coin of `fromChainId`. */
  amountIn: string;
}

export interface BridgeQuoteResponse {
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

// POST /admin/api/bridge   { fromChainId, toChainId, amountIn, minAmountOut }

export interface BridgeRequest {
  fromChainId: number;
  toChainId: number;
  amountIn: string;
  /**
   * The `minAmountOut` of the quote that the operator saw. The Worker refuses a deposit quote that is under it by
   * more than BRIDGE_QUOTE_DRIFT_BPS.
   */
  minAmountOut: string;
}

export interface BridgeResponse {
  fromChainId: number;
  toChainId: number;
  /** The address on `fromChainId` that NEAR Intents gave for this bridge. The relayer's transfer goes there. */
  depositAddress: Hex;
  /** The lowest output of the deposit quote, in wei of the native coin of `toChainId`. */
  minAmountOut: string;
  /** The transfer of the relayer on `fromChainId`. `GET /admin/api/swap/status` reads its state. */
  job: RelayJob;
  /** False only when the route could not write the `gas_bridge_started` entry of the change log. Else true. */
  logged: boolean;
}

// GET /admin/api/bridge/status?depositAddress=<address>

/**
 * The state of a bridge at NEAR Intents. `waiting`: no deposit seen yet. `processing`: the deposit is seen and the
 * delivery runs. `delivered`: the relayer has the native coin on the destination chain. `refunded`: the deposit went
 * back to the relayer on the source chain. `failed`: NEAR Intents reports a failure. `unknown`: no answer that the
 * Worker can read.
 */
export type BridgeState = 'waiting' | 'processing' | 'delivered' | 'refunded' | 'failed' | 'unknown';

export interface BridgeStatusResponse {
  depositAddress: Hex;
  state: BridgeState;
  /** The delivered amount, in wei of the native coin of the destination chain. Null until NEAR Intents reports it. */
  amountOut: string | null;
  /** The hash of the delivery on the destination chain. Null until NEAR Intents reports one. */
  destinationTxHash: Hex | null;
}
