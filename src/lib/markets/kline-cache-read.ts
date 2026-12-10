import { useRef } from 'react';

import { fetchFromStorage } from 'lib/miden/front/storage';
import type { KlineSeries, TokenPrices } from 'lib/prices/binance';
import { DISPLAY_QUOTE_MAX_AGE_MS } from 'lib/prices/display-feed';
import { PRICE_PROVIDERS, type PriceProvider } from 'lib/prices/source';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { useRetryableSWR } from 'lib/swr';
import { isRecord } from 'lib/update/guards';

const STORAGE_KEY = 'display_klines_v1';
const MAX_POINTS = 1_000;
const EMPTY_SPARKLINES_MAP = new Map<string, KlineSeries>();

function mapsEqualByReference(a: Map<string, KlineSeries>, b: Map<string, KlineSeries>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, series] of a) {
    if (b.get(key) !== series) return false;
  }
  return true;
}

interface SavedSeries {
  requestedAt: number;
  fetchedAt: number;
  series: KlineSeries;
}

interface RequestedSymbol {
  symbol: string;
  provider: PriceProvider | undefined;
}

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function validSeries(value: unknown): value is KlineSeries {
  if (!isRecord(value) || !finiteNumber(value.stepMs) || value.stepMs <= 0 || !Array.isArray(value.points))
    return false;
  if (value.points.length === 0 || value.points.length > MAX_POINTS) return false;
  let previous = -1;
  return value.points.every(point => {
    if (
      !isRecord(point) ||
      !finiteNumber(point.time) ||
      point.time < 0 ||
      point.time <= previous ||
      !finiteNumber(point.value) ||
      point.value <= 0
    )
      return false;
    previous = point.time;
    return true;
  });
}

function parseSavedSeries(record: unknown, now: number): SavedSeries | undefined {
  if (!isRecord(record) || !finiteNumber(record.fetchedAt) || record.fetchedAt > now) return undefined;
  const requestedAt = record.requestedAt ?? record.fetchedAt;
  if (!finiteNumber(requestedAt) || requestedAt > record.fetchedAt) return undefined;
  const rawSeries = record.series;
  if (!validSeries(rawSeries)) return undefined;
  const firstFuture = rawSeries.points.findIndex(point => point.time > now);
  if (firstFuture === 0) return undefined;
  const series = firstFuture < 0 ? rawSeries : { ...rawSeries, points: rawSeries.points.slice(0, firstFuture) };
  return { requestedAt, fetchedAt: record.fetchedAt, series };
}

function cacheKey(symbol: string, provider: PriceProvider | undefined): string {
  return provider ? `${symbol}:1D:${provider}` : `${symbol}:1D`;
}

function selectSavedSeries(
  stored: Record<string, unknown>,
  { symbol, provider }: RequestedSymbol,
  now: number
): SavedSeries | undefined {
  if (provider) return parseSavedSeries(stored[cacheKey(symbol, provider)], now);

  let newest = parseSavedSeries(stored[cacheKey(symbol, undefined)], now);
  for (const candidateProvider of PRICE_PROVIDERS) {
    const candidate = parseSavedSeries(stored[cacheKey(symbol, candidateProvider)], now);
    if (candidate && (!newest || candidate.fetchedAt > newest.fetchedAt)) newest = candidate;
  }
  return newest;
}

async function readCachedSparklines(requested: RequestedSymbol[]): Promise<Map<string, SavedSeries>> {
  const raw = await fetchFromStorage<unknown>(STORAGE_KEY);
  const stored = isRecord(raw) ? raw : {};
  const now = Date.now();
  const saved = new Map<string, SavedSeries>();
  for (const request of requested) {
    const record = selectSavedSeries(stored, request, now);
    if (record) saved.set(request.symbol, record);
  }
  return saved;
}

/**
 * Cache-only Spot sparkline lookup backed by `display_klines_v1` in local storage.
 * Never initiates live kline network requests from Markets lists, Pulse, Search, or Home Watchlist.
 */
export function useCachedSpotSparklines(
  symbols: readonly string[],
  quotes?: TokenPrices
): Map<string, KlineSeries> | undefined {
  const prevMapRef = useRef<Map<string, KlineSeries> | undefined>(undefined);
  const requestedBySymbol = new Map<string, RequestedSymbol>();
  for (const symbol of symbols) {
    if (!/^[A-Z0-9]{1,30}$/.test(symbol) || requestedBySymbol.has(symbol)) continue;
    const quote = quotes?.[symbol];
    const provider = quote?.kind === 'market' ? quote.provider : undefined;
    requestedBySymbol.set(symbol, { symbol, provider });
  }
  const requested = [...requestedBySymbol.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
  const swrKey =
    requested.length > 0
      ? ['markets-cached-sparklines', ...requested.map(({ symbol, provider }) => `${symbol}:${provider ?? ''}`)]
      : null;
  const { data, error } = useRetryableSWR(swrKey, () => readCachedSparklines(requested), {
    suspense: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
    dedupingInterval: 15_000
  });

  const now = Date.now();
  const visible = new Map<string, KlineSeries>();
  let nextExpiry = Infinity;
  for (const [symbol, record] of data ?? []) {
    const expiresAt = record.fetchedAt + DISPLAY_QUOTE_MAX_AGE_MS + 1;
    if (record.fetchedAt > now || expiresAt <= now) continue;
    nextExpiry = Math.min(nextExpiry, expiresAt);
    visible.set(symbol, record.series);
  }
  useQuoteClock(Number.isFinite(nextExpiry) ? nextExpiry : undefined);
  if (requested.length === 0) {
    prevMapRef.current = undefined;
    return undefined;
  }
  if (data === undefined) {
    const fallback = error ? EMPTY_SPARKLINES_MAP : undefined;
    prevMapRef.current = fallback;
    return fallback;
  }
  const next = visible.size === 0 ? EMPTY_SPARKLINES_MAP : visible;
  if (prevMapRef.current && mapsEqualByReference(prevMapRef.current, next)) {
    return prevMapRef.current;
  }
  prevMapRef.current = next;
  return next;
}
