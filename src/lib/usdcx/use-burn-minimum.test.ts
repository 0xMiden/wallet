import { act, renderHook } from '@testing-library/react';

import { readUsdcxMinimumBurn } from './burn';
import { useBurnMinimum } from './use-burn-minimum';

let mockRpcUrl = 'https://rpc-a.example';
let mockFaucetId: string | null = 'faucet-a';
jest.mock('./burn', () => ({ readUsdcxMinimumBurn: jest.fn() }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveRpcUrl: () => mockRpcUrl }));
jest.mock('lib/miden-chain/native-asset', () => ({ getNativeAssetIdSync: () => mockFaucetId }));

beforeEach(() => {
  jest.mocked(readUsdcxMinimumBurn).mockReset();
  mockRpcUrl = 'https://rpc-a.example';
  mockFaucetId = 'faucet-a';
});

it('shows 1 USDCx until the read lands, then the read minimum', async () => {
  jest.mocked(readUsdcxMinimumBurn).mockResolvedValue(8_000_000n);
  const { result } = renderHook(() => useBurnMinimum(true));
  expect(result.current).toBe(1_000_000n);
  await act(async () => {});
  expect(result.current).toBe(8_000_000n);
});

it('makes no read while disabled', () => {
  const { result } = renderHook(() => useBurnMinimum(false));
  expect(result.current).toBe(1_000_000n);
  expect(readUsdcxMinimumBurn).not.toHaveBeenCalled();
});

it('ignores a stale read after disabling and re-enabling', async () => {
  let landPrevious: (value: bigint) => void = () => {};
  let landCurrent: (value: bigint) => void = () => {};
  jest
    .mocked(readUsdcxMinimumBurn)
    .mockReturnValueOnce(
      new Promise(resolve => {
        landPrevious = resolve;
      })
    )
    .mockReturnValueOnce(
      new Promise(resolve => {
        landCurrent = resolve;
      })
    );
  const { result, rerender } = renderHook(({ enabled }) => useBurnMinimum(enabled), {
    initialProps: { enabled: true }
  });
  rerender({ enabled: false });
  rerender({ enabled: true });
  await act(async () => landCurrent(8_000_000n));
  expect(result.current).toBe(8_000_000n);
  await act(async () => landPrevious(9_000_000n));
  expect(result.current).toBe(8_000_000n);
});

it('passes an AbortSignal and aborts it when disabled or unmounted', () => {
  jest.mocked(readUsdcxMinimumBurn).mockImplementation(
    ({ signal } = {}) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })
  );
  const { rerender, unmount } = renderHook(({ enabled }) => useBurnMinimum(enabled), {
    initialProps: { enabled: true }
  });
  const firstSignal = jest.mocked(readUsdcxMinimumBurn).mock.calls[0]?.[0]?.signal;
  expect(firstSignal).toBeDefined();
  expect(firstSignal?.aborted).toBe(false);
  rerender({ enabled: false });
  expect(firstSignal?.aborted).toBe(true);

  rerender({ enabled: true });
  const secondSignal = jest.mocked(readUsdcxMinimumBurn).mock.calls[1]?.[0]?.signal;
  expect(secondSignal).toBeDefined();
  expect(secondSignal?.aborted).toBe(false);
  unmount();
  expect(secondSignal?.aborted).toBe(true);
});

it('resets to the default minimum and re-reads when RPC URL or faucet changes or re-enable fails', async () => {
  jest
    .mocked(readUsdcxMinimumBurn)
    .mockResolvedValueOnce(8_000_000n)
    .mockResolvedValueOnce(6_000_000n)
    .mockRejectedValueOnce(new Error('rpc down'));
  const { result, rerender } = renderHook(({ enabled }) => useBurnMinimum(enabled), {
    initialProps: { enabled: true }
  });
  await act(async () => {});
  expect(result.current).toBe(8_000_000n);

  mockRpcUrl = 'https://rpc-b.example';
  rerender({ enabled: true });
  expect(result.current).toBe(1_000_000n);
  expect(readUsdcxMinimumBurn).toHaveBeenCalledTimes(2);
  await act(async () => {});
  expect(result.current).toBe(6_000_000n);

  rerender({ enabled: false });
  expect(result.current).toBe(1_000_000n);
  mockFaucetId = 'faucet-b';
  rerender({ enabled: true });
  await act(async () => {});
  expect(result.current).toBe(1_000_000n);
  expect(readUsdcxMinimumBurn).toHaveBeenCalledTimes(3);
});
