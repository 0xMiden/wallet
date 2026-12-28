import axios from 'axios';
import PQueue from 'p-queue';

import { monotonicNowMs } from 'lib/miden/sync-backoff';

import type { KlinePoint, MarketQuote, Timeframe } from './binance';

const KRAKEN_API_BASE = 'https://api.kraken.com/0/public';
const REQUEST_TIMEOUT = 10_000;
const RATE_LIMIT_PAUSE_MS = 30_000;
const MAX_RATE_LIMIT_PAUSE_MS = 5 * 60_000;
const BULK_CATALOG_REFRESH_COOLDOWN_MS = 5 * 60_000;
const MAX_TICKER_PAIRS = 50;
const MARKET_INTERVAL_MS = 1000;
const HISTORY_INTERVAL_MS = 250;

// Kraken counts public requests by IP, and OHLC separately by IP and pair. Enforce
// spacing with monotonic deadlines so backward wall-clock jumps cannot stall queues.
const marketQueue = new PQueue({ concurrency: 1 });
const historyQueue = new PQueue({ concurrency: 2 });
const nextHistoryRead = new Map<string, number>();
const historyPairTails = new Map<string, Promise<void>>();
let nextMarketRead: number | undefined;
let nextHistoryGlobalRead: number | undefined;
let globalHistoryTail: Promise<void> = Promise.resolve();
let pausedUntil: number | undefined;

interface KrakenResponse<T> {
  error: string[];
  result: T;
}

interface KrakenMarket {
  wsname?: string;
  quote: string;
  status: string;
}

interface KrakenTicker {
  c: string[];
}

type KrakenCandle = [number, string, string, string, string, string, string, number];
type KrakenHistory = Record<string, KrakenCandle[] | number>;

class KrakenApiError extends Error {
  constructor(readonly errors: readonly string[]) {
    super(`Kraken: ${errors.join(', ')}`);
  }
}

function hasUnknownPair(error: Error): boolean {
  return (
    error instanceof KrakenApiError &&
    error.errors.length > 0 &&
    error.errors.every(message => message === 'EQuery:Unknown asset pair')
  );
}

function isPaused(): boolean {
  return pausedUntil !== undefined && monotonicNowMs() < pausedUntil;
}

function parseRetryAfterPauseMs(header: unknown): number {
  if (typeof header !== 'string') return RATE_LIMIT_PAUSE_MS;
  const trimmed = header.trim();
  let delayMs: number;
  if (/^\d+$/.test(trimmed)) {
    delayMs = Number(trimmed) * 1000;
  } else if (trimmed.endsWith(' GMT')) {
    const retryAt = Date.parse(trimmed);
    if (Number.isNaN(retryAt)) return RATE_LIMIT_PAUSE_MS;
    delayMs = Math.max(0, retryAt - Date.now());
  } else {
    return RATE_LIMIT_PAUSE_MS;
  }
  return Math.max(RATE_LIMIT_PAUSE_MS, Math.min(delayMs, MAX_RATE_LIMIT_PAUSE_MS));
}

function recordRateLimit(error: unknown) {
  let pauseMs: number | undefined;
  if (axios.isAxiosError(error) && error.response?.status === 429) {
    pauseMs = parseRetryAfterPauseMs(error.response.headers?.['retry-after']);
  } else if (error instanceof KrakenApiError && error.errors.some(message => /rate limit|throttled/i.test(message))) {
    pauseMs = RATE_LIMIT_PAUSE_MS;
  }
  if (pauseMs !== undefined) {
    pausedUntil = Math.max(pausedUntil ?? -Infinity, monotonicNowMs() + pauseMs);
  }
}

async function waitUntil(getDeadline: () => number | undefined): Promise<void> {
  // Other callers may extend the deadline while waiting. Recheck after each wake.
  for (;;) {
    if (isPaused()) throw new Error('Kraken rate limit');
    const deadline = getDeadline();
    const delay = deadline === undefined ? 0 : deadline - monotonicNowMs();
    if (delay <= 0) return;
    await new Promise(resolve => setTimeout(resolve, Math.ceil(delay)));
  }
}

