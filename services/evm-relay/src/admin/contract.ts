// The contract of the operator dashboard (`/admin`): the limits, the request context of its routes and the wire shapes
// of its API. The page (in the private dashboard repo) reads these shapes. Every amount on the wire is a decimal string
// in base units.
import type { RpcCall, RpcOutcome } from '../chain';
import type { AdminGoogleAuth, GasMode, Hex, RelayConfig } from '../config';
import type { PriceSource } from '../prices';
import type { HistoryPage, SenderDirectory, SenderStats } from '../sender';
import type { Env } from '../types';

// ---------------------------------------------------------------------------------------------------------------
// Limits. The Worker applies them; the page only shows them.
// ---------------------------------------------------------------------------------------------------------------

// The four limits of a rebalance (the sale of a stable token for the native coin). The Worker has no rebalance yet, so
// no route applies them, but the page refuses an overview that does not have them.
/** A rebalance on an L1 chain sells at least this much of a stable token, in whole USD (a stable token is 1 USD). */
export const MIN_SWAP_USD_L1 = 5n;
/** The lowest accepted output of a swap is the quoted output less this, in basis points. */
export const SWAP_SLIPPAGE_BPS = 50n;
/**
 * A quote is refused when its output is worth less than the input at the Worker's own prices (src/prices.ts) by more
 * than this, in basis points. The lowest accepted output of a swap request has the same floor.
 */
export const MAX_PRICE_DEVIATION_BPS = 300n;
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

/** The operator of a request, from the signed session cookie. The email is lower case. */
export interface Operator {
  email: string;
}

/** One JSON-RPC batch on a served chain: the outcome of each call, in call order. `senderBatch` of chain.ts. */
export type RpcBatch = (chainId: number, calls: RpcCall[]) => Promise<RpcOutcome[]>;

/** The context of a dashboard route. The gate (gate.ts) builds it after the session check. */
export interface AdminContext {
  env: Env;
  url: URL;
  operator: Operator;
  config: RelayConfig;
  /** The relayer address, lower case. */
  relayer: Hex;
  senders: SenderDirectory;
  prices: PriceSource;
  rpc: RpcBatch;
  /** The sign-in settings. The overview names the provider. */
  google: AdminGoogleAuth;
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
  /** True for a USD stablecoin (price symbol `usd`): the page counts one token as 1 USD. */
  stable: boolean;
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

/**
 * Whether the chain has a rebalance. No chain has one yet, and the page demands the field: with `no_uniswap` it shows
 * the chain without the rebalance.
 */
export interface SwapAvailability {
  available: false;
  reason: 'no_uniswap';
}

interface ChainIdentity {
  chainId: number;
  name: string;
  /** The URL of a transaction on the chain's explorer, without the hash. Null when the Worker knows no explorer. */
  explorerTxUrl: string | null;
  /** The URL of an address on the chain's explorer, without the address. Null as for `explorerTxUrl`. */
  explorerAddressUrl: string | null;
}

/** A chain whose reads answered. */
export interface ChainOverviewOk extends ChainIdentity {
  status: 'ok';
  native: NativeBalance;
  tokens: TokenBalance[];
  gas: GasStatus;
  stats: SenderStats;
  swap: SwapAvailability;
}

/** A chain whose RPC or Sender did not answer. The page shows "could not check", never zero. */
export interface ChainOverviewUnavailable extends ChainIdentity {
  status: 'unavailable';
}

export type ChainOverview = ChainOverviewOk | ChainOverviewUnavailable;

export interface OverviewResponse {
  operator: string;
  /** The sign-in provider. The page reads it to show "Sign out", which calls `POST /admin/auth/logout`. */
  auth: { provider: 'google' };
  /** GAS_MODE. */
  mode: GasMode;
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
// GET /admin/api/transactions?chainId=<id>&limit=<1..100>&before=<cursor>
// ---------------------------------------------------------------------------------------------------------------

export interface TransactionsResponse extends HistoryPage {
  chainId: number;
}
