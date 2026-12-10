import React, { StrictMode } from 'react';

import { act, renderHook, waitFor } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { usePredictionsStore } from 'lib/predictions/store';
import { rewardsEngine } from 'lib/rewards/engine';

import { usePredictionsRuntime } from '../usePredictionsRuntime';

const mockShowNotification = jest.fn();
let mockAccountPublicKey = 'mid1acct';
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: mockAccountPublicKey })
}));
jest.mock('lib/mobile/native-notifications', () => ({
  showPredictionsAlertNotification: (...args: unknown[]) => mockShowNotification(...args)
}));
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => ({
    closeOnly: false,
    tradeAvailable: true,
    canOpenPredictions: true,
    snapshot: {
      status: 'ready',
      network: 'testnet',
      config: {
        network: 'testnet',
        version: 1,
        features: { predictions: true },
        predictions: {
          venue: 'hyperliquid-hip4',
          apiUrl: 'https://api.example',
          wsBaseUrl: 'wss://ws.example',
          isTestnet: true,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 0,
          minOrderNotionalUsd: 1,
          termsVersion: '1'
        }
      },
      derived: null,
      lastFetch: null
    }
  })
}));
const mockListBurners = jest
  .fn()
  .mockResolvedValue([{ index: 0, address: '0x1111111111111111111111111111111111111111' }]);
jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: () => ({
    predictionsListBurners: (...args: unknown[]) => mockListBurners(...args)
  })
}));

const mockResetWs = jest.fn();
let mockDispose: jest.Mock | undefined;
const mockFetchMarkets = jest.fn().mockResolvedValue({
  outcomes: [
    {
      venue: 'hyperliquid-hip4',
      outcomeId: 101,
      title: 'Test Market',
      shortLabel: 'Test',
      description: '',
      category: 'crypto',
      sideSpecs: [
        {
          side: 0,
          label: 'Yes',
          shortLabel: 'Yes',
          encoding: 1010,
          coin: '#1010',
          balanceCoin: '+1010',
          assetId: 100_001_010
        },
        {
          side: 1,
          label: 'No',
          shortLabel: 'No',
          encoding: 1011,
          coin: '#1011',
          balanceCoin: '+1011',
          assetId: 100_001_011
        }
      ],
      yesPx: '0.5',
      noPx: '0.5',
      prevYesPx: '0.5',
      change24hPct: 0,
      dayNtlVlm: '100',
      midPx: '0.5',
      markPx: '0.5',
      settled: false
    }
  ],
  groups: []
});
const mockFetchSpot = jest.fn().mockResolvedValue({
  balances: [{ coin: 'USDC', total: '20', hold: '0' }]
});
const mockFetchCh = jest.fn().mockResolvedValue({
  marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
  withdrawable: '0',
  assetPositions: []
});
const mockFetchOpenOrders = jest.fn().mockResolvedValue([]);
const mockReconcilePendingOrders = jest.fn().mockResolvedValue(undefined);
const mockFetchUserFillsByTime = jest.fn().mockResolvedValue([]);
const mockFetchSettledOutcomes = jest.fn().mockResolvedValue({});

const createdClients: Array<{ venueId: string }> = [];
const mockCreateVenueClient = jest.fn();
jest.mock('lib/predictions/venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: (...args: unknown[]) => {
    mockCreateVenueClient(...args);
    const client = {
      venueId: 'hyperliquid-hip4',
      fetchMarkets: mockFetchMarkets,
      fetchSpotClearinghouseState: mockFetchSpot,
      fetchClearinghouseState: mockFetchCh,
      fetchFrontendOpenOrders: mockFetchOpenOrders,
      reconcilePendingOrders: mockReconcilePendingOrders,
      fetchUserRole: jest.fn().mockResolvedValue('user'),
      fetchSettledOutcomesForHoldings: mockFetchSettledOutcomes,
      fetchUserFillsByTime: mockFetchUserFillsByTime,
      getWsConnection: () => ({ reset: mockResetWs }),
      ...(mockDispose ? { dispose: mockDispose } : {})
    };
    createdClients.push(client);
    return client;
  }
}));