async function claimHistoryGlobalSlot(): Promise<void> {
  const previous = globalHistoryTail;
  let release!: () => void;
  globalHistoryTail = new Promise<void>(resolve => {
    release = resolve;
  });
  await previous;
  try {
    await waitUntil(() => nextHistoryGlobalRead);
    nextHistoryGlobalRead = monotonicNowMs() + HISTORY_INTERVAL_MS;
  } finally {
    release();
  }
}

async function sendRequest<T>(endpoint: string, params: Record<string, string | number>): Promise<T> {
  try {
    const { data } = await axios.get<KrakenResponse<T>>(`${KRAKEN_API_BASE}/${endpoint}`, {
      params,
      timeout: REQUEST_TIMEOUT
    });
    if (data.error.length > 0) throw new KrakenApiError(data.error);
    return data.result;
  } catch (error) {
    recordRateLimit(error);
    throw error;
  }
}

async function requestHistory<T>(endpoint: string, params: Record<string, string | number>, pair: string): Promise<T> {
  const previous = historyPairTails.get(pair) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  historyPairTails.set(pair, tail);
  const releasePair = () => {
    release();
    if (historyPairTails.get(pair) === tail) historyPairTails.delete(pair);
  };
  await previous;
  try {
    await waitUntil(() => nextHistoryRead.get(pair));
    return await historyQueue.add(async () => {
      try {
        await claimHistoryGlobalSlot();
        nextHistoryRead.set(pair, monotonicNowMs() + MARKET_INTERVAL_MS);
      } finally {
        releasePair();
      }
      return sendRequest<T>(endpoint, params);
    });
  } catch (error) {
    releasePair();
    throw error;
  }
}

async function request<T>(endpoint: string, params: Record<string, string | number>): Promise<T> {
  if (endpoint === 'OHLC' && typeof params.pair === 'string') {
    return requestHistory<T>(endpoint, params, params.pair);
  }
  if (isPaused()) throw new Error('Kraken rate limit');
  return marketQueue.add(async () => {
    await waitUntil(() => nextMarketRead);
    nextMarketRead = monotonicNowMs() + MARKET_INTERVAL_MS;
    return sendRequest<T>(endpoint, params);
  });
}

let usdMarkets: ReadonlyMap<string, string> | undefined;
let pendingUsdMarkets: Promise<ReadonlyMap<string, string>> | undefined;
let usdMarketsVersion = 0;
let lastBulkInvalidation: number | undefined;

/** Monotonic catalog version incremented on unknown asset pairs or cooldown-throttled bulk Ticker omissions. */
export function krakenMarketCatalogVersion(): number {
  return usdMarketsVersion;
}

function invalidateUsdMarkets(): void {
  usdMarkets = undefined;
  pendingUsdMarkets = undefined;
  usdMarketsVersion += 1;
}

async function readUsdMarkets(): Promise<ReadonlyMap<string, string>> {
  if (usdMarkets) return usdMarkets;
  if (pendingUsdMarkets) return pendingUsdMarkets;
  const version = usdMarketsVersion;
  const read = async (): Promise<ReadonlyMap<string, string>> => {
    // Missing-pair errors can omit CORS headers. Read successful bulk metadata instead.
    const result = await request<Record<string, KrakenMarket>>('AssetPairs', {});
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      throw new Error('Kraken market metadata is invalid');
    }
    const entries = Object.entries(result);
    if (
      entries.length === 0 ||
      !entries.every(
        ([pair, market]) =>
          pair.length > 0 &&
          typeof market === 'object' &&
          market !== null &&
          typeof market.status === 'string' &&
          market.status.length > 0 &&
          typeof market.quote === 'string' &&
          market.quote.length > 0 &&
          (market.wsname === undefined || typeof market.wsname === 'string')
      )
    ) {
      throw new Error('Kraken market metadata is invalid');
    }
    const markets = new Map<string, string>();
    for (const [pair, market] of entries) {
      if (market.status === 'online' && (market.quote === 'ZUSD' || market.quote === 'USD') && market.wsname) {
        markets.set(market.wsname, pair);
      }
    }
    if (version === usdMarketsVersion) usdMarkets = markets;
    return markets;
  };
  const pending = read();
  pendingUsdMarkets = pending;
  try {
    return await pending;
  } finally {
    if (pendingUsdMarkets === pending) pendingUsdMarkets = undefined;
  }
}

