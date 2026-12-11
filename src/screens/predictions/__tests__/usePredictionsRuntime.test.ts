import React, { StrictMode } from 'react';

import { act, renderHook, waitFor } from '@testing-library/react';
import browser from 'webextension-polyfill';

import { PageActiveContext } from 'app/layouts/page-active';
import { ALERT_FILL_COALESCE_WINDOW_MS } from 'lib/alerts/constants';
import { dispatchAlertEvent, registerPlatformNotificationSink } from 'lib/alerts/dispatcher';
import { deterministicNotificationId } from 'lib/alerts/engine';
import { buildAlertScopeKey, flushAlertsPersistence, useAlertsStore } from 'lib/alerts/store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import * as platform from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { VAULT_KEY_PASSWORD_STORAGE_KEY } from 'lib/platform-auth/types';
import { buildPredictionsPrefsStorageKey, usePredictionsStore } from 'lib/predictions/store';
import { HYPERLIQUID_FILL_PAGE_LIMIT, rewardsEngine } from 'lib/rewards/engine';
import { getRewardsLifecycleGeneration, invalidateRewardsLifecycle } from 'lib/rewards/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { WalletType } from 'screens/onboarding/types';

import { usePredictionsRuntime } from '../usePredictionsRuntime';

const mockShowNotification = jest.fn();
let mockAccountPublicKey = 'mid1acct';
let mockCanOpenPredictions = true;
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
jest.mock('lib/platform', () => {
  const actual = jest.requireActual('lib/platform');
  return { ...actual, isExtension: jest.fn(() => false) };
});
jest.mock('webextension-polyfill', () => {
  const mock = jest.requireActual('../../../../__mocks__/webextension-polyfill').default;
  const storage = { ...mock.storage, onChanged: { addListener: jest.fn() } };
  return { ...mock, __esModule: true, default: { ...mock, storage }, storage };
});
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
    tradeAvailable: mockCanOpenPredictions && mockHasPredictionsConfig,
    canOpenPredictions: mockCanOpenPredictions && mockHasPredictionsConfig,
    snapshot: mockGetBridgeConfigSnapshot()
  })
}));
const mockListBurners = jest
  .fn()
  .mockResolvedValue([{ index: 0, address: '0x1111111111111111111111111111111111111111' }]);
