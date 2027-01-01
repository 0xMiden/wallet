import { act, renderHook, waitFor } from '@testing-library/react';

import type { BatchCall } from 'lib/evm-relay/batch';
import { RelayApiError, RelayMismatchError, RelayRefusedError } from 'lib/evm-relay/errors';
import { CHAIN, EXECUTOR, NATIVE, RELAY_ADDRESS, SALT, USDC } from 'lib/evm-relay/testing';
import type { RelayAccount } from 'lib/evm-relay/types';

import type { RelayEstimateCalls } from './relay-fee-estimate';
import {
  RELAY_FEE_ESTIMATE_REFRESH_MS,
  RELAY_FEE_RESERVE_RETRY_MS,
  type RelayFeeReserveInput,
  readRelayFeeEstimate,
  readRelayFeeLimit,
  readRelaySponsorCheck,
  relayBlockCauseOfError,
  useRelayFeeReserve
} from './useRelayFeeReserve';

const mockGetRelayChain = jest.fn();
jest.mock('lib/remote-config/values', () => ({
  getRelayChain: (chainId: number) => mockGetRelayChain(chainId)
}));
const mockReadPrice = jest.fn();
jest.mock('lib/evm-relay/fee-price', () => ({
  readRelayFeeTokenPriceMicroUsd: (chainId: number, token: string) => mockReadPrice(chainId, token)
}));
const mockEstimate = jest.fn();
jest.mock('lib/evm-relay/quote', () => ({
  ...jest.requireActual('lib/evm-relay/quote'),
  estimateRelayFee: (...args: unknown[]) => mockEstimate(...args)
}));

const mockAccount = jest.fn();
jest.mock('lib/evm-relay/client', () => ({
  ...jest.requireActual('lib/evm-relay/client'),
  fetchRelayAccount: (...args: unknown[]) => mockAccount(...args)
}));

/** A `sponsor` account of the relay address that matches `CHAIN`, with a funded relayer. */
const account = (overrides: Partial<RelayAccount> = {}): RelayAccount => ({
  chainId: 8453,
  address: RELAY_ADDRESS,
  mode: 'sponsor',
  executor: EXECUTOR,
  feeRecipient: null,
  needsAuthorization: true,
  authorizationNonce: 0,
  salt: SALT,
  sequence: 0n,
  feeTokens: [],
  allowedTargets: null,
  balances: [],
  relayerFunded: true,
  ...overrides
});

const CALL: BatchCall = { to: USDC, value: 0n, data: '0x01' };
const AGGLAYER_CALLS: RelayEstimateCalls = { agglayer: [CALL] };

const input = (overrides: Partial<RelayFeeReserveInput> = {}): RelayFeeReserveInput => ({
  gasMode: 'deduct',
  chainId: 8453,
  token: USDC,
  decimals: 6,
  source: RELAY_ADDRESS,
  active: true,
  amountTyped: true,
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
  mockReadPrice.mockResolvedValue({ ok: true, priceMicroUsd: 1_000_000n });
  mockEstimate.mockResolvedValue({ fee: 10_000n });
  mockAccount.mockResolvedValue(account());
});