/** Find an active direct USD market. A request failure does not prove that a market is absent. */
export async function findKrakenUsdMarket(symbol: string): Promise<string | null> {
  if (!/^[A-Z0-9]{1,30}$/.test(symbol)) return null;
  // Kraken's REST catalog also uses the legacy display names XBT and XDG.
  const alias = symbol === 'BTC' ? 'XBT' : symbol === 'DOGE' ? 'XDG' : symbol;
  const markets = await readUsdMarkets();
  return markets.get(`${symbol}/USD`) ?? markets.get(`${alias}/USD`) ?? null;
}

async function readHistory(pair: string, interval: number, since: number): Promise<KrakenCandle[]> {
  const result = await request<KrakenHistory>('OHLC', { pair, interval, since });
  const rows = result[pair];
  if (Array.isArray(rows)) return rows;
  // Kraken can return a canonical pair name instead of the request's alias.
  const series = Object.values(result).filter(Array.isArray);
  return series.length === 1 ? (series[0] ?? []) : [];
}

// A 1D chart and a rolling change need the same five-minute candles. Include the
// last completed close before the window, and share the read for this candle only.
const dailyHistory = new Map<string, Promise<KrakenCandle[]>>();
let dailyWindow: number | undefined;

function readDailyHistory(pair: string, now: number): Promise<KrakenCandle[]> {
  const since = Math.floor((now - 86400) / 300) * 300 - 300;
  if (dailyWindow === undefined || since > dailyWindow) {
    dailyHistory.clear();
    dailyWindow = since;
  } else if (since < dailyWindow) {
    return readHistory(pair, 5, since);
  }
  const cached = dailyHistory.get(pair);
  if (cached) return cached;
  const rows = readHistory(pair, 5, since).then(
    result => {
      if (result.length === 0 && dailyHistory.get(pair) === rows) dailyHistory.delete(pair);
      return result;
    },
    error => {
      if (dailyHistory.get(pair) === rows) dailyHistory.delete(pair);
      throw error;
    }
  );
  dailyHistory.set(pair, rows);
  return rows;
}

async function quoteWithHistory(
  pair: string,
  ticker: KrakenTicker,
  observedAt: number
): Promise<MarketQuote | undefined> {
  const price = Number(ticker.c[0]);
  if (!(price > 0) || !Number.isFinite(price)) return undefined;
  const now = Math.floor(observedAt / 1000);
  const target = now - 24 * 60 * 60;
  const interval = 5 * 60;
  const rows = await readDailyHistory(pair, now);
  let previousTime = 0;
  let previous = 0;
  for (const row of rows) {
    const closeTime = row[0] + interval;
    const value = Number(row[4]);
    if (
      closeTime <= target &&
      closeTime > target - interval &&
      closeTime > previousTime &&
      value > 0 &&
      Number.isFinite(value)
    ) {
      previousTime = closeTime;
      previous = value;
    }
  }
  if (!(previous > 0)) return undefined;
  // The rolling 24-hour change uses a completed close with five-minute precision.
  // Kraken's ticker open is midnight UTC, so it is not a rolling 24-hour reference.
  const change24h = price - previous;
  const percentageChange24h = (change24h / previous) * 100;
  if (!Number.isFinite(change24h) || !Number.isFinite(percentageChange24h)) return undefined;
  return { price, change24h, percentageChange24h, observedAt };
}

async function readTickers(pairs: readonly string[]): Promise<Record<string, KrakenTicker>> {
  if (pairs.length <= MAX_TICKER_PAIRS) {
    try {
      return await request('Ticker', { pair: pairs.join(',') });
    } catch (error) {
      if (!(error instanceof Error) || !hasUnknownPair(error)) throw error;
      invalidateUsdMarkets();
      if (pairs.length === 1) throw error;
    }
  }
  // An empty filter returns all pairs. One bulk read also isolates a removed pair
  // without retrying each member of a rejected batch.
  return request('Ticker', {});
}

const pendingQuotes = new Map<string, Promise<MarketQuote | undefined>>();