jest.mock('lib/predictions/use-predictions-exposure-bootstrap', () => {
  const actual = jest.requireActual('lib/predictions/use-predictions-exposure-bootstrap');
  return {
    ...actual,
    fetchPredictionBurnerAccountSnapshot: (...args: unknown[]) => mockFetchPredictionSnapshot(...args)
  };
});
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
const mockFetchPredictionSnapshot = jest.fn();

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
    mockCanOpenPredictions = true;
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
    mockFetchPredictionSnapshot.mockImplementation((...args: unknown[]) =>
      jest
        .requireActual('lib/predictions/use-predictions-exposure-bootstrap')
        .fetchPredictionBurnerAccountSnapshot(...args)
    );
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

  afterEach(() => jest.mocked(useWalletStore.getState).mockRestore());

  it('refreshes consent after the mounted runtime recovers its storage listener', async () => {
    const extension = jest.spyOn(platform, 'isExtension').mockReturnValue(true);
    const attach = jest.mocked(browser.storage.onChanged.addListener);
    attach.mockImplementationOnce(() => {
      throw new Error('Extension storage listener is temporarily unavailable');
    });
    const { status, currentAccount } = getWalletState();
    const key = buildPredictionsPrefsStorageKey(mockAccountPublicKey, 'testnet');
    const storage = getStorageProvider();
    await storage.set({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'test-vault', [key]: { acceptedTermsVersion: '1' } });
    usePredictionsStore.getState().resetOnLock();
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: mockAccountPublicKey } as never
    });

    jest.useFakeTimers();
    const { unmount } = renderHook(() => usePredictionsRuntime({ skipAlerts: true }));
    try {
      await act(async () => jest.advanceTimersByTimeAsync(10));
      expect(usePredictionsStore.getState()).toMatchObject({ prefsHydratedScopeKey: key, acceptedTermsVersion: '1' });
      expect(attach).toHaveBeenCalledTimes(1);

      await storage.set({ [key]: {} });
      await act(async () => jest.advanceTimersByTimeAsync(45_000));

      expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();
      expect(attach).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
      usePredictionsStore.getState().resetOnLock();
      useWalletStore.setState({ status, currentAccount });
      await storage.set({ [key]: undefined, [VAULT_KEY_PASSWORD_STORAGE_KEY]: undefined });
      jest.useRealTimers();
      extension.mockRestore();
    }
  });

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
    expect(result.current.venueClient).toBeNull();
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

  it('notifies on held settlements and fresh fills, advancing the cursor without replaying older fills', async () => {
    jest.useFakeTimers();
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(({ fills }) => ({
      accepted: true,
      acceptedFillPairs: fills.map(({ oid, tid }) => ({ oid, tid })),
      unacceptedFillPairs: [],
      settlementCandidates: []
    }));
    const started = Date.now();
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
      const [address] = mockFetchUserFillsByTime.mock.calls[0]! as [string];
      expect(mockShowNotification).toHaveBeenCalledTimes(1);
      expect(mockShowNotification).toHaveBeenCalledWith(
        deterministicNotificationId(`predictions_settled:${mockAccountPublicKey}:${getEffectiveNetworkName()}:101`) %
          1_000_000_000,
        expect.any(String),
        expect.any(String),
        '/predictions/event/101'
      );
      expect(usePredictionsStore.getState().settledOutcomes[101]?.outcomeId).toBe(101);

      const fill = { coin: '#1010', oid: 32, tid: 22, time: started + 5_000 };
      mockFetchUserFillsByTime.mockResolvedValue([fill, { ...fill, oid: 33, tid: 23, time: started - 1 }]);
      await act(async () => {
        await result.current.refreshSnapshot();
      });
      expect(mockFetchUserFillsByTime).toHaveBeenNthCalledWith(2, address, 0, undefined, expect.any(AbortSignal));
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
      expect(mockFetchUserFillsByTime).toHaveBeenNthCalledWith(
        4,
        address,
        fill.time,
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
      ingestSpy.mockRestore();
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

  it('can suppress private alert reads without suppressing snapshot refreshes', async () => {
    mockFetchSpot.mockResolvedValue({
      balances: [
        { coin: 'USDC', total: '20', hold: '0' },
        { coin: '+1010', total: '5', hold: '0', entryNtl: '3' }
      ]
    });
    mockFetchSettledOutcomes.mockResolvedValue({
      101: {
        outcomeId: 101,
        settledPxBySide: ['1', '0'],
        settleFractionSide0: 1,
        winningSide: 0,
        settledAt: 1_700_000_000
      }
    });

    const quietRuntime = renderHook(() => usePredictionsRuntime({ skipAlerts: true }));
    await waitFor(() => {
      const snapshot = usePredictionsStore.getState().burnerSnapshots[0];
      expect(snapshot?.activated).toBe(true);
      expect(snapshot?.spotUsdcUsd).toBe('20');
      expect(usePredictionsStore.getState().settledOutcomes[101]?.outcomeId).toBe(101);
    });
    expect(mockShowNotification).not.toHaveBeenCalled();
    expect(mockFetchUserFillsByTime).not.toHaveBeenCalled();
    quietRuntime.unmount();

    mockAccountPublicKey = 'mid1anotheraccount';
    renderHook(() => usePredictionsRuntime());
    await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1));
    expect(mockShowNotification).toHaveBeenCalledWith(
      deterministicNotificationId(`predictions_settled:${mockAccountPublicKey}:${getEffectiveNetworkName()}:101`) %
        1_000_000_000,
      expect.any(String),
      expect.any(String),
      '/predictions/event/101'
    );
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
      )
      .mockResolvedValueOnce([{ index: 0, address: '0x2222222222222222222222222222222222222222' }]);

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
      mockReconcilePendingOrders.mockClear();
      act(() => {
        const prev0 = usePredictionsStore.getState().burnerSnapshots[0];
        usePredictionsStore.setState({ burnerSnapshots: prev0 ? { 0: prev0 } : {} });
        usePredictionsStore.getState().setActiveBurner(1);
      });
      await waitFor(() => expect(mockFetchCh).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(mockReconcilePendingOrders).toHaveBeenCalledWith('0x3333333333333333333333333333333333333333')
      );
      hook.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ingests newly discovered settled holdings on first refresh with empty fills and even when fetchUserFillsByTime rejects', async () => {
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockReturnValue({
      accepted: false,
      acceptedFillPairs: [],
      unacceptedFillPairs: [],
      settlementCandidates: []
    });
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
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(() => ({
      accepted: true,
      acceptedFillPairs: [],
      unacceptedFillPairs: [],
      settlementCandidates: [{ outcomeId: 101, side: 0, sufficientEvidence: true }]
    }));
    mockAccountPublicKey = 'mid1dedupe';
    const settled101 = {
      outcomeId: 101,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const,
      settledAt: 1_700_000_000
    };
    mockFetchSpot.mockResolvedValue({
      balances: [
        { coin: 'USDC', token: 0, total: '20', hold: '0' },
        { coin: '+1010', token: 1010, total: '15', hold: '0', entryNtl: '15' }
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
          { coin: '+1010', token: 1010, total: '25', hold: '0', entryNtl: '15' }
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

  it('fetches public markets without accountPublicKey in publicOnly mode while suppressing burner listing, snapshot hydration/polling, and order reconciliation', async () => {
    jest.useFakeTimers();
    try {
      mockAccountPublicKey = '';
      const hydratePrefsSpy = jest.spyOn(usePredictionsStore.getState(), 'hydratePrefs');
      const emptyAcctHook = renderHook(() => usePredictionsRuntime({ publicOnly: true }));
      await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
      expect(hydratePrefsSpy).not.toHaveBeenCalled();
      hydratePrefsSpy.mockRestore();
      expect(mockListBurners).not.toHaveBeenCalled();
      expect(mockFetchCh).not.toHaveBeenCalled();
      expect(mockReconcilePendingOrders).not.toHaveBeenCalled();
      emptyAcctHook.unmount();

      jest.clearAllMocks();
      mockAccountPublicKey = 'mid1acct';
      act(() => {
        usePredictionsStore.setState({
          loaded: true,
          acceptedTermsVersion: '1',
          hasAnyExposure: true,
          hasRestoredBurners: true,
          burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
          activeBurnerIndex: 0,
          burnerSnapshots: {}
        });
      });

      const optedInPublicHook = renderHook(() => usePredictionsRuntime({ publicOnly: true, skipAlerts: true }));
      await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));

      await act(async () => {
        await optedInPublicHook.result.current.refreshSnapshot(0, undefined, { force: true });
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });

      expect(mockFetchMarkets.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(mockListBurners).not.toHaveBeenCalled();
      expect(mockFetchCh).not.toHaveBeenCalled();
      expect(mockFetchSpot).not.toHaveBeenCalled();
      expect(mockReconcilePendingOrders).not.toHaveBeenCalled();
      optedInPublicHook.unmount();
    } finally {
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

  it('re-ingests a settlement when only entry notional, side price, or time changes and ignores the store map', async () => {
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(() => ({
      accepted: true,
      acceptedFillPairs: [],
      unacceptedFillPairs: [],
      settlementCandidates: [{ outcomeId: 101, side: 0, sufficientEvidence: true }]
    }));
    mockAccountPublicKey = 'mid1fields';
    const settled = {
      outcomeId: 101,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const,
      settledAt: 1_700_000_000
    };
    const balances = (entryNtl: string) => ({
      balances: [
        { coin: 'USDC', token: 0, total: '20', hold: '0' },
        { coin: '+1010', token: 1010, total: '15', hold: '0', entryNtl }
      ]
    });
    mockFetchSpot.mockResolvedValue(balances('15'));
    mockFetchSettledOutcomes.mockResolvedValue({ 101: settled });
    mockFetchUserFillsByTime.mockResolvedValue([]);
    act(() => {
      usePredictionsStore.setState({
        settledOutcomes: {
          999: {
            outcomeId: 999,
            settledPxBySide: ['1', '0'],
            settleFractionSide0: 1,
            winningSide: 0,
            settledAt: 1
          }
        }
      });
    });

    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      expect(ingestSpy.mock.calls[0]?.[0].settledOutcomes).not.toHaveProperty('999');
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      expect(ingestSpy).toHaveBeenCalledTimes(1);

      mockFetchSpot.mockResolvedValue(balances('16'));
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(2));

      mockFetchSettledOutcomes.mockResolvedValue({
        101: { ...settled, settledPxBySide: ['0.4', '0'] as [string, string] }
      });
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(3));

      mockFetchSettledOutcomes.mockResolvedValue({
        101: { ...settled, settledPxBySide: ['0.4', '0'], settledAt: 1_700_000_050 }
      });
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(4));
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('recognizes a holding-local settlement when the venue map is empty', async () => {
    const localSettled = {
      outcomeId: 101,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const,
      settledAt: 1_700_000_000
    };
    mockFetchPredictionSnapshot.mockResolvedValue({
      ok: true,
      settledOutcomes: {},
      snapshot: {
        burnerIndex: 0,
        address: '0x1111111111111111111111111111111111111111',
        userRole: 'user',
        activated: true,
        spotUsdcUsd: '20',
        spotUsdcAvailableUsd: '20',
        perpWithdrawableUsd: '0',
        perpAccountValueUsd: '0',
        outcomeSharesValueUsd: '15',
        clearinghouse: null,
        spotBalances: [],
        openOrders: [],
        updatedAt: 1,
        holdings: [
          {
            outcomeId: 101,
            side: 0,
            encoding: 1010,
            balanceCoin: '+1010',
            coin: '#1010',
            assetId: 100_001_010,
            shares: '15',
            holdShares: '0',
            availableShares: '15',
            markPx: '1',
            entryNtlUsd: '15',
            marketValueUsd: '15',
            settled: localSettled
          }
        ]
      }
    });
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(() => ({
      accepted: true,
      acceptedFillPairs: [],
      unacceptedFillPairs: [],
      settlementCandidates: [{ outcomeId: 101, side: 0, sufficientEvidence: true }]
    }));
    mockAccountPublicKey = 'mid1local';
    act(() => {
      usePredictionsStore.setState({
        settledOutcomes: {
          999: {
            outcomeId: 999,
            settledPxBySide: ['1', '0'],
            settleFractionSide0: 1,
            winningSide: 0,
            settledAt: 1
          }
        }
      });
    });
    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      expect(ingestSpy.mock.calls[0]?.[0].settledOutcomes).toEqual({});
      expect(ingestSpy.mock.calls[0]?.[0].holdings?.[0]?.settled).toEqual(localSettled);
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('replays stopped fill pages once, caps the retained book, and leaves the rewards cursor on an empty poll', async () => {
    const address = '0x1111111111111111111111111111111111111111';
    const at = 1_700_000_000_000;
    const fill = (tid: number, time = at) => ({
      coin: 'BTC',
      px: '1',
      sz: '1',
      side: 'B' as const,
      time,
      hash: `0x${tid}`,
      tid,
      oid: tid,
      fee: '0',
      feeToken: 'USDC',
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      crossed: true
    });
    let accept = false;
    const acceptedIds: string[] = [];
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(input => {
      const pairs = input.fills.map(item => ({ tid: item.tid, oid: item.oid }));
      if (!accept) {
        return { accepted: false, acceptedFillPairs: [], unacceptedFillPairs: pairs, settlementCandidates: [] };
      }
      acceptedIds.push(...pairs.map(pair => `${pair.tid}:${pair.oid}`));
      return {
        accepted: true,
        acceptedFillPairs: pairs,
        unacceptedFillPairs: [],
        settlementCandidates: []
      };
    });
    mockAccountPublicKey = 'mid1replay';
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: 'USDC', token: 0, total: '20', hold: '0' }] });
    const pages = [[fill(1)], [fill(2)]];
    let page = 0;
    mockFetchUserFillsByTime.mockImplementation(async () => pages[Math.min(page, pages.length - 1)] ?? []);
    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      page = 1;
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(2));
      accept = true;
      page = 2;
      mockFetchUserFillsByTime.mockResolvedValue([]);
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() => expect(acceptedIds).toEqual(['1:1', '2:2']));
      expect(ingestSpy.mock.calls.at(-1)?.[0].fills).toHaveLength(2);

      const overflow = Array.from({ length: HYPERLIQUID_FILL_PAGE_LIMIT + 1 }, (_, index) =>
        fill(index + 10, at + index)
      );
      accept = false;
      mockFetchUserFillsByTime.mockResolvedValueOnce(overflow);
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      const ingestionsBeforeReplay = ingestSpy.mock.calls.length;
      accept = true;
      mockFetchUserFillsByTime.mockResolvedValue([]);
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      expect(ingestSpy).toHaveBeenCalledTimes(ingestionsBeforeReplay + 1);
      expect(acceptedIds.slice(2)).toEqual(
        overflow.slice(0, HYPERLIQUID_FILL_PAGE_LIMIT).map(({ tid, oid }) => `${tid}:${oid}`)
      );

      const inclusiveCursor = at + HYPERLIQUID_FILL_PAGE_LIMIT - 1;
      const fetchesBeforeEmptyPolls = mockFetchUserFillsByTime.mock.calls.length;
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      const emptyPolls = mockFetchUserFillsByTime.mock.calls.slice(fetchesBeforeEmptyPolls);
      expect(emptyPolls.map(([burner, start, end]) => [burner, start, end])).toEqual([
        [address, inclusiveCursor, undefined],
        [address, inclusiveCursor, undefined]
      ]);
      expect(ingestSpy).toHaveBeenCalledTimes(ingestionsBeforeReplay + 1);
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('looks up missing basis in a bounded window and retries when that evidence is still missing', async () => {
    const address = '0x1111111111111111111111111111111111111111';
    const settled = {
      outcomeId: 101,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const,
      settledAt: Date.now() - 1_000
    };
    const basisFill = {
      coin: '#1010',
      px: '0.5',
      sz: '15',
      side: 'B' as const,
      time: Date.now() - 2_000,
      hash: '0xbasis',
      tid: 7,
      oid: 7,
      fee: '0',
      feeToken: 'USDC',
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      crossed: true
    };
    const laterFill = { ...basisFill, time: Date.now(), hash: '0xlater', tid: 8, oid: 8 };
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(input => {
      const sufficientEvidence = Boolean(input.basisFills?.length);
      return {
        accepted: input.fills.length > 0 || sufficientEvidence,
        acceptedFillPairs: input.fills.map(fill => ({ tid: fill.tid, oid: fill.oid })),
        unacceptedFillPairs: [],
        settlementCandidates: [{ outcomeId: 101, side: 0, sufficientEvidence }]
      };
    });
    mockAccountPublicKey = 'mid1basis';
    mockFetchSpot.mockResolvedValue({
      balances: [
        { coin: 'USDC', token: 0, total: '20', hold: '0' },
        { coin: '+1010', token: 1010, total: '15', hold: '0' }
      ]
    });
    mockFetchSettledOutcomes.mockResolvedValue({ 101: settled });
    mockFetchUserFillsByTime.mockImplementation(async () => []).mockResolvedValueOnce([laterFill]);
    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() =>
        expect(mockFetchUserFillsByTime.mock.calls.some(call => typeof call[2] === 'number')).toBe(true)
      );
      const basisCall = mockFetchUserFillsByTime.mock.calls.find(call => typeof call[2] === 'number');
      expect(basisCall?.[0]).toBe(address);
      expect(basisCall?.[1]).toBeLessThan(basisCall?.[2] as number);
      expect((basisCall?.[2] as number) - (basisCall?.[1] as number)).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
      expect(ingestSpy).toHaveBeenCalled();
      const callsAfterMiss = ingestSpy.mock.calls.length;
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      expect(ingestSpy.mock.calls.length).toBeGreaterThan(callsAfterMiss);

      mockFetchUserFillsByTime.mockImplementation(async (_user, _start, end) =>
        typeof end === 'number' ? [basisFill] : []
      );
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() =>
        expect(ingestSpy).toHaveBeenCalledWith(expect.objectContaining({ fills: [], basisFills: [basisFill] }))
      );
      const acceptedCalls = ingestSpy.mock.calls.length;
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      expect(ingestSpy).toHaveBeenCalledTimes(acceptedCalls);
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('isolates rewards reads by venue and drops a superseded fill response', async () => {
    const older = {
      coin: '#1010',
      px: '0.2',
      sz: '4',
      side: 'B' as const,
      time: 10,
      hash: '0xoldvenue',
      tid: 1,
      oid: 1,
      fee: '0',
      feeToken: 'USDC',
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      crossed: true
    };
    const newer = { ...older, time: 50, hash: '0xnewvenue', tid: 2, oid: 2 };
    const releases: Array<(fills: unknown) => void> = [];
    mockFetchUserFillsByTime.mockImplementation(
      () =>
        new Promise(resolve => {
          releases.push(resolve);
        })
    );
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(input => ({
      accepted: true,
      acceptedFillPairs: input.fills.map(fill => ({ tid: fill.tid, oid: fill.oid })),
      unacceptedFillPairs: [],
      settlementCandidates: input.holdings?.length ? [{ outcomeId: 101, side: 0, sufficientEvidence: true }] : []
    }));
    mockAccountPublicKey = 'mid1venue';
    act(() => {
      usePredictionsStore.setState({
        settledOutcomes: {
          999: {
            outcomeId: 999,
            settledPxBySide: ['1', '0'],
            settleFractionSide0: 1,
            winningSide: 0,
            settledAt: 1
          }
        }
      });
    });
    mockFetchSpot.mockResolvedValue({
      balances: [
        { coin: 'USDC', token: 0, total: '20', hold: '0' },
        { coin: '+1010', token: 1010, total: '15', hold: '0', entryNtl: '15' }
      ]
    });
    mockFetchSettledOutcomes.mockResolvedValue({
      101: {
        outcomeId: 101,
        settledPxBySide: ['1', '0'],
        settleFractionSide0: 1,
        winningSide: 0,
        settledAt: 1_700_000_000
      }
    });
    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(releases.length).toBeGreaterThan(0));
      const oldRelease = releases[0]!;
      mockPredictionsApiUrl = 'https://api.other';
      hook.rerender();
      await waitFor(() => expect(releases.length).toBeGreaterThan(1));
      const newStart = mockFetchUserFillsByTime.mock.calls.at(-1)?.[1];
      expect(newStart).toBe(0);
      const callsAtPending = mockFetchUserFillsByTime.mock.calls.length;
      await act(async () => {
        oldRelease([older]);
        await Promise.resolve();
      });
      expect(ingestSpy.mock.calls.some(call => call[0].fills.some(fill => fill.hash === '0xoldvenue'))).toBe(false);
      void hook.result.current.refreshSnapshot(0);
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockFetchUserFillsByTime.mock.calls.length).toBe(callsAtPending);
      const newRelease = releases.at(-1)!;
      mockFetchSettledOutcomes.mockResolvedValue({
        101: {
          outcomeId: 101,
          settledPxBySide: ['0.2', '0'],
          settleFractionSide0: 1,
          winningSide: 0,
          settledAt: 1_700_000_100
        }
      });
      await act(async () => {
        newRelease([newer]);
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() =>
        expect(ingestSpy.mock.calls.some(call => call[0].fills.some(fill => fill.tid === 2))).toBe(true)
      );
      const credited = ingestSpy.mock.calls.find(call => call[0].fills.some(fill => fill.tid === 2));
      expect(credited?.[0].settledOutcomes).not.toHaveProperty('999');
      expect(credited?.[0].settledOutcomes).toHaveProperty('101');
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
      mockPredictionsApiUrl = 'https://api.example';
    }
  });

  it('starts a replacement fill read while the previous one is pending and ignores the retired response', async () => {
    const releases: Array<(fills: unknown) => void> = [];
    mockFetchUserFillsByTime.mockImplementation(
      () =>
        new Promise(resolve => {
          releases.push(resolve);
        })
    );
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(input => ({
      accepted: true,
      acceptedFillPairs: input.fills.map(fill => ({ tid: fill.tid, oid: fill.oid })),
      unacceptedFillPairs: [],
      settlementCandidates: []
    }));
    mockAccountPublicKey = 'mid1force';
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: 'USDC', token: 0, total: '20', hold: '0' }] });
    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(releases).toHaveLength(1));
      const first = hook.result.current.refreshSnapshot(0, undefined, { force: true });
      await waitFor(() => expect(releases).toHaveLength(2));
      const callsWhileOldPending = mockFetchUserFillsByTime.mock.calls.length;
      const replacement = hook.result.current.refreshSnapshot(0, undefined, { force: true });
      await waitFor(() => expect(mockFetchUserFillsByTime.mock.calls.length).toBeGreaterThan(callsWhileOldPending));
      await act(async () => {
        releases[1]!([
          {
            coin: 'BTC',
            px: '1',
            sz: '1',
            side: 'B',
            time: 5,
            hash: '0xold',
            tid: 1,
            oid: 1,
            fee: '0',
            startPosition: '0',
            dir: '',
            closedPnl: '0',
            crossed: true
          }
        ]);
        await first;
      });
      expect(ingestSpy.mock.calls.some(call => call[0].fills.some(fill => fill.hash === '0xold'))).toBe(false);
      const callsAfterOld = mockFetchUserFillsByTime.mock.calls.length;
      void hook.result.current.refreshSnapshot(0);
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockFetchUserFillsByTime.mock.calls.length).toBe(callsAfterOld);
      await act(async () => {
        releases.at(-1)!([
          {
            coin: 'BTC',
            px: '1',
            sz: '1',
            side: 'B',
            time: 9,
            hash: '0xnew',
            tid: 9,
            oid: 9,
            fee: '0',
            startPosition: '0',
            dir: '',
            closedPnl: '0',
            crossed: true
          }
        ]);
        await replacement;
      });
      await waitFor(() =>
        expect(ingestSpy.mock.calls.some(call => call[0].fills.some(fill => fill.hash === '0xnew'))).toBe(true)
      );
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('credits each shared-timestamp fill once and keeps the rewards read inclusive', async () => {
    const at = 5_000_000;
    const fill = (tid: number) => ({
      coin: 'BTC',
      px: '1',
      sz: '1',
      side: 'B' as const,
      time: at,
      hash: `0x${tid}`,
      tid,
      oid: tid + 10,
      fee: '0',
      feeToken: 'USDC',
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      crossed: true
    });
    let phase: 'first' | 'second' | 'reject' = 'first';
    mockFetchUserFillsByTime.mockImplementation(async () => {
      if (phase === 'first') return [fill(1)];
      if (phase === 'second') return [fill(1), fill(2)];
      return [fill(1), fill(2), fill(3)];
    });
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(input => {
      const reject = input.fills.some(item => item.tid === 3);
      const pairs = input.fills.filter(item => item.tid !== 3).map(item => ({ tid: item.tid, oid: item.oid }));
      return {
        accepted: !reject,
        acceptedFillPairs: reject ? [] : pairs,
        unacceptedFillPairs: reject ? [{ tid: 3, oid: 13 }] : [],
        settlementCandidates: []
      };
    });
    mockAccountPublicKey = 'mid1stamp';
    mockFetchSpot.mockResolvedValue({ balances: [{ coin: 'USDC', token: 0, total: '20', hold: '0' }] });
    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      phase = 'second';
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(2));
      expect(mockFetchUserFillsByTime.mock.calls.at(-1)?.[1]).toBe(at);
      expect(ingestSpy.mock.calls[1]?.[0].fills.map(item => item.tid)).toEqual([2]);
      phase = 'reject';
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(3));
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      expect(mockFetchUserFillsByTime.mock.calls.at(-1)?.[1]).toBe(at);
      const credited = ingestSpy.mock.calls.filter(call => call[0].fills.some(item => item.tid === 1));
      expect(credited).toHaveLength(1);
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
    }
  });

  it('re-ingests in a new lifecycle and drops pending fills on account, reset, and venue changes', async () => {
    const fill = {
      coin: 'BTC',
      px: '1',
      sz: '1',
      side: 'B' as const,
      time: 80,
      hash: '0xpending',
      tid: 4,
      oid: 4,
      fee: '0',
      feeToken: 'USDC',
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      crossed: true
    };
    let accept = false;
    const ingestSpy = jest.spyOn(rewardsEngine, 'ingestPredictionsSnapshot').mockImplementation(input => ({
      accepted: accept,
      acceptedFillPairs: accept ? input.fills.map(item => ({ tid: item.tid, oid: item.oid })) : [],
      unacceptedFillPairs: [],
      settlementCandidates: [{ outcomeId: 101, side: 0, sufficientEvidence: true }]
    }));
    mockAccountPublicKey = 'mid1life';
    const settled = {
      outcomeId: 101,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const,
      settledAt: 1_700_000_000
    };
    mockFetchSpot.mockResolvedValue({
      balances: [
        { coin: 'USDC', token: 0, total: '20', hold: '0' },
        { coin: '+1010', token: 1010, total: '15', hold: '0', entryNtl: '15' }
      ]
    });
    mockFetchSettledOutcomes.mockResolvedValue({ 101: settled });
    mockFetchUserFillsByTime.mockResolvedValue([fill]);
    try {
      const hook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(1));
      accept = true;
      const before = getRewardsLifecycleGeneration();
      invalidateRewardsLifecycle();
      expect(getRewardsLifecycleGeneration()).toBeGreaterThan(before);
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() => expect(ingestSpy).toHaveBeenCalledTimes(2));
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      expect(ingestSpy).toHaveBeenCalledTimes(2);

      accept = false;
      mockFetchUserFillsByTime.mockResolvedValue([]);
      mockAccountPublicKey = 'mid1life-next';
      hook.rerender();
      await waitFor(() => expect(ingestSpy.mock.calls.at(-1)?.[0].accountId).toBe('mid1life-next'));
      const switched = ingestSpy.mock.calls.at(-1)?.[0].fills ?? [];
      expect(switched.some(item => item.hash === '0xpending')).toBe(false);

      mockFetchUserFillsByTime.mockResolvedValueOnce([fill]);
      await act(async () => {
        await hook.result.current.refreshSnapshot(0);
      });
      await waitFor(() =>
        expect(ingestSpy.mock.calls.at(-1)?.[0].fills.some(item => item.hash === '0xpending')).toBe(true)
      );
      act(() => {
        usePredictionsStore.getState().resetOnLock();
      });
      mockFetchUserFillsByTime.mockResolvedValue([]);
      mockAccountPublicKey = 'mid1life-reset';
      hook.rerender();
      await waitFor(() => expect(ingestSpy.mock.calls.at(-1)?.[0].accountId).toBe('mid1life-reset'));
      expect(ingestSpy.mock.calls.at(-1)?.[0].fills ?? []).toEqual([]);

      mockPredictionsApiUrl = 'https://api.venue-reset';
      mockFetchUserFillsByTime.mockResolvedValueOnce([fill]);
      await act(async () => {
        hook.rerender();
        await hook.result.current.refreshSnapshot(0);
      });
      const venueCall = mockFetchUserFillsByTime.mock.calls.at(-1);
      expect(venueCall?.[1]).toBe(0);
      hook.unmount();
    } finally {
      ingestSpy.mockRestore();
      mockPredictionsApiUrl = 'https://api.example';
    }
  });

  it('defers predictionsListBurners when PageActiveContext is false across account switches until active', async () => {
    let isActive = false;
    const Wrapper = ({ active, children }: { active: boolean; children: React.ReactNode }) =>
      React.createElement(PageActiveContext.Provider, { value: active }, children);

    const hook = renderHook(() => usePredictionsRuntime(), {
      wrapper: ({ children }) => React.createElement(Wrapper, { active: isActive, children })
    });
    expect(mockListBurners).not.toHaveBeenCalled();

    mockAccountPublicKey = 'mid1other';
    hook.rerender();
    expect(mockListBurners).not.toHaveBeenCalled();

    isActive = true;
    hook.rerender();
    await waitFor(() => expect(mockListBurners).toHaveBeenCalledWith('mid1other'));
    hook.unmount();
  });

  it('skips venueClient and hydratePrefs when inactive or geo-blocked publicOnly and disposes shared client on deactivation', async () => {
    mockDispose = jest.fn();
    const hydratePrefsSpy = jest.spyOn(usePredictionsStore.getState(), 'hydratePrefs');
    try {
      // 1. Inactive publicOnly runtime (e.g. hidden tab or non-Pulse lens) allocates zero client & runs zero hydratePrefs / setCloseOnly
      act(() => usePredictionsStore.getState().setCloseOnly(true));
      const inactiveHook = renderHook(() =>
        usePredictionsRuntime({ active: false, publicOnly: true, skipAlerts: true })
      );
      expect(inactiveHook.result.current.venueClient).toBeNull();
      expect(mockCreateVenueClient).not.toHaveBeenCalled();
      expect(hydratePrefsSpy).not.toHaveBeenCalled();
      expect(usePredictionsStore.getState().closeOnly).toBe(true);
      inactiveHook.unmount();
      act(() => usePredictionsStore.getState().setCloseOnly(false));

      // 2. Geo-blocked publicOnly runtime allocates zero client & runs zero hydratePrefs even with active=true
      mockCanOpenPredictions = false;
      const geoBlockedPublicHook = renderHook(() =>
        usePredictionsRuntime({ active: true, publicOnly: true, skipAlerts: true })
      );
      expect(geoBlockedPublicHook.result.current.venueClient).toBeNull();
      expect(mockCreateVenueClient).not.toHaveBeenCalled();
      expect(hydratePrefsSpy).not.toHaveBeenCalled();
      geoBlockedPublicHook.unmount();

      // 3. Recovery private runtime (publicOnly=false) keeps venueClient working even when canOpenPredictions is false
      const recoveryHook = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(mockCreateVenueClient).toHaveBeenCalledTimes(1));
      expect(recoveryHook.result.current.venueClient).not.toBeNull();
      recoveryHook.unmount();
      expect(mockDispose).toHaveBeenCalledTimes(1);

      // 4. Active -> inactive transition disposes the shared client cleanly instead of pinning it forever
      mockCreateVenueClient.mockClear();
      mockFetchMarkets.mockClear();
      mockDispose.mockClear();
      hydratePrefsSpy.mockClear();
      mockCanOpenPredictions = true;
      let isActive = true;
      const toggleHook = renderHook(() =>
        usePredictionsRuntime({ active: isActive, publicOnly: true, skipAlerts: true })
      );
      await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
      expect(hydratePrefsSpy).not.toHaveBeenCalled();
      expect(mockCreateVenueClient).toHaveBeenCalledTimes(1);

      isActive = false;
      toggleHook.rerender();
      expect(toggleHook.result.current.venueClient).toBeNull();
      expect(mockDispose).toHaveBeenCalledTimes(1);
      toggleHook.unmount();
    } finally {
      hydratePrefsSpy.mockRestore();
    }
  });

  it('does not wipe populated private burner state on account transitions from publicOnly or inactive runtimes', () => {
    act(() => {
      usePredictionsStore.setState({
        loaded: true,
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0
      });
    });

    mockAccountPublicKey = '';
    const publicHook = renderHook(() => usePredictionsRuntime({ active: true, publicOnly: true, skipAlerts: true }));
    mockAccountPublicKey = 'mid1acct';
    publicHook.rerender();
    expect(usePredictionsStore.getState().loaded).toBe(true);
    expect(usePredictionsStore.getState().burners).toHaveLength(1);
    publicHook.unmount();

    const Wrapper = ({ active, children }: { active: boolean; children: React.ReactNode }) =>
      React.createElement(PageActiveContext.Provider, { value: active }, children);
    const inactiveHook = renderHook(() => usePredictionsRuntime(), {
      wrapper: ({ children }) => React.createElement(Wrapper, { active: false, children })
    });
    mockAccountPublicKey = 'mid1other';
    inactiveHook.rerender();
    expect(usePredictionsStore.getState().loaded).toBe(true);
    expect(usePredictionsStore.getState().burners).toHaveLength(1);
    inactiveHook.unmount();
  });

  it('runs full-runtime initial refreshSnapshot and interval polling even when a publicOnly poller is already active or mounts second', async () => {
    jest.useFakeTimers();
    try {
      act(() => {
        usePredictionsStore.setState({
          loaded: true,
          burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
          activeBurnerIndex: 0,
          burnerSnapshots: {}
        });
      });

      const publicFirst = renderHook(() => usePredictionsRuntime({ active: true, publicOnly: true, skipAlerts: true }));
      await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
      expect(mockFetchCh).not.toHaveBeenCalled();

      const fullRuntime = renderHook(() => usePredictionsRuntime());
      await waitFor(() => expect(mockFetchCh).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('20'));

      // Mount another publicOnly hook AFTER fullRuntime so callbacks tail is publicOnly; 15s tick must still poll snapshot!
      const publicSecond = renderHook(() =>
        usePredictionsRuntime({ active: true, publicOnly: true, skipAlerts: true })
      );
      mockFetchCh.mockClear();

      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockFetchCh).toHaveBeenCalledTimes(1);

      publicSecond.unmount();
      fullRuntime.unmount();
      publicFirst.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reuses one shared PredictionVenueClient without WS teardown across parent/child Pulse and Predictions handoffs', async () => {
    jest.useFakeTimers();
    const startTimer = jest.spyOn(globalThis, 'setInterval');
    const clearTimer = jest.spyOn(globalThis, 'clearInterval');
    mockDispose = jest.fn();
    const hydratePrefsSpy = jest.spyOn(usePredictionsStore.getState(), 'hydratePrefs');
    try {
      const HandoffHarness = ({ showChild }: { showChild: boolean }) => {
        const parent = usePredictionsRuntime({ active: !showChild, publicOnly: true, skipAlerts: true });
        const child = usePredictionsRuntime({ active: showChild });
        return { parent, child };
      };

      const { rerender, unmount } = renderHook(({ showChild }) => HandoffHarness({ showChild }), {
        initialProps: { showChild: false }
      });

      await waitFor(() => expect(mockCreateVenueClient).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(1));
      expect(mockDispose).not.toHaveBeenCalled();
      expect(mockResetWs).not.toHaveBeenCalled();

      const initialMarketPoller = startTimer.mock.calls.findIndex(([, delay]) => delay === 15_000);
      expect(initialMarketPoller).toBeGreaterThanOrEqual(0);
      const initialTimer = startTimer.mock.results[initialMarketPoller]!.value;
      rerender({ showChild: true });
      expect(clearTimer).toHaveBeenCalledWith(initialTimer);
      await waitFor(() => expect(hydratePrefsSpy).toHaveBeenCalledTimes(1));
      expect(mockCreateVenueClient).toHaveBeenCalledTimes(1);
      expect(mockDispose).not.toHaveBeenCalled();
      expect(mockResetWs).not.toHaveBeenCalled();

      rerender({ showChild: false });
      await Promise.resolve();
      expect(mockCreateVenueClient).toHaveBeenCalledTimes(1);
      expect(mockDispose).not.toHaveBeenCalled();
      expect(mockResetWs).not.toHaveBeenCalled();
      expect(hydratePrefsSpy).toHaveBeenCalledTimes(1);

      unmount();
      await Promise.resolve();
      expect(mockDispose).toHaveBeenCalledTimes(1);
    } finally {
      hydratePrefsSpy.mockRestore();
      startTimer.mockRestore();
      clearTimer.mockRestore();
      jest.useRealTimers();
    }
  });

  it('resets the idle Predictions socket before the next account polls during a route handoff', async () => {
    const { rerender } = renderHook(
      ({ showChild }: { showChild: boolean }) => {
        usePredictionsRuntime({ active: !showChild, publicOnly: true, skipAlerts: true });
        usePredictionsRuntime({ active: showChild });
      },
      { initialProps: { showChild: false } }
    );
    await waitFor(() => expect(usePredictionsStore.getState().markets).toHaveLength(1));
    expect(mockResetWs).not.toHaveBeenCalled();

    mockAccountPublicKey = 'mid1nextaccount';
    rerender({ showChild: true });

    await waitFor(() => expect(mockFetchMarkets).toHaveBeenCalledTimes(2));
    expect(mockResetWs).toHaveBeenCalledTimes(1);
    expect(mockResetWs.mock.invocationCallOrder[0]).toBeLessThan(mockFetchMarkets.mock.invocationCallOrder[1]!);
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

  it('does not deliver a buffered Predictions fill after the network changes on the same endpoint', async () => {
    jest.useFakeTimers();
    mockAccountPublicKey = 'mid1bufferedfill';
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
    mockAccountPublicKey = 'mid1coalescedfills';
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
