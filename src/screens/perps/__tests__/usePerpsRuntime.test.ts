import React from 'react';

import { act, render, renderHook, waitFor } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import { resetFetchUserRoleRateLimiterForTests } from 'lib/perps/use-perps-exposure-bootstrap';
import { HYPERLIQUID_FILL_PAGE_LIMIT, rewardsEngine } from 'lib/rewards/engine';
import { invalidateRewardsLifecycle } from 'lib/rewards/store';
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
let capturedAlertNotify: ((payload: { idOffset: number; title: string; body: string; route: string }) => void) | null =
  null;
const mockShowPerpsAlertNotification = jest.fn();
const mockWsReset = jest.fn();
const mockBuildPerpsWsManager = jest.fn(() => ({
  subscribe: () => jest.fn(),
  reset: mockWsReset
}));
let mockAccountPublicKey: string | null = 'mid1acct';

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
  buildPerpsAlertMonitor: (deps: {
    notify: (payload: { idOffset: number; title: string; body: string; route: string }) => void;
  }) => {
    capturedAlertNotify = deps.notify;
    return {
      evaluateClearinghouse: mockEvaluateClearinghouse,
      evaluateFills: mockEvaluateFills,
      reset: mockMonitorReset
    };
  }
}));

jest.mock('lib/mobile/native-notifications', () => ({
  showPerpsAlertNotification: (...args: unknown[]) => mockShowPerpsAlertNotification(...args)
}));

jest.mock('lib/perps/ws-manager', () => ({
  buildPerpsWsManager: () => mockBuildPerpsWsManager()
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
      title: 'Position health warning',
      body: 'Open Miden Wallet to review margin health.',
      route: '/perps'
    });
    expect(mockShowPerpsAlertNotification).toHaveBeenCalledWith(
      101,
      'Position health warning',
      'Open Miden Wallet to review margin health.',
      '/perps'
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

  it('does not apply an aborted snapshot after the page returns and a newer refresh publishes', async () => {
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

    const newerRefresh = result.current.refreshSnapshot(0);
    await waitFor(() => expect(releases).toHaveLength(2));

    releases[1]!({ ...clearinghouse('111') });
    await newerRefresh;
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('111');

    releases[0]!({ ...clearinghouse('999') });
    await oldRefresh;
    expect(usePerpsStore.getState().burnerSnapshots[0]?.accountValueUsd).toBe('111');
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
        fill(index + 20, at + index)
      );
      accept = false;
      mockFetchUserFillsByTime.mockResolvedValueOnce(overflow);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      accept = true;
      mockFetchUserFillsByTime.mockResolvedValue([]);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect((ingestSpy.mock.calls.at(-1)?.[0].fills.length ?? 0) <= HYPERLIQUID_FILL_PAGE_LIMIT).toBe(true);
      expect(mockFetchUserFillsByTime).toHaveBeenCalledWith(address, expect.any(Number));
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
