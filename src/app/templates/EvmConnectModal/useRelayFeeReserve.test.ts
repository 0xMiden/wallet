import { act, renderHook, waitFor } from '@testing-library/react';

import type { BatchCall } from 'lib/evm-relay/batch';
import { RelayApiError, RelayRefusedError } from 'lib/evm-relay/errors';
import { CHAIN, NATIVE, RELAY_ADDRESS, USDC } from 'lib/evm-relay/testing';

import type { RelayEstimateCalls } from './relay-fee-estimate';
import {
  RELAY_FEE_ESTIMATE_REFRESH_MS,
  RELAY_FEE_RESERVE_RETRY_MS,
  type RelayFeeReserveInput,
  readRelayFeeEstimate,
  readRelayFeeLimit,
  useRelayFeeReserve
} from './useRelayFeeReserve';

const mockGetRelayChain = jest.fn();
jest.mock('lib/remote-config/values', () => ({
  getRelayChain: (chainId: number) => mockGetRelayChain(chainId)
}));
const mockPrice = jest.fn();
jest.mock('lib/evm-relay/fee-price', () => ({
  relayFeeTokenPriceMicroUsd: (chainId: number, token: string) => mockPrice(chainId, token)
}));
const mockEstimate = jest.fn();
jest.mock('lib/evm-relay/quote', () => ({
  ...jest.requireActual('lib/evm-relay/quote'),
  estimateRelayFee: (...args: unknown[]) => mockEstimate(...args)
}));

const CALL: BatchCall = { to: USDC, value: 0n, data: '0x01' };
const AGGLAYER_CALLS: RelayEstimateCalls = { agglayer: [CALL] };

const input = (overrides: Partial<RelayFeeReserveInput> = {}): RelayFeeReserveInput => ({
  gasMode: 'deduct',
  chainId: 8453,
  token: USDC,
  decimals: 6,
  source: RELAY_ADDRESS,
  active: true,
  estimateCalls: {},
  ...overrides
});

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockGetRelayChain.mockReturnValue(CHAIN);
  mockPrice.mockResolvedValue(1_000_000n);
  mockEstimate.mockResolvedValue({ fee: 10_000n });
});

describe('readRelayFeeLimit', () => {
  it('gives the fee limit of the chain in base units of the token', async () => {
    await expect(readRelayFeeLimit(8453, USDC, 6)).resolves.toEqual({ status: 'ready', unitsPerRelay: 50_000n });
    expect(mockPrice).toHaveBeenCalledWith(8453, USDC);
  });

  it('is unavailable with no relay config for the chain, and reads no price', async () => {
    mockGetRelayChain.mockReturnValue(null);
    await expect(readRelayFeeLimit(8453, USDC, 6)).resolves.toMatchObject({ status: 'unavailable' });
    expect(mockPrice).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['no price', () => mockPrice.mockResolvedValue(undefined)],
    ['a failed price read', () => mockPrice.mockRejectedValue(new Error('feed down'))],
    ['a limit below one base unit', () => mockPrice.mockResolvedValue(10n ** 12n)]
  ])('is unavailable with %s', async (_name, arrange) => {
    arrange();
    await expect(readRelayFeeLimit(8453, USDC, 0)).resolves.toMatchObject({ status: 'unavailable' });
  });
});

