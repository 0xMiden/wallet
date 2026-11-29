import { act, renderHook, waitFor } from '@testing-library/react';

import type { CompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';

import { EPOCH_LOCK_CONFIG_RETRY_MS, useEpochLockConfig } from './useEpochLockConfig';

const mockRead = jest.fn();
jest.mock('lib/epoch/bridge-in-lock-scan', () => ({
  readCompactLockConfig: (allocatorUrl: string, chainId: number) => mockRead(allocatorUrl, chainId)
}));

const ALLOCATOR_URL = 'https://allocator.test';
const LOCK: CompactLockConfig = {
  chainId: 8453,
  compact: '0x00000000000000000000000000000000000000e1',
  allocator: '0x00000000000000000000000000000000000000e2',
  resetPeriod: 3,
  scope: 0
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockRead.mockResolvedValue(LOCK);
});

describe('useEpochLockConfig', () => {
  it('reads nothing while it is off or has no allocator', () => {
    const off = renderHook(() => useEpochLockConfig(ALLOCATOR_URL, 8453, false));
    const noUrl = renderHook(() => useEpochLockConfig(undefined, 8453, true));

    expect(off.result.current).toEqual({ config: undefined, pendingRoutes: [] });
    expect(noUrl.result.current).toEqual({ config: undefined, pendingRoutes: [] });
    expect(mockRead).not.toHaveBeenCalled();
  });

  it('holds the Epoch route as pending while it reads, then gives the settings', async () => {
    const { result } = renderHook(() => useEpochLockConfig(ALLOCATOR_URL, 8453, true));

    expect(result.current).toEqual({ config: undefined, pendingRoutes: ['epoch'] });
    await waitFor(() => expect(result.current.config).toBe(LOCK));
    expect(result.current.pendingRoutes).toEqual([]);
    expect(mockRead).toHaveBeenCalledTimes(1);
    expect(mockRead).toHaveBeenCalledWith(ALLOCATOR_URL, 8453);
  });

  it('reads again for another chain, and does not show the settings of the old chain', async () => {
    const { result, rerender } = renderHook(({ chainId }) => useEpochLockConfig(ALLOCATOR_URL, chainId, true), {
      initialProps: { chainId: 8453 }
    });
    await waitFor(() => expect(result.current.config).toBe(LOCK));

    rerender({ chainId: 1 });

    expect(result.current).toEqual({ config: undefined, pendingRoutes: ['epoch'] });
    await waitFor(() => expect(result.current.config).toBe(LOCK));
    expect(mockRead).toHaveBeenLastCalledWith(ALLOCATOR_URL, 1);
  });

  it('gives no settings and no pending route after a failed read, and reads again later', async () => {
    jest.useFakeTimers();
    mockRead.mockRejectedValueOnce(new Error('down'));
    const { result } = renderHook(() => useEpochLockConfig(ALLOCATOR_URL, 8453, true));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current).toEqual({ config: undefined, pendingRoutes: [] });
    await act(async () => {
      jest.advanceTimersByTime(EPOCH_LOCK_CONFIG_RETRY_MS);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRead).toHaveBeenCalledTimes(2);
    expect(result.current.config).toBe(LOCK);
  });
});
