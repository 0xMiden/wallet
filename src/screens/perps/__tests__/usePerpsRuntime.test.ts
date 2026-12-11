import React from 'react';

import { act, render, renderHook, waitFor } from '@testing-library/react';

import { ALERT_FILL_COALESCE_WINDOW_MS, ALERTS_STORE_STORAGE_KEY } from 'lib/alerts/constants';
import { registerPlatformNotificationSink } from 'lib/alerts/dispatcher';
import { flushAlertsPersistence, useAlertsStore } from 'lib/alerts/store';
import { inStorageTurn } from 'lib/miden/front/storage';
import { usePerpsStore } from 'lib/perps/store';
import { resetFetchUserRoleRateLimiterForTests } from 'lib/perps/use-perps-exposure-bootstrap';
import type { buildPerpsWsManager } from 'lib/perps/ws-manager';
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
const mockBuildPerpsWsManager = jest.fn((_options: WsOptions) => ({
  subscribe: () => jest.fn(),
  reset: mockWsReset
}));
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
        usePerpsStore.getState().applyMids({ BTC: '95000' });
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
      usePerpsStore.getState().applyMids({ ETH: '3600' });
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
});
