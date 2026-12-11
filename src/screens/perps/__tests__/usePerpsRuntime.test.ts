import React from 'react';

import { act, render, renderHook, waitFor } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { ALERT_FILL_COALESCE_WINDOW_MS, ALERTS_STORE_STORAGE_KEY } from 'lib/alerts/constants';
import { registerPlatformNotificationSink } from 'lib/alerts/dispatcher';
import { flushAlertsPersistence, useAlertsStore } from 'lib/alerts/store';
import { inStorageTurn } from 'lib/miden/front/storage';
import { usePerpsStore } from 'lib/perps/store';
import { resetFetchUserRoleRateLimiterForTests } from 'lib/perps/use-perps-exposure-bootstrap';
import type { buildPerpsWsManager, PerpsWsManager } from 'lib/perps/ws-manager';
import { HYPERLIQUID_FILL_PAGE_LIMIT, rewardsEngine } from 'lib/rewards/engine';
import { invalidateRewardsLifecycle } from 'lib/rewards/store';
import { storageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

import * as RuntimeModule from '../usePerpsRuntime';

const { PerpsRuntimeProvider, usePerpsRuntime } = RuntimeModule;

const mockPerpsListBurners = jest.fn();
const mockFetchMetaAndAssetCtxs = jest.fn();
const mockFetchClearinghouseState = jest.fn();
const mockFetchSpotClearinghouseState = jest.fn();
const mockFetchFrontendOpenOrders = jest.fn();
const mockFetchUserRole = jest.fn();
const mockFetchUserFillsByTime = jest.fn();
const mockReconcilePendingOrders = jest.fn();
const mockReconcilePerpsTransfers = jest.fn();
const mockBuildDefaultPerpsFundingAdapters = jest.fn();
const mockEvaluateClearinghouse = jest.fn();
const mockEvaluateFills = jest.fn();
const mockMonitorReset = jest.fn();
let capturedAlertNotify:
  | ((payload: {
      idOffset: number;
      kind?: string;
      title: string;
      body: string;
      route: string;
      burnerAddress?: string;
    }) => void)
  | null = null;
const mockShowPerpsAlertNotification = jest.fn();
const mockShowMobileAlertNotification = jest.fn();
const mockWsReset = jest.fn();
type WsOptions = Parameters<typeof buildPerpsWsManager>[0];
function createMockWsManager(subscribe: PerpsWsManager['subscribe'] = () => jest.fn()): PerpsWsManager {
  return {
    subscribe,
    pause: jest.fn(),
    resume: jest.fn(),
    reset: mockWsReset,
    isFeedStale: () => false,
    getLastMidUpdateAt: () => null,
    getStatus: () => 'disconnected'
  };
}
const mockBuildPerpsWsManager = jest.fn((_options: WsOptions) => createMockWsManager());
let mockAccountPublicKey: string | null = 'mid1acct';
let mockNetwork: 'mainnet' | 'testnet' = 'mainnet';

function setMockAccountPublicKey(key: string | null): void {
  mockAccountPublicKey = key;
  useWalletStore.setState({ currentAccount: key ? ({ publicKey: key } as never) : null });
}

jest.mock('lib/miden/front', () => ({
  useAccount: () => {
    if (!mockAccountPublicKey) {
      throw new Error('No account selected');
    }
    return { publicKey: mockAccountPublicKey };
  }
}));

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => mockNetwork
}));

let mockAvailabilityValue = {
  closeOnly: false,
  configResolved: true,
  tradeAvailable: true,
  snapshot: {
    network: 'mainnet',
    version: 1,
    perps: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: 'v1'
    }
  }
};

jest.mock('lib/perps/use-perps-availability', () => ({
  usePerpsAvailability: () => mockAvailabilityValue
}));

jest.mock('lib/remote-config/values', () => ({
  selectPerpsConfig: (snap: { perps?: unknown } | null | undefined) => snap?.perps ?? null
}));

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: () => ({
    perpsListBurners: mockPerpsListBurners
  })
}));

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: () => ({
    fetchMetaAndAssetCtxs: mockFetchMetaAndAssetCtxs,
    fetchClearinghouseState: mockFetchClearinghouseState,
    fetchSpotClearinghouseState: mockFetchSpotClearinghouseState,
    fetchFrontendOpenOrders: mockFetchFrontendOpenOrders,
    fetchUserRole: mockFetchUserRole,
    fetchUserFillsByTime: mockFetchUserFillsByTime
  })
}));

jest.mock('lib/perps/exchange-client', () => ({
  buildPerpsExchangeClient: () => ({
    reconcilePendingOrders: mockReconcilePendingOrders
  })
}));

jest.mock('lib/perps/funding/default-adapters', () => ({
  buildDefaultPerpsFundingAdapters: (...args: unknown[]) => mockBuildDefaultPerpsFundingAdapters(...args)
}));

jest.mock('lib/perps/funding/reconciler', () => ({
  reconcilePerpsTransfers: (...args: unknown[]) => mockReconcilePerpsTransfers(...args)
}));

jest.mock('lib/perps/alerts/monitor', () => ({
  buildPerpsAlertMonitor: (deps: { notify: NonNullable<typeof capturedAlertNotify> }) => {
    capturedAlertNotify = deps.notify;
    return {
      evaluateClearinghouse: mockEvaluateClearinghouse,
      evaluateFills: mockEvaluateFills,
      reset: mockMonitorReset
    };
  }
}));

jest.mock('lib/mobile/native-notifications', () => ({
  showMobileAlertNotification: (...args: unknown[]) => mockShowMobileAlertNotification(...args),
  showPerpsAlertNotification: (...args: unknown[]) => mockShowPerpsAlertNotification(...args)
}));

jest.mock('lib/perps/ws-manager', () => ({
  buildPerpsWsManager: (options: WsOptions) => mockBuildPerpsWsManager(options)
}));

