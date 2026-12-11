import { act, renderHook, waitFor } from '@testing-library/react';

import { putToStorage } from 'lib/miden/front/storage';

import { useCachedSpotSparklines } from './kline-cache-read';

it('shows freshly cached candles in the already mounted Spot sparkline', async () => {
  const key = 'display_klines_v1';
  await putToStorage(key, {});
  const { result, unmount } = renderHook(() => useCachedSpotSparklines(['BTC']));
  try {
    await waitFor(() => expect(result.current?.size).toBe(0));
    const now = Date.now();
    const series = { stepMs: 3_600_000, points: [{ time: now - 2_000, value: 90_000 }] };
    await act(async () => {
      await putToStorage(key, { 'BTC:1D:binance': { requestedAt: now - 1_000, fetchedAt: now, series } });
    });
    expect(result.current?.get('BTC')).toEqual(series);
    const initial = result.current;
    await act(async () => {
      await putToStorage(key, {
        'BTC:1D:binance': { fetchedAt: now, series: { ...series, points: series.points.map(point => ({ ...point })) } },
        'ETH:1D:binance': { fetchedAt: now, series }
      });
    });
    expect(result.current).toBe(initial);
    await act(async () => {
      await putToStorage(key, {
        'BTC:1D:binance': {
          fetchedAt: now,
          series: {
            ...series,
            points: [{ time: now - 2_000, value: 91_000 }]
          }
        }
      });
    });
    expect(result.current).not.toBe(initial);
    expect(result.current?.get('BTC')?.points[0]?.value).toBe(91_000);
  } finally {
    unmount();
    await putToStorage(key, {});
  }
});
