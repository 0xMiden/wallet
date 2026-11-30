import { ITransactionStatus, type ITransaction } from 'lib/miden/db/types';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { readPortfolioObservations, type PortfolioObservation } from 'lib/miden/portfolio-observations';
import { canonicalFaucetId, normalizedFaucetId, priceSymbolFor, tokenQuote } from 'lib/miden/swap/tokens';
import { rowFlows } from 'lib/miden/transaction/position-recorder';
import type { AccountScope } from 'lib/miden-chain/account-scope';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import type { KlinePoint, Timeframe, TokenPrices } from 'lib/prices/binance';
import { fetchKlineData } from 'lib/prices/feed';
import { peekTokenDecimals, peekTokenSymbols } from 'lib/token-list/runtime';

import { defaultReadAccountTransactions, matchAssetBalance, txTimestampMs } from './local-query';
import { resolveAssetRef, resolveNicheTokenId, type RedactionMap } from './redactor';
import type { AiCompilerOutput, PerformanceWindow } from './schema';

export type PerformanceQuery = Extract<AiCompilerOutput, { op: 'query_performance' }>;

const DAY_MS = 24 * 60 * 60_000;
const YEAR_MS = 365 * DAY_MS;
const SERIES_POINTS = 24;

export interface PerformancePeriod {
  startMs: number;
  endMs: number;
  /** The period asked for started more than a year ago, as far as price history reaches. */
  clipped: boolean;
}

/** The period a query names, in local time. `firstActivityMs` is where "all time" starts. */
export function resolvePerformancePeriod(
  window: PerformanceWindow,
  nowMs: number,
  firstActivityMs?: number
): PerformancePeriod {
  const now = new Date(nowMs);
  const [year, month, day] = [now.getFullYear(), now.getMonth(), now.getDate()];
  let startMs = nowMs - 30 * DAY_MS;
  let endMs = nowMs;
  switch (window) {
    case 'today':
      startMs = new Date(year, month, day).getTime();
      break;
    case 'this_week':
      startMs = new Date(year, month, day - ((now.getDay() + 6) % 7)).getTime();
      break;
    case 'last_7d':
      startMs = nowMs - 7 * DAY_MS;
      break;
    case 'this_month':
      startMs = new Date(year, month, 1).getTime();
      break;
    case 'prev_month':
      startMs = new Date(year, month - 1, 1).getTime();
      endMs = new Date(year, month, 1).getTime();
      break;
    case 'this_year':
      startMs = new Date(year, 0, 1).getTime();
      break;
    case 'all_time':
      startMs = firstActivityMs ?? nowMs - YEAR_MS;
      break;
  }
  const floor = nowMs - YEAR_MS;
  return startMs < floor ? { startMs: floor, endMs, clipped: true } : { startMs, endMs, clipped: false };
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
  tokens: readonly PerformanceToken[];
  rows: readonly ITransaction[];
  history: ReadonlyMap<string, readonly KlinePoint[]>;
  /** Only these tokens, for a question about one of them. */
  assetKeys?: ReadonlySet<string>;
  firstActivityMs?: number;
}

type MoveKind = 'external' | 'internal' | 'fee';
interface Move {
  at: number;
  key: string;
  delta: bigint;
  kind: MoveKind;
}

// Rows whose amount is what they move: one without it leaves the holdings it explains unknown.
const AMOUNT_TYPES: ReadonlySet<string> = new Set(['send', 'consume', 'swap', 'bridged-send', 'earn-deposit']);

const hasAmount = (row: ITransaction): boolean =>
  (typeof row.amount === 'bigint' && row.amount > 0n) || Boolean(row.assetTotals?.length);

function readMoves(rows: readonly ITransaction[], nowMs: number, startMs: number): { moves: Move[]; gap: boolean } {
  const moves: Move[] = [];
  let gap = false;
  for (const row of rows) {
    if (row.status !== ITransactionStatus.Completed) continue;
    const at = txTimestampMs(row);
    if (!(at > 0) || at > nowMs) continue;
    if (AMOUNT_TYPES.has(row.type) && !hasAmount(row)) {
      if (at > startMs) gap = true;
      continue;
    }
    let flows: ReturnType<typeof rowFlows>;
    let feeKey: string | undefined;
    try {
      flows = rowFlows(row);
      feeKey = row.feeFaucetId && row.feeAmount ? canonicalFaucetId(row.feeFaucetId) : undefined;
    } catch {
      if (at > startMs) gap = true;
      continue;
    }
    // Both legs of a swap stay inside the portfolio: the order's departure and the fill that pays it back.
    const internal = row.type === 'swap' || (row.type === 'consume' && Boolean(row.extraInputs?.swapOrderTxId));
    for (const [key, flow] of flows) {
      const fee = key === feeKey && typeof row.feeAmount === 'bigint' ? row.feeAmount : 0n;
      const delta = flow.arrived - (flow.departed - fee);
      if (delta !== 0n) moves.push({ at, key, delta, kind: internal ? 'internal' : 'external' });
      if (fee > 0n) moves.push({ at, key, delta: -fee, kind: 'fee' });
    }
  }
  return { moves, gap };
}