describe('usePerpsRuntime', () => {
  beforeEach(() => {
    usePerpsStore.getState().resetOnLock();
    jest.clearAllMocks();
    resetFetchUserRoleRateLimiterForTests();
    usePerpsStore.setState({
      loaded: false,
      exposureHydrated: false,
      hydratedAccountPublicKey: null,
      hydratedApiUrl: null,
      burners: [],
      activeBurnerIndex: 0,
      burnerSnapshots: {},
      hasAnyExposure: false,
      totalExposureUsd: 0,
      markets: [],
      mids: {},
      closeOnly: false
    });

    mockPerpsListBurners.mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
      { index: 1, address: '0x2222222222222222222222222222222222222222', createdAt: 2 }
    ]);
    mockFetchMetaAndAssetCtxs.mockResolvedValue({ markets: [] });
    mockFetchClearinghouseState.mockImplementation((address: string) =>
      Promise.resolve({
        marginSummary: {
          accountValue: address.startsWith('0x1111') ? '250.00' : '0',
          totalNtlPos: '0',
          totalRawUsd: '0',
          totalMarginUsed: '0'
        },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: address.startsWith('0x1111') ? '250.00' : '0',
        assetPositions: []
      })
    );
    mockFetchSpotClearinghouseState.mockResolvedValue({ balances: [] });
    mockFetchFrontendOpenOrders.mockResolvedValue([]);
    mockFetchUserRole.mockImplementation((address: string) =>
      Promise.resolve(address.startsWith('0x1111') ? 'user' : 'missing')
    );
    mockFetchUserFillsByTime.mockResolvedValue([]);
    mockReconcilePendingOrders.mockResolvedValue({ matched: [], remaining: 0 });
    mockReconcilePerpsTransfers.mockResolvedValue({ checked: 0, updated: 0 });
    mockBuildDefaultPerpsFundingAdapters.mockReturnValue([]);
    mockShowPerpsAlertNotification.mockResolvedValue(undefined);
    mockShowMobileAlertNotification.mockResolvedValue(undefined);
    capturedAlertNotify = null;
    setMockAccountPublicKey('mid1acct');
    mockAvailabilityValue = {
      closeOnly: false,
      configResolved: true,
      tradeAvailable: true,
      snapshot: {
        network: 'mainnet',
        version: 1,
        perps: {
          apiUrl: 'https://api.hyperliquid.xyz',
          wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 0,
          maxLeverage: 40,
          termsVersion: 'v1'
        }
      }
    };
  });

  it('uses the shared mids connection for candles and revokes the previous feed', async () => {
    const subscriptions: Array<{
      channel: Parameters<PerpsWsManager['subscribe']>[0];
      receive: (payload: unknown) => void;
      unsubscribe: jest.Mock;
    }> = [];
    mockBuildPerpsWsManager.mockImplementation(() =>
      createMockWsManager((channel, receive) => {
        const unsubscribe = jest.fn();
        subscriptions.push({ channel, receive, unsubscribe });
        return unsubscribe;
      })
    );
    const wrapper = ({ children }: React.PropsWithChildren) =>
      React.createElement(PerpsRuntimeProvider, null, children);
    const { result, rerender, unmount } = renderHook(() => usePerpsRuntime(), { wrapper });
    try {
      await waitFor(() => expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(1));
      expect(result.current).toHaveProperty('subscribeCandles', expect.any(Function));
      const subscribe = Reflect.get(result.current, 'subscribeCandles');
      const onCandles = jest.fn();
      const stop = subscribe('BTC', '1h', onCandles);
      expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(1);
      expect(subscriptions.map(({ channel }) => channel)).toEqual([
        { type: 'allMids' },
        { type: 'candle', coin: 'BTC', interval: '1h' }
      ]);
      const frame = [{ s: 'BTC', i: '1h', t: 1 }];
      subscriptions[1]!.receive(frame);
      expect(onCandles).toHaveBeenCalledWith(frame);

      mockAvailabilityValue.snapshot.perps.wsBaseUrl = 'wss://replaced.example/ws';
      rerender();
      await waitFor(() => expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(2));
      expect(Reflect.get(result.current, 'subscribeCandles')).not.toBe(subscribe);
      subscriptions[1]!.receive(frame);
      expect(onCandles).toHaveBeenCalledTimes(1);
      stop();
      expect(subscriptions[1]!.unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      mockBuildPerpsWsManager.mockImplementation(() => createMockWsManager());
    }
  });

  it('publishes a fresh disconnected feed after the last runtime unmounts', async () => {
    const view = renderHook(() => usePerpsRuntime());
    await waitFor(() => expect(mockBuildPerpsWsManager).toHaveBeenCalled());
    const options = mockBuildPerpsWsManager.mock.calls[0]![0];
    act(() => {
      options.onStatusChange?.('connected');
      options.onStaleChange?.(true);
    });
    expect(usePerpsStore.getState()).toMatchObject({ wsStatus: 'connected', feedStale: true });

    view.unmount();

    expect(usePerpsStore.getState()).toMatchObject({ wsStatus: 'disconnected', feedStale: false });
  });

  it('keeps the replacement runtime feed when the older socket reports or unmounts', async () => {
    const older = renderHook(() => usePerpsRuntime());
    const newer = renderHook(() => usePerpsRuntime());
    await waitFor(() => expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(2));
    const olderOptions = mockBuildPerpsWsManager.mock.calls[0]![0];
    const newerOptions = mockBuildPerpsWsManager.mock.calls[1]![0];
    act(() => {
      newerOptions.onStatusChange?.('connected');
      newerOptions.onStaleChange?.(false);
      olderOptions.onStatusChange?.('disconnected');
      olderOptions.onStaleChange?.(true);
    });
    older.unmount();

    expect(usePerpsStore.getState()).toMatchObject({ wsStatus: 'connected', feedStale: false });
    newer.unmount();
  });

  it('hydrates snapshots for all listed burners after perpsListBurners resolves and refreshes on burner switch', async () => {
    renderHook(() => usePerpsRuntime());

    await waitFor(() => {
      const snaps = usePerpsStore.getState().burnerSnapshots;
      expect(snaps[0]?.activated).toBe(true);
      expect(snaps[0]?.accountValueUsd).toBe('250.00');
      expect(snaps[1]?.activated).toBe(false);
      expect(snaps[1]?.accountValueUsd).toBe('0');
    });

    const initialCalls = mockFetchClearinghouseState.mock.calls.length;

    act(() => {
      usePerpsStore.getState().setActiveBurner(1);
    });

    await waitFor(() => {
      expect(mockFetchClearinghouseState.mock.calls.length).toBeGreaterThan(initialCalls);
    });
    expect(mockFetchClearinghouseState).toHaveBeenLastCalledWith('0x2222222222222222222222222222222222222222');
  });

  it('wires reconcilePerpsTransfers, reconcilePendingOrders, and alert monitor evaluation in runtime', async () => {
    renderHook(() => usePerpsRuntime());

    await waitFor(() => {
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: 'mid1acct',
          network: 'mainnet',
          closeOnly: false
        })
      );
      expect(mockReconcilePendingOrders).toHaveBeenCalledWith('0x1111111111111111111111111111111111111111');
      expect(mockEvaluateClearinghouse).toHaveBeenCalled();
      expect(mockEvaluateFills).toHaveBeenCalled();
    });

    expect(capturedAlertNotify).not.toBeNull();
    capturedAlertNotify!({
      idOffset: 101,
      kind: 'liquidation-caution',
      title: 'Position health warning',
      body: 'Open Miden Wallet to review margin health.',
      route: '/perps'
    });
    await waitFor(() =>
      expect(mockShowMobileAlertNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Position health warning',
          body: 'Open Miden Wallet to review margin health.',
          route: '/perps'
        }),
        expect.any(Function)
      )
    );
  });

  it('re-evaluates clearinghouse on mids updates, polls periodically, preserves alert monitor across route unmounts, and resets on lock', async () => {
    jest.useFakeTimers();
    const fillTime = Date.now() + 50_000;
    mockFetchUserFillsByTime.mockResolvedValueOnce([
      {
        coin: 'BTC',
        px: '95000',
        sz: '0.01',
        side: 'B',
        time: fillTime,
        startPosition: '0',
        dir: 'Open Long',
        closedPnl: '0',
        hash: '0xfill',
        oid: 1,
        crossed: true,
        fee: '0.1',
        tid: 101
      }
    ]);
    try {
      const { unmount } = renderHook(() => usePerpsRuntime());

      await waitFor(() => {
        expect(mockEvaluateClearinghouse).toHaveBeenCalled();
        expect(mockReconcilePendingOrders).toHaveBeenCalledWith('0x1111111111111111111111111111111111111111');
      });

      const evalCallsBeforeMids = mockEvaluateClearinghouse.mock.calls.length;
      act(() => {
        usePerpsStore
          .getState()
          .applyMids(
            { BTC: '95000' },
            { apiUrl: 'https://api.hyperliquid.xyz', wsUrl: 'wss://api.hyperliquid.xyz/ws' }
          );
      });
      expect(mockEvaluateClearinghouse.mock.calls.length).toBeGreaterThan(evalCallsBeforeMids);

      const reconcileCallsBeforeTick = mockReconcilePerpsTransfers.mock.calls.length;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(mockReconcilePerpsTransfers.mock.calls.length).toBeGreaterThan(reconcileCallsBeforeTick);

      unmount();
      expect(mockMonitorReset).not.toHaveBeenCalled();

      const reconcileCallsAfterUnmount = mockReconcilePerpsTransfers.mock.calls.length;
      act(() => {
        jest.advanceTimersByTime(30_000);
      });
      expect(mockReconcilePerpsTransfers.mock.calls.length).toBe(reconcileCallsAfterUnmount);

      // Remounting another /perps/* route reuses the same alert monitor and preserves sinceByBurner without re-polling activated burners.
      const fillCallsBeforeRemount = mockFetchUserFillsByTime.mock.calls.length;
      const mount2 = renderHook(() => usePerpsRuntime());
      await waitFor(() => {
        expect(mockReconcilePerpsTransfers.mock.calls.length).toBeGreaterThan(reconcileCallsAfterUnmount);
      });
      expect(mockMonitorReset).not.toHaveBeenCalled();
      expect(mockFetchUserFillsByTime.mock.calls.length).toBe(fillCallsBeforeRemount);

      act(() => {
        jest.advanceTimersByTime(15_000);
      });
      expect(mockFetchUserFillsByTime).toHaveBeenLastCalledWith(
        '0x1111111111111111111111111111111111111111',
        fillTime + 1
      );
      mount2.unmount();

      act(() => {
        usePerpsStore.getState().resetOnLock();
      });
      expect(mockMonitorReset).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refreshes index-0 burner snapshot when single-burner address changes without index change and drops stale snapshot writes', async () => {
    const B_NEW = '0x3333333333333333333333333333333333333333' as const;
    mockPerpsListBurners.mockResolvedValueOnce([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }
    ]);

    renderHook(() => usePerpsRuntime());
    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe('0x1111111111111111111111111111111111111111');
    });

    // Updating a single-burner address at index 0 must re-trigger refreshSnapshot because burnersKey includes address.
    act(() => {
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: B_NEW, alias: 'Account B', createdAt: 3 }]);
    });

    await waitFor(() => {
      expect(mockFetchClearinghouseState).toHaveBeenCalledWith(B_NEW);
      expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe(B_NEW);
    });

    // In-flight refresh for old address must not overwrite after account/burner change.
    let resolveSlow!: (v: unknown) => void;
    mockFetchClearinghouseState.mockImplementationOnce(
      () =>
        new Promise(r => {
          resolveSlow = r;
        })
    );
    const B_THIRD = '0x4444444444444444444444444444444444444444' as const;
    act(() => {
      usePerpsStore
        .getState()
        .hydrateBurners([
          { index: 0, address: '0x5555555555555555555555555555555555555555', alias: 'Mid', createdAt: 4 }
        ]);
    });
    await waitFor(() => {
      expect(typeof resolveSlow).toBe('function');
    });
    act(() => {
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: B_THIRD, alias: 'Final', createdAt: 5 }]);
    });
    resolveSlow({
      marginSummary: { accountValue: '999', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: []
    });
    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe(B_THIRD);
    });
  });

  it('resets prevActiveBurnerRef on accountPublicKey switch and drops stale account snapshot writes', async () => {
    const B_ACC2 = '0x6666666666666666666666666666666666666666' as const;
    const { result, rerender } = renderHook(() => usePerpsRuntime());

    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe('0x1111111111111111111111111111111111111111');
    });

    act(() => {
      usePerpsStore.getState().setActiveBurner(1);
    });
    await waitFor(() => {
      expect(mockFetchClearinghouseState).toHaveBeenLastCalledWith('0x2222222222222222222222222222222222222222');
    });

    let resolveAcc1Slow!: (v: unknown) => void;
    mockFetchClearinghouseState.mockImplementationOnce(
      () =>
        new Promise(r => {
          resolveAcc1Slow = r;
        })
    );
    const pendingRefresh = result.current.refreshSnapshot(0);
    await waitFor(() => {
      expect(typeof resolveAcc1Slow).toBe('function');
    });

    // Switch accountPublicKey to Account 2 and reset store state as on account switch.
    mockPerpsListBurners.mockResolvedValueOnce([{ index: 0, address: B_ACC2, alias: 'Acc2', createdAt: 10 }]);
    act(() => {
      setMockAccountPublicKey('mid2acct');
      usePerpsStore.getState().resetOnLock();
    });
    mockFetchClearinghouseState.mockClear();
    rerender();

    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe(B_ACC2);
    });
    expect(mockFetchClearinghouseState).toHaveBeenCalledTimes(1);
    expect(mockFetchClearinghouseState).toHaveBeenCalledWith(B_ACC2);

    // Resolving Account 1's slow refreshSnapshot must not overwrite Account 2's snapshot.
    resolveAcc1Slow({
      marginSummary: { accountValue: '777', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: []
    });
    await pendingRefresh;
    expect(usePerpsStore.getState().burnerSnapshots[0]?.address).toBe(B_ACC2);
  });

  it('deduplicates overlapping runReconcile invocations until an in-flight pass finishes', async () => {
    setMockAccountPublicKey('mid1acct');
    jest.useFakeTimers();
    let rejectFirstReconcile!: (err: Error) => void;
    try {
      renderHook(() => usePerpsRuntime());

      await waitFor(() => {
        expect(usePerpsStore.getState().burners.length).toBeGreaterThan(0);
      });
      mockReconcilePerpsTransfers.mockClear();
      mockReconcilePerpsTransfers.mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            rejectFirstReconcile = rej;
          })
      );

      act(() => {
        jest.advanceTimersByTime(15_000);
      });
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(1);

      act(() => {
        jest.advanceTimersByTime(15_000);
      });
      // In-flight pass is still pending, so the second 15s tick must NOT launch an overlapping pass.
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(1);

      await act(async () => {
        rejectFirstReconcile(new Error('transient reconcile fail'));
        await Promise.resolve();
      });

      act(() => {
        jest.advanceTimersByTime(15_000);
      });
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('forwards lowercase burnerScope, polls O(N) on sequential activations, deduplicates in-flight fill polls, and advances sinceMs', async () => {
    setMockAccountPublicKey('mid1acct');
    const A1 = '0x111111111111111111111111111111111111AaAa' as const;
    const A2 = '0x222222222222222222222222222222222222BbBb' as const;
    const A3 = '0x333333333333333333333333333333333333CcCc' as const;

    mockPerpsListBurners.mockResolvedValueOnce([
      { index: 0, address: A1, alias: 'One', createdAt: 1 },
      { index: 1, address: A2, alias: 'Two', createdAt: 2 },
      { index: 2, address: A3, alias: 'Three', createdAt: 3 }
    ]);

    const releaseSnapshotByAddr: Record<string, () => void> = {};
    mockFetchClearinghouseState.mockImplementation(
      (address: string) =>
        new Promise(resolve => {
          releaseSnapshotByAddr[address.toLowerCase()] = () =>
            resolve({
              marginSummary: {
                accountValue: '100',
                totalNtlPos: '0',
                totalRawUsd: '0',
                totalMarginUsed: '0'
              },
              crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
              crossMaintenanceMarginUsed: '0',
              withdrawable: '100',
              assetPositions: []
            });
        })
    );
    mockFetchUserRole.mockResolvedValue('user');

    jest.useFakeTimers();
    const startMs = Date.now();
    const fillTime = startMs + 50_000;
    mockFetchUserFillsByTime.mockImplementation(async (address: string) =>
      address.toLowerCase() === A1.toLowerCase()
        ? [
            {
              coin: 'BTC',
              px: '95000',
              sz: '0.01',
              side: 'B',
              time: fillTime,
              startPosition: '0',
              dir: 'Open Long',
              closedPnl: '0',
              hash: '0xfill',
              oid: 1,
              crossed: true,
              fee: '0.1',
              tid: 101
            }
          ]
        : []
    );

    try {
      renderHook(() => usePerpsRuntime());

      await waitFor(() => {
        expect(releaseSnapshotByAddr[A1.toLowerCase()]).toBeDefined();
        expect(releaseSnapshotByAddr[A2.toLowerCase()]).toBeDefined();
        expect(releaseSnapshotByAddr[A3.toLowerCase()]).toBeDefined();
      });

      // Hydrate the 3 active burners sequentially: should only emit 3 O(N) fill polls, NOT 6 O(N^2) polls.
      for (const addr of [A1, A2, A3]) {
        await act(async () => {
          releaseSnapshotByAddr[addr.toLowerCase()]!();
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      await waitFor(() => {
        expect(usePerpsStore.getState().burnerSnapshots[2]?.activated).toBe(true);
      });
      expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(3);
      expect(mockEvaluateClearinghouse).toHaveBeenCalledWith(expect.anything(), expect.anything(), A1.toLowerCase());

      // Periodic 15s tick advances sinceMs past fillTime (50_000) and deduplicates while in-flight.
      mockFetchUserFillsByTime.mockClear();
      let resolveA1Poll!: () => void;
      mockFetchUserFillsByTime.mockImplementation((address: string) =>
        address.toLowerCase() === A1.toLowerCase()
          ? new Promise<[]>(res => {
              resolveA1Poll = () => res([]);
            })
          : Promise.resolve([])
      );

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockFetchUserFillsByTime).toHaveBeenCalledWith(A1, fillTime + 1);
      expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(3);

      // Next 15s tick while A1 poll is still pending skips A1 (2 polls instead of 3).
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(5);

      await act(async () => {
        resolveA1Poll();
        await Promise.resolve();
      });
      act(() => {
        jest.advanceTimersByTime(15_000);
      });
      expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(8);
    } finally {
      jest.useRealTimers();
    }
  });

  it('preserves prior snapshot instead of writing synthetic $0 on transient refreshSnapshot errors and bypasses fetchUserRole for funded burners', async () => {
    setMockAccountPublicKey('mid1acct');
    const { result } = renderHook(() => usePerpsRuntime());

    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');
    });
    expect(mockFetchUserRole).not.toHaveBeenCalledWith('0x1111111111111111111111111111111111111111');

    mockFetchClearinghouseState.mockRejectedValueOnce(new Error('503'));
    mockFetchSpotClearinghouseState.mockRejectedValueOnce(new Error('503'));
    mockFetchFrontendOpenOrders.mockRejectedValueOnce(new Error('503'));

    await act(async () => {
      await result.current.refreshSnapshot(0);
    });
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');
    expect(usePerpsStore.getState().burnerSnapshots[0]?.activated).toBe(true);

    // Partial rejection preserves rejected fields while updating fulfilled fields.
    mockFetchClearinghouseState.mockRejectedValueOnce(new Error('ch 503'));
    mockFetchSpotClearinghouseState.mockResolvedValueOnce({
      balances: [{ coin: 'USDC', token: 0, total: '50.00', hold: '0' }]
    });
    mockFetchFrontendOpenOrders.mockResolvedValueOnce([]);

    await act(async () => {
      await result.current.refreshSnapshot(0);
    });
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');
    expect(usePerpsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('50.00');
    expect(usePerpsStore.getState().burnerSnapshots[0]?.activated).toBe(true);
  });

  it('does not fan out reconcilePendingOrders on snapshot reference or activeBurnerIndex changes, uses latest snapshotRef on interval, and resets alert session on accountPublicKey switch', async () => {
    jest.useFakeTimers();
    try {
      const { rerender, unmount } = renderHook(() => usePerpsRuntime());

      await waitFor(() => {
        expect(mockReconcilePendingOrders).toHaveBeenCalledTimes(2);
      });
      mockReconcilePendingOrders.mockClear();
      mockReconcilePerpsTransfers.mockClear();

      // Shallow snapshot identity change and activeBurnerIndex switch must NOT restart reconcile effect.
      mockAvailabilityValue = {
        ...mockAvailabilityValue,
        snapshot: { ...mockAvailabilityValue.snapshot, version: 2 }
      };
      act(() => {
        usePerpsStore.getState().setActiveBurner(1);
      });
      rerender();

      await waitFor(() => {
        expect(mockFetchClearinghouseState).toHaveBeenCalledWith('0x2222222222222222222222222222222222222222');
      });
      expect(mockReconcilePendingOrders).not.toHaveBeenCalled();
      expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();

      // Next 15s tick reads the updated snapshot via snapshotRef.current rather than stale closure state.
      act(() => {
        jest.advanceTimersByTime(15_000);
      });
      expect(mockReconcilePerpsTransfers).toHaveBeenLastCalledWith(
        expect.objectContaining({
          snapshot: expect.objectContaining({ version: 2 })
        })
      );

      // Switching accountPublicKey disposes old AlertRuntimeSession via monitor.reset() and starts a clean session.
      expect(mockMonitorReset).not.toHaveBeenCalled();
      act(() => {
        setMockAccountPublicKey('mid2acct');
      });
      rerender();

      await waitFor(() => {
        expect(mockMonitorReset).toHaveBeenCalledTimes(1);
      });
      unmount();
      expect(mockMonitorReset).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['switches networks', 'stays on the same network'] as const)(
    'only sends a buffered fill for its live network when the wallet %s',
    async transition => {
      jest.useFakeTimers();
      const previousPreferences = useAlertsStore.getState().preferences;
      const sink = jest.fn(async () => {});
      registerPlatformNotificationSink(sink);
      useAlertsStore.getState().setPreferences({
        enabled: true,
        categories: { ...previousPreferences.categories, perps: true },
        quietHours: { ...previousPreferences.quietHours, enabled: false }
      });
      mockNetwork = 'testnet';
      const bufferedBody = `${transition}: buffered fill`;
      const view = renderHook(() => usePerpsRuntime());
      try {
        expect(capturedAlertNotify).toEqual(expect.any(Function));
        act(() => {
          const idOffset = transition === 'switches networks' ? 731 : 741;
          const fill = {
            kind: 'fill',
            idOffset,
            title: 'Test fill',
            body: 'First fill',
            route: '/perps/position/BTC'
          };
          capturedAlertNotify!(fill);
          capturedAlertNotify!({ ...fill, idOffset: idOffset + 1, body: bufferedBody });
        });
        await waitFor(() => expect(sink).toHaveBeenCalledTimes(1));
        sink.mockClear();

        if (transition === 'switches networks') {
          act(() => {
            mockNetwork = 'mainnet';
          });
        }

        await act(async () => {
          await jest.advanceTimersByTimeAsync(ALERT_FILL_COALESCE_WINDOW_MS);
        });

        const shouldDeliver = transition === 'stays on the same network';
        await waitFor(() => expect(sink).toHaveBeenCalledTimes(shouldDeliver ? 1 : 0));
        const inbox = useAlertsStore.getState().inboxByScope['mid1acct:testnet'] ?? [];
        const buffered = inbox.filter(item => item.detailedBody === bufferedBody);
        const expected = shouldDeliver ? [['testnet', 'perps_fill']] : [];
        expect(buffered.map(item => [item.network, item.kind])).toEqual(expected);
      } finally {
        view.unmount();
        usePerpsStore.getState().resetOnLock();
        registerPlatformNotificationSink(null);
        useAlertsStore.getState().setPreferences(previousPreferences);
        await flushAlertsPersistence();
        mockNetwork = 'mainnet';
        jest.useRealTimers();
      }
    }
  );

  it.each(['fill', 'liquidation-urgent'])(
    'drops a Perps %s queued behind storage when the wallet changes network',
    async kind => {
      const previousPreferences = useAlertsStore.getState().preferences;
      const sink = jest.fn(async () => {});
      registerPlatformNotificationSink(sink);
      useAlertsStore.getState().setPreferences({
        enabled: true,
        categories: { ...previousPreferences.categories, perps: true },
        quietHours: { ...previousPreferences.quietHours, enabled: false }
      });
      mockNetwork = 'testnet';
      const scope = 'mid1acct:testnet';
      const body = `Queued ${kind}`;
      const view = renderHook(() => usePerpsRuntime());
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>(resolve => {
        enter = resolve;
      });
      const barrier = new Promise<void>(resolve => {
        release = resolve;
      });
      const blocker = inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
        enter();
        await barrier;
      });
      try {
        await entered;
        expect(capturedAlertNotify).toEqual(expect.any(Function));
        act(() => {
          capturedAlertNotify!({
            kind,
            idOffset: 810,
            title: 'Queued alert',
            body,
            route: '/perps/position/TEST'
          });
          mockNetwork = 'mainnet';
        });
        release();
        await blocker;
        await inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => undefined);
        await inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => undefined);

        expect(useAlertsStore.getState().inboxByScope[scope]?.some(item => item.detailedBody === body) ?? false).toBe(
          false
        );
        expect(sink).not.toHaveBeenCalled();
      } finally {
        release();
        await blocker;
        view.unmount();
        usePerpsStore.getState().resetOnLock();
        registerPlatformNotificationSink(null);
        useAlertsStore.getState().setPreferences(previousPreferences);
        await flushAlertsPersistence();
        mockNetwork = 'mainnet';
      }
    }
  );

  it('ignores clearinghouse evaluations, fill polls, and late fill responses after alert session is disposed while mounted', async () => {
    let resolveInFlightFills!: (fills: unknown[]) => void;
    mockFetchUserFillsByTime.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveInFlightFills = resolve;
        })
    );

    const { unmount } = renderHook(() => usePerpsRuntime());

    await waitFor(() => {
      expect(typeof resolveInFlightFills).toBe('function');
    });

    const evalCountBeforeLock = mockEvaluateClearinghouse.mock.calls.length;
    const fillPollsBeforeLock = mockFetchUserFillsByTime.mock.calls.length;
    const evalFillsBeforeLock = mockEvaluateFills.mock.calls.length;

    act(() => {
      usePerpsStore.getState().resetOnLock();
    });
    expect(mockMonitorReset).toHaveBeenCalledTimes(1);

    // Emit late snapshot + mids + in-flight fill resolution while hook is still mounted after lock.
    await act(async () => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 1,
        address: '0x2222222222222222222222222222222222222222',
        userRole: 'user',
        activated: true,
        accountValueUsd: '100',
        withdrawableUsd: '100',
        spotUsdcUsd: '0',
        clearinghouse: {
          marginSummary: { accountValue: '100', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          crossMaintenanceMarginUsed: '0',
          withdrawable: '100',
          assetPositions: [],
          time: 1
        },
        openOrders: [],
        updatedAt: Date.now()
      });
      usePerpsStore
        .getState()
        .applyMids({ ETH: '3600' }, { apiUrl: 'https://api.hyperliquid.xyz', wsUrl: 'wss://api.hyperliquid.xyz/ws' });
      resolveInFlightFills([{ coin: 'BTC', px: '95000', sz: '0.01', side: 'B', time: Date.now(), tid: 77 }]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockEvaluateClearinghouse).toHaveBeenCalledTimes(evalCountBeforeLock);
    expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(fillPollsBeforeLock);
    expect(mockEvaluateFills).toHaveBeenCalledTimes(evalFillsBeforeLock);
    unmount();
  });

  it('records burnerLoadError on perpsListBurners failures and clears it when a valid account loads', async () => {
    mockPerpsListBurners.mockRejectedValueOnce(new Error('Account has no EVM key'));
    const { rerender, unmount } = renderHook(() => usePerpsRuntime());

    await waitFor(() => {
      expect(usePerpsStore.getState().burnerLoadError).toBe('no-evm-key');
    });

    mockPerpsListBurners.mockRejectedValueOnce(new Error('Vault locked'));
    act(() => {
      setMockAccountPublicKey('mid2acct');
    });
    rerender();

    await waitFor(() => {
      expect(usePerpsStore.getState().burnerLoadError).toBe('load-failed');
    });

    mockPerpsListBurners.mockResolvedValueOnce([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }
    ]);
    act(() => {
      setMockAccountPublicKey('mid3acct');
    });
    rerender();

    await waitFor(() => {
      expect(usePerpsStore.getState().loaded).toBe(true);
      expect(usePerpsStore.getState().burnerLoadError).toBeNull();
    });
    unmount();
  });

  it('skips transfer reconciliation while configResolved is false and forces closeOnly when tradeAvailable is false', async () => {
    mockAvailabilityValue = {
      ...mockAvailabilityValue,
      closeOnly: false,
      tradeAvailable: false,
      configResolved: false
    };
    const { rerender, unmount } = renderHook(() => usePerpsRuntime());

    await waitFor(() => {
      expect(mockPerpsListBurners).toHaveBeenCalled();
    });
    expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();

    mockAvailabilityValue = {
      ...mockAvailabilityValue,
      closeOnly: false,
      tradeAvailable: false,
      configResolved: true
    };
    rerender();

    await waitFor(() => {
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledWith(expect.objectContaining({ closeOnly: true }));
    });

    // Updating tradeAvailable true -> false while configResolved stays true restarts the effect with closeOnly: true.
    mockReconcilePerpsTransfers.mockClear();
    mockAvailabilityValue = {
      ...mockAvailabilityValue,
      closeOnly: false,
      tradeAvailable: true,
      configResolved: true
    };
    rerender();
    await waitFor(() => {
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledWith(expect.objectContaining({ closeOnly: false }));
    });

    mockReconcilePerpsTransfers.mockClear();
    mockAvailabilityValue = {
      ...mockAvailabilityValue,
      closeOnly: false,
      tradeAvailable: false,
      configResolved: true
    };
    rerender();
    await waitFor(() => {
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledWith(expect.objectContaining({ closeOnly: true }));
    });
    unmount();
  });

  it('reuses a single PerpsRuntimeProvider WS/REST session across child swaps, suppresses duplicate transfer reconcile, and stabilizes unchanged-endpoint snapshots', async () => {
    expect(PerpsRuntimeProvider).toBeDefined();

    const seenRuntimes: Array<ReturnType<typeof usePerpsRuntime>> = [];
    const Consumer: React.FC<{ routeId: string }> = () => {
      seenRuntimes.push(usePerpsRuntime());
      return null;
    };

    // Pre-populate burnerSnapshots (as usePerpsExposureBootstrap does at Home) and verify inactive provider stays completely idle.
    act(() => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: '0x1111111111111111111111111111111111111111',
        userRole: 'user',
        activated: true,
        accountValueUsd: '100',
        withdrawableUsd: '100',
        spotUsdcUsd: '0',
        clearinghouse: {
          marginSummary: { accountValue: '100', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          crossMaintenanceMarginUsed: '0',
          withdrawable: '100',
          assetPositions: [],
          time: 1
        },
        openOrders: [],
        updatedAt: Date.now()
      });
    });

    const { rerender, unmount } = render(
      React.createElement(
        PerpsRuntimeProvider,
        { active: false, skipTransferReconcile: true },
        React.createElement('div', null)
      )
    );
    await Promise.resolve();
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(mockBuildPerpsWsManager).not.toHaveBeenCalled();
    expect(mockFetchMetaAndAssetCtxs).not.toHaveBeenCalled();
    expect(mockBuildDefaultPerpsFundingAdapters).not.toHaveBeenCalled();
    expect(mockEvaluateClearinghouse).not.toHaveBeenCalled();

    rerender(
      React.createElement(
        PerpsRuntimeProvider,
        { active: true, skipTransferReconcile: true },
        React.createElement(Consumer, { key: 'root', routeId: 'root' })
      )
    );

    await waitFor(() => {
      expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(1);
      expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1);
      expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
      expect(mockFetchClearinghouseState).toHaveBeenCalledTimes(2);
      expect(mockReconcilePendingOrders).toHaveBeenCalledTimes(2);
    });
    expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();
    expect(mockBuildDefaultPerpsFundingAdapters).not.toHaveBeenCalled();

    // Swapping child route screen inside PerpsRuntimeProvider reuses WS and does not re-burst REST/Vault fetches.
    rerender(
      React.createElement(
        PerpsRuntimeProvider,
        { active: true, skipTransferReconcile: true },
        React.createElement(Consumer, { key: 'market', routeId: 'market' })
      )
    );
    await Promise.resolve();
    expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(1);
    expect(mockWsReset).not.toHaveBeenCalled();
    expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1);
    expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
    expect(mockFetchClearinghouseState).toHaveBeenCalledTimes(2);
    expect(mockReconcilePendingOrders).toHaveBeenCalledTimes(2);
    expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();

    // Refreshing snapshot object reference with identical apiUrl/wsBaseUrl must NOT tear down WS or re-fetch markets.
    mockAvailabilityValue = {
      ...mockAvailabilityValue,
      snapshot: { ...mockAvailabilityValue.snapshot, version: 99 }
    };
    rerender(
      React.createElement(
        PerpsRuntimeProvider,
        { active: true, skipTransferReconcile: true },
        React.createElement(Consumer, { key: 'trade', routeId: 'trade' })
      )
    );
    await Promise.resolve();
    expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(1);
    expect(mockWsReset).not.toHaveBeenCalled();
    expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1);
    expect(mockReconcilePendingOrders).toHaveBeenCalledTimes(2);
    expect(seenRuntimes.at(-1)?.infoClient).toBe(seenRuntimes[0]?.infoClient);
    expect(seenRuntimes.at(-1)?.exchangeClient).toBe(seenRuntimes[0]?.exchangeClient);

    // Toggling skipTransferReconcile from true to false resumes transfer reconciliation immediately.
    rerender(
      React.createElement(
        PerpsRuntimeProvider,
        { active: true, skipTransferReconcile: false },
        React.createElement(Consumer, { key: 'trade', routeId: 'trade' })
      )
    );
    await waitFor(() => {
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(1);
    });

    // Leaving /perps* (active=false) tears down WS cleanly.
    rerender(
      React.createElement(
        PerpsRuntimeProvider,
        { active: false, skipTransferReconcile: true },
        React.createElement('div', null)
      )
    );
    expect(mockWsReset).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('stays inert without throwing when currentAccount is null during onboarding, lock, or reset', async () => {
    setMockAccountPublicKey(null);
    const observed: Array<ReturnType<typeof usePerpsRuntime>> = [];
    const Probe: React.FC = () => {
      observed.push(usePerpsRuntime());
      return React.createElement('div', { 'data-testid': 'probe-ok' }, 'ok');
    };

    const { rerender, unmount } = render(
      React.createElement(
        PerpsRuntimeProvider,
        { active: false, skipTransferReconcile: true },
        React.createElement(Probe)
      )
    );

    expect(observed.at(-1)?.accountPublicKey).toBe('');
    expect(observed.at(-1)?.infoClient).toBeNull();
    expect(observed.at(-1)?.exchangeClient).toBeNull();
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(mockBuildPerpsWsManager).not.toHaveBeenCalled();

    const { result, unmount: unmountHook } = renderHook(() => usePerpsRuntime());
    expect(result.current.accountPublicKey).toBe('');
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    unmountHook();

    // Completing onboarding / selecting an account and activating the provider transitions cleanly.
    act(() => {
      setMockAccountPublicKey('mid1acct');
    });
    rerender(
      React.createElement(
        PerpsRuntimeProvider,
        { active: true, skipTransferReconcile: true },
        React.createElement(Probe)
      )
    );

    await waitFor(() => {
      expect(observed.at(-1)?.accountPublicKey).toBe('mid1acct');
      expect(mockPerpsListBurners).toHaveBeenCalledWith('mid1acct');
    });
    unmount();
  });

  it('delivers each margin burner independently and suppresses another tick for the same burner', async () => {
    const { inCurrentAlertsStorageTurn, useAlertsStore } = require('lib/alerts/store');
    const { registerPlatformNotificationSink } = require('lib/alerts/dispatcher');
    const sink = jest.fn();
    registerPlatformNotificationSink(sink);
    useAlertsStore.getState().reset();
    useAlertsStore.setState({ hydrated: true });
    const firstAddress = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const otherAddress = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const payload = {
      kind: 'liquidation-urgent',
      title: 'BTC margin warning',
      body: 'Open the position',
      route: '/perps/position/BTC'
    };
    try {
      render(
        React.createElement(
          PerpsRuntimeProvider,
          { active: true, skipTransferReconcile: true },
          React.createElement('div', null)
        )
      );
      await act(async () => {
        capturedAlertNotify!({ ...payload, idOffset: 311, burnerAddress: firstAddress });
        capturedAlertNotify!({ ...payload, idOffset: 312, burnerAddress: otherAddress });
      });
      await waitFor(() => expect(sink).toHaveBeenCalledTimes(2));
      const deliveries = sink.mock.calls.map(([notification]) => notification);
      expect(new Set(deliveries.map(notification => notification.notificationId)).size).toBe(2);
      const dedupKeys = Object.keys(useAlertsStore.getState().dedupLedger);
      expect(dedupKeys.filter(key => key.includes(firstAddress) || key.includes(otherAddress))).toHaveLength(2);
      for (const notification of deliveries) {
        const osPayload = JSON.stringify(notification).toLowerCase();
        expect(osPayload).not.toContain(firstAddress);
        expect(osPayload).not.toContain(otherAddress);
      }

      await act(async () => {
        capturedAlertNotify!({
          ...payload,
          idOffset: 313,
          burnerAddress: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
        });
        await inCurrentAlertsStorageTurn(async () => undefined);
      });
      expect(sink).toHaveBeenCalledTimes(2);
    } finally {
      registerPlatformNotificationSink(null);
      useAlertsStore.getState().reset();
    }
  });

  it('shows the native margin fallback only for an accepted event when no platform sink is registered', async () => {
    const { inCurrentAlertsStorageTurn, useAlertsStore } = require('lib/alerts/store');
    const { registerPlatformNotificationSink } = require('lib/alerts/dispatcher');
    registerPlatformNotificationSink(null);
    useAlertsStore.getState().reset();
    useAlertsStore.setState({ hydrated: true });
    const payload = {
      kind: 'liquidation-urgent',
      title: 'ETH margin warning',
      body: 'Open the position',
      route: '/perps/position/ETH',
      burnerAddress: '0xcccccccccccccccccccccccccccccccccccccccc'
    };
    try {
      renderHook(() => usePerpsRuntime());
      await act(async () => {
        capturedAlertNotify!({ ...payload, idOffset: 321 });
        capturedAlertNotify!({ ...payload, idOffset: 322 });
        await inCurrentAlertsStorageTurn(async () => undefined);
      });

      await waitFor(() =>
        expect(
          mockShowMobileAlertNotification.mock.calls.length + mockShowPerpsAlertNotification.mock.calls.length
        ).toBe(1)
      );
      expect(mockShowMobileAlertNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          route: '/perps/position/ETH?action=add-margin',
          alertId: expect.stringMatching(/^alrt_/)
        }),
        expect.any(Function)
      );
      expect(JSON.stringify(mockShowMobileAlertNotification.mock.calls).toLowerCase()).not.toContain(
        payload.burnerAddress
      );
    } finally {
      useAlertsStore.getState().reset();
    }
  });

  it('coalesces multi-fill perps alerts inside the 4s coalescing window into a single summary notification', async () => {
    jest.useFakeTimers();
    try {
      const { useAlertsStore } = require('lib/alerts/store');
      const { registerPlatformNotificationSink } = require('lib/alerts/dispatcher');
      const sink = jest.fn();
      registerPlatformNotificationSink(sink);
      useAlertsStore.setState({ hydrated: true });

      const { unmount } = render(
        React.createElement(
          PerpsRuntimeProvider,
          { active: true, skipTransferReconcile: true },
          React.createElement('div', null)
        )
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(capturedAlertNotify).not.toBeNull();

      act(() => {
        (capturedAlertNotify as any)({
          idOffset: 1,
          kind: 'fill',
          title: 'BTC filled',
          body: 'Bought 0.1 BTC',
          route: '/perps/market/BTC'
        });
        (capturedAlertNotify as any)({
          idOffset: 2,
          kind: 'fill',
          title: 'ETH filled',
          body: 'Bought 1.0 ETH',
          route: '/perps/market/ETH'
        });
        (capturedAlertNotify as any)({
          idOffset: 3,
          kind: 'fill',
          title: 'SOL filled',
          body: 'Bought 5.0 SOL',
          route: '/perps/market/SOL'
        });
      });

      // A leading fill, followed by one batched notification after the coalescing window.
      await waitFor(() => expect(sink).toHaveBeenCalledTimes(1));

      await act(async () => {
        await jest.advanceTimersByTimeAsync(ALERT_FILL_COALESCE_WINDOW_MS);
      });
      await waitFor(() => expect(sink).toHaveBeenCalledTimes(2));
      expect(sink.mock.calls[1]?.[0]?.body).toBe('Multiple orders filled.');
      const inboxItems = Object.values(useAlertsStore.getState().inboxByScope).flat() as Array<{
        detailedBody: string;
      }>;
      expect(inboxItems.some(item => item.detailedBody.includes('Bought 1.0 ETH'))).toBe(true);

      registerPlatformNotificationSink(null);
      mockShowPerpsAlertNotification.mockClear();
      act(() => {
        useAlertsStore.getState().setPreferences({ privacyMode: 'private' });
        (capturedAlertNotify as any)({
          idOffset: 4,
          kind: 'fill',
          title: 'BTC filled',
          body: 'Bought 0.5 BTC',
          route: '/perps/market/BTC'
        });
      });
      await waitFor(() =>
        expect(mockShowPerpsAlertNotification).toHaveBeenCalledWith(
          4,
          'Bread',
          'An order was filled.',
          '/perps/market/BTC'
        )
      );
      expect(mockShowPerpsAlertNotification).toHaveBeenCalledTimes(1);
      expect(sink).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      registerPlatformNotificationSink(null);
      jest.useRealTimers();
    }
  });

  it('suppresses burner listing and reconcile timers in publicOnly mode and falls back when provider is inactive', async () => {
    const observed: Array<ReturnType<typeof usePerpsRuntime>> = [];
    const Probe: React.FC = () => {
      observed.push(usePerpsRuntime({ publicOnly: true }));
      return React.createElement('div', { 'data-testid': 'probe-public-only' }, 'ok');
    };

    const { unmount } = render(
      React.createElement(
        PerpsRuntimeProvider,
        { active: false, skipTransferReconcile: true },
        React.createElement(Probe)
      )
    );

    await waitFor(() => {
      expect(observed.at(-1)?.infoClient).not.toBeNull();
    });
    expect(observed.at(-1)?.accountPublicKey).toBe('mid1acct');
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();
    unmount();
  });

  it('fetches public Perps markets in publicOnly mode even before currentAccount resolves', async () => {
    setMockAccountPublicKey(null);
    const { unmount } = renderHook(() => usePerpsRuntime({ publicOnly: true }));

    await waitFor(() => {
      expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalled();
    });
    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    unmount();
  });

  it.each([
    { mode: 'private', publicOnly: false },
    { mode: 'public', publicOnly: true }
  ])('restarts the mounted $mode market feed after storage clears', async ({ publicOnly }) => {
    const hydratePrefs = jest.spyOn(usePerpsStore.getState(), 'hydratePrefs').mockResolvedValue(true);
    try {
      renderHook(() => usePerpsRuntime({ publicOnly }));

      await waitFor(() => expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1));
      expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(1);
      expect(mockPerpsListBurners).toHaveBeenCalledTimes(publicOnly ? 0 : 1);
      expect(hydratePrefs).toHaveBeenCalledTimes(publicOnly ? 0 : 1);
      const initialAlertNotify = capturedAlertNotify;
      expect(initialAlertNotify === null).toBe(publicOnly);

      act(storageCleared);
      expect(mockWsReset).toHaveBeenCalled();

      await waitFor(() => expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(2));
      expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(2);
      expect(mockPerpsListBurners).toHaveBeenCalledTimes(publicOnly ? 0 : 2);
      expect(hydratePrefs).toHaveBeenCalledTimes(publicOnly ? 0 : 2);
      expect(mockMonitorReset).toHaveBeenCalledTimes(publicOnly ? 0 : 1);
      expect(capturedAlertNotify !== initialAlertNotify).toBe(!publicOnly);
    } finally {
      hydratePrefs.mockRestore();
    }
  });

  it.each(['market', 'snapshot'])('rejects a retained %s refresh after deactivation', async kind => {
    const { result, rerender } = renderHook(({ active }) => usePerpsRuntime({ active }), {
      initialProps: { active: true }
    });
    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');
    });

    const refresh = kind === 'market' ? result.current.refreshMarkets : result.current.refreshSnapshot;
    const fetch = kind === 'market' ? mockFetchMetaAndAssetCtxs : mockFetchClearinghouseState;
    const previousCalls = fetch.mock.calls.length;
    rerender({ active: false });
    expect(result.current.infoClient).toBeNull();

    await act(async () => {
      await refresh();
    });

    expect(fetch).toHaveBeenCalledTimes(previousCalls);
  });

  it('rejects a retained market refresh immediately when storage is cleared', async () => {
    const { result } = renderHook(() => usePerpsRuntime());
    await waitFor(() => expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1));
    const refresh = result.current.refreshMarkets;

    act(() => {
      storageCleared();
      void refresh();
      expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1);
    });
  });

  it.each(['market', 'snapshot'])('rejects a retained %s refresh after a committed account change', async kind => {
    const { result, rerender } = renderHook(() => usePerpsRuntime());
    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');
    });
    const refresh = kind === 'market' ? result.current.refreshMarkets : result.current.refreshSnapshot;

    act(() => {
      setMockAccountPublicKey('mid2acct');
    });
    rerender();
    await waitFor(() => {
      expect(mockPerpsListBurners).toHaveBeenCalledWith('mid2acct');
      expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');
      expect(usePerpsStore.getState().burnerSnapshots[1]?.accountValueUsd).toBe('0');
    });

    const fetch = kind === 'market' ? mockFetchMetaAndAssetCtxs : mockFetchClearinghouseState;
    const previousCalls = fetch.mock.calls.length;
    await act(async () => {
      await refresh();
    });
    expect(fetch).toHaveBeenCalledTimes(previousCalls);
  });

  it('accepts a committed refresh after an abandoned render suspends', async () => {
    const never = new Promise<void>(() => {});
    let abandon: (() => void) | undefined;
    let committedRefresh: (() => Promise<void>) | undefined;

    function Harness() {
      const [pending, setPending] = React.useState(false);
      abandon = () => {
        React.startTransition(() => {
          setPending(true);
        });
      };
      const runtime = usePerpsRuntime({ active: !pending });
      if (!pending) committedRefresh = runtime.refreshMarkets;
      if (pending) throw never;
      return React.createElement('span', null, 'committed');
    }

    const view = render(
      React.createElement(
        React.Suspense,
        { fallback: React.createElement('span', null, 'pending') },
        React.createElement(Harness)
      )
    );
    await waitFor(() => expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1));

    await act(async () => {
      abandon?.();
    });
    expect(view.getByText('committed')).toBeTruthy();

    const previousCalls = mockFetchMetaAndAssetCtxs.mock.calls.length;
    await act(async () => {
      await committedRefresh?.();
    });
    expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(previousCalls + 1);
    view.unmount();
  });

  it('revokes in-flight refresh results when the wallet account changes without a replacement render', async () => {
    const { result } = renderHook(() => usePerpsRuntime());
    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');
    });

    let resolveMarkets!: (value: { markets: Array<{ markPx: string }> }) => void;
    let resolveClearinghouse!: (value: unknown) => void;
    mockFetchMetaAndAssetCtxs.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMarkets = resolve;
        })
    );
    mockFetchClearinghouseState.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveClearinghouse = resolve;
        })
    );

    const refreshMarkets = result.current.refreshMarkets;
    const refreshSnapshot = result.current.refreshSnapshot;
    const marketsPromise = refreshMarkets();
    const snapshotPromise = refreshSnapshot(0);
    await waitFor(() => {
      expect(typeof resolveMarkets).toBe('function');
      expect(typeof resolveClearinghouse).toBe('function');
    });

    const account = useWalletStore.getState().currentAccount as { publicKey: string };
    account.publicKey = 'mid2acct';

    await act(async () => {
      resolveMarkets({ markets: [{ markPx: '111' }] });
      resolveClearinghouse({
        marginSummary: { accountValue: '999.00', totalNtlPos: '0', totalRawUsd: '999.00', totalMarginUsed: '0' },
        withdrawable: '999.00',
        assetPositions: []
      });
      await marketsPromise;
      await snapshotPromise;
    });

    expect(usePerpsStore.getState().markets).toEqual([]);
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');

    const marketCalls = mockFetchMetaAndAssetCtxs.mock.calls.length;
    const snapshotCalls = mockFetchClearinghouseState.mock.calls.length;
    await act(async () => {
      await refreshMarkets();
      await refreshSnapshot(0);
    });
    expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(marketCalls);
    expect(mockFetchClearinghouseState).toHaveBeenCalledTimes(snapshotCalls);
  });

  it.each([
    { mode: 'private', publicOnly: false },
    { mode: 'public', publicOnly: true }
  ])('revokes the old $mode WebSocket feed when only its URL changes', ({ publicOnly }) => {
    const publishes: Array<(payload: unknown) => void> = [];
    const recordedBuild = mockBuildPerpsWsManager.getMockImplementation();
    mockBuildPerpsWsManager.mockImplementation(() =>
      createMockWsManager((_channel, publish) => {
        publishes.push(publish);
        return jest.fn();
      })
    );
    const originalAvailability = mockAvailabilityValue;
    const capture = jest.fn();
    const { rerender } = renderHook(
      ({ emitOld }: { emitOld: boolean }) => {
        usePerpsRuntime({ publicOnly });
        React.useLayoutEffect(() => {
          if (!emitOld) return;
          const oldManager = mockBuildPerpsWsManager.mock.calls[0]![0];
          oldManager.onStatusChange?.('connected');
          oldManager.onStaleChange?.(true);
          publishes[0]?.({ mids: { BTC: '123' } });
          const { wsStatus, feedStale, mids } = usePerpsStore.getState();
          capture({ wsStatus, feedStale, mids });
        }, [emitOld]);
      },
      { initialProps: { emitOld: false } }
    );

    const { wsStatus, feedStale, mids } = usePerpsStore.getState();
    try {
      mockAvailabilityValue = {
        ...originalAvailability,
        snapshot: {
          ...originalAvailability.snapshot,
          perps: { ...originalAvailability.snapshot.perps, wsBaseUrl: 'wss://alternate.example/ws' }
        }
      };
      rerender({ emitOld: true });
      expect(capture).toHaveBeenCalledWith({ wsStatus, feedStale, mids });
      expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(2);
      expect(mockBuildPerpsWsManager).toHaveBeenLastCalledWith(
        expect.objectContaining({ wsUrl: 'wss://alternate.example/ws' })
      );

      act(() => {
        const activeManager = mockBuildPerpsWsManager.mock.calls.at(-1)![0];
        activeManager.onStatusChange?.('connected');
        publishes.at(-1)?.({ mids: { BTC: '123' } });
        activeManager.onStaleChange?.(true);
      });
      expect(usePerpsStore.getState().wsStatus).toBe('connected');
      expect(usePerpsStore.getState().mids).toEqual({ BTC: '123' });
      expect(usePerpsStore.getState().feedStale).toBe(true);

      act(() => {
        const oldManager = mockBuildPerpsWsManager.mock.calls[0]![0];
        oldManager.onStatusChange?.('disconnected');
        oldManager.onStaleChange?.(false);
        publishes[0]?.({ mids: { ETH: '1' } });
      });
      expect(usePerpsStore.getState().wsStatus).toBe('connected');
      expect(usePerpsStore.getState().mids).toEqual({ BTC: '123' });
      expect(usePerpsStore.getState().feedStale).toBe(true);
    } finally {
      mockAvailabilityValue = originalAvailability;
      if (recordedBuild) mockBuildPerpsWsManager.mockImplementation(recordedBuild);
    }
  });

  it('stops Perps WebSocket, burner polling, and reconcile/fill timers when PageActiveContext turns false', async () => {
    jest.useFakeTimers();
    try {
      usePerpsStore.setState({
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            accountValueUsd: '250.00',
            withdrawableUsd: '250.00',
            spotUsdcUsd: '0',
            clearinghouse: null,
            openOrders: [],
            updatedAt: 1
          }
        }
      });

      const observed: Array<ReturnType<typeof usePerpsRuntime>> = [];
      const Probe: React.FC = () => {
        observed.push(usePerpsRuntime());
        return React.createElement('div', { 'data-testid': 'probe-page-active' }, 'ok');
      };

      const { rerender, unmount } = render(
        React.createElement(PageActiveContext.Provider, { value: true }, React.createElement(Probe))
      );

      await waitFor(() => {
        expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(1);
        expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1);
      });

      mockWsReset.mockClear();
      mockFetchUserFillsByTime.mockClear();
      mockReconcilePendingOrders.mockClear();
      mockPerpsListBurners.mockClear();

      rerender(React.createElement(PageActiveContext.Provider, { value: false }, React.createElement(Probe)));

      expect(mockWsReset).toHaveBeenCalledTimes(1);
      expect(observed.at(-1)?.infoClient).toBeNull();
      expect(observed.at(-1)?.exchangeClient).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(30_000);
        await Promise.resolve();
      });

      expect(mockFetchUserFillsByTime).not.toHaveBeenCalled();
      expect(mockReconcilePendingOrders).not.toHaveBeenCalled();
      expect(mockPerpsListBurners).not.toHaveBeenCalled();

      rerender(React.createElement(PageActiveContext.Provider, { value: true }, React.createElement(Probe)));

      await waitFor(() => {
        expect(mockBuildPerpsWsManager).toHaveBeenCalledTimes(2);
        expect(mockPerpsListBurners).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('suppresses exchangeClient and 15s alert fill polling in publicOnly mode even with activated burners', async () => {
    jest.useFakeTimers();
    try {
      usePerpsStore.setState({
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            accountValueUsd: '250.00',
            withdrawableUsd: '250.00',
            spotUsdcUsd: '0',
            clearinghouse: null,
            openOrders: [],
            updatedAt: 1
          }
        }
      });

      const { result, unmount } = renderHook(() => usePerpsRuntime({ publicOnly: true }));

      await waitFor(() => {
        expect(result.current.infoClient).not.toBeNull();
      });
      expect(result.current.exchangeClient).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(30_000);
        await Promise.resolve();
      });

      expect(mockFetchUserFillsByTime).not.toHaveBeenCalled();
      expect(mockReconcilePendingOrders).not.toHaveBeenCalled();
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips burner listing and snapshot hydration on burner changes in publicOnly mode even with acceptedTermsVersion', async () => {
    act(() => {
      usePerpsStore.setState({
        acceptedTermsVersion: 'v1',
        hasAnyExposure: true,
        hasRestoredBurners: true,
        burners: [
          { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
          { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Alt', createdAt: 2 }
        ],
        activeBurnerIndex: 0,
        burnerSnapshots: {}
      });
    });

    const { result, unmount } = renderHook(() => usePerpsRuntime({ publicOnly: true }));
    await waitFor(() => {
      expect(result.current.infoClient).not.toBeNull();
      expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1);
    });

    act(() => {
      usePerpsStore.getState().setActiveBurner(1);
    });
    await act(async () => {
      await result.current.refreshSnapshot(0);
    });

    expect(mockPerpsListBurners).not.toHaveBeenCalled();
    expect(mockFetchClearinghouseState).not.toHaveBeenCalled();
    expect(mockReconcilePendingOrders).not.toHaveBeenCalled();
    expect(mockFetchUserFillsByTime).not.toHaveBeenCalled();
    unmount();
  });

  it('drops stale in-flight snapshot writes when runtime deactivates and reactivates before older response settles', async () => {
    const deferred: Array<(value: unknown) => void> = [];
    mockPerpsListBurners.mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }
    ]);
    mockFetchClearinghouseState.mockImplementation(
      () =>
        new Promise(resolve => {
          deferred.push(resolve);
        })
    );

    let active = true;
    const Wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(PageActiveContext.Provider, { value: active }, children);

    const { rerender, result, unmount } = renderHook(() => usePerpsRuntime(), { wrapper: Wrapper });
    await waitFor(() => expect(deferred.length).toBe(1));

    // Leave lens while first snapshot request is in flight, then return to kick off a fresh request
    active = false;
    rerender();
    active = true;
    rerender();
    await waitFor(() => expect(deferred.length).toBe(2));

    // Newer snapshot settles first with $250, then older stale snapshot settles later with $50
    await act(async () => {
      deferred[1]!({
        marginSummary: { accountValue: '250', totalNtlPos: '0', totalRawUsd: '250', totalMarginUsed: '0' },
        withdrawable: '250',
        assetPositions: []
      });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250');

    await act(async () => {
      deferred[0]!({
        marginSummary: { accountValue: '50', totalNtlPos: '0', totalRawUsd: '50', totalMarginUsed: '0' },
        withdrawable: '50',
        assetPositions: []
      });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250');

    // Also fence out-of-order concurrent refreshSnapshot calls within the same active runtime
    void result.current.refreshSnapshot(0);
    void result.current.refreshSnapshot(0);
    await waitFor(() => expect(deferred.length).toBe(4));

    await act(async () => {
      deferred[3]!({
        marginSummary: { accountValue: '400', totalNtlPos: '0', totalRawUsd: '400', totalMarginUsed: '0' },
        withdrawable: '400',
        assetPositions: []
      });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('400');

    await act(async () => {
      deferred[2]!({
        marginSummary: { accountValue: '100', totalNtlPos: '0', totalRawUsd: '100', totalMarginUsed: '0' },
        withdrawable: '100',
        assetPositions: []
      });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('400');
    unmount();
  });

  const makeMarket = (coin: string, markPx: string) => ({
    assetIndex: 0,
    coin,
    szDecimals: 4,
    maxLeverage: 50,
    onlyIsolated: false,
    markPx,
    oraclePx: markPx,
    midPx: markPx,
    prevDayPx: markPx,
    change24hPct: 0,
    dayNtlVlm: '100',
    openInterest: '10',
    fundingRate: '0',
    nextFundingTime: 0
  });

  it('ignores overlapping market failures and successes from older requests in the same runtime', async () => {
    const marketRequests: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    mockFetchMetaAndAssetCtxs.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          marketRequests.push({ resolve, reject });
        })
    );
    const { result } = renderHook(() => usePerpsRuntime());
    await waitFor(() => expect(marketRequests).toHaveLength(1));
    act(() => {
      void result.current.refreshMarkets();
    });
    await waitFor(() => expect(marketRequests).toHaveLength(2));

    await act(async () => {
      marketRequests[0]!.reject(new Error('older request timed out'));
    });
    expect(result.current.marketsError).toBe(false);
    expect(usePerpsStore.getState().markets).toEqual([]);

    await act(async () => {
      marketRequests[1]!.resolve({ markets: [makeMarket('BTC', '99000')] });
    });
    expect(usePerpsStore.getState().markets[0]?.markPx).toBe('99000');

    act(() => {
      void result.current.refreshMarkets();
      void result.current.refreshMarkets();
    });
    await waitFor(() => expect(marketRequests).toHaveLength(4));
    await act(async () => {
      marketRequests[3]!.resolve({ markets: [makeMarket('BTC', '101000')] });
    });
    await act(async () => {
      marketRequests[2]!.resolve({ markets: [makeMarket('BTC', '50000')] });
    });
    expect(usePerpsStore.getState().markets[0]?.markPx).toBe('101000');
    expect(result.current.marketsError).toBe(false);
  });

  it('drops stale in-flight refreshMarkets and initial fetchMetaAndAssetCtxs writes across retries, endpoint switch, and publicOnly unmount', async () => {
    const marketRequests: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    mockFetchMetaAndAssetCtxs.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          marketRequests.push({ resolve, reject });
        })
    );

    // 1. Overlapping retry wins over older initial failure/success and clears stale marketsError.
    const { result, rerender, unmount } = renderHook(() => usePerpsRuntime());
    await waitFor(() => expect(marketRequests.length).toBe(1));

    await act(async () => {
      void result.current.refreshMarkets();
    });
    await waitFor(() => expect(marketRequests.length).toBe(2));

    await act(async () => {
      marketRequests[1]!.resolve({ markets: [makeMarket('BTC', '99000')] });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().markets[0]?.markPx).toBe('99000');
    expect(result.current.marketsError).toBe(false);

    await act(async () => {
      marketRequests[0]!.reject(new Error('stale initial timeout'));
      await Promise.resolve();
    });
    expect(result.current.marketsError).toBe(false);
    expect(usePerpsStore.getState().markets[0]?.markPx).toBe('99000');

    // 2. Endpoint (infoClient) change invalidates an older in-flight refreshMarkets response.
    await act(async () => {
      void result.current.refreshMarkets();
    });
    await waitFor(() => expect(marketRequests.length).toBe(3));
    const prevAvailability = mockAvailabilityValue;
    try {
      mockAvailabilityValue = {
        ...mockAvailabilityValue,
        snapshot: {
          ...mockAvailabilityValue.snapshot,
          perps: {
            ...mockAvailabilityValue.snapshot.perps,
            apiUrl: 'https://api.testnet.hyperliquid.example'
          }
        }
      };
      rerender();
      await waitFor(() => expect(marketRequests.length).toBe(4));

      await act(async () => {
        marketRequests[3]!.resolve({ markets: [makeMarket('BTC', '101000')] });
        await Promise.resolve();
      });
      await act(async () => {
        marketRequests[2]!.resolve({ markets: [makeMarket('BTC', '50000')] });
        await Promise.resolve();
      });
      expect(usePerpsStore.getState().markets[0]?.markPx).toBe('101000');
    } finally {
      mockAvailabilityValue = prevAvailability;
    }
    unmount();

    // 3. publicOnly unmount with empty accountPublicKey drops stale refreshMarkets writes/errors cleanly.
    setMockAccountPublicKey(null);
    usePerpsStore.setState({ markets: [] });
    const publicHook = renderHook(() => usePerpsRuntime({ publicOnly: true }));
    await waitFor(() => expect(marketRequests.length).toBe(5));
    await act(async () => {
      void publicHook.result.current.refreshMarkets();
    });
    await waitFor(() => expect(marketRequests.length).toBe(6));
    publicHook.unmount();

    await act(async () => {
      marketRequests[5]!.resolve({ markets: [makeMarket('BTC', '77000')] });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().markets).toEqual([]);
  });

  it('gates hydratePrefs, setCloseOnly, and publicOnly infoClient/ws on accountPublicKey, pageActive, publicOnly, and canOpenPerps', async () => {
    const hydrateSpy = jest.spyOn(usePerpsStore.getState(), 'hydratePrefs').mockResolvedValue(true);
    const setCloseOnlySpy = jest.spyOn(usePerpsStore.getState(), 'setCloseOnly');
    const prevAvailability = mockAvailabilityValue;
    try {
      // 1. publicOnly with canOpenPerps: false suppresses hydratePrefs, setCloseOnly, infoClient, and ws.
      mockAvailabilityValue = {
        ...mockAvailabilityValue,
        tradeAvailable: false,
        closeOnly: false,
        canOpenPerps: false
      } as typeof mockAvailabilityValue;
      const blockedPublic = renderHook(() => usePerpsRuntime({ publicOnly: true }));
      expect(blockedPublic.result.current.infoClient).toBeNull();
      expect(hydrateSpy).not.toHaveBeenCalled();
      expect(setCloseOnlySpy).not.toHaveBeenCalled();
      expect(mockBuildPerpsWsManager).not.toHaveBeenCalled();
      blockedPublic.unmount();

      // 2. publicOnly with canOpenPerps: true still skips hydratePrefs and setCloseOnly.
      mockAvailabilityValue = {
        ...mockAvailabilityValue,
        tradeAvailable: true,
        closeOnly: false,
        canOpenPerps: true
      } as typeof mockAvailabilityValue;
      const openPublic = renderHook(() => usePerpsRuntime({ publicOnly: true }));
      expect(openPublic.result.current.infoClient).not.toBeNull();
      expect(hydrateSpy).not.toHaveBeenCalled();
      expect(setCloseOnlySpy).not.toHaveBeenCalled();
      openPublic.unmount();

      // 3. Private runtime hydrates on initial account, suppresses when pageActive is false, and re-hydrates on account switch while active stays true.
      setMockAccountPublicKey('mid1acct-one');
      let pageActive = false;
      const Wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(PageActiveContext.Provider, { value: pageActive }, children);
      const { rerender, unmount } = renderHook(() => usePerpsRuntime({ active: true }), { wrapper: Wrapper });
      expect(hydrateSpy).not.toHaveBeenCalled();
      expect(setCloseOnlySpy).not.toHaveBeenCalled();

      pageActive = true;
      rerender();
      expect(hydrateSpy).toHaveBeenCalledTimes(1);
      expect(setCloseOnlySpy).toHaveBeenCalledWith(false);

      setMockAccountPublicKey('mid1acct-two');
      rerender();
      expect(hydrateSpy).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      mockAvailabilityValue = prevAvailability;
      hydrateSpy.mockRestore();
      setCloseOnlySpy.mockRestore();
    }
  });

  it('skips aborted snapshot requests and drops an in-flight result after abort', async () => {
    const { result } = renderHook(() => usePerpsRuntime());
    await waitFor(() => {
      expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');
    });

    const releases: Array<(value: unknown) => void> = [];
    mockFetchClearinghouseState.mockImplementation(
      () =>
        new Promise(resolve => {
          releases.push(resolve);
        })
    );
    const clearinghouse = (accountValue: string) => ({
      marginSummary: { accountValue, totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: accountValue,
      assetPositions: []
    });

    const oldSignal = new AbortController();
    const oldRefresh = result.current.refreshSnapshot(0, oldSignal.signal);
    await waitFor(() => expect(releases).toHaveLength(1));
    oldSignal.abort();
    releases[0]!(clearinghouse('999'));
    await oldRefresh;
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('250.00');

    const skippedRefresh = result.current.refreshSnapshot(0, oldSignal.signal);
    expect(releases).toHaveLength(1);
    await skippedRefresh;
  });

  it('replays stopped perps fills once per venue and does not advance rewards on an empty poll', async () => {
    jest.useFakeTimers();
    const address = '0x1111111111111111111111111111111111111111';
    const at = Date.now() + 20_000;
    const fill = (tid: number, time = at) => ({
      coin: 'BTC',
      px: '1',
      sz: '1',
      side: 'B' as const,
      time,
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      hash: `0x${tid}`,
      oid: tid,
      crossed: true,
      fee: '0',
      tid
    });
    let accept = false;
    const accepted: string[] = [];
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPerpsSnapshot').mockImplementation(input => {
      const pairs = input.fills.map(item => ({ tid: item.tid, oid: item.oid }));
      if (!accept) {
        return { accepted: false, acceptedFillPairs: [], unacceptedFillPairs: pairs, settlementCandidates: [] };
      }
      accepted.push(...pairs.map(pair => `${pair.tid}:${pair.oid}`));
      return { accepted: true, acceptedFillPairs: pairs, unacceptedFillPairs: [], settlementCandidates: [] };
    });
    let round = 0;
    mockFetchUserFillsByTime.mockImplementation(async () => {
      round += 1;
      if (round === 1) return [fill(1)];
      if (round === 2) return [fill(2)];
      return [];
    });
    try {
      renderHook(() => usePerpsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(2));
      accept = true;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      await waitFor(() => expect(accepted).toEqual(['1:1', '2:2']));
      const callsAfterAccept = ingestSpy.mock.calls.length;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(ingestSpy).toHaveBeenCalledTimes(callsAfterAccept);
      const rewardsStarts = mockFetchUserFillsByTime.mock.calls.map(call => call[1]);
      expect(rewardsStarts.at(-1)).toBe(at);

      invalidateRewardsLifecycle();
      accepted.length = 0;
      mockFetchUserFillsByTime.mockImplementation(async (_address, start) => (start === 0 ? [fill(1), fill(2)] : []));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(mockFetchUserFillsByTime).toHaveBeenLastCalledWith(address, 0);
      expect(accepted).toEqual(['1:1', '2:2']);

      const overflow = Array.from({ length: HYPERLIQUID_FILL_PAGE_LIMIT + 1 }, (_, index) =>
        fill(index + 20, at + index + 1)
      );
      const retained = overflow.slice(0, HYPERLIQUID_FILL_PAGE_LIMIT);
      const callsBeforeOverflow = ingestSpy.mock.calls.length;
      accept = false;
      accepted.length = 0;
      mockFetchUserFillsByTime.mockImplementation(async (_address, start) => (start === at ? overflow : []));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(mockFetchUserFillsByTime).toHaveBeenLastCalledWith(address, at);
      expect(ingestSpy).toHaveBeenCalledTimes(callsBeforeOverflow + 1);
      expect(ingestSpy).toHaveBeenLastCalledWith(expect.objectContaining({ fills: retained }));
      expect(accepted).toEqual([]);

      accept = true;
      mockFetchUserFillsByTime.mockResolvedValue([]);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(mockFetchUserFillsByTime).toHaveBeenLastCalledWith(address, retained[0]!.time);
      expect(ingestSpy).toHaveBeenCalledTimes(callsBeforeOverflow + 2);
      expect(ingestSpy).toHaveBeenLastCalledWith(expect.objectContaining({ fills: retained }));
      expect(accepted).toEqual(retained.map(({ tid, oid }) => `${tid}:${oid}`));

      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(mockFetchUserFillsByTime).toHaveBeenLastCalledWith(address, retained.at(-1)!.time);
      expect(ingestSpy).toHaveBeenCalledTimes(callsBeforeOverflow + 2);
    } finally {
      ingestSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('does not ingest the previous venue fills or reuse its rewards cursor after an endpoint switch', async () => {
    jest.useFakeTimers();
    const at = Date.now() + 30_000;
    const oldFill = {
      coin: 'BTC',
      px: '1',
      sz: '1',
      side: 'B' as const,
      time: at,
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      hash: '0xold',
      oid: 1,
      crossed: true,
      fee: '0',
      tid: 1
    };
    const older = { ...oldFill, time: 25, hash: '0xolder', tid: 8, oid: 8 };
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPerpsSnapshot').mockImplementation(input => ({
      accepted: true,
      acceptedFillPairs: input.fills.map(item => ({ tid: item.tid, oid: item.oid })),
      unacceptedFillPairs: [],
      settlementCandidates: []
    }));
    const releases: Array<{ start: number; resolve: (fills: unknown) => void }> = [];
    mockFetchUserFillsByTime.mockResolvedValueOnce([oldFill]);
    try {
      const hook = renderHook(() => usePerpsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      mockFetchUserFillsByTime.mockImplementation(
        (_address: string, start: number) =>
          new Promise(resolve => {
            releases.push({ start, resolve });
          })
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      await waitFor(() => expect(releases.length).toBeGreaterThan(0));
      const callsBeforeSwitch = mockFetchUserFillsByTime.mock.calls.length;
      const releasesBeforeSwitch = releases.length;
      mockAvailabilityValue = {
        ...mockAvailabilityValue,
        snapshot: {
          ...mockAvailabilityValue.snapshot,
          perps: { ...mockAvailabilityValue.snapshot.perps, apiUrl: 'https://api.other' }
        }
      };
      hook.rerender();
      await waitFor(() => expect(releases.length).toBeGreaterThan(releasesBeforeSwitch));
      expect(mockFetchUserFillsByTime.mock.calls.slice(callsBeforeSwitch).some(call => call[1] === at)).toBe(false);
      await act(async () => {
        releases[releasesBeforeSwitch]?.resolve([]);
        await Promise.resolve();
      });
      await waitFor(() => expect(releases.some(entry => entry.start === 0)).toBe(true));
      const ingestsBeforeOld = ingestSpy.mock.calls.length;
      await act(async () => {
        releases[0]?.resolve([oldFill]);
        await Promise.resolve();
      });
      expect(ingestSpy).toHaveBeenCalledTimes(ingestsBeforeOld);
      const backfill = releases.find(entry => entry.start === 0);
      await act(async () => {
        backfill?.resolve([older]);
        await Promise.resolve();
      });
      await waitFor(() =>
        expect(ingestSpy.mock.calls.some(call => call[0].fills.some(fill => fill.tid === 8))).toBe(true)
      );
      expect(ingestSpy.mock.calls.filter(call => call[0].fills.some(fill => fill.hash === '0xold'))).toHaveLength(1);
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('credits one shared timestamp per tid and oid and still advances the alert cursor', async () => {
    jest.useFakeTimers();
    const address = '0x1111111111111111111111111111111111111111';
    const at = Date.now() + 40_000;
    const fill = (tid: number) => ({
      coin: 'BTC',
      px: '1',
      sz: '1',
      side: 'B' as const,
      time: at,
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      hash: `0x${tid}`,
      oid: tid + 3,
      crossed: true,
      fee: '0',
      tid
    });
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPerpsSnapshot').mockImplementation(input => ({
      accepted: !input.fills.some(item => item.tid === 3),
      acceptedFillPairs: input.fills.filter(item => item.tid !== 3).map(item => ({ tid: item.tid, oid: item.oid })),
      unacceptedFillPairs: input.fills.filter(item => item.tid === 3).map(item => ({ tid: item.tid, oid: item.oid })),
      settlementCandidates: []
    }));
    mockFetchUserFillsByTime.mockImplementation(async (_address: string, start: number) => {
      if (start > at) return [];
      if (start === at) return [fill(1), fill(2)];
      return [fill(1)];
    });
    try {
      renderHook(() => usePerpsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      expect(ingestSpy.mock.calls[0]?.[0].fills.map(item => item.tid)).toEqual([1]);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      await waitFor(() =>
        expect(ingestSpy.mock.calls.some(call => call[0].fills.some(item => item.tid === 2))).toBe(true)
      );
      expect(mockFetchUserFillsByTime).toHaveBeenCalledWith(address, at + 1);
      expect(mockFetchUserFillsByTime).toHaveBeenCalledWith(address, at);
      const creditedTwice = ingestSpy.mock.calls.filter(call => call[0].fills.some(item => item.tid === 2));
      expect(creditedTwice).toHaveLength(1);

      mockFetchUserFillsByTime.mockImplementation(async (_address: string, start: number) =>
        start === at ? [fill(3)] : []
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      await waitFor(() => expect(ingestSpy.mock.calls.at(-1)?.[0].fills.some(item => item.tid === 3)).toBe(true));
      const starts = mockFetchUserFillsByTime.mock.calls.map(call => call[1]);
      expect(starts.at(-1)).toBe(at);
    } finally {
      ingestSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