async function readPairPrices(
  pairs: readonly string[],
  settle: (pair: string, quote: MarketQuote | undefined) => void
): Promise<void> {
  try {
    const tickers = await readTickers(pairs);
    if (
      pairs.length > MAX_TICKER_PAIRS &&
      Object.keys(tickers).length > 0 &&
      pairs.some(pair => !Object.prototype.hasOwnProperty.call(tickers, pair))
    ) {
      const now = monotonicNowMs();
      if (lastBulkInvalidation === undefined || now - lastBulkInvalidation >= BULK_CATALOG_REFRESH_COOLDOWN_MS) {
        lastBulkInvalidation = now;
        invalidateUsdMarkets();
      }
    }
    const observedAt = Date.now();
    const queue = pairs.values();
    const readNext = async (): Promise<void> => {
      for (const pair of queue) {
        const ticker = tickers[pair];
        if (!ticker) {
          settle(pair, undefined);
          continue;
        }
        let quote: MarketQuote | undefined;
        try {
          quote = await quoteWithHistory(pair, ticker, observedAt);
        } catch {
          // A failed history request has no usable 24-hour quote.
        }
        settle(pair, quote);
      }
    };
    await Promise.all([readNext(), readNext()]);
  } catch {
    // A failed ticker batch has no usable quotes.
  } finally {
    for (const pair of pairs) settle(pair, undefined);
  }
}

/** Share overlapping reads by market, including when two symbols use the same pair. */
export async function fetchKrakenPrices(markets: ReadonlyMap<string, string>): Promise<Record<string, MarketQuote>> {
  const missing = [...new Set(markets.values())].filter(pair => !pendingQuotes.has(pair));
  if (missing.length > 0) {
    const resolvers = new Map<string, (quote: MarketQuote | undefined) => void>();
    for (const pair of missing) {
      let resolvePair!: (quote: MarketQuote | undefined) => void;
      const entry = new Promise<MarketQuote | undefined>(resolve => {
        resolvePair = resolve;
      }).finally(() => {
        if (pendingQuotes.get(pair) === entry) pendingQuotes.delete(pair);
      });
      resolvers.set(pair, resolvePair);
      pendingQuotes.set(pair, entry);
    }
    const settle = (pair: string, quote: MarketQuote | undefined) => {
      const resolve = resolvers.get(pair);
      if (!resolve) return;
      resolvers.delete(pair);
      resolve(quote);
    };
    void readPairPrices(missing, settle);
  }

  const prices: Record<string, MarketQuote> = {};
  await Promise.all(
    [...markets].map(async ([symbol, pair]) => {
      const quote = await pendingQuotes.get(pair);
      if (quote) prices[symbol] = quote;
    })
  );
  return prices;
}

const HISTORY_CONFIGS: Record<Exclude<Timeframe, 'YTD'>, { interval: number; seconds: number }> = {
  '1H': { interval: 1, seconds: 60 * 60 },
  '1D': { interval: 5, seconds: 24 * 60 * 60 },
  '1W': { interval: 60, seconds: 7 * 24 * 60 * 60 },
  '1M': { interval: 240, seconds: 30 * 24 * 60 * 60 },
  '1Y': { interval: 1440, seconds: 365 * 24 * 60 * 60 }
};

/** The length in milliseconds of the candles `fetchKrakenKlineData` asks for at the timeframe. */
export function krakenCandleMs(timeframe: Timeframe): number {
  const minutes = timeframe === 'YTD' ? 1440 : HISTORY_CONFIGS[timeframe].interval;
  return minutes * 60_000;
}

/** Fetch direct USD close prices within the requested time range. */
export async function fetchKrakenKlineData(pair: string, timeframe: Timeframe): Promise<KlinePoint[]> {
  const now = Math.floor(Date.now() / 1000);
  const config =
    timeframe === 'YTD'
      ? { interval: 1440, seconds: now - Math.floor(new Date(new Date().getFullYear(), 0, 1).getTime() / 1000) }
      : HISTORY_CONFIGS[timeframe];
  const since = now - config.seconds;
  try {
    const rows =
      timeframe === '1D' ? await readDailyHistory(pair, now) : await readHistory(pair, config.interval, since);
    return rows.flatMap(row => {
      const time = row[0];
      const value = Number(row[4]);
      return Number.isFinite(time) && time >= since && time <= now && value > 0 && Number.isFinite(value)
        ? [{ time: time * 1000, value }]
        : [];
    });
  } catch {
    return [];
  }
}
