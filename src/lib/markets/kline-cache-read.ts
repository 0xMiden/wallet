import { useRef } from 'react';

import isEqual from 'fast-deep-equal';

import { preloadStorage } from 'lib/miden/front/storage';
import type { KlineSeries, TokenPrices } from 'lib/prices/binance';
import { DISPLAY_QUOTE_MAX_AGE_MS } from 'lib/prices/display-feed';
import { PRICE_PROVIDERS, type PriceProvider } from 'lib/prices/source';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { useRetryableSWR } from 'lib/swr';
import { isRecord } from 'lib/update/guards';

const STORAGE_KEY = 'display_klines_v1';
const MAX_POINTS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const EMPTY_SPARKLINES_MAP = new Map<string, KlineSeries>();
const validatedSeries = new WeakMap<object, KlineSeries | null>();
const visiblePrefixes = new WeakMap<KlineSeries, Map<number, KlineSeries>>();
const comparedVisiblePrefixes = new WeakMap<KlineSeries, Map<number, WeakMap<KlineSeries, boolean>>>();

function mapsEqualByReference(a: Map<string, KlineSeries>, b: Map<string, KlineSeries>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, series] of a) {
    if (b.get(key) !== series) return false;
  }
  return true;
}

function visibleSeriesEqual(series: KlineSeries, prefixLength: number, previous: KlineSeries): boolean {
  let byPrefix = comparedVisiblePrefixes.get(series);
  if (!byPrefix) {
    byPrefix = new Map();
    comparedVisiblePrefixes.set(series, byPrefix);
  }
  let byPrevious = byPrefix.get(prefixLength);
  if (!byPrevious) {
    byPrevious = new WeakMap();
    byPrefix.set(prefixLength, byPrevious);
  }
  const cached = byPrevious.get(previous);
  if (cached !== undefined) return cached;
  const equal = isEqual(previous, series);
  byPrevious.set(previous, equal);
  return equal;
}

function visiblePrefix(series: KlineSeries, prefixLength: number): KlineSeries {
  if (prefixLength === series.points.length) return series;
  let byPrefix = visiblePrefixes.get(series);
  if (!byPrefix) {
    byPrefix = new Map();
    visiblePrefixes.set(series, byPrefix);
  }
  let visible = byPrefix.get(prefixLength);
  if (!visible) {
    visible = { ...series, points: series.points.slice(0, prefixLength) };
    byPrefix.set(prefixLength, visible);
  }
  return visible;
}

interface SavedSeries {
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

function parseSavedSeries(
  record: unknown,
  now: number,
  trackDeadline: (time: number) => void
): SavedSeries | undefined {
  if (!isRecord(record) || !finiteNumber(record.fetchedAt)) return undefined;
  const fetchedAt = record.fetchedAt;
  const expiresAt = fetchedAt + DISPLAY_QUOTE_MAX_AGE_MS + 1;
  if (expiresAt <= now) return undefined;
  const requestedAt = record.requestedAt ?? fetchedAt;
  if (!finiteNumber(requestedAt) || requestedAt > fetchedAt) return undefined;
  if (fetchedAt > now) {
    trackDeadline(fetchedAt);
    return undefined;
  }

  let series = validatedSeries.get(record);
  if (series === undefined) {
    const rawSeries = record.series;
    series = validSeries(rawSeries) ? rawSeries : null;
    validatedSeries.set(record, series);
  }
  if (!series) return undefined;
  if (series.points.at(-1)!.time <= now) return { fetchedAt, series };

  const firstFuture = series.points.findIndex(point => point.time > now);
  const futureAt = series.points[firstFuture]!.time;
  if (futureAt < expiresAt) trackDeadline(futureAt);
  if (firstFuture === 0) return undefined;
  return { fetchedAt, series: visiblePrefix(series, firstFuture) };
}

function cacheKey(symbol: string, provider: PriceProvider | undefined): string {
  return provider ? `${symbol}:1D:${provider}` : `${symbol}:1D`;
}

function selectSavedSeries(
  stored: Record<string, unknown>,
  { symbol, provider }: RequestedSymbol,
  now: number,
  trackDeadline: (time: number) => void
): SavedSeries | undefined {
  if (provider) return parseSavedSeries(stored[cacheKey(symbol, provider)], now, trackDeadline);

  let newest = parseSavedSeries(stored[cacheKey(symbol, undefined)], now, trackDeadline);
  for (const candidateProvider of PRICE_PROVIDERS) {
    const candidate = parseSavedSeries(stored[cacheKey(symbol, candidateProvider)], now, trackDeadline);
    if (candidate && (!newest || candidate.fetchedAt > newest.fetchedAt)) newest = candidate;
  }
  return newest;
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
  const { data, error } = useRetryableSWR<unknown>(
    requestedBySymbol.size > 0 ? STORAGE_KEY : null,
    () => preloadStorage([STORAGE_KEY]),
    {
      suspense: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
      dedupingInterval: 15_000
    }
  );

  const now = Date.now();
  const visible = new Map<string, KlineSeries>();
  let nextDeadline = Infinity;
  const trackDeadline = (time: number) => {
    if (time > now && time - now <= MAX_TIMEOUT_MS) nextDeadline = Math.min(nextDeadline, time);
  };
  if (isRecord(data)) {
    for (const request of requestedBySymbol.values()) {
      const record = selectSavedSeries(data, request, now, trackDeadline);
      if (!record) continue;
      trackDeadline(record.fetchedAt + DISPLAY_QUOTE_MAX_AGE_MS + 1);
      const previous = prevMapRef.current?.get(request.symbol);
      const prefixLength = record.series.points.length;
      visible.set(
        request.symbol,
        previous && visibleSeriesEqual(record.series, prefixLength, previous) ? previous : record.series
      );
    }
  }
  useQuoteClock(Number.isFinite(nextDeadline) ? nextDeadline : undefined);
  if (requestedBySymbol.size === 0) {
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
