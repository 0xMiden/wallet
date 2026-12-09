import React from 'react';

import { renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

import { readCachedDisplayKlines } from 'lib/prices/display-klines';

import { useCachedSpotSparklines } from './kline-cache-read';

jest.mock('lib/prices/display-klines', () => ({
  readCachedDisplayKlines: jest.fn(async () => new Map([['ETH', { stepMs: 3600_000, points: [] }]]))
}));

describe('useCachedSpotSparklines', () => {
  it('reads cached 1D klines without triggering live network fetches', async () => {
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(SWRConfig, { value: { provider: () => new Map() } }, children);

    const { result } = renderHook(() => useCachedSpotSparklines(['ETH']), { wrapper });
    await waitFor(() => expect(result.current?.has('ETH')).toBe(true));
    expect(readCachedDisplayKlines).toHaveBeenCalledWith(['ETH'], '1D', undefined);
  });
});
