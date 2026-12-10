import { act, renderHook, waitFor } from '@testing-library/react';
import { mutate } from 'swr';

import type { TokenPrices } from 'lib/prices/binance';
import { DISPLAY_QUOTE_MAX_AGE_MS } from 'lib/prices/display-feed';
import { fetchSourcedKlineSeries } from 'lib/prices/feed';

import { useCachedSpotSparklines } from './kline-cache-read';

const mockFetchFromStorage = jest.fn();

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async ([key]: [string]) => ({ [key]: await mockFetchFromStorage(key) })
  })
}));

jest.mock('lib/prices/feed', () => ({
  fetchSourcedKlineSeries: jest.fn(async () => {
    throw new Error('live fetch forbidden');
  })
}));

describe('useCachedSpotSparklines', () => {
  let globalFetchSpy: jest.SpyInstance | undefined;

  beforeEach(async () => {
    await mutate('display_klines_v1', undefined);
    mockFetchFromStorage.mockReset();
    jest.mocked(fetchSourcedKlineSeries).mockClear();
    if (typeof globalThis.fetch === 'function') {
      globalFetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network fetch forbidden'));
    }
  });

  afterEach(() => {
    globalFetchSpy?.mockRestore();
    globalFetchSpy = undefined;
    jest.useRealTimers();
  });

  it('normalizes symbol order and duplicates to share one cached storage read without live fetches', async () => {
    const now = Date.now();
    mockFetchFromStorage.mockResolvedValue({
      'BTC:1D:binance': {
        requestedAt: now - 1_000,
        fetchedAt: now - 500,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 90_000 }] }
      },
      'ETH:1D:binance': {
        requestedAt: now - 1_000,
        fetchedAt: now - 500,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 3_000 }] }
      }
    });

    const { result, rerender } = renderHook(({ symbols }: { symbols: string[] }) => useCachedSpotSparklines(symbols), {
      initialProps: { symbols: ['ETH', 'BTC', 'ETH', 'bad!'] }
    });

    await waitFor(() => expect(result.current?.size).toBe(2));
    const initialMap = result.current;
    expect(result.current?.get('BTC')?.points[0]?.value).toBe(90_000);
    expect(result.current?.get('ETH')?.points[0]?.value).toBe(3_000);
    expect(mockFetchFromStorage).toHaveBeenCalledTimes(1);
    expect(mockFetchFromStorage).toHaveBeenCalledWith('display_klines_v1');

    rerender({ symbols: ['BTC', 'ETH'] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(initialMap);
    expect(result.current?.size).toBe(2);
    expect(mockFetchFromStorage).toHaveBeenCalledTimes(1);
    expect(fetchSourcedKlineSeries).not.toHaveBeenCalled();
    expect(globalFetchSpy?.mock.calls.length ?? 0).toBe(0);
  });

  it('reuses validated series when a rerender keeps the raw cache and request unchanged', async () => {
    const now = Date.now();
    const readPoint = jest.fn(() => 90_000);
    mockFetchFromStorage.mockResolvedValue({
      'BTC:1D:binance': {
        fetchedAt: now - 500,
        series: {
          stepMs: 3_600_000,
          points: [
            {
              time: now - 2_000,
              get value() {
                return readPoint();
              }
            }
          ]
        }
      }
    });
    const { result, rerender } = renderHook(() => useCachedSpotSparklines(['BTC']));
    await waitFor(() => expect(result.current?.size).toBe(1));
    const initialValidations = readPoint.mock.calls.length;
    expect(initialValidations).toBeGreaterThan(0);
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    expect(readPoint).toHaveBeenCalledTimes(initialValidations);
  });

  it('reveals a future candle when the clock reaches it without revalidating the cache', async () => {
    jest.useFakeTimers();
    const now = Date.now();
    const series = {
      stepMs: 3_600_000,
      points: [
        { time: now - 1_000, value: 90_000 },
        { time: now + 500, value: 90_100 }
      ]
    };
    const readSeries = jest.fn(() => series);
    mockFetchFromStorage.mockResolvedValue({
      'BTC:1D:binance': {
        fetchedAt: now - 100,
        get series() {
          return readSeries();
        }
      }
    });

    const { result } = renderHook(() => useCachedSpotSparklines(['BTC']));
    await waitFor(() => expect(result.current?.get('BTC')?.points).toHaveLength(1));
    const readsBeforeClockTick = readSeries.mock.calls.length;
    act(() => jest.advanceTimersByTime(500));
    expect(result.current?.get('BTC')?.points).toEqual(series.points);
    expect(readSeries).toHaveBeenCalledTimes(readsBeforeClockTick);
    expect(mockFetchFromStorage).toHaveBeenCalledTimes(1);
  });

  it('does not arm a quote-clock timeout beyond the browser limit', async () => {
    jest.useFakeTimers();
    const schedule = jest.spyOn(globalThis, 'setTimeout');
    const now = Date.now();
    const futureTime = now + 30 * 24 * 60 * 60 * 1_000;
    mockFetchFromStorage.mockResolvedValue({
      'BTC:1D:binance': {
        fetchedAt: futureTime,
        series: { stepMs: 3_600_000, points: [{ time: now - 100, value: 90_000 }] }
      }
    });
    try {
      const { result } = renderHook(() => useCachedSpotSparklines(['BTC']));
      await waitFor(() => expect(result.current?.has('BTC')).toBe(false));
      expect(schedule.mock.calls.some(([, timeout]) => Number(timeout) > 2_147_483_647)).toBe(false);
    } finally {
      schedule.mockRestore();
    }
  });

  it('compares an equivalent replacement sparkline only once across unchanged renders', async () => {
    const now = Date.now();
    const firstSeries = { stepMs: 3_600_000, points: [{ time: now - 1_000, value: 90_000 }] };
    const oldSnapshot = { 'BTC:1D:binance': { fetchedAt: now - 500, series: firstSeries } };
    const readValue = jest.fn(() => 90_000);
    mockFetchFromStorage.mockResolvedValue(oldSnapshot);
    const { result, rerender } = renderHook(() => useCachedSpotSparklines(['BTC']));
    await waitFor(() => expect(result.current?.get('BTC')).toBe(firstSeries));

    await act(async () => {
      await mutate(
        'display_klines_v1',
        {
          'BTC:1D:binance': {
            fetchedAt: now - 500,
            series: {
              stepMs: 3_600_000,
              points: [
                {
                  time: now - 1_000,
                  get value() {
                    return readValue();
                  }
                }
              ]
            }
          },
          'ETH:1D:binance': { fetchedAt: now - 500, series: firstSeries }
        },
        false
      );
    });
    const initialReads = readValue.mock.calls.length;
    expect(initialReads).toBeGreaterThan(0);
    expect(result.current?.get('BTC')).toBe(firstSeries);

    rerender();
    expect(readValue).toHaveBeenCalledTimes(initialReads);
  });

  it('tracks per-symbol provider switching, mixed providers, pinned misses, and legacy records', async () => {
    const now = Date.now();
    mockFetchFromStorage.mockResolvedValue({
      'ETH:1D:binance': {
        requestedAt: now - 1_000,
        fetchedAt: now - 500,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 3_010 }] }
      },
      'ETH:1D:kraken': {
        requestedAt: now - 900,
        fetchedAt: now - 200,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 3_020 }] }
      },
      // Legacy unqualified BTC record without requestedAt beats older kraken record when unpinned
      'BTC:1D': {
        fetchedAt: now - 100,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 91_000 }] }
      },
      'BTC:1D:kraken': {
        requestedAt: now - 2_000,
        fetchedAt: now - 1_500,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 89_500 }] }
      },
      // SOL exists only on binance so pinning kraken must miss
      'SOL:1D:binance': {
        requestedAt: now - 1_000,
        fetchedAt: now - 500,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 150 }] }
      }
    });

    const initialQuotes: TokenPrices = {
      ETH: { kind: 'market', provider: 'binance', price: 3_010, change24h: 0, percentageChange24h: 0 },
      SOL: { kind: 'market', provider: 'kraken', price: 150, change24h: 0, percentageChange24h: 0 }
    };

    const { result, rerender } = renderHook(
      ({ quotes }: { quotes?: TokenPrices }) => useCachedSpotSparklines(['ETH', 'BTC', 'SOL'], quotes),
      { initialProps: { quotes: initialQuotes } }
    );

    await waitFor(() => expect(result.current?.get('ETH')?.points[0]?.value).toBe(3_010));
    expect(result.current?.get('BTC')?.points[0]?.value).toBe(91_000);
    expect(result.current?.get('SOL')).toBeUndefined();

    rerender({
      quotes: {
        ETH: { kind: 'market', provider: 'kraken', price: 3_020, change24h: 0, percentageChange24h: 0 },
        SOL: { kind: 'market', provider: 'kraken', price: 150, change24h: 0, percentageChange24h: 0 }
      }
    });

    await waitFor(() => expect(result.current?.get('ETH')?.points[0]?.value).toBe(3_020));
    expect(result.current?.get('BTC')?.points[0]?.value).toBe(91_000);
    expect(fetchSourcedKlineSeries).not.toHaveBeenCalled();
  });

  it('rejects malformed or expired records and trims partial future candles while preserving parity', async () => {
    const now = Date.now();
    mockFetchFromStorage.mockResolvedValue({
      'VALIDTRIM:1D:binance': {
        requestedAt: now - 2_000,
        fetchedAt: now - 1_000,
        series: {
          stepMs: 3_600_000,
          points: [
            { time: now - 5_000, value: 10 },
            { time: now + 5_000, value: 11 }
          ]
        }
      },
      'ALLFUTURE:1D:binance': {
        requestedAt: now - 2_000,
        fetchedAt: now - 1_000,
        series: { stepMs: 3_600_000, points: [{ time: now + 5_000, value: 11 }] }
      },
      'FUTUREFETCH:1D:binance': {
        requestedAt: now - 1_000,
        fetchedAt: now + 60_000,
        series: { stepMs: 3_600_000, points: [{ time: now - 1_000, value: 11 }] }
      },
      'BADREQ:1D:binance': {
        requestedAt: now,
        fetchedAt: now - 1_000,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 11 }] }
      },
      'BADSTEP:1D:binance': {
        requestedAt: now - 2_000,
        fetchedAt: now - 1_000,
        series: { stepMs: 0, points: [{ time: now - 2_000, value: 11 }] }
      },
      'BADVAL:1D:binance': {
        requestedAt: now - 2_000,
        fetchedAt: now - 1_000,
        series: { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 0 }] }
      },
      'STALE:1D:binance': {
        requestedAt: now - DISPLAY_QUOTE_MAX_AGE_MS - 10_000,
        fetchedAt: now - DISPLAY_QUOTE_MAX_AGE_MS - 5_000,
        series: { stepMs: 3_600_000, points: [{ time: now - DISPLAY_QUOTE_MAX_AGE_MS - 20_000, value: 11 }] }
      }
    });

    const { result } = renderHook(() =>
      useCachedSpotSparklines(['VALIDTRIM', 'ALLFUTURE', 'FUTUREFETCH', 'BADREQ', 'BADSTEP', 'BADVAL', 'STALE'])
    );

    await waitFor(() => expect(result.current?.get('VALIDTRIM')).toBeDefined());
    expect(result.current?.get('VALIDTRIM')?.points).toHaveLength(1);
    expect(result.current?.has('ALLFUTURE')).toBe(false);
    expect(result.current?.has('FUTUREFETCH')).toBe(false);
    expect(result.current?.has('BADREQ')).toBe(false);
    expect(result.current?.has('BADSTEP')).toBe(false);
    expect(result.current?.has('BADVAL')).toBe(false);
    expect(result.current?.has('STALE')).toBe(false);
  });

  it('expires mounted sparklines via useQuoteClock within the SWR dedupingInterval without storage refetch', async () => {
    jest.useFakeTimers();
    const now = Date.now();
    mockFetchFromStorage.mockResolvedValue({
      'ETH:1D:binance': {
        requestedAt: now - DISPLAY_QUOTE_MAX_AGE_MS + 400,
        fetchedAt: now - DISPLAY_QUOTE_MAX_AGE_MS + 500,
        series: { stepMs: 3_600_000, points: [{ time: now - DISPLAY_QUOTE_MAX_AGE_MS, value: 3_000 }] }
      },
      'BTC:1D:binance': {
        requestedAt: now - 2_000,
        fetchedAt: now - 1_000,
        series: { stepMs: 3_600_000, points: [{ time: now - 5_000, value: 90_000 }] }
      }
    });

    const { result, unmount } = renderHook(() => useCachedSpotSparklines(['ETH', 'BTC']));
    try {
      await waitFor(() => expect(result.current?.size).toBe(2));
      expect(mockFetchFromStorage).toHaveBeenCalledTimes(1);

      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });

      expect(result.current?.has('ETH')).toBe(false);
      expect(result.current?.get('BTC')?.points[0]?.value).toBe(90_000);
      expect(mockFetchFromStorage).toHaveBeenCalledTimes(1);
      expect(fetchSourcedKlineSeries).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('returns undefined when no valid symbols exist and returns empty Map on storage error', async () => {
    const emptyHook = renderHook(() => useCachedSpotSparklines(['invalid!']));
    expect(emptyHook.result.current).toBeUndefined();
    expect(mockFetchFromStorage).not.toHaveBeenCalled();

    mockFetchFromStorage.mockResolvedValueOnce({});
    const missingHook = renderHook(({ syms }: { syms: string[] }) => useCachedSpotSparklines(syms), {
      initialProps: { syms: ['ETH'] }
    });
    await waitFor(() => expect(missingHook.result.current).toEqual(new Map()));
    const firstMissingMap = missingHook.result.current;
    missingHook.rerender({ syms: ['ETH'] });
    expect(missingHook.result.current).toBe(firstMissingMap);

    missingHook.unmount();
    await mutate('display_klines_v1', undefined);
    mockFetchFromStorage.mockRejectedValueOnce(new Error('storage offline'));
    const errHook = renderHook(() => useCachedSpotSparklines(['ETH']));
    await waitFor(() => expect(errHook.result.current).toEqual(new Map()));
    const firstErrMap = errHook.result.current;
    errHook.rerender();
    expect(errHook.result.current).toBe(firstErrMap);
    expect(fetchSourcedKlineSeries).not.toHaveBeenCalled();
  });
});
