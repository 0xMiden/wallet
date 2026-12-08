import { act, renderHook, waitFor } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';

import { usePerpsRuntime } from '../usePerpsRuntime';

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

jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: 'mid1acct' })
}));

jest.mock('lib/perps/use-perps-availability', () => ({
  usePerpsAvailability: () => ({
    closeOnly: false,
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
  })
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
  buildPerpsWsManager: () => ({
    subscribe: () => jest.fn(),
    reset: mockWsReset
  })
}));

describe('usePerpsRuntime', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    usePerpsStore.setState({
      loaded: false,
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

  it('re-evaluates clearinghouse on mids updates, polls periodically, and resets alert monitor on unmount', async () => {
    jest.useFakeTimers();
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
      act(() => {
        jest.advanceTimersByTime(15_000);
      });
      expect(mockReconcilePerpsTransfers.mock.calls.length).toBeGreaterThan(reconcileCallsBeforeTick);

      unmount();
      expect(mockMonitorReset).toHaveBeenCalledTimes(1);

      const reconcileCallsAfterUnmount = mockReconcilePerpsTransfers.mock.calls.length;
      act(() => {
        jest.advanceTimersByTime(30_000);
      });
      expect(mockReconcilePerpsTransfers.mock.calls.length).toBe(reconcileCallsAfterUnmount);
    } finally {
      jest.useRealTimers();
    }
  });
});