describe('readRelayFeeLimit', () => {
  it('gives the fee limit of the chain in base units of the token', async () => {
    await expect(readRelayFeeLimit(8453, USDC, 6)).resolves.toEqual({ status: 'ready', unitsPerRelay: 50_000n });
    expect(mockReadPrice).toHaveBeenCalledWith(8453, USDC);
  });

  it('is unavailable with no relay config for the chain, and reads no price', async () => {
    mockGetRelayChain.mockReturnValue(null);
    await expect(readRelayFeeLimit(8453, USDC, 6)).resolves.toEqual({
      status: 'unavailable',
      unitsPerRelay: 0n,
      reserveCause: 'relay_chain_missing'
    });
    expect(mockReadPrice).not.toHaveBeenCalled();
  });

  it.each<[string, () => void, string]>([
    ['no price', () => mockReadPrice.mockResolvedValue({ ok: false, cause: 'price_missing' }), 'price_missing'],
    ['a non-positive price', () => mockReadPrice.mockResolvedValue({ ok: true, priceMicroUsd: 0n }), 'price_missing'],
    ['a failed price read', () => mockReadPrice.mockRejectedValue(new Error('feed down')), 'limit_threw'],
    [
      'a limit below one base unit',
      () => mockReadPrice.mockResolvedValue({ ok: true, priceMicroUsd: 10n ** 12n }),
      'limit_zero'
    ],
    [
      'a propagated symbol miss cause',
      () => mockReadPrice.mockResolvedValue({ ok: false, cause: 'agglayer_registry_not_ok' }),
      'agglayer_registry_not_ok'
    ]
  ])('is unavailable with %s', async (_name, arrange, reserveCause) => {
    arrange();
    await expect(readRelayFeeLimit(8453, USDC, 0)).resolves.toEqual({
      status: 'unavailable',
      unitsPerRelay: 0n,
      reserveCause
    });
  });

  it('uses custom priceOf when provided and reports price_missing on undefined or non-positive values', async () => {
    await expect(readRelayFeeLimit(8453, USDC, 6, async () => undefined)).resolves.toEqual({
      status: 'unavailable',
      unitsPerRelay: 0n,
      reserveCause: 'price_missing'
    });
    await expect(readRelayFeeLimit(8453, USDC, 6, async () => 0n)).resolves.toEqual({
      status: 'unavailable',
      unitsPerRelay: 0n,
      reserveCause: 'price_missing'
    });
    await expect(readRelayFeeLimit(8453, USDC, 6, async () => -1n)).resolves.toEqual({
      status: 'unavailable',
      unitsPerRelay: 0n,
      reserveCause: 'price_missing'
    });
    expect(mockReadPrice).not.toHaveBeenCalled();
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

  it('preserves tokenValue when estimateRelayFee returns one', async () => {
    const tokenValue = { decimals: 6, priceMicroUsd: 500_000n };
    mockEstimate.mockResolvedValueOnce({ fee: 60_000n, tokenValue });
    await expect(readRelayFeeEstimate(RELAY_ADDRESS, 8453, [CALL], { address: USDC, decimals: 6 })).resolves.toEqual({
      kind: 'fee',
      fee: 60_000n,
      tokenValue
    });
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

  it('is blocked when the relayer cannot pay the gas or the service does not match the wallet config', async () => {
    const read = () => readRelayFeeEstimate(RELAY_ADDRESS, 8453, [CALL], { address: USDC, decimals: 6 });
    mockEstimate.mockRejectedValueOnce(
      new RelayApiError('relayer_unfunded', 503, 'The relayer cannot pay the gas now.')
    );
    await expect(read()).resolves.toEqual({ kind: 'blocked', cause: 'relayer-unfunded' });

    mockEstimate.mockRejectedValueOnce(
      new RelayMismatchError('relay: the fee recipient is not the configured fee recipient')
    );
    await expect(read()).resolves.toEqual({ kind: 'blocked', cause: 'config-mismatch' });
    expect(console.warn).toHaveBeenCalledTimes(2);

    expect(relayBlockCauseOfError(new RelayApiError('busy', 503, 'busy'))).toBeUndefined();
    expect(relayBlockCauseOfError(new RelayRefusedError('fee-not-accepted'))).toBeUndefined();
    expect(relayBlockCauseOfError(new Error('network'))).toBeUndefined();
  });
});

describe('readRelaySponsorCheck', () => {
  it.each([
    ['a funded relayer', true],
    ['a service that does not say', null]
  ])('finds no cause for %s, and asks the account with no token', async (_name, relayerFunded) => {
    mockAccount.mockResolvedValue(account({ relayerFunded }));
    await expect(readRelaySponsorCheck(RELAY_ADDRESS, 8453)).resolves.toEqual({ cause: undefined });
    expect(mockAccount).toHaveBeenCalledWith({ chainId: 8453, address: RELAY_ADDRESS });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('finds that the relayer cannot pay the gas', async () => {
    mockAccount.mockResolvedValue(account({ relayerFunded: false }));
    await expect(readRelaySponsorCheck(RELAY_ADDRESS, 8453)).resolves.toEqual({ cause: 'relayer-unfunded' });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('finds a service that does not match the wallet config, before it reads relayerFunded', async () => {
    mockAccount.mockResolvedValue(account({ executor: USDC, relayerFunded: false }));
    await expect(readRelaySponsorCheck(RELAY_ADDRESS, 8453)).resolves.toEqual({ cause: 'config-mismatch' });
  });

  it('maps a relayer_unfunded answer, and says nothing for any other failure', async () => {
    mockAccount.mockRejectedValueOnce(new RelayApiError('relayer_unfunded', 503, 'The relayer cannot pay the gas.'));
    await expect(readRelaySponsorCheck(RELAY_ADDRESS, 8453)).resolves.toEqual({ cause: 'relayer-unfunded' });

    mockAccount.mockRejectedValueOnce(new RelayApiError('rpc_unavailable', 502, 'The chain RPC does not answer.'));
    await expect(readRelaySponsorCheck(RELAY_ADDRESS, 8453)).resolves.toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it('finds no cause and reads nothing with no relay config for the chain', async () => {
    mockGetRelayChain.mockReturnValue(null);
    await expect(readRelaySponsorCheck(RELAY_ADDRESS, 8453)).resolves.toEqual({ cause: undefined });
    expect(mockAccount).not.toHaveBeenCalled();
  });
});

describe('useRelayFeeReserve in sponsor mode', () => {
  const OFF = { status: 'off', perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n } };
  const sponsor = (overrides: Partial<RelayFeeReserveInput> = {}) => input({ gasMode: 'sponsor', ...overrides });

  it('waits for the first check, then is off, and reads no price and no estimate', async () => {
    const { result } = renderHook(() => useRelayFeeReserve(sponsor({ estimateCalls: AGGLAYER_CALLS })));
    expect(result.current).toEqual({ ...OFF, checking: true });
    await waitFor(() => expect(result.current).toEqual(OFF));

    expect(mockAccount).toHaveBeenCalledTimes(1);
    expect(mockAccount).toHaveBeenCalledWith({ chainId: 8453, address: RELAY_ADDRESS });
    expect(mockReadPrice).not.toHaveBeenCalled();
    expect(mockEstimate).not.toHaveBeenCalled();
  });

  it('is unavailable with the cause while the relayer cannot pay, and off again after a funded read', async () => {
    jest.useFakeTimers();
    mockAccount.mockResolvedValue(account({ relayerFunded: false }));
    const { result } = renderHook(() => useRelayFeeReserve(sponsor()));
    await flush();
    expect(result.current).toMatchObject({ status: 'unavailable', blocked: 'relayer-unfunded' });

    mockAccount.mockResolvedValue(account());
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_ESTIMATE_REFRESH_MS);
    });
    await flush();
    expect(mockAccount).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual(OFF);
  });

  it('keeps the last answer after a read that failed', async () => {
    jest.useFakeTimers();
    mockAccount.mockResolvedValue(account({ relayerFunded: false }));
    const { result } = renderHook(() => useRelayFeeReserve(sponsor()));
    await flush();
    expect(result.current.blocked).toBe('relayer-unfunded');

    mockAccount.mockRejectedValue(new Error('network'));
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_ESTIMATE_REFRESH_MS);
    });
    await flush();
    expect(result.current.blocked).toBe('relayer-unfunded');
  });

  it('ends the wait with no cause when the first read fails', async () => {
    mockAccount.mockRejectedValue(new Error('network'));
    const { result } = renderHook(() => useRelayFeeReserve(sponsor()));
    await waitFor(() => expect(result.current).toEqual(OFF));
  });

  it.each<[string, Partial<RelayFeeReserveInput>]>([
    ['it is not active', { active: false }],
    ['it has no source', { source: undefined }]
  ])('is off and asks no account while %s', async (_name, overrides) => {
    const { result } = renderHook(() => useRelayFeeReserve(sponsor(overrides)));
    await flush();

    expect(result.current).toEqual(OFF);
    expect(mockAccount).not.toHaveBeenCalled();
  });

  it('asks no account in deduct mode', async () => {
    const { result } = renderHook(() => useRelayFeeReserve(input()));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    expect(mockAccount).not.toHaveBeenCalled();
  });
});

describe('useRelayFeeReserve', () => {
  it('gives the fee limit to a route with no estimate', async () => {
    mockReadPrice.mockResolvedValue({ ok: true, priceMicroUsd: 2_000_000_000n });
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
    const waiting = result.current;

    await act(async () => answer({ fee: 10_000n }));
    expect(result.current.circleEstimate).toBe(10_000n);
    const first = result.current;
    expect(first).not.toBe(waiting);
    expect(result.current.perRelay.usdcx).toBe(20_000n);

    // The same values give the same object.
    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } }));
    expect(result.current).toBe(first);
  });

  it('gives the Circle estimate when the reserve of the route stays at the fee limit', async () => {
    // Twice the estimate is above the fee limit of 50_000, so the reserve is the limit.
    mockEstimate.mockResolvedValueOnce({ fee: 30_000n });
    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: { usdcx: [CALL] } })));
    await waitFor(() => expect(result.current.circleEstimate).toBe(30_000n));
    expect(result.current.perRelay.usdcx).toBe(50_000n);
  });

  it('gives the Agglayer estimate beside its reserve, and none after a failed estimate', async () => {
    mockEstimate.mockResolvedValueOnce({ fee: 30_000n });
    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await waitFor(() => expect(result.current.agglayerEstimate).toBe(30_000n));
    expect(result.current.perRelay.agglayer).toBe(50_000n);
    expect(result.current.circleEstimate).toBeUndefined();

    mockEstimate.mockRejectedValueOnce(new RelayApiError('simulation_failed', 409, 'no'));
    const failed = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await waitFor(() => expect(failed.result.current.perRelay.agglayer).toBe(50_000n));
    expect(failed.result.current.agglayerEstimate).toBeUndefined();
  });

  it('does not expose a Circle estimate when the reserve is unavailable or the estimate is not a fee', async () => {
    mockEstimate.mockRejectedValueOnce(new RelayRefusedError('fee-price-unavailable'));
    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: { usdcx: [CALL] } })));
    await waitFor(() => expect(result.current.status).toBe('unavailable'));

    expect(result.current.circleEstimate).toBeUndefined();
  });

  it('updates the limit from a fresh estimate tokenValue on price dip and recovery without ratcheting', async () => {
    mockReadPrice.mockResolvedValueOnce({ ok: true, priceMicroUsd: 1_000_000n });
    mockEstimate
      .mockResolvedValueOnce({ fee: 60_000n, tokenValue: { decimals: 6, priceMicroUsd: 500_000n } })
      .mockResolvedValueOnce({ fee: 20_000n, tokenValue: { decimals: 6, priceMicroUsd: 1_000_000n } });
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ resetKey: 1, estimateCalls: AGGLAYER_CALLS })
    });

    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(100_000n));
    expect(result.current.perRelay.epoch).toBe(100_000n);
    expect(result.current.perRelay.usdcx).toBe(100_000n);

    rerender(input({ resetKey: 2, estimateCalls: AGGLAYER_CALLS }));
    await waitFor(() => expect(result.current.perRelay.epoch).toBe(50_000n));
    expect(result.current.perRelay.agglayer).toBe(40_000n);
    expect(result.current.perRelay.usdcx).toBe(50_000n);
  });

  it('does not let a slower initial readRelayFeeLimit overwrite a fresher estimate limit', async () => {
    let resolvePrice:
      | ((price: { ok: true; priceMicroUsd: bigint } | { ok: false; cause: 'price_missing' }) => void)
      | undefined;
    mockReadPrice.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePrice = resolve;
        })
    );
    mockEstimate.mockResolvedValueOnce({ fee: 60_000n, tokenValue: { decimals: 6, priceMicroUsd: 500_000n } });

    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(100_000n));

    await act(async () => {
      resolvePrice?.({ ok: true, priceMicroUsd: 2_000_000n });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.status).toBe('ready');
    expect(result.current.perRelay.epoch).toBe(100_000n);
  });

  it('keeps an in-flight estimate tokenValue when an unavailable readRelayFeeLimit retry finishes first', async () => {
    jest.useFakeTimers();
    let resolveEstimate: ((value: unknown) => void) | undefined;
    mockReadPrice.mockResolvedValue({ ok: false, cause: 'price_missing' });
    mockEstimate.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveEstimate = resolve;
        })
    );

    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await flush();
    expect(result.current.status).toBe('unavailable');
    expect(mockReadPrice).toHaveBeenCalledTimes(1);

    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_RESERVE_RETRY_MS);
    });
    await flush();
    expect(mockReadPrice).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveEstimate?.({ fee: 60_000n, tokenValue: { decimals: 6, priceMicroUsd: 500_000n } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.status).toBe('ready');
    expect(result.current.perRelay.agglayer).toBe(100_000n);

    await act(async () => {
      jest.advanceTimersByTime(3 * RELAY_FEE_RESERVE_RETRY_MS);
    });
    expect(mockReadPrice).toHaveBeenCalledTimes(2);
  });

  it('skips a scheduled readRelayFeeLimit retry once an estimate makes the limit ready', async () => {
    jest.useFakeTimers();
    let resolveEstimate: ((value: unknown) => void) | undefined;
    mockReadPrice.mockResolvedValue({ ok: false, cause: 'price_missing' });
    mockEstimate.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveEstimate = resolve;
        })
    );

    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await flush();
    expect(result.current.status).toBe('unavailable');
    expect(mockReadPrice).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveEstimate?.({ fee: 60_000n, tokenValue: { decimals: 6, priceMicroUsd: 500_000n } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.status).toBe('ready');

    await act(async () => {
      jest.advanceTimersByTime(3 * RELAY_FEE_RESERVE_RETRY_MS);
    });
    expect(mockReadPrice).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale in-flight estimate tokenValue after switching limitKey A -> B -> A with resetKey unchanged', async () => {
    let resolveFirstEstimate: ((value: unknown) => void) | undefined;
    let resolveThirdPrice:
      | ((price: { ok: true; priceMicroUsd: bigint } | { ok: false; cause: 'price_missing' }) => void)
      | undefined;
    mockReadPrice
      .mockResolvedValueOnce({ ok: true, priceMicroUsd: 1_000_000n })
      .mockResolvedValueOnce({ ok: true, priceMicroUsd: 1_000_000n })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveThirdPrice = resolve;
          })
      );
    let estimateCalls = 0;
    mockEstimate.mockImplementation(() => {
      estimateCalls += 1;
      if (estimateCalls === 1) {
        return new Promise(resolve => {
          resolveFirstEstimate = resolve;
        });
      }
      return Promise.resolve({ fee: 10_000n, tokenValue: { decimals: 6, priceMicroUsd: 1_000_000n } });
    });

    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ token: USDC, estimateCalls: AGGLAYER_CALLS })
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));

    rerender(input({ token: NATIVE, estimateCalls: AGGLAYER_CALLS }));
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(20_000n));

    rerender(input({ token: USDC, estimateCalls: AGGLAYER_CALLS }));
    await flush();
    expect(result.current.status).toBe('loading');

    await act(async () => {
      resolveFirstEstimate?.({ fee: 60_000n, tokenValue: { decimals: 6, priceMicroUsd: 500_000n } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.status).toBe('loading');

    await act(async () => {
      resolveThirdPrice?.({ ok: true, priceMicroUsd: 1_000_000n });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.status).toBe('ready');
    expect(result.current.perRelay.epoch).toBe(50_000n);
  });

  it('ignores an older estimate tokenValue that resolves after a newer estimate on the same limitKey', async () => {
    let resolveFirstEstimate: ((value: unknown) => void) | undefined;
    mockReadPrice.mockResolvedValue({ ok: true, priceMicroUsd: 1_000_000n });
    mockEstimate
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFirstEstimate = resolve;
          })
      )
      .mockResolvedValueOnce({ fee: 20_000n, tokenValue: { decimals: 6, priceMicroUsd: 1_000_000n } });

    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ resetKey: 1, estimateCalls: AGGLAYER_CALLS })
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));

    rerender(input({ resetKey: 2, estimateCalls: AGGLAYER_CALLS }));
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(40_000n));

    await act(async () => {
      resolveFirstEstimate?.({ fee: 60_000n, tokenValue: { decimals: 6, priceMicroUsd: 500_000n } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.perRelay.epoch).toBe(50_000n);
  });

  it('asks nothing while it is not active', async () => {
    renderHook(() => useRelayFeeReserve(input({ active: false, estimateCalls: AGGLAYER_CALLS })));
    await flush();

    expect(mockEstimate).not.toHaveBeenCalled();
  });

  it('asks no estimate before the user typed an amount, and one when the amount is typed', async () => {
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ amountTyped: false, estimateCalls: AGGLAYER_CALLS })
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await flush();
    expect(mockEstimate).not.toHaveBeenCalled();
    // The route has an estimate to wait for, so it has no reserve yet.
    expect(result.current.perRelay.agglayer).toBeNull();

    rerender(input({ estimateCalls: AGGLAYER_CALLS }));
    await waitFor(() => expect(result.current.perRelay.agglayer).not.toBeNull());
    expect(mockEstimate).toHaveBeenCalledTimes(1);
  });

  it('asks a route one time: not again for the same calls, and not again after some minutes', async () => {
    jest.useFakeTimers();
    const { rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { agglayer: [CALL] } })
    });
    await flush();
    rerender(input({ estimateCalls: { agglayer: [{ ...CALL }] } }));
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(1);

    await act(async () => {
      jest.advanceTimersByTime(5 * RELAY_FEE_ESTIMATE_REFRESH_MS);
    });
    expect(mockEstimate).toHaveBeenCalledTimes(1);
  });

  // Circle can sign the sample quote of its estimate calls again, so the calls of the route can change.
  it('starts no new request when the calls of a route change, and keeps its estimate', async () => {
    mockEstimate.mockResolvedValueOnce({ fee: 10_000n });
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } })
    });
    await waitFor(() => expect(result.current.perRelay.usdcx).toBe(20_000n));

    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0b' }] } }));
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(1);
    expect(result.current.perRelay.usdcx).toBe(20_000n);
    expect(result.current.circleEstimate).toBe(10_000n);
  });

  it('takes the answer of a route whose calls changed while the request was in flight', async () => {
    let answer: (value: { fee: bigint }) => void = () => undefined;
    mockEstimate.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0a' }] } })
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.perRelay.usdcx).toBeNull();

    rerender(input({ estimateCalls: { usdcx: [{ ...CALL, data: '0x0b' }] } }));
    await act(async () => answer({ fee: 15_000n }));
    expect(result.current.perRelay.usdcx).toBe(30_000n);
    expect(mockEstimate).toHaveBeenCalledTimes(1);
  });

  it('asks each route one time when the user goes from one route to another and back', async () => {
    const agglayer = input({ estimateCalls: { agglayer: [CALL] } });
    const { rerender } = renderHook(props => useRelayFeeReserve(props), { initialProps: agglayer });
    await flush();
    rerender(input({ estimateCalls: { epoch: [CALL] } }));
    await flush();
    rerender(agglayer);
    await flush();

    expect(mockEstimate).toHaveBeenCalledTimes(2);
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
    expect(mockReadPrice).not.toHaveBeenCalled();
  });

  it('reads the price again after an unavailable read', async () => {
    jest.useFakeTimers();
    mockReadPrice.mockResolvedValue({ ok: false, cause: 'price_missing' });
    const { result } = renderHook(() => useRelayFeeReserve(input()));
    await flush();
    expect(result.current).toEqual({
      status: 'unavailable',
      perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n },
      reserveCause: 'price_missing'
    });

    mockReadPrice.mockResolvedValueOnce({ ok: false, cause: 'faucet_unlisted' });
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_RESERVE_RETRY_MS);
    });
    await flush();
    expect(result.current).toEqual({
      status: 'unavailable',
      perRelay: { agglayer: 0n, epoch: 0n, usdcx: 0n },
      reserveCause: 'faucet_unlisted'
    });

    mockReadPrice.mockResolvedValue({ ok: true, priceMicroUsd: 1_000_000n });
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_RESERVE_RETRY_MS);
    });
    await flush();
    expect(result.current).toEqual({
      status: 'ready',
      perRelay: { agglayer: 50_000n, epoch: 50_000n, usdcx: 50_000n }
    });
  });

  it('keeps an already-fetched route estimate when switching routes on the same source and token', async () => {
    mockEstimate.mockResolvedValueOnce({ fee: 10_000n }).mockResolvedValueOnce({ fee: 15_000n });
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: AGGLAYER_CALLS })
    });
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(20_000n));

    rerender(input({ estimateCalls: { epoch: [CALL] } }));
    await waitFor(() => expect(result.current.perRelay.epoch).toBe(30_000n));
    expect(result.current.perRelay.agglayer).toBe(20_000n);
  });

  it('isolates route estimates by source and resets cleanly when resetKey advances', async () => {
    let settleFirst: (value: { fee: bigint }) => void = () => undefined;
    const OTHER_SOURCE = '0x00000000000000000000000000000000000000e9';
    mockEstimate
      .mockResolvedValueOnce({ fee: 10_000n })
      .mockResolvedValueOnce({ fee: 12_000n })
      .mockReturnValueOnce(new Promise(resolve => (settleFirst = resolve)))
      .mockResolvedValueOnce({ fee: 14_000n });

    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: AGGLAYER_CALLS, resetKey: 0 })
    });
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(20_000n));

    rerender(input({ source: OTHER_SOURCE, estimateCalls: AGGLAYER_CALLS, resetKey: 0 }));
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(24_000n));

    rerender(
      input({ source: RELAY_ADDRESS, amountTyped: false, estimateCalls: {}, pendingRoutes: ['agglayer'], resetKey: 1 })
    );
    await waitFor(() => expect(result.current.perRelay.agglayer).toBeNull());

    rerender(input({ source: OTHER_SOURCE, estimateCalls: AGGLAYER_CALLS, resetKey: 1 }));
    await waitFor(() => expect(mockEstimate).toHaveBeenCalledTimes(3));
    expect(result.current.perRelay.agglayer).toBeNull();

    rerender(
      input({ source: RELAY_ADDRESS, amountTyped: false, estimateCalls: {}, pendingRoutes: ['agglayer'], resetKey: 2 })
    );
    await act(async () => settleFirst({ fee: 11_000n }));
    await flush();

    rerender(input({ source: OTHER_SOURCE, estimateCalls: AGGLAYER_CALLS, resetKey: 2 }));
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(28_000n));
  });

  it('retries a relayer-unfunded blocked estimate after RELAY_FEE_ESTIMATE_REFRESH_MS', async () => {
    jest.useFakeTimers();
    mockEstimate.mockRejectedValueOnce(new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded'));
    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await flush();
    await flush();
    expect(result.current).toMatchObject({ status: 'unavailable', blocked: 'relayer-unfunded' });

    mockEstimate.mockResolvedValueOnce({ fee: 12_000n });
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_ESTIMATE_REFRESH_MS);
    });
    await flush();
    await flush();
    expect(result.current.status).toBe('ready');
    expect(result.current.perRelay.agglayer).toBe(24_000n);
  });

  it('retries a fee-price-unavailable estimate after RELAY_FEE_RESERVE_RETRY_MS', async () => {
    jest.useFakeTimers();
    mockEstimate.mockRejectedValueOnce(new RelayRefusedError('fee-price-unavailable'));
    const { result } = renderHook(() => useRelayFeeReserve(input({ estimateCalls: AGGLAYER_CALLS })));
    await flush();
    await flush();
    expect(result.current.status).toBe('unavailable');

    mockEstimate.mockResolvedValueOnce({ fee: 12_000n });
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_RESERVE_RETRY_MS);
    });
    await flush();
    await flush();
    expect(result.current.status).toBe('ready');
    expect(result.current.perRelay.agglayer).toBe(24_000n);
  });

  it('does not let an unselected blocked route keep the newly selected route unavailable', async () => {
    mockEstimate
      .mockRejectedValueOnce(new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded'))
      .mockResolvedValueOnce({ fee: 10_000n });
    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: AGGLAYER_CALLS })
    });
    await waitFor(() => expect(result.current).toMatchObject({ status: 'unavailable', blocked: 'relayer-unfunded' }));

    rerender(input({ estimateCalls: { epoch: [CALL] } }));
    await waitFor(() => expect(result.current.perRelay.epoch).toBe(20_000n));
    expect(result.current.status).toBe('ready');
  });

  it('re-estimates when calls change after failed, while isolating out-of-order source switches', async () => {
    let settleOldSource: (value: { fee: bigint }) => void = () => undefined;
    const OTHER_SOURCE = '0x00000000000000000000000000000000000000e9';
    mockEstimate
      .mockRejectedValueOnce(new RelayApiError('simulation_failed', 409, 'no'))
      .mockResolvedValueOnce({ fee: 10_000n })
      .mockReturnValueOnce(new Promise(resolve => (settleOldSource = resolve)))
      .mockResolvedValueOnce({ fee: 15_000n });

    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({ estimateCalls: AGGLAYER_CALLS })
    });
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(50_000n));

    const UPDATED_CALL: BatchCall = { ...CALL, data: '0x02' };
    rerender(input({ estimateCalls: { agglayer: [UPDATED_CALL] } }));
    await waitFor(() => expect(result.current.perRelay.agglayer).toBe(20_000n));

    rerender(input({ source: OTHER_SOURCE, estimateCalls: { epoch: [CALL] } }));
    await waitFor(() => expect(mockEstimate).toHaveBeenCalledTimes(3));
    rerender(input({ source: RELAY_ADDRESS, estimateCalls: { epoch: [CALL] } }));
    await waitFor(() => expect(result.current.perRelay.epoch).toBe(30_000n));

    await act(async () => settleOldSource({ fee: 1_000n }));
    await flush();
    expect(result.current.perRelay.epoch).toBe(30_000n);
  });

  it.each<[string, () => Error, number]>([
    ['blocked', () => new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded'), RELAY_FEE_ESTIMATE_REFRESH_MS],
    ['no-price', () => new RelayRefusedError('fee-price-unavailable'), RELAY_FEE_RESERVE_RETRY_MS]
  ])(
    'discards superseded %s completions after route switch without arming a timer or blocking re-estimation',
    async (_kind, makeError, delayMs) => {
      jest.useFakeTimers();
      mockEstimate.mockReset();
      let rejectAgglayer: (error: Error) => void = () => undefined;
      mockEstimate
        .mockReturnValueOnce(
          new Promise((_resolve, reject) => {
            rejectAgglayer = reject;
          })
        )
        .mockResolvedValueOnce({ fee: 15_000n })
        .mockResolvedValueOnce({ fee: 9_000n });

      const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
        initialProps: input({ estimateCalls: AGGLAYER_CALLS })
      });
      await flush();
      expect(mockEstimate).toHaveBeenCalledTimes(1);

      rerender(input({ estimateCalls: { epoch: [CALL] } }));
      await flush();
      await flush();
      expect(result.current.perRelay.epoch).toBe(30_000n);

      await act(async () => rejectAgglayer(makeError()));
      await flush();

      expect(jest.getTimerCount()).toBe(0);
      await act(async () => {
        jest.advanceTimersByTime(delayMs - 1_000);
      });
      await flush();

      rerender(input({ estimateCalls: AGGLAYER_CALLS }));
      await flush();
      await flush();
      expect(mockEstimate).toHaveBeenCalledTimes(3);
      expect(result.current.perRelay.agglayer).toBe(18_000n);
      expect(result.current.status).toBe('ready');
    }
  );

  it.each<[string, () => Error]>([
    ['failed', () => new RelayApiError('simulation_failed', 409, 'reverted')],
    ['blocked', () => new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded')],
    ['no-price', () => new RelayRefusedError('fee-price-unavailable')]
  ])(
    'immediately re-estimates newer calls when an in-flight estimate settles as %s after calls changed',
    async (_kind, makeError) => {
      mockEstimate.mockReset();
      let rejectFirst: (error: Error) => void = () => undefined;
      mockEstimate
        .mockReturnValueOnce(
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          })
        )
        .mockResolvedValueOnce({ fee: 9_000n });

      const CALLS_2: RelayEstimateCalls = { usdcx: [{ ...CALL, data: '0x02' }] };
      const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
        initialProps: input({ estimateCalls: { usdcx: [CALL] } })
      });
      await waitFor(() => expect(mockEstimate).toHaveBeenCalledTimes(1));

      rerender(input({ estimateCalls: CALLS_2 }));
      await flush();
      expect(mockEstimate).toHaveBeenCalledTimes(1);

      await act(async () => rejectFirst(makeError()));
      await waitFor(() => expect(mockEstimate).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(result.current.perRelay.usdcx).toBe(18_000n));
      expect(mockEstimate).toHaveBeenLastCalledWith(RELAY_ADDRESS, 8453, CALLS_2.usdcx, { address: USDC, decimals: 6 });
    }
  );

  it('calls onRetry when timer fires, holds selectedRoute/pendingRoutes blocked state across rebuilds, and scopes by routeScopes', async () => {
    jest.useFakeTimers();
    mockEstimate.mockReset();
    const onRetry = jest.fn();
    mockEstimate
      .mockRejectedValueOnce(new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded'))
      .mockRejectedValueOnce(new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded'))
      .mockResolvedValueOnce({ fee: 12_000n })
      .mockResolvedValueOnce({ fee: 7_000n });

    const { result, rerender } = renderHook(props => useRelayFeeReserve(props), {
      initialProps: input({
        selectedRoute: 'usdcx',
        routeScopes: { usdcx: 'exec-a:mtst1' },
        onRetry,
        estimateCalls: { usdcx: [CALL] }
      })
    });
    await flush();
    await flush();
    expect(result.current).toMatchObject({ status: 'unavailable', blocked: 'relayer-unfunded' });

    // Even when selected route temporarily lacks calls or pendingRoutes, selectedRoute retains blocked state without un-gating Review.
    rerender(
      input({
        selectedRoute: 'usdcx',
        pendingRoutes: ['usdcx'],
        routeScopes: { usdcx: 'exec-a:mtst1' },
        onRetry,
        estimateCalls: {}
      })
    );
    expect(result.current).toMatchObject({ status: 'unavailable', blocked: 'relayer-unfunded' });

    rerender(
      input({
        selectedRoute: 'usdcx',
        routeScopes: { usdcx: 'exec-a:mtst1' },
        onRetry,
        estimateCalls: {},
        pendingRoutes: []
      })
    );
    expect(result.current).toMatchObject({ status: 'unavailable', blocked: 'relayer-unfunded' });

    // Switching selectedRoute away clears block banner for the newly active route.
    rerender(
      input({
        selectedRoute: 'epoch',
        routeScopes: { usdcx: 'exec-a:mtst1' },
        onRetry,
        estimateCalls: {}
      })
    );
    expect(result.current.status).toBe('ready');

    // Return to usdcx (which remains blocked) and let retry timer fire: invokes onRetry('usdcx') and re-estimates.
    rerender(
      input({
        selectedRoute: 'usdcx',
        routeScopes: { usdcx: 'exec-a:mtst1' },
        onRetry,
        estimateCalls: { usdcx: [CALL] }
      })
    );
    await flush();
    await flush();
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_ESTIMATE_REFRESH_MS);
    });
    await flush();
    await flush();
    expect(onRetry).toHaveBeenCalledWith('usdcx');
    expect(result.current).toMatchObject({ status: 'ready', circleEstimate: 12_000n });

    // Changing routeScopes.usdcx triggers a new estimate for the updated scope.
    rerender(
      input({
        selectedRoute: 'usdcx',
        routeScopes: { usdcx: 'exec-b:mtst1' },
        onRetry,
        estimateCalls: { usdcx: [CALL] }
      })
    );
    await flush();
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(4);
    expect(result.current.circleEstimate).toBe(7_000n);
  });
});