describe('usePredictionsRuntime', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAccountPublicKey = 'mid1acct';
    mockListBurners.mockResolvedValue([{ index: 0, address: '0x1111111111111111111111111111111111111111' }]);
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: 'USDC', total: '20', hold: '0' }] });
    mockFetchCh.mockResolvedValue({
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      withdrawable: '0',
      assetPositions: []
    });
    mockFetchOpenOrders.mockResolvedValue([]);
    mockFetchUserFillsByTime.mockResolvedValue([]);
    mockFetchSettledOutcomes.mockResolvedValue({});
    createdClients.length = 0;
    mockDispose = undefined;
    act(() => {
      usePredictionsStore.setState({
        loaded: false,
        burners: [],
        activeBurnerIndex: 0,
        burnerSnapshots: {},
        markets: [],
        questionGroups: [],
        settledOutcomes: {}
      });
    });
  });

  it('hydrates burners, fetches markets & snapshot, and resets WS on unmount', async () => {
    const { result, unmount } = renderHook(() => usePredictionsRuntime());

    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(usePredictionsStore.getState().markets).toHaveLength(1));
    await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('20'));

    expect(result.current.canOpenPredictions).toBe(true);
    unmount();
    expect(mockResetWs).toHaveBeenCalled();
  });

  it('prefers client.dispose() on unmount when provided', async () => {
    mockDispose = jest.fn();
    const { unmount } = renderHook(() => usePredictionsRuntime());

    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
    unmount();
    expect(mockDispose).toHaveBeenCalled();
    expect(mockResetWs).not.toHaveBeenCalled();
  });

  it('shares one client and poller across stacked screens and keeps WS alive on child unmount', async () => {
    mockDispose = jest.fn();
    const first = renderHook(() => usePredictionsRuntime());
    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));

    const second = renderHook(() => usePredictionsRuntime());
    expect(mockCreateVenueClient).toHaveBeenCalledTimes(1);
    expect(mockFetchMarkets).toHaveBeenCalledTimes(1);
    expect(second.result.current.venueClient).toBe(first.result.current.venueClient);

    second.unmount();
    expect(mockDispose).not.toHaveBeenCalled();

    first.unmount();
    expect(mockDispose).toHaveBeenCalledTimes(1);
  });

  it('recovers a live shared client under React StrictMode double mount', async () => {
    mockDispose = jest.fn();
    const wrapper = ({ children }: { children: React.ReactNode }) => React.createElement(StrictMode, null, children);
    const { result, unmount } = renderHook(() => usePredictionsRuntime(), { wrapper });

    await waitFor(() => expect(usePredictionsStore.getState().markets).toHaveLength(1));
    await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('20'));

    expect(createdClients.length).toBeGreaterThanOrEqual(2);
    expect(result.current.venueClient).toBe(createdClients[createdClients.length - 1]);
    unmount();
    expect(mockDispose).toHaveBeenCalledTimes(2);
  });

  it('re-acquires a live client and resumes hydration when resetOnLock fires while mounted', async () => {
    mockDispose = jest.fn();
    const { result, unmount } = renderHook(() => usePredictionsRuntime());

    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('20'));
    const firstClient = result.current.venueClient;

    act(() => {
      usePredictionsStore.getState().resetOnLock();
    });

    await waitFor(() => expect(mockCreateVenueClient).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(usePredictionsStore.getState().markets).toHaveLength(1));
    await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('20'));
    expect(result.current.venueClient).not.toBe(firstClient);

    unmount();
    expect(mockDispose).toHaveBeenCalledTimes(2);
  });

  it('shares marketsLoading/marketsError across stacked hooks and keeps parent polling on child unmount', async () => {
    let rejectFirst!: (err: Error) => void;
    mockFetchMarkets.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectFirst = reject;
        })
    );

    const parent = renderHook(() => usePredictionsRuntime());
    const child = renderHook(() => usePredictionsRuntime());

    await waitFor(() => expect(parent.result.current.marketsLoading).toBe(true));
    expect(child.result.current.marketsLoading).toBe(true);
    expect(mockFetchMarkets).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectFirst(new Error('venue down'));
      await Promise.resolve();
    });

    await waitFor(() => expect(parent.result.current.marketsError).toBe(true));
    expect(child.result.current.marketsError).toBe(true);
    expect(child.result.current.marketsLoading).toBe(false);

    await act(async () => {
      await parent.result.current.refreshMarkets();
    });
    expect(parent.result.current.marketsError).toBe(false);
    expect(child.result.current.marketsError).toBe(false);
    expect(child.result.current.marketsLoading).toBe(false);

    child.unmount();
    parent.unmount();
  });

  it('preserves parent 15s polling when child unmounts and pauses/resumes cleanly across PageActiveContext transitions', async () => {
    jest.useFakeTimers();
    try {
      let active = true;
      const Wrapper = ({ isActive, children }: { isActive: boolean; children: React.ReactNode }) =>
        React.createElement(PageActiveContext.Provider, { value: isActive }, children);

      const parent = renderHook(() => usePredictionsRuntime(), {
        wrapper: ({ children }) => React.createElement(Wrapper, { isActive: active, children })
      });
      await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mockFetchSpot).toHaveBeenCalledTimes(1));

      const child = renderHook(() => usePredictionsRuntime(), {
        wrapper: ({ children }) => React.createElement(Wrapper, { isActive: true, children })
      });
      child.unmount();

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockFetchMarkets).toHaveBeenCalledTimes(2);
      expect(mockFetchSpot).toHaveBeenCalledTimes(2);

      active = false;
      parent.rerender();
      await waitFor(() => expect(mockResetWs).toHaveBeenCalledTimes(1));

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockFetchMarkets).toHaveBeenCalledTimes(2);
      expect(mockFetchSpot).toHaveBeenCalledTimes(2);

      active = true;
      parent.rerender();
      await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(mockFetchSpot).toHaveBeenCalledTimes(3));

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockFetchMarkets).toHaveBeenCalledTimes(4);

      parent.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('populates markets and clears marketsLoading when accountPublicKey switches mid-flight during fetchMarkets', async () => {
    let resolveMarkets!: (res: unknown) => void;
    const defaultMarketPayload = await mockFetchMarkets();
    mockFetchMarkets.mockClear();
    mockFetchMarkets.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMarkets = resolve;
        })
    );

    const view = renderHook(() => usePredictionsRuntime());
    await waitFor(() => expect(view.result.current.marketsLoading).toBe(true));

    mockAccountPublicKey = 'mid1other';
    view.rerender();

    await act(async () => {
      resolveMarkets(defaultMarketPayload);
      await Promise.resolve();
    });

    await waitFor(() => expect(usePredictionsStore.getState().markets).toHaveLength(1));
    expect(view.result.current.marketsLoading).toBe(false);
    expect(view.result.current.marketsError).toBe(false);
    view.unmount();
  });

  it('deduplicates concurrent snapshots, aborts stale account/unmount requests cleanly, resets burnersKey on abort, skips aborted reconcile/fills, and bypasses stale cache on force', async () => {
    let active = true;
    const Wrapper = ({ isActive, children }: { isActive: boolean; children: React.ReactNode }) =>
      React.createElement(PageActiveContext.Provider, { value: isActive }, children);

    // 1. Concurrent burnersKey + caller refreshSnapshot share ONE fetchClearinghouseState call; abort on pageActive false resets hydratedBurnersKey
    let resolveCh1!: (v: unknown) => void;
    let firstChSignal: AbortSignal | undefined;
    mockFetchCh.mockImplementationOnce((_addr: string, sig?: AbortSignal) => {
      firstChSignal = sig;
      return new Promise(resolve => {
        resolveCh1 = resolve;
      });
    });

    const hook = renderHook(() => usePredictionsRuntime(), {
      wrapper: ({ children }) => React.createElement(Wrapper, { isActive: active, children })
    });
    await waitFor(() => expect(mockFetchCh).toHaveBeenCalledTimes(1));
    expect(firstChSignal).toBeInstanceOf(AbortSignal);
    expect(firstChSignal?.aborted).toBe(false);

    // Triggering a concurrent refreshSnapshot for burner 0 reuses the single in-flight call
    const concurrentCall = hook.result.current.refreshSnapshot(0);
    expect(mockFetchCh).toHaveBeenCalledTimes(1);

    // Dropping pageActive to false aborts pending fetchClearinghouseState and resets hydratedBurnersKey so re-activating BEFORE settlement starts a fresh fetch
    active = false;
    hook.rerender();
    // Both concurrentCall (null signal waiter) and burnersKey aborted -> resolve concurrentCall cleanly first, OR wait:
    // Let concurrentCall be canceled via explicit AbortController waiter check below; here wait for concurrentCall or test standalone abort cleanly:
    await act(async () => {
      resolveCh1({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        withdrawable: '0',
        assetPositions: []
      });
      await concurrentCall;
    });
    hook.unmount();

    // 2. Switching accountPublicKey while predictionsListBurners is pending drops old burners and aborts prior account snapshot AbortSignal immediately
    jest.clearAllMocks();
    mockFetchCh.mockReset();
    let chAbortSignalA: AbortSignal | undefined;
    let resolveChA!: (v: unknown) => void;
    mockFetchCh.mockImplementation((_addr: string, sig?: AbortSignal) => {
      if (!chAbortSignalA) {
        chAbortSignalA = sig;
        return new Promise(resolve => {
          resolveChA = resolve;
        });
      }
      return Promise.resolve({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        withdrawable: '0',
        assetPositions: []
      });
    });

    let resolveBurnersB!: (rows: Array<{ index: number; address: string }>) => void;
    mockListBurners
      .mockResolvedValueOnce([{ index: 0, address: '0x1111111111111111111111111111111111111111' }])
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveBurnersB = resolve;
          })
      );

    active = true;
    const switchHook = renderHook(() => usePredictionsRuntime(), {
      wrapper: ({ children }) => React.createElement(Wrapper, { isActive: active, children })
    });
    await waitFor(() => expect(mockFetchCh).toHaveBeenCalledTimes(1));
    expect(chAbortSignalA?.aborted).toBe(false);

    // Switch accountPublicKey while both snapshot A and predictionsListBurners B are in flight
    mockFetchMarkets.mockClear();
    mockResetWs.mockClear();
    mockAccountPublicKey = 'mid1other';
    switchHook.rerender();
    expect(chAbortSignalA?.aborted).toBe(true);
    expect(usePredictionsStore.getState().burners).toEqual([]);
    expect(mockResetWs).toHaveBeenCalledTimes(1);
    expect(mockFetchMarkets).toHaveBeenCalledTimes(1);

    // 3. Switching pageActive false during burnersKey hydration aborts & resets hydratedBurnersKey, then re-activating BEFORE unsettled fetch resolves starts a fresh fetch; settling burnersB must NOT reset WS again or re-fetch markets (F25)
    mockFetchCh.mockReset();
    let resolvePausedFetch!: (v: unknown) => void;
    let pausedSignal: AbortSignal | undefined;
    mockFetchCh
      .mockImplementationOnce((_addr: string, sig?: AbortSignal) => {
        pausedSignal = sig;
        return new Promise(resolve => {
          resolvePausedFetch = resolve;
        });
      })
      .mockResolvedValueOnce({
        marginSummary: { accountValue: '5', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        withdrawable: '5',
        assetPositions: []
      });

    await act(async () => {
      resolveBurnersB([{ index: 0, address: '0x2222222222222222222222222222222222222222' }]);
      await Promise.resolve();
    });
    expect(mockResetWs).toHaveBeenCalledTimes(1);
    expect(mockFetchMarkets).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockFetchCh).toHaveBeenCalledTimes(1));
    expect(pausedSignal?.aborted).toBe(false);

    active = false;
    switchHook.rerender();
    expect(pausedSignal?.aborted).toBe(true);

    // Re-activate BEFORE resolvePausedFetch -> must immediately start fresh fetch #2 (bypassing aborted entry & reset hydratedBurnersKey)
    active = true;
    switchHook.rerender();
    await waitFor(() => expect(mockFetchCh).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolvePausedFetch({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        withdrawable: '0',
        assetPositions: []
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.perpWithdrawableUsd).toBe('5'));

    // 4. Aborting an activated burner's refresh while venueEntry stays mounted skips reconcilePendingOrders & fetchUserFillsByTime
    mockReconcilePendingOrders.mockClear();
    mockFetchUserFillsByTime.mockClear();
    act(() => {
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            ...usePredictionsStore.getState().burnerSnapshots[0]!,
            activated: true
          }
        }
      });
    });
    const abortCtrl = new AbortController();
    let resolveAbortedCh!: (v: unknown) => void;
    mockFetchCh.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveAbortedCh = resolve;
        })
    );
    const abortedCall = switchHook.result.current.refreshSnapshot(0, abortCtrl.signal);
    abortCtrl.abort();
    await act(async () => {
      resolveAbortedCh({
        marginSummary: { accountValue: '99', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        withdrawable: '99',
        assetPositions: []
      });
      await abortedCall;
    });
    expect(mockReconcilePendingOrders).not.toHaveBeenCalled();
    expect(mockFetchUserFillsByTime).not.toHaveBeenCalled();

    // 5. Post-mutation force refresh supersedes in-flight background fetch without stale overwrite
    let resolveBgSpot!: (v: unknown) => void;
    mockFetchSpot
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveBgSpot = resolve;
          })
      )
      .mockResolvedValueOnce({ balances: [{ coin: 'USDC', total: '88', hold: '0' }] });
    mockFetchCh.mockResolvedValue({
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      withdrawable: '0',
      assetPositions: []
    });

    const bgCtrl = new AbortController();
    const bgPromise = switchHook.result.current.refreshSnapshot(0, bgCtrl.signal);
    const forcePromise = switchHook.result.current.refreshSnapshot(0, undefined, { force: true });
    await act(async () => {
      await forcePromise;
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('88');

    await act(async () => {
      resolveBgSpot({ balances: [{ coin: 'USDC', total: '11', hold: '0' }] });
      await bgPromise;
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('88');

    let resolveSharedSpot!: (value: unknown) => void;
    mockFetchSpot.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSharedSpot = resolve;
        })
    );
    const leader = new AbortController();
    const leadingRefresh = switchHook.result.current.refreshSnapshot(0, leader.signal);
    const followingRefresh = switchHook.result.current.refreshSnapshot(0);
    leader.abort();
    await act(async () => {
      resolveSharedSpot({ balances: [{ coin: 'USDC', total: '77', hold: '0' }] });
      await Promise.all([leadingRefresh, followingRefresh]);
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('77');

    await act(async () => {
      resolveChA?.({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        withdrawable: '0',
        assetPositions: []
      });
      await Promise.resolve();
    });

    // 6. While predictionsListBurners rejects and hydrateBurners has not run yet, non-forced refreshSnapshot skips (F27)
    mockListBurners.mockRejectedValueOnce(new Error('list transiently down'));
    mockAccountPublicKey = 'mid1third';
    switchHook.rerender();
    await waitFor(() => expect(usePredictionsStore.getState().burnerLoadError).toBe('load-failed'));

    mockFetchCh.mockClear();
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: 'USDC', total: '33', hold: '0' }] });
    const recSignal = new AbortController().signal;
    await act(async () => {
      await switchHook.result.current.refreshSnapshot(0, recSignal);
    });
    expect(mockFetchCh).not.toHaveBeenCalled();

    // Once recovery calls hydrateBurners, BOTH non-forced refreshSnapshot and { force: true } hydrate snapshots cleanly (F27 + F31)
    act(() => {
      usePredictionsStore
        .getState()
        .hydrateBurners([
          { index: 0, address: '0x3333333333333333333333333333333333333333', alias: 'Main', createdAt: 1 }
        ]);
    });
    await waitFor(() => expect(mockFetchCh).toHaveBeenCalledTimes(1));
    await act(async () => {
      await switchHook.result.current.refreshSnapshot(0, recSignal, { force: true });
    });
    expect(mockFetchCh).toHaveBeenCalledTimes(2);
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('33');

    switchHook.unmount();
  });

  it('restores poller ticks, non-forced refreshSnapshot, and activeBurnerIndex hydration after transient predictionsListBurners failure once hydrateBurners runs (F31)', async () => {
    jest.useFakeTimers();
    try {
      const Wrapper = ({ isActive, children }: { isActive: boolean; children: React.ReactNode }) =>
        React.createElement(PageActiveContext.Provider, { value: isActive }, children);

      mockListBurners
        .mockResolvedValueOnce([{ index: 0, address: '0x1111111111111111111111111111111111111111' }])
        .mockRejectedValueOnce(new Error('transient list error'));

      const hook = renderHook(() => usePredictionsRuntime(), {
        wrapper: ({ children }) => React.createElement(Wrapper, { isActive: true, children })
      });
      await waitFor(() => expect(usePredictionsStore.getState().burners).toHaveLength(1));

      mockAccountPublicKey = 'mid1other';
      hook.rerender();
      await waitFor(() => expect(usePredictionsStore.getState().burnerLoadError).toBe('load-failed'));

      mockFetchCh.mockClear();
      mockFetchSpot.mockResolvedValue({ balances: [{ coin: 'USDC', total: '44', hold: '0' }] });

      // Recovery hydrates burners for mid1other without runtime listBurners succeeding
      act(() => {
        usePredictionsStore.getState().hydrateBurners([
          { index: 0, address: '0x2222222222222222222222222222222222222222', alias: 'Main', createdAt: 1 },
          { index: 1, address: '0x3333333333333333333333333333333333333333', alias: 'Alt', createdAt: 2 }
        ]);
      });

      await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('44'));
      await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[1]?.spotUsdcUsd).toBe('44'));

      // Non-forced refreshSnapshot and 15s poller tick both fetch once loaded is restored
      mockFetchCh.mockClear();
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      expect(mockFetchCh).toHaveBeenCalledTimes(1);

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockFetchCh).toHaveBeenCalledTimes(2);

      // Switching activeBurnerIndex when burnerSnapshots[1] is cleared triggers active-burner snapshot hydration
      mockFetchCh.mockClear();
      act(() => {
        const prev0 = usePredictionsStore.getState().burnerSnapshots[0];
        usePredictionsStore.setState({ burnerSnapshots: prev0 ? { 0: prev0 } : {} });
        usePredictionsStore.getState().setActiveBurner(1);
      });
      await waitFor(() => expect(mockFetchCh).toHaveBeenCalledTimes(1));
      hook.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ingests newly discovered settled holdings on first refresh with empty fills and even when fetchUserFillsByTime rejects', async () => {
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(() => {});
    const settled101 = {
      outcomeId: 101,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const,
      settledAt: 1700000000
    };
    mockFetchSpot.mockResolvedValue({
      balances: [
        { coin: 'USDC', token: 0, total: '20', hold: '0' },
        { coin: '+1010', token: 1010, total: '15', hold: '0' }
      ]
    });
    mockFetchSettledOutcomes.mockResolvedValue({ 101: settled101 });
    mockFetchUserFillsByTime.mockResolvedValueOnce([]);

    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      expect(ingestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: 'mid1acct',
          burnerAddress: '0x1111111111111111111111111111111111111111',
          fills: [],
          holdings: [expect.objectContaining({ outcomeId: 101, shares: '15' })],
          settledOutcomes: expect.objectContaining({ 101: expect.objectContaining({ outcomeId: 101 }) })
        })
      );
      hook.unmount();

      // Also when fetchUserFillsByTime rejects on a fresh discovery (account switch to clear alert session):
      ingestSpy.mockClear();
      mockFetchUserFillsByTime.mockClear();
      mockAccountPublicKey = 'mid1other';
      act(() => {
        usePredictionsStore.setState({ settledOutcomes: {}, burnerSnapshots: {} });
      });
      mockFetchSettledOutcomes.mockResolvedValue({ 101: settled101 });
      mockFetchUserFillsByTime.mockRejectedValueOnce(new Error('fills network blip'));

      const hook2 = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      expect(ingestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: 'mid1other',
          fills: [],
          settledOutcomes: expect.objectContaining({ 101: expect.objectContaining({ outcomeId: 101 }) })
        })
      );
      hook2.unmount();

      // Unmounting while fetchUserFillsByTime is pending and later rejects must not ingest stale settlement
      ingestSpy.mockClear();
      mockFetchUserFillsByTime.mockClear();
      mockAccountPublicKey = 'mid1third';
      act(() => {
        usePredictionsStore.setState({ settledOutcomes: {}, burnerSnapshots: {} });
      });
      let rejectFillsUnmount!: (err: Error) => void;
      mockFetchUserFillsByTime.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFillsUnmount = reject;
          })
      );
      const hook3 = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1));
      hook3.unmount();
      await act(async () => {
        rejectFillsUnmount(new Error('aborted on unmount'));
        await Promise.resolve();
      });
      expect(ingestSpy).not.toHaveBeenCalled();

      // Non-empty live fill still delivers fills to rewardsEngine alongside holdings/settlements
      ingestSpy.mockClear();
      mockFetchUserFillsByTime.mockClear();
      mockAccountPublicKey = 'mid1fourth';
      act(() => {
        usePredictionsStore.setState({ settledOutcomes: {}, burnerSnapshots: {} });
      });
      mockFetchSettledOutcomes.mockResolvedValue({});
      const liveFill = {
        coin: '#1010',
        px: '0.6',
        sz: '10',
        side: 'B' as const,
        time: Date.now() + 5_000,
        hash: '0xfill',
        tid: 1,
        oid: 1,
        fee: '0.01',
        feeToken: 'USDC',
        startPosition: '0',
        dir: 'Open Long',
        closedPnl: '0',
        crossed: true
      };
      mockFetchUserFillsByTime.mockResolvedValueOnce([liveFill]);
      const hook4 = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      expect(ingestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: 'mid1fourth',
          fills: [liveFill]
        })
      );
      hook4.unmount();
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('deduplicates unchanged settled holdings across repeated polls with empty fills within one alert session', async () => {
    jest.useFakeTimers();
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(() => {});
    mockAccountPublicKey = 'mid1dedupe';
    const settled101 = {
      outcomeId: 101,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const
    };
    mockFetchSpot.mockResolvedValue({
      balances: [
        { coin: 'USDC', token: 0, total: '20', hold: '0' },
        { coin: '+1010', token: 1010, total: '15', hold: '0' }
      ]
    });
    mockFetchSettledOutcomes.mockResolvedValue({ 101: settled101 });
    mockFetchUserFillsByTime.mockResolvedValue([]);

    try {
      const Wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(PageActiveContext.Provider, { value: true }, children);
      const hook = renderHook(() => usePredictionsRuntime(), { wrapper: Wrapper });

      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));

      // Second poll with identical settled holding and empty fills -> skipped
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(2));
      expect(ingestSpy).toHaveBeenCalledTimes(1);

      // Third poll with changed holding shares -> ingested
      mockFetchSpot.mockResolvedValue({
        balances: [
          { coin: 'USDC', token: 0, total: '20', hold: '0' },
          { coin: '+1010', token: 1010, total: '25', hold: '0' }
        ]
      });
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(2));

      // Fourth poll with unchanged shares AND a new live fill -> still ingested
      const liveFill = {
        coin: '#1010',
        px: '0.7',
        sz: '5',
        side: 'B' as const,
        time: Date.now() + 50_000,
        hash: '0xfill2',
        tid: 2,
        oid: 2,
        fee: '0.01',
        feeToken: 'USDC',
        startPosition: '0',
        dir: 'Open Long',
        closedPnl: '0',
        crossed: true
      };
      mockFetchUserFillsByTime.mockResolvedValueOnce([liveFill]);
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(3));

      mockFetchSettledOutcomes.mockResolvedValue({
        101: { ...settled101, settledAt: 1_700_000_001 }
      });
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(4));
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('drops an aborted forced snapshot when a newer refresh is active and does not abort that refresh', async () => {
    const { result } = renderHook(() => usePredictionsRuntime());
    await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('20'));

    const releases: Array<(value: unknown) => void> = [];
    const fetchSignals: AbortSignal[] = [];
    mockFetchCh.mockImplementation((_address: string, signal?: AbortSignal) => {
      if (signal) fetchSignals.push(signal);
      return new Promise(resolve => {
        releases.push(resolve);
      });
    });
    let spotCall = 0;
    mockFetchSpot.mockImplementation(() => {
      const total = spotCall === 0 ? '41' : '77';
      spotCall += 1;
      return Promise.resolve({
        balances: [
          { coin: 'USDC', total, hold: '0' },
          { coin: '+1010', total: '5', hold: '0' }
        ]
      });
    });
    let settledCall = 0;
    mockFetchSettledOutcomes.mockImplementation(() => {
      const call = settledCall;
      settledCall += 1;
      if (call === 0) {
        return Promise.resolve({
          101: {
            outcomeId: 101,
            settledPxBySide: ['1', '0'],
            settleFractionSide0: 1,
            winningSide: 0
          }
        });
      }
      return Promise.resolve({});
    });

    const clearinghouse = (withdrawable: string) => ({
      marginSummary: { accountValue: withdrawable, totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      withdrawable,
      assetPositions: []
    });

    const oldSignal = new AbortController();
    const oldRefresh = result.current.refreshSnapshot(0, oldSignal.signal, { force: true });
    await waitFor(() => expect(releases).toHaveLength(1));
    oldSignal.abort();

    const newerSignal = new AbortController();
    const newerRefresh = result.current.refreshSnapshot(0, newerSignal.signal, { force: true });
    await waitFor(() => expect(releases).toHaveLength(2));
    const newerFetchSignal = fetchSignals[1];
    expect(newerFetchSignal?.aborted).toBe(false);

    await act(async () => {
      releases[0]?.(clearinghouse('41'));
      await oldRefresh;
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).not.toBe('41');
    expect(usePredictionsStore.getState().settledOutcomes[101]).toBeUndefined();
    expect(newerFetchSignal?.aborted).toBe(false);

    await act(async () => {
      releases[1]?.(clearinghouse('77'));
      await newerRefresh;
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('77');
    expect(newerFetchSignal?.aborted).toBe(false);
  });
});