const units = (amount: bigint, decimals: number): number => Number(amount) / 10 ** decimals;

/** The candle spacing, so the first candle can stand for the start of the series it opens. */
function candleStep(points: readonly KlinePoint[]): number {
  let step = Infinity;
  for (let index = 1; index < points.length; index++) {
    const gap = points[index]!.time - points[index - 1]!.time;
    if (gap > 0 && gap < step) step = gap;
  }
  return Number.isFinite(step) ? step : 0;
}

function priceIn(points: readonly KlinePoint[], at: number): number | undefined {
  if (points.length === 0) return undefined;
  let low = 0;
  let high = points.length - 1;
  // A later close is no price for an earlier time, except at the edge of the series the provider returned.
  if (points[0]!.time > at) return points[0]!.time - at <= candleStep(points) ? points[0]!.value : undefined;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (points[mid]!.time <= at) low = mid;
    else high = mid - 1;
  }
  return points[low]!.value;
}

/** How the value of the user's holdings moved over the period, from balances, history and prices on this device. */
export function computePerformance(input: PerformanceInput): PerformanceResult {
  const { startMs, endMs } = input.period;
  const span = Math.max(endMs - startMs, 1);
  const tokens = input.assetKeys ? input.tokens.filter(token => input.assetKeys!.has(token.key)) : input.tokens;
  const { moves, gap: missingRows } = readMoves(input.rows, input.nowMs, startMs);
  let gap = missingRows;

  const heldAt = (token: PerformanceToken, at: number): bigint => {
    let held = token.heldNow;
    for (const move of moves) if (move.key === token.key && move.at > at) held -= move.delta;
    return held;
  };
  const priceAt = (token: PerformanceToken, at: number): number | undefined => {
    if (token.priceNow === undefined) return undefined;
    if (!token.historySymbol || at >= input.nowMs) return token.priceNow;
    return priceIn(input.history.get(token.historySymbol) ?? [], at);
  };

  const states = tokens.map(token => {
    const start = heldAt(token, startMs);
    if (start < 0n) gap = true;
    const inside = moves.filter(move => move.key === token.key && move.at > startMs && move.at <= endMs);
    const end = heldAt(token, endMs);
    const relevant = start > 0n || end > 0n || inside.length > 0;
    const priced = token.priceNow !== undefined;
    const historyMissing =
      priced &&
      token.historySymbol !== undefined &&
      priceIn(input.history.get(token.historySymbol) ?? [], startMs) === undefined;
    return {
      token,
      start: start < 0n ? 0n : start,
      end: end < 0n ? 0n : end,
      inside,
      relevant,
      valued: priced && !historyMissing,
      historyMissing
    };
  });
  const relevant = states.filter(state => state.relevant);
  const valued = relevant.filter(state => state.valued);

  const notes: PerformanceNote[] = [];
  const unpriced = relevant.filter(state => state.token.priceNow === undefined).map(state => state.token.symbol);
  const noHistory = relevant.filter(state => state.historyMissing).map(state => state.token.symbol);
  if (unpriced.length > 0 && valued.length > 0) notes.push({ kind: 'unpriced', symbols: unpriced });
  if (noHistory.length > 0) notes.push({ kind: 'noHistory', symbols: noHistory });
  if (input.firstActivityMs !== undefined && input.firstActivityMs > startMs) {
    notes.push({ kind: 'historyStart', at: input.firstActivityMs });
  }
  if (gap) notes.push({ kind: 'historyGap' });
  if (input.period.clipped) notes.push({ kind: 'clipped' });

  const base: PerformanceResult = {
    mode: 'empty',
    assetSymbol: input.assetKeys ? (tokens[0]?.symbol ?? null) : null,
    startMs,
    endMs,
    startValue: 0,
    endValue: 0,
    change: 0,
    changePct: null,
    deposits: 0,
    withdrawals: 0,
    fees: 0,
    series: [],
    movers: [],
    amounts: (input.assetKeys ? relevant : []).map(state => ({
      symbol: state.token.symbol,
      decimals: state.token.decimals,
      start: state.start,
      end: state.end
    })),
    notes
  };
  if (relevant.length === 0) return base;
  if (valued.length === 0) {
    return {
      ...base,
      mode: 'amounts',
      amounts: relevant.map(state => ({
        symbol: state.token.symbol,
        decimals: state.token.decimals,
        start: state.start,
        end: state.end
      }))
    };
  }

  const valueOf = (token: PerformanceToken, amount: bigint, at: number) =>
    units(amount, token.decimals) * (priceAt(token, at) ?? 0);
  const totalAt = (at: number) =>
    valued.reduce((sum, state) => {
      const held = heldAt(state.token, at);
      return sum + (held > 0n ? valueOf(state.token, held, at) : 0);
    }, 0);

  let deposits = 0;
  let withdrawals = 0;
  let fees = 0;
  let weighted = 0;
  const movers: PerformanceMover[] = [];
  for (const state of valued) {
    let flows = 0;
    for (const move of state.inside) {
      const value = valueOf(state.token, move.delta, move.at);
      flows += value;
      if (move.kind === 'fee') {
        fees -= value;
        continue;
      }
      // For one token a swap leg is money in or out; for the whole portfolio it only changes which token is held.
      if (move.kind === 'internal' && !input.assetKeys) continue;
      if (value > 0) deposits += value;
      else withdrawals -= value;
      weighted += (value * (endMs - move.at)) / span;
    }
    const startValue = valueOf(state.token, state.start, startMs);
    const change = valueOf(state.token, state.end, endMs) - startValue - flows;
    const startPrice = priceAt(state.token, startMs);
    const endPrice = priceAt(state.token, endMs);
    const pricePct =
      state.token.historySymbol && startPrice && endPrice !== undefined ? (endPrice / startPrice - 1) * 100 : null;
    if (Math.abs(change) >= 0.01) movers.push({ symbol: state.token.symbol, change, pricePct });
  }
  movers.sort((a, b) => b.change - a.change);
  const gainers = movers.filter(mover => mover.change > 0).slice(0, 3);
  const losers = movers.filter(mover => mover.change < 0).slice(-3);

  const startValue = totalAt(startMs);
  const endValue = totalAt(endMs);
  const change = endValue - startValue - (deposits - withdrawals);
  // Modified Dietz: money added late in the period counts for less of the base the percent is read against.
  const denominator = startValue + weighted;

  const candles = valued
    .map(state => (state.token.historySymbol ? (input.history.get(state.token.historySymbol) ?? []) : []))
    .map(points => points.filter(point => point.time > startMs && point.time < endMs).map(point => point.time))
    .sort((a, b) => b.length - a.length)[0];
  const times =
    candles && candles.length > 0
      ? candles
      : Array.from({ length: SERIES_POINTS - 1 }, (_, index) => startMs + ((index + 1) * span) / SERIES_POINTS);

  return {
    ...base,
    mode: 'value',
    startValue,
    endValue,
    change,
    changePct: denominator > 1 ? (change / denominator) * 100 : null,
    deposits,
    withdrawals,
    fees,
    series: [startMs, ...times, endMs].map(at => ({ at, value: totalAt(at) })),
    movers: [...gainers, ...losers]
  };
}

