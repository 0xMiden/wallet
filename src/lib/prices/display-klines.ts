import { useMemo } from 'react';

import { useSWRConfig } from 'swr';

import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import { useRetryableSWR } from 'lib/swr';
import { isRecord } from 'lib/update/guards';

import type { KlineSeries, Timeframe } from './binance';
import { DISPLAY_QUOTE_MAX_AGE_MS } from './display-feed';
import { fetchKlineSeries } from './feed';
import { useQuoteClock } from './use-quote-clock';

const STORAGE_KEY = 'display_klines_v1';
const MAX_CACHE_LENGTH = 512 * 1024;
const MAX_POINTS = 1_000;
const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

interface SavedSeries {
  requestedAt: number;
  fetchedAt: number;
  series: KlineSeries;
}

function validSeries(value: unknown): value is KlineSeries {
  if (!isRecord(value) || !finiteNumber(value.stepMs) || value.stepMs <= 0 || !Array.isArray(value.points))
    return false;
  if (value.points.length === 0 || value.points.length > MAX_POINTS) return false;
  let previous = -1;
  return value.points.every(point => {
    if (
      !isRecord(point) ||
      !finiteNumber(point.time) ||
      point.time <= previous ||
      !finiteNumber(point.value) ||
      point.value <= 0
    )
      return false;
    previous = point.time;
    return true;
  });
}

function availableSeries(value: unknown, now: number): KlineSeries | undefined {
  if (!validSeries(value)) return undefined;
  // An exchange can open its newest candle before a slow device reaches that timestamp.
  const firstFuture = value.points.findIndex(point => point.time > now);
  if (firstFuture === 0) return undefined;
  return firstFuture < 0 ? value : { ...value, points: value.points.slice(0, firstFuture) };
}

async function readCache(): Promise<Record<string, unknown>> {
  const stored = await fetchFromStorage<unknown>(STORAGE_KEY);
  return isRecord(stored) ? stored : {};
}

function parseSavedSeries(record: unknown, now: number): SavedSeries | undefined {
  if (
    !isRecord(record) ||
    !finiteNumber(record.fetchedAt) ||
    record.fetchedAt > now ||
    now - record.fetchedAt > DISPLAY_QUOTE_MAX_AGE_MS
  )
    return undefined;
  const requestedAt = record.requestedAt ?? record.fetchedAt;
  if (!finiteNumber(requestedAt) || requestedAt > record.fetchedAt) return undefined;
  const series = availableSeries(record.series, now);
  return series ? { requestedAt, fetchedAt: record.fetchedAt, series } : undefined;
}

function isNewerSeries(saved: SavedSeries, incoming: SavedSeries): boolean {
  if (saved.requestedAt !== incoming.requestedAt) return saved.requestedAt > incoming.requestedAt;
  return saved.series.points.at(-1)!.time > incoming.series.points.at(-1)!.time;
}

async function refreshSeries(key: string, symbol: string, timeframe: Timeframe): Promise<SavedSeries | undefined> {
  const requestedAt = Date.now();
  const fetched = await fetchKlineSeries(symbol, timeframe).catch(() => undefined);
  const fetchedAt = Date.now();
  const series = availableSeries(fetched, fetchedAt);
  if (!series) return undefined;
  const next = { requestedAt, fetchedAt, series };
  return inStorageTurn(STORAGE_KEY, async () => {
    const stored = await readCache();
    const now = Date.now();
    const previous = parseSavedSeries(stored[key], now);
    if (previous && isNewerSeries(previous, next)) return previous;

    const entries = Object.entries(stored).flatMap(([id, raw]) => {
      if (id === key) return [];
      const saved = parseSavedSeries(raw, now);
      return saved ? [[id, saved] as const] : [];
    });
    const recent = [[key, next] as const, ...entries].sort(([, a], [, b]) => b.fetchedAt - a.fetchedAt);
    const retained: Array<readonly [string, SavedSeries]> = [];
    // Desktop shares its storage quota with wallet state. Bound the entire serialized cache.
    let remaining = MAX_CACHE_LENGTH - STORAGE_KEY.length - 2;
    for (const [id, saved] of recent) {
      const length = JSON.stringify(id).length + JSON.stringify(saved).length + 2;
      if (length > remaining) continue;
      retained.push([id, saved]);
      remaining -= length;
    }
    await putToStorage(STORAGE_KEY, Object.fromEntries(retained));
    return next;
  }).catch(() => next);
}

/** Market candles for display, with storage and live reads running independently. */
export function useDisplayKlines(symbols: readonly string[] | undefined, timeframe: Timeframe) {
  const year = timeframe === 'YTD' ? new Date().getFullYear() : null;
  const requested = symbols?.filter(symbol => /^[A-Z0-9]{1,30}$/.test(symbol)) ?? [];
  const key = requested.length > 0 ? [timeframe, year, ...requested] : null;
  const seriesKey = (symbol: string) => `${symbol}:${year ?? timeframe}`;
  const cachedKey = key && ['cached-display-klines', ...key];
  const { mutate } = useSWRConfig();
  const { data: cached } = useRetryableSWR(
    cachedKey,
    async () => {
      const stored = await readCache().catch(() => undefined);
      const now = Date.now();
      const series = new Map<string, SavedSeries>();
      for (const symbol of requested) {
        const saved = parseSavedSeries(stored?.[seriesKey(symbol)], now);
        if (saved) series.set(symbol, saved);
      }
      return series;
    },
    { suspense: false, revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const { data: live } = useRetryableSWR(
    key && ['display-klines', ...key],
    async () => {
      const entries = await Promise.all(
        requested.map(
          async (symbol): Promise<[string, SavedSeries | undefined]> => [
            symbol,
            await refreshSeries(seriesKey(symbol), symbol, timeframe)
          ]
        )
      );
      const series = new Map<string, SavedSeries>();
      if (entries.some(([, value]) => value)) {
        const stored = await readCache().catch(() => undefined);
        const now = Date.now();
        for (const [symbol, value] of entries) {
          if (!value) continue;
          const latest = parseSavedSeries(stored?.[seriesKey(symbol)], now);
          series.set(symbol, latest && isNewerSeries(latest, value) ? latest : value);
        }
      }
      if (cachedKey && series.size > 0) {
        // A late response still belongs to the chart range it requested.
        await mutate<Map<string, SavedSeries>>(cachedKey, previous => new Map([...(previous ?? []), ...series]), {
          revalidate: false
        });
      }
      return series;
    },
    { suspense: false, refreshInterval: 5 * 60_000, dedupingInterval: 60_000 }
  );
  const records = useMemo(() => new Map([...(cached ?? []), ...(live ?? [])]), [cached, live]);
  const now = Date.now();
  let nextExpiry = Infinity;
  const visible = new Map<string, KlineSeries>();
  for (const [symbol, record] of records) {
    const expiresAt = record.fetchedAt + DISPLAY_QUOTE_MAX_AGE_MS + 1;
    if (record.fetchedAt > now || expiresAt <= now) continue;
    nextExpiry = Math.min(nextExpiry, expiresAt);
    visible.set(symbol, record.series);
  }
  useQuoteClock(Number.isFinite(nextExpiry) ? nextExpiry : undefined);
  return visible.size > 0 || (cached && live) ? visible : undefined;
}