describe('readRelayFeeEstimate', () => {
  it('gives the estimated fee of the calls in the source token', async () => {
    await expect(readRelayFeeEstimate(RELAY_ADDRESS, 8453, [CALL], { address: USDC, decimals: 6 })).resolves.toEqual({
      kind: 'fee',
      fee: 10_000n
    });
    expect(mockEstimate).toHaveBeenCalledWith(RELAY_ADDRESS, 8453, [CALL], { address: USDC, decimals: 6 });
  });

  it('gives no-price for fee-price-unavailable, and a warned failure for any other error', async () => {
    mockEstimate.mockRejectedValueOnce(new RelayRefusedError('fee-price-unavailable'));
    await expect(readRelayFeeEstimate(RELAY_ADDRESS, 8453, [CALL], { address: USDC, decimals: 6 })).resolves.toEqual({
      kind: 'no-price'
    });
    expect(console.warn).not.toHaveBeenCalled();

    mockEstimate.mockRejectedValueOnce(new RelayApiError('simulation_failed', 409, 'the relayer holds too little'));
    await expect(readRelayFeeEstimate(RELAY_ADDRESS, 8453, [CALL], { address: USDC, decimals: 6 })).resolves.toEqual({
      kind: 'failed'
    });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});

describe('useRelayFeeReserve', () => {
  it('is off in sponsor mode and reads no price and no estimate', async () => {
    const { result } = renderHook(() =>
      useRelayFeeReserve(input({ gasMode: 'sponsor', estimateCalls: AGGLAYER_CALLS }))
    );
    await flush();

    expect(result.current).toEqual({ status: 'off', perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n } });
    expect(mockPrice).not.toHaveBeenCalled();
    expect(mockEstimate).not.toHaveBeenCalled();
  });

  it('gives the fee limit to a route with no estimate', async () => {
    mockPrice.mockResolvedValue(2_000_000_000n);
    const { result } = renderHook(() => useRelayFeeReserve(input({ token: NATIVE, decimals: 18 })));

    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.perRelay.epoch).toBe(25_000_000_000_000n);
    expect(mockEstimate).not.toHaveBeenCalled();
  });

  it('gives the estimate times two to a route with an estimate, after a wait with no reserve', async () => {
    let answer: (value: { fee: bigint }) => void = () => undefined;
    mockEstimate.mockReturnValue(new Promise(resolve => (answer = resolve)));
    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    expect(result.current.perRelay).toEqual({ agglayer: null, epoch: 50_000n, usdcx: 50_000n });
    await act(async () => answer({ fee: 10_000n }));
    expect(result.current.perRelay.agglayer).toBe(20_000n);
  });

  it('gives no reserve to a route whose estimate calls are not known yet', async () => {
    const { result } = renderHook(() => useRelayFeeReserve(input({ pendingRoutes: ['epoch'] })));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    expect(result.current.perRelay).toEqual({ agglayer: 50_000n, epoch: null, usdcx: 50_000n });
    expect(mockEstimate).not.toHaveBeenCalled();
  });

  it('gives the fee limit after a failed estimate, and is unavailable when the estimate finds no price', async () => {
    mockEstimate.mockRejectedValueOnce(new RelayApiError('simulation_failed', 409, 'no'));
    const failed = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await waitFor(() => expect(failed.result.current.perRelay.agglayer).toBe(50_000n));

    mockEstimate.mockRejectedValueOnce(new RelayRefusedError('fee-price-unavailable'));
    const noPrice = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await waitFor(() => expect(noPrice.result.current.status).toBe('unavailable'));
  });

  it('exposes the Circle estimate only for a ready reserve and a usdcx fee, and changes the object with the estimate', async () => {
    let answer: (value: { fee: bigint }) => void = () => undefined;
    mockEstimate.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } })
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));

    expect(result.current.perRelay.usdcx).toBeNull();
    expect(result.current.circleEstimate).toBeUndefined();

    await act(async () => answer({ fee: 10_000n }));
    expect(result.current.circleEstimate).toBe(10_000n);
    const first = result.current;
    expect(result.current.perRelay.usdcx).toBe(20_000n);

    mockEstimate.mockResolvedValueOnce({ fee: 12_000n });
    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0b' }] } }));
    await waitFor(() => expect(result.current.circleEstimate).toBe(12_000n));
    expect(result.current.perRelay.usdcx).toBe(24_000n);
    expect(result.current).not.toBe(first);
  });

  it('gives the new Circle estimate when the reserve of the route stays at the fee limit', async () => {
    // Twice each estimate is above the fee limit of 50_000, so the reserve is the limit for both.
    mockEstimate.mockResolvedValueOnce({ fee: 30_000n }).mockResolvedValueOnce({ fee: 40_000n });
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } })
    });
    await waitFor(() => expect(result.current.circleEstimate).toBe(30_000n));
    expect(result.current.perRelay.usdcx).toBe(50_000n);

    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0b' }] } }));
    await waitFor(() => expect(result.current.circleEstimate).toBe(40_000n));
    expect(result.current.perRelay.usdcx).toBe(50_000n);
  });

  it('does not expose a Circle estimate when the reserve is unavailable or the estimate is not a fee', async () => {
    mockEstimate.mockRejectedValueOnce(new RelayRefusedError('fee-price-unavailable'));
    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: { usdcx: [CALL] } })));
    await waitFor(() => expect(result.current.status).toBe('unavailable'));

    expect(result.current.circleEstimate).toBeUndefined();
  });

  it('asks nothing while it is not active', async () => {
    renderHook(() => useRelayFeeReserve(input({ active: false, estimateCalls: AGGLAYER_CALLS })));
    await flush();

    expect(mockEstimate).not.toHaveBeenCalled();
  });

  it('asks once for the same calls, whatever object holds them, and again each minute', async () => {
    jest.useFakeTimers();
    const { rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { agglayer: [CALL] } })
    });
    await flush();
    rerender(input({ estimateCalls: { agglayer: [{ ...CALL }] } }));
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(1);

    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_ESTIMATE_REFRESH_MS);
    });
    expect(mockEstimate).toHaveBeenCalledTimes(2);
  });

  // Circle signs the sample quote of its estimate calls again every 45 s, so the calls of the route change.
  it('keeps the last estimate of a route while the estimate of its new calls is in flight', async () => {
    let answer: (value: { fee: bigint }) => void = () => undefined;
    mockEstimate
      .mockResolvedValueOnce({ fee: 10_000n })
      .mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } })
    });
    await waitFor(() => expect(result.current.perRelay.usdcx).toBe(20_000n));

    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0b' }] } }));
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(2);
    expect(result.current.perRelay.usdcx).toBe(20_000n);
    expect(result.current.circleEstimate).toBe(10_000n);

    await act(async () => answer({ fee: 15_000n }));
    expect(result.current.perRelay.usdcx).toBe(30_000n);
    expect(result.current.circleEstimate).toBe(15_000n);
  });

  it('drops an estimate when its calls are no longer wanted', async () => {
    const answers: Array<(value: { fee: bigint }) => void> = [];
    mockEstimate.mockImplementation(() => new Promise(resolve => answers.push(resolve)));
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } })
    });
    await flush();

    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0b' }] } }));
    await flush();
    await act(async () => answers[0]?.({ fee: 10_000n }));
    expect(result.current.perRelay.usdcx).toBeNull();
    expect(result.current.circleEstimate).toBeUndefined();

    await act(async () => answers[1]?.({ fee: 15_000n }));
    expect(result.current.perRelay.usdcx).toBe(30_000n);
    expect(result.current.circleEstimate).toBe(15_000n);
  });

  it('drops the late answer of calls that the route no longer wants', async () => {
    let answerOld: (value: { fee: bigint }) => void = () => undefined;
    mockEstimate
      .mockReturnValueOnce(new Promise(resolve => (answerOld = resolve)))
      .mockResolvedValueOnce({ fee: 15_000n });
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } })
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.perRelay.usdcx).toBeNull();

    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0b' }] } }));
    await waitFor(() => expect(result.current.perRelay.usdcx).toBe(30_000n));
    await act(async () => answerOld({ fee: 1_000n }));
    expect(result.current.perRelay.usdcx).toBe(30_000n);
    expect(result.current.circleEstimate).toBe(15_000n);
  });

  it('forgets the calls that a route no longer wants, and asks for them again when they come back', async () => {
    const first = input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } });
    const { rerender } = renderHook(props => useRelayFeeReserve(props), { initialProps: first });
    await flush();
    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0b' }] } }));
    await flush();
    rerender(first);
    await flush();

    expect(mockEstimate).toHaveBeenCalledTimes(3);
  });

  it('gives no reserve again while the first estimate of another token is in flight', async () => {
    mockEstimate.mockResolvedValueOnce({ fee: 10_000n }).mockReturnValueOnce(new Promise(() => undefined));
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { usdcx: [CALL] } })
    });
    await waitFor(() => expect(result.current.perRelay.usdcx).toBe(20_000n));

    // Another token: its estimate is not the estimate of the first token.
    rerender(input({ token: NATIVE, decimals: 18, estimateCalls: { usdcx: [CALL] } }));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.perRelay.usdcx).toBeNull();
    expect(result.current.circleEstimate).toBeUndefined();
  });

  it('keeps the same object while the values do not change', async () => {
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: AGGLAYER_CALLS })
    });
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(20_000n));
    const first = result.current;
    rerender(input({ estimateCalls: { agglayer: [{ ...CALL }] } }));

    expect(result.current).toBe(first);
  });

  it('loads while the token is not known', () => {
    const { result } = renderHook(() => useRelayFeeReserve(input({ token: undefined })));

    expect(result.current.status).toBe('loading');
    expect(mockPrice).not.toHaveBeenCalled();
  });

  it('reads the price again after an unavailable read', async () => {
    jest.useFakeTimers();
    mockPrice.mockResolvedValue(undefined);
    const { result } = renderHook(() => useRelayFeeReserve(input()));
    await flush();
    expect(result.current.status).toBe('unavailable');

    mockPrice.mockResolvedValue(1_000_000n);
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_RESERVE_RETRY_MS);
    });
    await flush();
    expect(result.current).toEqual({
      status: 'ready',
      perRelay: { agglayer: 50_000n, epoch: 50_000n, usdcx: 50_000n }
    });
  });
});
