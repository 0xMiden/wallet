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
  } finally {
    unmount();
    await putToStorage(key, {});
  }
});
