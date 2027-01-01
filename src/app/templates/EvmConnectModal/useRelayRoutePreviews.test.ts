import { act, renderHook } from '@testing-library/react';

import type { RelaySource } from 'lib/evm-relay/source';

import { useRelayRoutePreviews, type RelayRoutePreviewsInput } from './useRelayRoutePreviews';

const mockPreview = jest.fn();
jest.mock('lib/epoch/send-preview', () => ({
  previewRelaySendQuote: (params: { tokenInAmount: string }) => mockPreview(params)
}));
jest.mock('lib/epoch', () => ({ MIDEN_DESTINATION_CHAIN_ID: 1 }));
jest.mock('use-debounce', () => ({ useDebounce: (value: unknown) => [value] }));
const mockReserveInputs: { active: boolean; pendingRoutes?: readonly string[] }[] = [];
jest.mock('./useRelayFeeReserve', () => ({
  useRelayFeeReserve: (input: { active: boolean }) => {
    mockReserveInputs.push(input);
    return { status: 'none' };
  }
}));
jest.mock('./relay-fee-reserve', () => ({
  ...jest.requireActual('./relay-fee-reserve'),
  relayReservesOf: () => ({ agglayer: 0n, epoch: 0n, usdcx: 0n })
}));
jest.mock('./useEpochLockConfig', () => ({ useEpochLockConfig: () => ({ config: undefined, pendingRoutes: [] }) }));
jest.mock('./useCircleRelayEstimateCalls', () => ({
  useCircleRelayEstimateCalls: () => ({ calls: undefined, pending: false })
}));
jest.mock('./relay-fee-estimate', () => ({ relayEstimateCallsOf: () => ({}) }));

const source: RelaySource = { address: '0x00000000000000000000000000000000000000e5', accountPublicKey: 'miden' };
const input = (overrides: Partial<RelayRoutePreviewsInput> = {}): RelayRoutePreviewsInput => ({
  active: true,
  routes: ['usdcx', 'epoch'],
  selected: 'usdcx',
  gasMode: 'sponsor',
  relaySource: source,
  chainId: 1,
  tokenAddress: '0xc1',
  tokenDecimals: 6,
  midenAccountId: 'miden',
  amount: '20',
  agglayer: undefined,
  usdcxSource: undefined,
  executor: undefined,
  allocatorUrl: 'https://allocator.test',
  epochToken: {
    key: 'USDC',
    address: '0xc1',
    chainId: 1,
    symbol: 'USDC',
    decimals: 6,
    midenFaucetId: 'faucet',
    midenSymbol: 'USDCx',
    midenDecimals: 6
  },
  ...overrides
});
const flush = () => act(async () => {});
const render = (initial = input()) =>
  renderHook((props: RelayRoutePreviewsInput) => useRelayRoutePreviews(props), { initialProps: initial });

beforeEach(() => {
  mockReserveInputs.length = 0;
  mockPreview.mockReset().mockResolvedValue(19_500_000n);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('useRelayRoutePreviews', () => {
  it('quotes the Epoch route while it is not chosen, once for an amount, and keeps the answer after the pick', async () => {
    const { result, rerender } = render();
    await flush();
    expect(mockPreview).toHaveBeenCalledWith(expect.objectContaining({ tokenInAmount: '20000000' }));
    expect(result.current.epochReceive).toEqual({ units: 19_500_000n, decimals: 6 });

    rerender(input({ selected: 'epoch' }));
    await flush();
    expect(result.current.epochReceive).toEqual({ units: 19_500_000n, decimals: 6 });
    expect(mockPreview).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['one route', { routes: ['epoch'] as const, selected: 'epoch' as const }],
    ['no typed amount', { amount: '' }],
    ['another step', { active: false }],
    ['Epoch chosen', { selected: 'epoch' as const }]
  ])('asks for no quote with %s', async (_name, overrides) => {
    const { result } = render(input(overrides));
    await flush();
    expect(mockPreview).not.toHaveBeenCalled();
    expect(result.current.epochReceive).toBeNull();
  });

  it('tells a refused amount from a failed request', async () => {
    mockPreview.mockRejectedValueOnce(new Error("A quote isn't available for this intent"));
    const { result, rerender } = render();
    await flush();
    expect(result.current).toMatchObject({ epochFailed: true, epochRefused: true, epochReceive: null });

    mockPreview.mockRejectedValueOnce(new Error('Failed to fetch'));
    rerender(input({ amount: '21' }));
    await flush();
    expect(result.current).toMatchObject({ epochFailed: true, epochRefused: false });
  });

  it('drops the answer of an amount that is no longer typed', async () => {
    let answer: (units: bigint) => void = () => {};
    mockPreview.mockImplementationOnce(
      () =>
        new Promise<bigint>(resolve => {
          answer = resolve;
        })
    );
    const { result, rerender } = render();
    rerender(input({ amount: '30' }));
    await flush();
    await act(async () => answer(1n));
    expect(result.current.epochReceive).toEqual({ units: 19_500_000n, decimals: 6 });
  });

  it('estimates relay fees only in deduct mode, with an amount', () => {
    const { rerender } = render();
    expect(mockReserveInputs.at(-1)?.active).toBe(false);
    rerender(input({ gasMode: 'deduct' }));
    expect(mockReserveInputs.at(-1)?.active).toBe(true);
    rerender(input({ gasMode: 'deduct', amount: '' }));
    expect(mockReserveInputs.at(-1)?.active).toBe(false);
  });
});