/** The value the device recorded over the period, for when no price history loads. */
function fromObservations(
  base: PerformanceResult,
  observations: readonly PortfolioObservation[]
): PerformanceResult | undefined {
  // A partial observation left out tokens it could not price, so it is no portfolio total.
  const series = observations
    .filter(row => row.coverage === 'complete' && row.capturedAt >= base.startMs && row.capturedAt <= base.endMs)
    .map(row => ({ at: row.capturedAt, value: Number(row.value) }))
    .filter(point => Number.isFinite(point.value))
    .sort((a, b) => a.at - b.at);
  if (series.length < 2) return undefined;
  const startValue = series[0]!.value;
  const endValue = series.at(-1)!.value;
  const change = endValue - startValue;
  return {
    ...base,
    mode: 'recorded',
    startMs: series[0]!.at,
    endMs: series.at(-1)!.at,
    startValue,
    endValue,
    change,
    changePct: startValue > 1 ? (change / startValue) * 100 : null,
    deposits: 0,
    withdrawals: 0,
    fees: 0,
    series,
    movers: [],
    amounts: [],
    notes: [...base.notes.filter(note => note.kind !== 'noHistory'), { kind: 'recorded' }]
  };
}

/** The candles that reach back to `startMs` from now. */
export function timeframeFor(lookbackMs: number): Timeframe {
  if (lookbackMs <= DAY_MS) return '1D';
  if (lookbackMs <= 7 * DAY_MS) return '1W';
  if (lookbackMs <= 30 * DAY_MS) return '1M';
  return '1Y';
}

function heldBaseUnits(row: TokenBalanceData): bigint {
  if (row.balanceBaseUnits && /^\d+$/.test(row.balanceBaseUnits)) return BigInt(row.balanceBaseUnits);
  return BigInt(Math.max(0, Math.round(row.balance * 10 ** row.metadata.decimals)));
}

