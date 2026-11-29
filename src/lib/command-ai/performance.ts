import type { ITransaction } from 'lib/miden/db/types';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import type { PortfolioObservation } from 'lib/miden/portfolio-observations';
import type { AccountScope } from 'lib/miden-chain/account-scope';
import type { KlinePoint, Timeframe, TokenPrices } from 'lib/prices/binance';

import type { RedactionMap } from './redactor';
import type { AiCompilerOutput, PerformanceFocus } from './schema';

export type PerformanceQuery = Extract<AiCompilerOutput, { op: 'query_performance' }>;

export interface PerformancePeriod {
  startMs: number;
  endMs: number;
  /** The period asked for started more than a year ago, as far as price history reaches. */
  clipped: boolean;
}

export interface PerformanceToken {
  /** Canonical faucet id, as `rowFlows` keys a row's moves. */
  key: string;
  symbol: string;
  decimals: number;
  heldNow: bigint;
  /** USD per unit now; absent when nothing prices the token. */
  priceNow?: number;
  /** The symbol its price history is read under; absent for a fixed price. */
  historySymbol?: string;
}

export type PerformanceNote =
  | { kind: 'unpriced'; symbols: string[] }
  | { kind: 'noHistory'; symbols: string[] }
  | { kind: 'historyStart'; at: number }
  | { kind: 'historyGap' }
  | { kind: 'clipped' }
  | { kind: 'recorded' };

export interface PerformanceMover {
  symbol: string;
  change: number;
  pricePct: number | null;
}

export interface PerformanceAmount {
  symbol: string;
  decimals: number;
  start: bigint;
  end: bigint;
}

export interface PerformanceResult {
  /** `value` in USD; `amounts` when no token has a USD price; `recorded` from stored values; `empty` with nothing held. */
  mode: 'value' | 'amounts' | 'recorded' | 'empty';
  assetSymbol: string | null;
  focus: PerformanceFocus;
  startMs: number;
  endMs: number;
  startValue: number;
  endValue: number;
  /** The change prices made: the value change less money added and plus money sent. Fees stay in it. */
  change: number;
  changePct: number | null;
  deposits: number;
  withdrawals: number;
  fees: number;
  series: { at: number; value: number }[];
  movers: PerformanceMover[];
  amounts: PerformanceAmount[];
  notes: PerformanceNote[];
}

export interface PerformanceInput {
  period: PerformancePeriod;
  nowMs: number;
  focus: PerformanceFocus;
  tokens: readonly PerformanceToken[];
  rows: readonly ITransaction[];
  history: ReadonlyMap<string, readonly KlinePoint[]>;
  /** Only these tokens, for a question about one of them. */
  assetKeys?: ReadonlySet<string>;
  firstActivityMs?: number;
}

export interface PerformanceContext {
  scope: AccountScope;
  balances: readonly TokenBalanceData[];
  tokenPrices: TokenPrices;
  map: RedactionMap;
  nowMs?: number;
  readAccountTransactions?: (accountId: string) => Promise<readonly ITransaction[]>;
  readHistory?: (symbol: string, timeframe: Timeframe) => Promise<readonly KlinePoint[]>;
  readObservations?: (scope: AccountScope, from: number) => Promise<readonly PortfolioObservation[]>;
}

export function resolvePerformancePeriod(
  _query: Pick<PerformanceQuery, 'window' | 'count' | 'unit' | 'since_month' | 'since_day'>,
  _nowMs: number,
  _firstActivityMs?: number
): PerformancePeriod {
  throw new Error('not built');
}

export function computePerformance(_input: PerformanceInput): PerformanceResult {
  throw new Error('not built');
}

export async function loadPerformance(_query: PerformanceQuery, _ctx: PerformanceContext): Promise<PerformanceResult> {
  throw new Error('not built');
}
