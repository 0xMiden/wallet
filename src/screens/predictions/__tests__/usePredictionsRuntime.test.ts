import React, { StrictMode } from 'react';

import { act, renderHook, waitFor } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { ALERT_FILL_COALESCE_WINDOW_MS } from 'lib/alerts/constants';
import { dispatchAlertEvent, registerPlatformNotificationSink } from 'lib/alerts/dispatcher';
import { deterministicNotificationId } from 'lib/alerts/engine';
import { buildAlertScopeKey, flushAlertsPersistence, useAlertsStore } from 'lib/alerts/store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { usePredictionsStore } from 'lib/predictions/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { WalletType } from 'screens/onboarding/types';

import { usePredictionsRuntime } from '../usePredictionsRuntime';

const mockShowNotification = jest.fn();
let mockAccountPublicKey = 'mid1acct';
let mockHasPredictionsConfig = true;
let mockAlertsNetwork: 'mainnet' | 'testnet' | undefined;
let mockPredictionsApiUrl = 'https://api.example';

const getWalletState = useWalletStore.getState;

jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>(
    'lib/miden-chain/effective-endpoints'
  );
  return { ...actual, getEffectiveNetworkName: () => mockAlertsNetwork ?? actual.getEffectiveNetworkName() };
});
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: mockAccountPublicKey })
}));
jest.mock('lib/mobile/native-notifications', () => ({
  showPredictionsAlertNotification: (...args: unknown[]) => mockShowNotification(...args)
}));
function mockGetBridgeConfigSnapshot() {
  const network = mockAlertsNetwork ?? 'testnet';
  return {
    status: 'ready',
    network,
    config: {
      network,
      version: 1,
      features: { predictions: true },
      predictions: mockHasPredictionsConfig
        ? {
            venue: 'hyperliquid-hip4',
            apiUrl: mockPredictionsApiUrl,
            wsBaseUrl: 'wss://ws.example',
            isTestnet: true,
            platforms: { ios: true, android: true, extension: true, desktop: true },
            maxBuilderFeeBps: 0,
            minOrderNotionalUsd: 1,
            termsVersion: '1'
          }
        : undefined
    },
    derived: null,
    lastFetch: null
  };
}
jest.mock('lib/remote-config/runtime', () => ({
  ...jest.requireActual('lib/remote-config/runtime'),
  getBridgeConfigSnapshot: () => mockGetBridgeConfigSnapshot()
}));
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => ({
    closeOnly: false,
    tradeAvailable: mockHasPredictionsConfig,
    canOpenPredictions: mockHasPredictionsConfig,
    snapshot: mockGetBridgeConfigSnapshot()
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
const mockFetchSettledOutcomes = jest.fn().mockResolvedValue({});
const mockFetchOpenOrders = jest.fn().mockResolvedValue([]);
const mockReconcilePendingOrders = jest.fn().mockResolvedValue(undefined);
const mockFetchUserFillsByTime = jest.fn().mockResolvedValue([]);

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
    mockHasPredictionsConfig = true;
    mockAlertsNetwork = undefined;
    mockPredictionsApiUrl = 'https://api.example';
    jest.spyOn(useWalletStore, 'getState').mockImplementation(() => ({
      ...getWalletState(),
      status: mockAccountPublicKey ? WalletStatus.Ready : WalletStatus.Locked,
      currentAccount: mockAccountPublicKey
        ? {
            publicKey: mockAccountPublicKey,
            name: 'Test account',
            isPublic: true,
            type: WalletType.OnChain,
            hdIndex: 0,
            authScheme: 'ecdsa'
          }
        : null
    }));
    mockFetchSettledOutcomes.mockResolvedValue({});
    mockListBurners.mockResolvedValue([{ index: 0, address: '0x1111111111111111111111111111111111111111' }]);
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: 'USDC', total: '20', hold: '0' }] });
    mockFetchCh.mockResolvedValue({
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      withdrawable: '0',
      assetPositions: []
    });
    mockFetchOpenOrders.mockResolvedValue([]);
    mockFetchUserFillsByTime.mockResolvedValue([]);
    createdClients.length = 0;
    mockDispose = undefined;
    act(() => {
      usePredictionsStore.setState({
        loaded: false,
        burners: [],
        activeBurnerIndex: 0,
        burnerSnapshots: {},
        markets: [],
        questionGroups: []
      });
    });
  });

  afterEach(() => jest.mocked(useWalletStore.getState).mockRestore());

  it('does not fetch markets or balances with no configured venue', async () => {
    mockHasPredictionsConfig = false;
    const { result } = renderHook(() => usePredictionsRuntime());

    await act(async () => {
      await result.current.refreshMarkets();
      await result.current.refreshSnapshot();
    });
    expect(mockFetchMarkets).not.toHaveBeenCalled();
    expect(mockFetchSpot).not.toHaveBeenCalled();
    expect(mockListBurners).toHaveBeenCalledTimes(1);
    expect(mockListBurners).toHaveBeenCalledWith('mid1acct');
    expect(result.current).toMatchObject({
      venueClient: null,
      marketsError: false,
      fundingAdapters: [],
      marketsLoading: false
    });
  });

  it('does not fetch markets or balances with no selected account', async () => {
    mockAccountPublicKey = '';
    const { result } = renderHook(() => usePredictionsRuntime());
    act(() => {
      usePredictionsStore.setState({
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }]
      });
    });

    await act(async () => {
      await result.current.refreshMarkets();
      await result.current.refreshSnapshot(0, undefined, { force: true });
    });
    expect(mockFetchMarkets).not.toHaveBeenCalled();
    expect(mockFetchCh).not.toHaveBeenCalled();
    expect(mockFetchSpot).not.toHaveBeenCalled();
    expect(mockFetchOpenOrders).not.toHaveBeenCalled();
    expect(mockListBurners).not.toHaveBeenCalled();
    expect(result.current.venueClient).not.toBeNull();
    expect(result.current.marketsError).toBe(false);
  });

  it('retains cached markets on refresh failure and reports a missing signing key separately', async () => {
    mockListBurners.mockRejectedValueOnce(new Error('Account has no EVM key'));
    const { result } = renderHook(() => usePredictionsRuntime());

    await waitFor(() => expect(usePredictionsStore.getState().burnerLoadError).toBe('no-evm-key'));
    await waitFor(() => expect(usePredictionsStore.getState().markets[0]?.outcomeId).toBe(101));
    expect(mockFetchSpot).not.toHaveBeenCalled();

    let rejectRefresh!: (err: Error) => void;
    mockFetchMarkets.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRefresh = reject;
        })
    );
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refreshMarkets();
    });
    expect(mockFetchMarkets).toHaveBeenCalledTimes(2);
    expect(result.current.marketsLoading).toBe(false);

    await act(async () => {
      rejectRefresh(new Error('venue temporarily unavailable'));
      await refresh;
    });
    expect(usePredictionsStore.getState().markets[0]?.outcomeId).toBe(101);
    expect(result.current.marketsError).toBe(false);
  });

  it('discards an old settlement across a network switch and alerts once in each network scope', async () => {
    mockAccountPublicKey = 'mid1samewallet';
    mockAlertsNetwork = 'testnet';
    const testnetScope = buildAlertScopeKey(mockAccountPublicKey, 'testnet');
    const mainnetScope = buildAlertScopeKey(mockAccountPublicKey, 'mainnet');
    const inbox = (scope: string) => useAlertsStore.getState().inboxByScope[scope] ?? [];
    const settlement = {
      101: { outcomeId: 101, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
    };
    const route = '/predictions/event/101';
    useAlertsStore.getState().reset();
    registerPlatformNotificationSink(null);
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: '+1010', total: '5', hold: '0' }] });
    mockFetchSettledOutcomes.mockResolvedValue({});
    const view = renderHook(() => usePredictionsRuntime());
    let finishOldSettlement!: (result: typeof settlement) => void;
    const oldSettlement = new Promise<typeof settlement>(resolve => {
      finishOldSettlement = resolve;
    });

    try {
      await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1));
      expect(mockFetchSettledOutcomes).toHaveBeenCalledTimes(1);
      expect(mockShowNotification).not.toHaveBeenCalled();
      mockFetchSettledOutcomes.mockReturnValueOnce(oldSettlement);
      let oldRefresh!: Promise<void>;
      await act(async () => {
        oldRefresh = view.result.current.refreshSnapshot(undefined, undefined, { force: true });
      });
      await waitFor(() => expect(mockFetchSettledOutcomes).toHaveBeenCalledTimes(2));

      mockAlertsNetwork = 'mainnet';
      view.rerender();
      expect(getEffectiveNetworkName()).toBe('mainnet');
      await act(async () => {
        finishOldSettlement(settlement);
        await oldRefresh;
      });
      expect(inbox(mainnetScope)).toEqual([]);
      expect(inbox(testnetScope)).toEqual([]);
      expect(mockShowNotification).not.toHaveBeenCalled();
      expect(usePredictionsStore.getState().settledOutcomes[101]).toBeUndefined();

      mockFetchSettledOutcomes.mockResolvedValue(settlement);
      await act(async () => {
        await view.result.current.refreshSnapshot(undefined, undefined, { force: true });
      });
      await waitFor(() => expect(inbox(mainnetScope)).toHaveLength(1));
      expect(inbox(testnetScope)).toEqual([]);

      mockAlertsNetwork = 'testnet';
      view.rerender();
      expect(getEffectiveNetworkName()).toBe('testnet');
      await act(async () => {
        await view.result.current.refreshSnapshot(undefined, undefined, { force: true });
      });
      await waitFor(() => expect(inbox(testnetScope)).toHaveLength(1));
      await act(async () => {
        await view.result.current.refreshSnapshot(undefined, undefined, { force: true });
      });

      expect(inbox(mainnetScope)).toEqual([
        expect.objectContaining({
          accountPublicKey: mockAccountPublicKey,
          dedupKey: `predictions_settled:${mockAccountPublicKey}:mainnet:101`,
          kind: 'prediction_settled',
          network: 'mainnet',
          route
        })
      ]);
      expect(inbox(testnetScope)).toEqual([
        expect.objectContaining({
          accountPublicKey: mockAccountPublicKey,
          dedupKey: `predictions_settled:${mockAccountPublicKey}:testnet:101`,
          kind: 'prediction_settled',
          network: 'testnet',
          route
        })
      ]);
      const [mainnetAlert] = inbox(mainnetScope);
      const [testnetAlert] = inbox(testnetScope);
      expect(mainnetAlert!.notificationId).not.toBe(testnetAlert!.notificationId);
      expect(mockShowNotification.mock.calls.map(([notificationId]) => notificationId)).toEqual([
        mainnetAlert!.notificationId % 1_000_000_000,
        testnetAlert!.notificationId % 1_000_000_000
      ]);
    } finally {
      view.unmount();
      finishOldSettlement(settlement);
      mockAlertsNetwork = undefined;
      useAlertsStore.getState().reset();
    }
  });

  it('discards a Predictions runtime quote after the endpoint changes before React cleanup', async () => {
    const snapshot = await mockFetchMarkets();
    const staleOutcomeId = 202;
    const staleQuote = { ...snapshot, outcomes: [{ ...snapshot.outcomes[0], outcomeId: staleOutcomeId }] };
    const writtenOutcomes: number[] = [];
    const unsubscribe = usePredictionsStore.subscribe(
      state => state.markets,
      markets => writtenOutcomes.push(...markets.map(market => market.outcomeId))
    );
    mockFetchMarkets.mockClear();
    let resolveMarkets!: (result: typeof snapshot) => void;
    mockFetchMarkets.mockReturnValueOnce(new Promise(resolve => (resolveMarkets = resolve)));
    const view = renderHook(() => usePredictionsRuntime());
    try {
      await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
      mockPredictionsApiUrl = 'https://replacement.example';
      await act(async () => {
        resolveMarkets(staleQuote);
      });
      expect(writtenOutcomes).not.toContain(staleOutcomeId);

      view.rerender();
      await waitFor(() => expect(usePredictionsStore.getState().markets[0]?.outcomeId).toBe(101));
      expect(mockFetchMarkets).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      view.unmount();
    }
  });

  it('keeps the accepted settlement in its inbox without an OS fallback after a network switch', async () => {
    mockAccountPublicKey = 'mid1fallbackwallet';
    mockAlertsNetwork = 'testnet';
    const testnetScope = buildAlertScopeKey(mockAccountPublicKey, 'testnet');
    useAlertsStore.getState().reset();
    registerPlatformNotificationSink(null);
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: '+1010', total: '5', hold: '0' }] });
    mockFetchSettledOutcomes.mockResolvedValue({
      101: { outcomeId: 101, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
    });
    const unsubscribe = useAlertsStore.subscribe(state => {
      if (state.inboxByScope[testnetScope]?.length) mockAlertsNetwork = 'mainnet';
    });
    const view = renderHook(() => usePredictionsRuntime());
    try {
      await waitFor(() => expect(useAlertsStore.getState().inboxByScope[testnetScope]).toHaveLength(1));
      expect(getEffectiveNetworkName()).toBe('mainnet');
      expect(mockShowNotification).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      unsubscribe();
      mockAlertsNetwork = undefined;
      useAlertsStore.getState().reset();
    }
  });

  it('suppresses the on-tab settlement fallback after off-tab delivery in the same wallet scope', async () => {
    mockAccountPublicKey = 'mid1settlement';
    const network = getEffectiveNetworkName();
    const scope = buildAlertScopeKey(mockAccountPublicKey, network);
    const outcomeId = 101;
    const identity = `predictions_settled:${mockAccountPublicKey}:${network}:${outcomeId}`;
    const route = `/predictions/event/${outcomeId}`;
    useAlertsStore.getState().reset();
    registerPlatformNotificationSink(null);
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: '+1010', total: '5', hold: '0' }] });
    mockFetchSettledOutcomes.mockResolvedValue({
      [outcomeId]: { outcomeId, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
    });
    const input = {
      entityKey: identity,
      dedupKey: identity,
      kind: 'prediction_settled' as const,
      category: 'predictions' as const,
      severity: 'normal' as const,
      accountPublicKey: mockAccountPublicKey,
      network,
      redactedTitle: 'Prediction market settled',
      redactedBody: 'Open Bread to check the outcome',
      detailedTitle: 'Outcome settled',
      detailedBody: 'Review the settlement',
      route,
      cooldownMs: 365 * 24 * 60 * 60 * 1000
    };
    await expect(dispatchAlertEvent(input)).resolves.toMatchObject({ status: 'dispatched' });
    const { unmount } = renderHook(() => usePredictionsRuntime());

    try {
      await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalled());
      expect(usePredictionsStore.getState().settledOutcomes[outcomeId]?.outcomeId).toBe(outcomeId);
      expect(useAlertsStore.getState().inboxByScope[scope]).toHaveLength(1);
      expect(mockShowNotification).not.toHaveBeenCalled();
    } finally {
      unmount();
      useAlertsStore.getState().reset();
    }
  });

  it('alerts the same settled outcome once for each wallet account', async () => {
    const accountA = 'mid1settleA';
    const accountB = 'mid1settleB';
    mockAccountPublicKey = accountA;
    mockAlertsNetwork = 'testnet';
    const network = 'testnet';
    const scopeA = buildAlertScopeKey(accountA, network);
    const scopeB = buildAlertScopeKey(accountB, network);
    const settlement = {
      101: { outcomeId: 101, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
    };
    const inbox = (scope: string) => useAlertsStore.getState().inboxByScope[scope] ?? [];
    useAlertsStore.getState().reset();
    registerPlatformNotificationSink(null);
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: '+1010', total: '5', hold: '0' }] });
    mockFetchSettledOutcomes.mockResolvedValue(settlement);
    const view = renderHook(() => usePredictionsRuntime());

    try {
      await waitFor(() => expect(inbox(scopeA)).toHaveLength(1));
      mockAccountPublicKey = accountB;
      view.rerender();
      await waitFor(() => expect(inbox(scopeB)).toHaveLength(1));
      await act(async () => {
        await view.result.current.refreshSnapshot(undefined, undefined, { force: true });
      });

      expect(inbox(scopeA)).toEqual([
        expect.objectContaining({
          accountPublicKey: accountA,
          dedupKey: `predictions_settled:${accountA}:${network}:101`,
          kind: 'prediction_settled',
          network,
          route: '/predictions/event/101'
        })
      ]);
      expect(inbox(scopeB)).toEqual([
        expect.objectContaining({
          accountPublicKey: accountB,
          dedupKey: `predictions_settled:${accountB}:${network}:101`,
          kind: 'prediction_settled',
          network,
          route: '/predictions/event/101'
        })
      ]);
      for (const item of [...inbox(scopeA), ...inbox(scopeB)]) {
        const copy = `${item.redactedTitle}${item.redactedBody}${item.detailedTitle}${item.detailedBody}`;
        expect(copy).not.toContain(accountA);
        expect(copy).not.toContain(accountB);
      }
      const [alertA] = inbox(scopeA);
      const [alertB] = inbox(scopeB);
      expect(alertA!.notificationId).not.toBe(alertB!.notificationId);
      expect(mockShowNotification.mock.calls.map(([notificationId]) => notificationId)).toEqual([
        alertA!.notificationId % 1_000_000_000,
        alertB!.notificationId % 1_000_000_000
      ]);
    } finally {
      view.unmount();
      mockAlertsNetwork = undefined;
      useAlertsStore.getState().reset();
    }
  });

  it('notifies on held settlements and fresh fills, advancing the cursor without replaying older fills', async () => {
    jest.useFakeTimers();
    try {
      mockAccountPublicKey = 'mid1alerts';
      mockFetchSpot.mockResolvedValue({
        balances: [
          { coin: 'USDC', total: '20', hold: '0' },
          { coin: '+1010', total: '5', hold: '0' }
        ]
      });
      mockFetchSettledOutcomes.mockResolvedValue({
        101: { outcomeId: 101, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
      });
      mockFetchUserFillsByTime.mockRejectedValueOnce(new Error('fill history unavailable'));

      const { result } = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1));
      const [address, cursor] = mockFetchUserFillsByTime.mock.calls[0]! as [string, number];
      expect(mockShowNotification).toHaveBeenCalledTimes(1);
      expect(mockShowNotification).toHaveBeenCalledWith(
        deterministicNotificationId(`predictions_settled:${mockAccountPublicKey}:${getEffectiveNetworkName()}:101`) %
          1_000_000_000,
        expect.any(String),
        expect.any(String),
        '/predictions/event/101'
      );
      expect(usePredictionsStore.getState().settledOutcomes[101]?.outcomeId).toBe(101);

      const fill = { coin: '#1010', tid: 22, time: cursor + 1 };
      mockFetchUserFillsByTime.mockResolvedValue([fill, { ...fill, tid: 23, time: cursor - 1 }]);
      await act(async () => {
        await result.current.refreshSnapshot();
      });
      expect(mockFetchUserFillsByTime).toHaveBeenLastCalledWith(address, cursor, undefined, expect.any(AbortSignal));
      expect(mockShowNotification).toHaveBeenCalledTimes(2);
      expect(mockShowNotification).toHaveBeenLastCalledWith(
        deterministicNotificationId('predictions:fill:22:101') % 1_000_000_000,
        expect.any(String),
        expect.any(String),
        '/predictions/event/101'
      );

      await act(async () => {
        await result.current.refreshSnapshot();
      });
      expect(mockFetchUserFillsByTime).toHaveBeenLastCalledWith(
        address,
        fill.time + 1,
        undefined,
        expect.any(AbortSignal)
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(ALERT_FILL_COALESCE_WINDOW_MS);
        await flushAlertsPersistence();
      });

      expect(mockShowNotification).toHaveBeenCalledTimes(2);
      const scope = buildAlertScopeKey(mockAccountPublicKey, getEffectiveNetworkName());
      const fills = (useAlertsStore.getState().inboxByScope[scope] ?? []).filter(
        item => item.kind === 'prediction_fill'
      );
      expect(fills).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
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

  it('does not deliver a buffered Predictions fill after the network changes on the same endpoint', async () => {
    jest.useFakeTimers();
    mockAlertsNetwork = 'testnet';
    const scope = buildAlertScopeKey(mockAccountPublicKey, 'testnet');
    const sink = jest.fn();
    useAlertsStore.getState().reset();
    useAlertsStore.setState({ hydrated: true });
    registerPlatformNotificationSink(sink);
    const firstFill = {
      tid: 10001,
      coin: '#1010',
      px: '0.52',
      sz: '10',
      side: 'B',
      time: Date.now() + 100,
      dir: 'Buy Yes',
      closedPnl: '0'
    };
    mockFetchUserFillsByTime.mockResolvedValueOnce([
      firstFill,
      { ...firstFill, tid: 10002, time: firstFill.time + 100 }
    ]);
    const view = renderHook(() => usePredictionsRuntime());
    try {
      await waitFor(() => expect(sink).toHaveBeenCalledTimes(1));
      expect(useAlertsStore.getState().inboxByScope[scope]).toHaveLength(1);
      mockAlertsNetwork = 'mainnet';
      await act(async () => {
        await jest.advanceTimersByTimeAsync(4_100);
      });
      expect(sink).toHaveBeenCalledTimes(1);
      expect(useAlertsStore.getState().inboxByScope[scope]).toHaveLength(1);
    } finally {
      view.unmount();
      registerPlatformNotificationSink(null);
      useAlertsStore.getState().reset();
      jest.useRealTimers();
    }
  });

  it('coalesces multi-fill prediction alerts inside the 4s coalescing window into a single summary notification', async () => {
    jest.useFakeTimers();
    const { useAlertsStore } = require('lib/alerts/store');
    const { registerPlatformNotificationSink } = require('lib/alerts/dispatcher');
    const sink = jest.fn();
    registerPlatformNotificationSink(sink);
    try {
      useAlertsStore.setState({ hydrated: true });
      const baseNow = Date.now();
      mockFetchUserFillsByTime.mockResolvedValueOnce([
        {
          tid: 1001,
          coin: '#1010',
          px: '0.52',
          sz: '10',
          side: 'B',
          time: baseNow + 100,
          dir: 'Buy Yes',
          closedPnl: '0'
        },
        {
          tid: 1002,
          coin: '#1010',
          px: '0.54',
          sz: '15',
          side: 'B',
          time: baseNow + 200,
          dir: 'Buy Yes',
          closedPnl: '0'
        },
        {
          tid: 1003,
          coin: '#1010',
          px: '0.56',
          sz: '20',
          side: 'B',
          time: baseNow + 300,
          dir: 'Buy Yes',
          closedPnl: '0'
        }
      ]);

      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1));
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });

      // Immediate leading edge fires once; remaining 2 fills batch after the 4s window
      expect(sink).toHaveBeenCalledTimes(1);

      await act(async () => {
        jest.advanceTimersByTime(4_100);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sink).toHaveBeenCalledTimes(2);
      registerPlatformNotificationSink(null);
      mockShowNotification.mockClear();
      hook.unmount();

      // Verify fallback path redacts OS copy in private mode when no platform sink is registered
      useAlertsStore.getState().setPreferences({ privacyMode: 'private' });
      const baseNow2 = Date.now() + 20_000;
      mockFetchUserFillsByTime.mockResolvedValueOnce([
        {
          tid: 1099,
          coin: '#1010',
          px: '0.60',
          sz: '12',
          side: 'B',
          time: baseNow2 + 100,
          dir: 'Buy Yes',
          closedPnl: '0'
        }
      ]);
      const hook2 = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(mockShowNotification).toHaveBeenCalled());
      expect(mockShowNotification).toHaveBeenCalledWith(
        expect.any(Number),
        'Bread',
        'An order was filled.',
        '/predictions/event/101'
      );
      hook2.unmount();
    } finally {
      registerPlatformNotificationSink(null);
      jest.useRealTimers();
    }
  });
});