/** The tokens held now, priced as the wallet prices them, plus the listed tokens the history moved. */
function performanceTokens(
  balances: readonly TokenBalanceData[],
  rows: readonly ITransaction[],
  prices: TokenPrices
): PerformanceToken[] {
  const tokens = new Map<string, PerformanceToken>();
  const priced = (faucetId: string, symbol: string) => {
    const quote = tokenQuote(prices, faucetId, symbol);
    if (!quote || quote.kind === 'nominal' || !(quote.price > 0)) return {};
    return {
      priceNow: quote.price,
      historySymbol: quote.kind === 'fixed' ? undefined : priceSymbolFor(faucetId, symbol)
    };
  };
  for (const row of balances) {
    if (!hasKnownScale(row.metadata)) continue;
    const key = normalizedFaucetId(row.tokenId);
    if (tokens.has(key)) continue;
    tokens.set(key, {
      key,
      symbol: row.metadata.symbol,
      decimals: row.metadata.decimals,
      heldNow: heldBaseUnits(row),
      ...priced(row.tokenId, row.metadata.symbol)
    });
  }
  const network = getEffectiveNetworkName();
  const listed = new Map<string, { decimals?: number; symbol?: string }>();
  for (const [faucetId, decimals] of peekTokenDecimals(network) ?? [])
    listed.set(normalizedFaucetId(faucetId), { decimals });
  for (const [faucetId, symbol] of peekTokenSymbols(network) ?? []) {
    const key = normalizedFaucetId(faucetId);
    listed.set(key, { ...listed.get(key), symbol });
  }
  for (const row of rows) {
    for (const faucetId of [row.faucetId, ...(row.assetTotals ?? []).map(total => total.faucetId)]) {
      if (!faucetId) continue;
      const key = normalizedFaucetId(faucetId);
      const known = listed.get(key);
      if (tokens.has(key) || known?.decimals === undefined || !known.symbol) continue;
      tokens.set(key, {
        key,
        symbol: known.symbol,
        decimals: known.decimals,
        heldNow: 0n,
        ...priced(faucetId, known.symbol)
      });
    }
  }
  return [...tokens.values()];
}

/** The tokens a question names: one still held, or one the history moved and the wallet has since let go. */
function namedTokenKeys(
  asset: string,
  balances: readonly TokenBalanceData[],
  tokens: readonly PerformanceToken[],
  map: RedactionMap
): Set<string> {
  const keys = new Set(matchAssetBalance(balances, asset, map).map(row => normalizedFaucetId(row.tokenId)));
  const nicheId = resolveNicheTokenId(asset, map);
  const name = nicheId ? normalizedFaucetId(nicheId) : resolveAssetRef(asset, map).trim().toLowerCase();
  for (const token of tokens) {
    if (token.key === name || (!nicheId && token.symbol.trim().toLowerCase() === name)) keys.add(token.key);
  }
  return keys;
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

/**
 * Answers `query_performance` on the device. The model never sees a figure: balances, history and recorded values are
 * read here, and price providers are asked only for the history of symbols the feed already quotes.
 */
export async function loadPerformance(query: PerformanceQuery, ctx: PerformanceContext): Promise<PerformanceResult> {
  const nowMs = ctx.nowMs ?? Date.now();
  const rows = (await (ctx.readAccountTransactions ?? defaultReadAccountTransactions)(ctx.scope.accountId)).filter(
    row => row.status === ITransactionStatus.Completed
  );
  const times = rows.map(txTimestampMs).filter(at => at > 0);
  const firstActivityMs = times.length > 0 ? Math.min(...times) : undefined;
  const period = resolvePerformancePeriod(query.window, nowMs, firstActivityMs);
  const tokens = performanceTokens(ctx.balances, rows, ctx.tokenPrices);
  const assetKeys = query.asset ? namedTokenKeys(query.asset, ctx.balances, tokens, ctx.map) : undefined;
  const timeframe = timeframeFor(nowMs - period.startMs);
  const readHistory = ctx.readHistory ?? fetchKlineData;
  const symbols = [
    ...new Set(
      tokens
        .filter(token => token.historySymbol && (!assetKeys || assetKeys.has(token.key)))
        .map(token => token.historySymbol!)
    )
  ];
  const history = new Map(
    await Promise.all(
      symbols.map(async symbol => [symbol, await readHistory(symbol, timeframe).catch(() => [])] as const)
    )
  );
  const result = computePerformance({
    period,
    nowMs,
    tokens,
    rows,
    history,
    assetKeys,
    firstActivityMs: query.window === 'all_time' ? undefined : firstActivityMs
  });
  const offline = result.notes.some(note => note.kind === 'noHistory') && result.mode !== 'value';
  if (!offline || assetKeys) return result;
  const observations = await (ctx.readObservations ?? readPortfolioObservations)(ctx.scope, period.startMs).catch(
    () => []
  );
  return fromObservations(result, observations) ?? result;
}
