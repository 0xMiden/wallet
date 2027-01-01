import { act, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';

import { readCompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';
import { RelayApiError } from 'lib/evm-relay/errors';
import { CHAIN, EXECUTOR, RELAY_ADDRESS, SALT, USDC } from 'lib/evm-relay/testing';
import type { RelayAccount } from 'lib/evm-relay/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import type { WalletAccount } from 'lib/shared/types';
import type { CctpBurnQuote } from 'lib/usdcx/cctp';
import type { UsdcxSourceChain } from 'lib/usdcx/constant';
import { WalletType } from 'screens/onboarding/types';
import type { BridgeRoute } from 'screens/send-flow/types';

import type { RelayStep } from './relay-deposit-steps';
import { CIRCLE_ESTIMATE_QUOTE_RETRY_MS } from './useCircleRelayEstimateCalls';
import { EPOCH_LOCK_CONFIG_RETRY_MS } from './useEpochLockConfig';
import { RELAY_FEE_ESTIMATE_REFRESH_MS } from './useRelayFeeReserve';
import { useRelayFees } from './useRelayFees';

const mockGetRelayChain = jest.fn();
jest.mock('lib/remote-config/values', () => ({
  getRelayChain: (chainId: number) => mockGetRelayChain(chainId)
}));
const mockPrice = jest.fn();
const mockReadPrice = jest.fn();
jest.mock('lib/evm-relay/fee-price', () => ({
  readRelayFeeTokenPriceMicroUsd: (chainId: number, token: string) => mockReadPrice(chainId, token),
  relayFeeTokenPriceMicroUsd: (chainId: number, token: string) => mockPrice(chainId, token)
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
const mockQuoteExecutorBurn = jest.fn();
jest.mock('lib/usdcx/executor', () => ({
  ...jest.requireActual('lib/usdcx/executor'),
  quoteExecutorBurn: (...args: unknown[]) => mockQuoteExecutorBurn(...args)
}));
jest.mock('lib/agglayer', () => ({
  ...jest.requireActual('lib/agglayer'),
  midenAddrToEvmAddr: () => '0x00000000000000000000000000000000000000a1'
}));
jest.mock('lib/usdcx/deposit-target', () => ({ usdcxRemoteRecipientFor: jest.fn(() => `0x${'ab'.repeat(32)}`) }));
jest.mock('lib/epoch/bridge-in-lock-scan', () => ({
  readCompactLockConfig: jest.fn()
}));
jest.mock('app/layouts/page-active', () => ({ usePageActive: () => true }));
jest.mock('lib/evm-relay/use-deposit-arrival', () => ({
  useDepositArrival: () => ({ state: 'waiting', balance: null, needsAuthorization: null, mode: null, error: undefined })
}));

const EXECUTOR_B: `0x${string}` = '0x0000000000000000000000000000000000000e02';
const COMPACT = '0x00000000000000000000000000000000000000c7' as const;
const ALLOCATOR = '0x0000000000000000000000000000000000000003' as const;

const EVM_CHAIN = {
  id: 8453,
  name: 'Base',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.test'] } }
};

const usdcxSourceFor = (chainId: number): UsdcxSourceChain => ({
  route: 'cctp-executor',
  chain: { ...EVM_CHAIN, id: chainId },
  usdc: USDC,
  domain: 0,
  midenDomain: 10007,
  tokenMessengerWithFees: '0x00000000000000000000000000000000000000f1',
  irisApi: 'https://iris.test',
  target: {
    midenDomain: 10007,
    chain: { ...EVM_CHAIN, id: 5042002, name: 'Arc Testnet' },
    domain: 26,
    executor: EXECUTOR,
    handler: '0x0000000000000000000000000000000000000a02',
    xReserve: '0x0000000000000000000000000000000000000a03',
    usdc: '0x0000000000000000000000000000000000000a04',
    attestationApi: 'https://attest.test',
    irisApi: 'https://iris.test'
  }
});

const account = (overrides: Partial<RelayAccount> = {}): RelayAccount => ({
  chainId: 8453,
  address: RELAY_ADDRESS,
  mode: 'deduct',
  executor: EXECUTOR,
  feeRecipient: RELAY_ADDRESS,
  needsAuthorization: false,
  authorizationNonce: 0,
  salt: SALT,
  sequence: 0n,
  feeTokens: [USDC],
  allowedTargets: null,
  balances: [],
  relayerFunded: true,
  ...overrides
});

const midenAccount: WalletAccount = {
  publicKey: 'mtst1relayfees',
  name: 'Account',
  type: WalletType.OnChain,
  isPublic: true,
  hdIndex: 0,
  authScheme: 'falcon'
};

const agglayerRecovery: AgglayerRecoveryConfig = {
  chainId: 8453,
  contractAddress: '0x00000000000000000000000000000000000000b2',
  midenBridgeId: '0x3b66e20b5088f25133b69216484652',
  indexerUrl: 'https://indexer.test',
  rollupId: 77,
  evmNetworkId: 0
};

const snapshotWithExecutor = (executor: `0x${string}`): BridgeConfigSnapshot =>
  ({
    network: 'testnet',
    status: 'ready',
    hydrated: true,
    config: { relay: { executor } },
    derived: null,
    lastFetch: null
  }) as unknown as BridgeConfigSnapshot;

const t = ((key: string) => key) as unknown as TFunction;

interface HookProps {
  route: BridgeRoute;
  token: 'CIRCLE_USDC' | 'ETH' | { kind: 'epoch'; key: 'USDC' };
  amount: string;
  relayStep: RelayStep;
  sourceChainId: number;
  executor: `0x${string}`;
  usdcxSourceOverride?: UsdcxSourceChain;
  agglayerRecoveryOverride?: AgglayerRecoveryConfig;
}

const propsOf = (overrides: Partial<HookProps> = {}): HookProps => ({
  route: 'usdcx',
  token: 'CIRCLE_USDC',
  amount: '10',
  relayStep: 'amount',
  sourceChainId: 8453,
  executor: EXECUTOR,
  ...overrides
});

const renderRelayFees = (initial: Partial<HookProps> = {}) =>
  renderHook(
    ({
      route,
      token,
      amount,
      relayStep,
      sourceChainId,
      executor,
      usdcxSourceOverride,
      agglayerRecoveryOverride
    }: HookProps) =>
      useRelayFees({
        t,
        relay: true,
        relaySource: { accountPublicKey: midenAccount.publicKey, address: RELAY_ADDRESS },
        relayServedChains: [8453, 42161],
        relayGasMode: 'deduct',
        relayStep,
        midenAccount,
        bridgeConfig: snapshotWithExecutor(executor),
        route,
        token,
        amount,
        sourceChainId,
        slowAvailability: { state: 'available' },
        fastAvailability: { state: 'available' },
        circleOffered: true,
        fastKey: typeof token === 'object' ? 'USDC' : null,
        evmUsdc: { address: USDC, chainId: sourceChainId, symbol: 'USDC', decimals: 6 },
        usdcDecimals: 6,
        erc20: null,
        usdcxSource: token === 'CIRCLE_USDC' ? (usdcxSourceOverride ?? usdcxSourceFor(sourceChainId)) : undefined,
        allocatorUrl: 'https://allocator.test',
        agglayerRecovery: agglayerRecoveryOverride ?? agglayerRecovery
      }),
    { initialProps: propsOf(initial) }
  );

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

const quote = (id: string, feeTotalAmount = 25n): CctpBurnQuote => ({
  signedQuote: `0x${id.padStart(4, '0')}`,
  feeTotalAmount
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockGetRelayChain.mockImplementation((chainId: number) => ({ ...CHAIN, chainId }));
  mockPrice.mockResolvedValue(1_000_000n);
  mockReadPrice.mockImplementation(async (chainId: number, token: string) => {
    const priceMicroUsd = await mockPrice(chainId, token);
    return priceMicroUsd === undefined ? { ok: false, cause: 'price_missing' } : { ok: true, priceMicroUsd };
  });
  mockAccount.mockResolvedValue(account());
  mockEstimate.mockResolvedValue({ fee: 10_000n });
  mockQuoteExecutorBurn.mockResolvedValue(quote('0102'));
  jest.mocked(readCompactLockConfig).mockResolvedValue({
    chainId: 8453,
    compact: COMPACT,
    allocator: ALLOCATOR,
    resetPeriod: 2,
    scope: 0
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useRelayFees Circle & Epoch reserve coordination', () => {
  it('avoids extra Circle quotes after fee settles across route/step toggles, but invalidates on reset, executor change, and multi-chain switches', async () => {
    mockQuoteExecutorBurn
      .mockResolvedValueOnce(quote('1111'))
      .mockResolvedValueOnce(quote('2222'))
      .mockResolvedValueOnce(quote('3333'))
      .mockResolvedValueOnce(quote('4444'));
    mockEstimate
      .mockResolvedValueOnce({ fee: 10_000n })
      .mockResolvedValueOnce({ fee: 11_000n })
      .mockResolvedValueOnce({ fee: 12_000n })
      .mockResolvedValueOnce({ fee: 13_000n })
      .mockResolvedValueOnce({ fee: 14_000n });

    const { result, rerender } = renderRelayFees();
    await flush();
    await flush();

    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(1);
    expect(result.current.relayReserves.usdcx).toBe(20_000n);

    // Switch route away and back + simulate leaveAddressStep: zero extra Circle quote calls.
    rerender(propsOf({ route: 'epoch' }));
    await flush();
    rerender(propsOf({ route: 'usdcx', relayStep: 'address' }));
    await flush();
    rerender(propsOf({ route: 'usdcx', relayStep: 'review' }));
    await flush();
    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(1);
    expect(result.current.relayReserves.usdcx).toBe(20_000n);

    // Switching to chain 42161 with non-empty amount preserves 8453 settled state while estimating 42161.
    rerender(propsOf({ sourceChainId: 42161 }));
    await flush();
    await flush();
    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(2);

    rerender(propsOf({ sourceChainId: 8453 }));
    await flush();
    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(2);
    expect(result.current.relayReserves.usdcx).toBe(20_000n);

    // Updating bridgeConfig executor invalidates settled Circle state and re-quotes.
    rerender(propsOf({ executor: EXECUTOR_B }));
    await flush();
    await flush();
    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(3);

    // Returning processing -> amount (handleDepositAgain) increments resetKey and requests a fresh quote.
    rerender(propsOf({ executor: EXECUTOR_B, relayStep: 'processing' }));
    await flush();
    rerender(propsOf({ executor: EXECUTOR_B, relayStep: 'amount', amount: '' }));
    await flush();
    rerender(propsOf({ executor: EXECUTOR_B, relayStep: 'amount', amount: '10' }));
    await flush();
    await flush();
    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(4);
  });

  it('refreshes the Circle sample quote when blocked/no-price retries fire and retains blocked status across failed rebuilds', async () => {
    mockQuoteExecutorBurn
      .mockResolvedValueOnce(quote('aaaa'))
      .mockRejectedValueOnce(new Error('Circle unreachable'))
      .mockResolvedValueOnce(quote('bbbb'))
      .mockResolvedValueOnce(quote('cccc'));
    mockEstimate
      .mockRejectedValueOnce(new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded'))
      .mockRejectedValueOnce(new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded'))
      .mockResolvedValueOnce({ fee: 12_000n });

    const { result, rerender } = renderRelayFees();
    await flush();
    await flush();

    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(1);
    expect(result.current.relayReserveUnavailable).toBe(true);
    expect(result.current.relayBlockCause).toBe('relayer-unfunded');
    expect(result.current.relayReserveCause).toBe('unknown');

    // Switch away (token CIRCLE_USDC has no agglayer route, disabling usdcx cleanly) and back before the retry timer fires;
    // Circle quote fails on re-enable. Review must stay blocked and schedule a Circle retry after CIRCLE_ESTIMATE_QUOTE_RETRY_MS.
    rerender(propsOf({ route: 'agglayer' }));
    await flush();
    rerender(propsOf({ route: 'usdcx' }));
    await flush();
    await flush();

    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(2);
    expect(result.current.relayReserveUnavailable).toBe(true);
    expect(result.current.relayBlockCause).toBe('relayer-unfunded');
    expect(result.current.relayReserveCause).toBe('unknown');

    await act(async () => {
      jest.advanceTimersByTime(CIRCLE_ESTIMATE_QUOTE_RETRY_MS);
    });
    await flush();
    await flush();

    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(3);
    expect(result.current.relayReserveUnavailable).toBe(true);

    // Retry timer on the blocked estimate refreshes the Circle quote again and recovers.
    await act(async () => {
      jest.advanceTimersByTime(RELAY_FEE_ESTIMATE_REFRESH_MS);
    });
    await flush();
    await flush();

    expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(4);
    expect(result.current.relayReserveUnavailable).toBe(false);
    expect(result.current.relayReserveCause).toBe('unknown');
    expect(result.current.relayReserves.usdcx).toBe(24_000n);
  });

  it('retains Epoch blocked state across failed lock config reloads until allocator recovery', async () => {
    jest
      .mocked(readCompactLockConfig)
      .mockResolvedValueOnce({ chainId: 8453, compact: COMPACT, allocator: ALLOCATOR, resetPeriod: 2, scope: 0 })
      .mockResolvedValueOnce({ chainId: 42161, compact: COMPACT, allocator: ALLOCATOR, resetPeriod: 2, scope: 0 })
      .mockRejectedValueOnce(new Error('allocator timeout'))
      .mockResolvedValueOnce({ chainId: 8453, compact: COMPACT, allocator: ALLOCATOR, resetPeriod: 2, scope: 0 });
    mockEstimate
      .mockRejectedValueOnce(new RelayApiError('relayer_unfunded', 503, 'Relayer unfunded'))
      .mockResolvedValueOnce({ fee: 11_000n })
      .mockResolvedValueOnce({ fee: 9_000n });

    const { result, rerender } = renderRelayFees({ route: 'epoch', token: { kind: 'epoch', key: 'USDC' } });
    await flush();
    await flush();

    expect(result.current.relayReserveUnavailable).toBe(true);
    expect(result.current.relayBlockCause).toBe('relayer-unfunded');
    expect(result.current.relayReserveCause).toBe('unknown');

    // Re-enabling epoch on another chain triggers lock reload (we simulate failed lock reload via unmount/remount on same scope).
    rerender(propsOf({ route: 'epoch', token: { kind: 'epoch', key: 'USDC' }, sourceChainId: 42161 }));
    await flush();
    rerender(propsOf({ route: 'epoch', token: { kind: 'epoch', key: 'USDC' }, sourceChainId: 8453 }));
    await flush();
    await flush();

    expect(result.current.relayReserveUnavailable).toBe(true);
    expect(result.current.relayBlockCause).toBe('relayer-unfunded');
    expect(result.current.relayReserveCause).toBe('unknown');

    await act(async () => {
      jest.advanceTimersByTime(EPOCH_LOCK_CONFIG_RETRY_MS);
    });
    await flush();
    await flush();

    expect(result.current.relayReserveUnavailable).toBe(false);
    expect(result.current.relayReserves.epoch).toBe(18_000n);
  });

  it('re-estimates Circle when route flips from xreserve to cctp-executor and Agglayer when contract changes', async () => {
    const directSource: UsdcxSourceChain = {
      route: 'xreserve',
      chain: EVM_CHAIN,
      usdc: USDC,
      domain: 0,
      midenDomain: 10007,
      xReserve: '0x00000000000000000000000000000000000000d1',
      attestationApi: 'https://attest.test'
    };
    mockEstimate
      .mockResolvedValueOnce({ fee: 5_000n })
      .mockResolvedValueOnce({ fee: 9_000n })
      .mockResolvedValueOnce({ fee: 7_000n })
      .mockResolvedValueOnce({ fee: 12_000n });

    const { result, rerender } = renderRelayFees({ usdcxSourceOverride: directSource });
    await flush();
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(1);
    expect(result.current.relayReserves.usdcx).toBe(10_000n);

    rerender(propsOf({ usdcxSourceOverride: usdcxSourceFor(8453) }));
    await flush();
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(2);
    expect(result.current.relayReserves.usdcx).toBe(18_000n);

    rerender(propsOf({ route: 'agglayer', token: 'ETH' }));
    await flush();
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(3);
    expect(result.current.relayReserves.agglayer).toBe(14_000n);

    rerender(
      propsOf({
        route: 'agglayer',
        token: 'ETH',
        agglayerRecoveryOverride: {
          ...agglayerRecovery,
          contractAddress: '0x00000000000000000000000000000000000000b9'
        }
      })
    );
    await flush();
    await flush();
    expect(mockEstimate).toHaveBeenCalledTimes(4);
    expect(result.current.relayReserves.agglayer).toBe(24_000n);
  });

  it('exposes the closed relayReserveCause when reserve reading is unavailable without a block cause', async () => {
    mockReadPrice.mockResolvedValueOnce({ ok: false, cause: 'epoch_asset_unresolved' });
    const { result } = renderRelayFees({ route: 'epoch', token: { kind: 'epoch', key: 'USDC' } });
    await flush();
    await flush();
    expect(result.current.relayReserveUnavailable).toBe(true);
    expect(result.current.relayBlockCause).toBeUndefined();
    expect(result.current.relayReserveCause).toBe('epoch_asset_unresolved');
  });
});
