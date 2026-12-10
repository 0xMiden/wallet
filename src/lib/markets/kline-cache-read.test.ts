import React from 'react';

import { act, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { fetchFromStorage } from 'lib/miden/front/storage';
import type { TokenPrices } from 'lib/prices/binance';
import { DISPLAY_QUOTE_MAX_AGE_MS } from 'lib/prices/display-feed';
import { fetchSourcedKlineSeries } from 'lib/prices/feed';

import { useCachedSpotSparklines } from './kline-cache-read';

jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(),
  putToStorage: jest.fn(),
  inStorageTurn: jest.fn(async (_key: string, fn: () => Promise<unknown>) => fn())
}));

jest.mock('lib/prices/feed', () => ({
  fetchSourcedKlineSeries: jest.fn(async () => {
    throw new Error('live fetch forbidden');
  })
}));

const makeWrapper =
  () =>
  ({ children }: { children: React.ReactNode }) =>
    React.createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 15_000 } }, children);

describe('useCachedSpotSparklines', () => {
  let globalFetchSpy: jest.SpyInstance | undefined;

  beforeEach(() => {
    jest.mocked(fetchFromStorage).mockReset();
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
    jest.mocked(fetchFromStorage).mockResolvedValue({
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

    const wrapper = makeWrapper();
    const { result, rerender } = renderHook(({ symbols }: { symbols: string[] }) => useCachedSpotSparklines(symbols), {
      initialProps: { symbols: ['ETH', 'BTC', 'ETH', 'bad!'] },
      wrapper
    });

    await waitFor(() => expect(result.current?.size).toBe(2));
    const initialMap = result.current;
    expect(result.current?.get('BTC')?.points[0]?.value).toBe(90_000);
    expect(result.current?.get('ETH')?.points[0]?.value).toBe(3_000);
    expect(fetchFromStorage).toHaveBeenCalledTimes(1);
    expect(fetchFromStorage).toHaveBeenCalledWith('display_klines_v1');

    rerender({ symbols: ['BTC', 'ETH'] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe(initialMap);
    expect(result.current?.size).toBe(2);
    expect(fetchFromStorage).toHaveBeenCalledTimes(1);
    expect(fetchSourcedKlineSeries).not.toHaveBeenCalled();
    expect(globalFetchSpy?.mock.calls.length ?? 0).toBe(0);
  });

  it('tracks per-symbol provider switching, mixed providers, pinned misses, and legacy records', async () => {
    const now = Date.now();
    jest.mocked(fetchFromStorage).mockResolvedValue({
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

    const wrapper = makeWrapper();
    const initialQuotes: TokenPrices = {
      ETH: { kind: 'market', provider: 'binance', price: 3_010, change24h: 0, percentageChange24h: 0 },
      SOL: { kind: 'market', provider: 'kraken', price: 150, change24h: 0, percentageChange24h: 0 }
    };

    const { result, rerender } = renderHook(
      ({ quotes }: { quotes?: TokenPrices }) => useCachedSpotSparklines(['ETH', 'BTC', 'SOL'], quotes),
      { initialProps: { quotes: initialQuotes }, wrapper }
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
    jest.mocked(fetchFromStorage).mockResolvedValue({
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

    const wrapper = makeWrapper();
    const { result } = renderHook(
      () => useCachedSpotSparklines(['VALIDTRIM', 'ALLFUTURE', 'FUTUREFETCH', 'BADREQ', 'BADSTEP', 'BADVAL', 'STALE']),
      { wrapper }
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
    jest.mocked(fetchFromStorage).mockResolvedValue({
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

    const wrapper = makeWrapper();
    const { result, unmount } = renderHook(() => useCachedSpotSparklines(['ETH', 'BTC']), { wrapper });
    try {
      await waitFor(() => expect(result.current?.size).toBe(2));
      expect(fetchFromStorage).toHaveBeenCalledTimes(1);

      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });

      expect(result.current?.has('ETH')).toBe(false);
      expect(result.current?.get('BTC')?.points[0]?.value).toBe(90_000);
      expect(fetchFromStorage).toHaveBeenCalledTimes(1);
      expect(fetchSourcedKlineSeries).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('returns undefined when no valid symbols exist and returns empty Map on storage error', async () => {
    const wrapper = makeWrapper();
    const emptyHook = renderHook(() => useCachedSpotSparklines(['invalid!']), { wrapper });
    expect(emptyHook.result.current).toBeUndefined();
    expect(fetchFromStorage).not.toHaveBeenCalled();

    jest.mocked(fetchFromStorage).mockResolvedValueOnce({});
    const missingHook = renderHook(({ syms }: { syms: string[] }) => useCachedSpotSparklines(syms), {
      initialProps: { syms: ['ETH'] },
      wrapper: makeWrapper()
    });
    await waitFor(() => expect(missingHook.result.current).toEqual(new Map()));
    const firstMissingMap = missingHook.result.current;
    missingHook.rerender({ syms: ['ETH'] });
    expect(missingHook.result.current).toBe(firstMissingMap);

    jest.mocked(fetchFromStorage).mockRejectedValueOnce(new Error('storage offline'));
    const errHook = renderHook(() => useCachedSpotSparklines(['ETH']), { wrapper: makeWrapper() });
    await waitFor(() => expect(errHook.result.current).toEqual(new Map()));
    const firstErrMap = errHook.result.current;
    errHook.rerender();
    expect(errHook.result.current).toBe(firstErrMap);
    expect(fetchSourcedKlineSeries).not.toHaveBeenCalled();
  });
});
