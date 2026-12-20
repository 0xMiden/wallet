import React from 'react';

import { act, render, waitFor } from '@testing-library/react';

import { inStorageTurn } from 'lib/miden/front/storage';
import { TEST_TOKEN_IBTC, testSwapPairsToken } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest } from 'lib/miden/swap/tokens';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { usePerpsStore } from 'lib/perps/store';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import {
  AlertsApiClient,
  accountRefForPublicKey,
  hashPushTokenForState,
  resolveAlertsApiUrl,
  type RegisterDeviceParams,
  type RemoteAlertsEligibilityInput
} from './api-client';
import { ALERT_DEFAULT_SNOOZE_MS, ALERTS_DEVICE_ID_KEY, ALERTS_PENDING_DEEP_LINK_KEY } from './constants';
import {
  dispatchAlertEvent,
  registerPlatformNotificationSink,
  registerUnreadBadgeUpdater,
  settlePendingOsSnoozes,
  waitForOsSnoozeClaims
} from './dispatcher';
import { deterministicNotificationId, evaluateSpotPriceRule } from './engine';
import { clearPendingAlertDeepLink, consumePendingAlertDeepLink, setPendingAlertDeepLink } from './pending-deep-link';
import { buildAlertScopeKey, flushAlertsPersistence, useAlertsStore } from './store';
import {
  buildEffectiveSyncRules,
  evaluateActivePerpsMarketRules,
  evaluateActivePredictionMarketRules,
  evaluateActiveSpotRules,
  useAlertsCoordinator
} from './useAlertsCoordinator';

const mockExtensionStorage = new Map<string, unknown>();
const mockExtensionListeners = new Set<(changes: Record<string, unknown>, area: string) => void>();

jest.mock('webextension-polyfill', () => {
  const mock = jest.requireActual('../../../__mocks__/webextension-polyfill').default;
  const storage = {
    local: {
      get: async (keys: string[]) => Object.fromEntries(keys.map(key => [key, mockExtensionStorage.get(key)])),
      set: async (values: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(values)) mockExtensionStorage.set(key, value);
      },
      remove: async (keys: string[]) => {
        for (const key of keys) mockExtensionStorage.delete(key);
      }
    },
    onChanged: {
      addListener: (listener: (changes: Record<string, unknown>, area: string) => void) => {
        mockExtensionListeners.add(listener);
      },
      removeListener: (listener: (changes: Record<string, unknown>, area: string) => void) => {
        mockExtensionListeners.delete(listener);
      }
    }
  };
  const browser = { ...mock, storage };
  return { ...browser, __esModule: true, default: browser };
});

const mockRegisterDevice = jest.fn(async (..._args: unknown[]) => ({ registered: true, deviceId: 'dev_1' }));
const mockUnregisterDevice = jest.fn(async (..._args: unknown[]) => true);
const mockSyncRules = jest.fn(async (..._args: unknown[]) => ({ synced: 0 }));
const mockPauseRule = jest.fn(async (..._args: unknown[]) => ({ applied: true }));
const mockSnoozeRuleOutcome = jest.fn<Promise<'applied'>, unknown[]>();
const mockFetchInbox = jest.fn<Promise<{ items: unknown[]; profileId?: string }>, unknown[]>(async () => ({
  items: [],
  profileId: 'prof_1'
}));
const mockAckInbox = jest.fn(async (..._args: unknown[]) => true);
const remoteOrigin = (accountPublicKey = 'pk_coord') => ({
  accountRef: accountRefForPublicKey(accountPublicKey),
  originNetwork: 'mainnet'
});
const mockClearSession = jest.fn();
const mockDecrypt = jest.fn(async (..._args: unknown[]) => ({
  detailedTitle: 'Decrypted Alert',
  detailedBody: 'Margin low',
  route: '/perps/position/BTC?action=add-margin'
}));
const mockNavigate = jest.fn();
const mockFetchAllMids = jest.fn<Promise<Record<string, string>>, []>(async () => ({ BTC: '90000' }));
const emptyPerpsMarketContexts = { meta: { universe: [] }, assetCtxs: [], markets: [] };
const mockFetchMetaAndAssetCtxs = jest
  .fn<ReturnType<PerpsInfoClient['fetchMetaAndAssetCtxs']>, []>()
  .mockResolvedValue(emptyPerpsMarketContexts);
const mockFetchBurnerSnap = jest.fn(async () => ({
  snapshot: {
    burnerIndex: 0,
    accountValueUsd: '1000',
    spotUsdcUsd: '0',
    openOrders: [],
    clearinghouse: {
      assetPositions: [{ position: { coin: 'BTC', szi: '1', entryPx: '95000', liquidationPx: '88000' } }]
    }
  }
}));
const mockPredDispose = jest.fn();
const mockPredFetchMarkets = jest.fn<
  Promise<{ outcomes: Array<{ outcomeId: number; title: string; yesPx: string }>; groups: unknown[] }>,
  []
>(async () => ({
  outcomes: [{ outcomeId: 5, title: 'Cut', yesPx: '0.7' }],
  groups: []
}));
const mockPredFetchBurner = jest.fn(async () => ({
  snapshot: {
    burnerIndex: 0,
    address: '0x0',
    spotWithdrawableUsd: '0',
    outcomeSharesValueUsd: '10',
    openOrders: [],
    holdings: [
      {
        outcomeId: 5,
        side: 0,
        shares: '10',
        markPx: '1',
        marketValueUsd: '10',
        settled: { outcomeId: 5, settledPxBySide: ['1', '0'] }
      }
    ]
  }
}));

let mockReady = true;
let mockPerpsAvailState: 'available' | 'unavailable' = 'unavailable';
let mockPredOpen = false;
let mockNetwork: 'mainnet' | 'testnet' = 'mainnet';
let mockPredIncludeDispose = true;
const mockPredWsReset = jest.fn();
const perpsSource = { apiUrl: 'https://perps.example', wsUrl: 'wss://perps.example/ws' };
const predictionsApiUrl = 'https://pred.example';
let mockSnapshot: any = {
  status: 'ready',
  network: 'mainnet',
  config: {
    supportedEvmChains: {},
    features: { alertsPush: true, perps: true, predictions: true },
    perps: { apiUrl: perpsSource.apiUrl, wsBaseUrl: perpsSource.wsUrl },
    predictions: { venue: 'hyperliquid-hip4', apiUrl: predictionsApiUrl },
    alerts: {
      serviceUrl: 'https://alerts.bread.example',
      platforms: { ios: true, android: true, extension: true, desktop: true }
    }
  }
};

let mockIsMobile = false;
let mockCachedPushToken: string | null = null;
let mockSpotPriceAssets: Map<string, string> | undefined;
const mockRegisterMobileToken = jest.fn(async () => ({ token: 'apns_tok_init', supported: true }));
let pushRefreshSubscriber: ((tok: string) => void) | null = null;

jest.mock('lib/token-list/runtime', () => {
  const actual = jest.requireActual<typeof import('lib/token-list/runtime')>('lib/token-list/runtime');
  return {
    ...actual,
    peekTokenPriceAssets: (network: string) => mockSpotPriceAssets ?? actual.peekTokenPriceAssets(network)
  };
});

jest.mock('lib/platform', () => ({
  isMobile: () => mockIsMobile,
  isDesktop: () => Boolean((globalThis as { __mockCoordIsDesktop?: boolean }).__mockCoordIsDesktop),
  isExtension: () => Boolean((globalThis as { __mockCoordIsExtension?: boolean }).__mockCoordIsExtension)
}));
jest.mock('lib/mobile/native-notifications', () => ({
  getCachedMobilePushToken: () => mockCachedPushToken,
  registerForMobilePushToken: () => mockRegisterMobileToken(),
  subscribeMobilePushTokenRefresh: (cb: (tok: string) => void) => {
    pushRefreshSubscriber = cb;
    return () => {
      pushRefreshSubscriber = null;
    };
  }
}));
jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ ready: mockReady })
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => mockNetwork,
  getEffectiveRpcUrl: () => `https://rpc.${mockNetwork}.example`
}));
jest.mock('lib/woozie', () => ({
  navigate: (...args: unknown[]) => mockNavigate(...args)
}));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => mockSnapshot
}));
jest.mock('lib/remote-config/runtime', () => ({
  ...jest.requireActual('lib/remote-config/runtime'),
  getBridgeConfigSnapshot: () => mockSnapshot
}));
jest.mock('lib/remote-config/availability', () => ({
  detectPerpsPlatform: () => 'extension',
  perpsTradeAvailability: () => ({ state: mockPerpsAvailState, reason: 'disabled' }),
  perpsCloseOnlyAvailability: () => ({ state: mockPerpsAvailState, reason: 'disabled' }),
  resolvePredictionsAvailability: () => ({ canOpenPredictions: mockPredOpen })
}));
jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: () => ({
    fetchAllMids: () => mockFetchAllMids(),
    fetchMetaAndAssetCtxs: () => mockFetchMetaAndAssetCtxs()
  })
}));
jest.mock('lib/perps/use-perps-exposure-bootstrap', () => ({
  fetchBurnerAccountSnapshot: () => mockFetchBurnerSnap()
}));
jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: () => ({})
}));
jest.mock('lib/predictions/use-predictions-exposure-bootstrap', () => ({
  fetchPredictionBurnerAccountSnapshot: (...args: unknown[]) =>
    (mockPredFetchBurner as (...a: unknown[]) => unknown)(...args)
}));
jest.mock('lib/predictions/venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: () => {
    const base = {
      fetchMarkets: () => mockPredFetchMarkets(),
      getWsConnection: () => ({ reset: mockPredWsReset })
    };
    return mockPredIncludeDispose ? { ...base, dispose: () => mockPredDispose() } : base;
  }
}));
jest.mock('./api-client', () => {
  const actual = jest.requireActual('./api-client');
  return {
    ...actual,
    decryptRemoteAlertPayload: (...args: unknown[]) => mockDecrypt(...args),
    sharedAlertsApiClient: {
      registerDevice: (...args: unknown[]) => mockRegisterDevice(...args),
      unregisterDevice: (...args: unknown[]) => mockUnregisterDevice(...args),
      syncRules: (...args: unknown[]) => mockSyncRules(...args),
      pauseRule: (...args: unknown[]) => mockPauseRule(...args),
      snoozeRuleOutcome: (...args: unknown[]) => mockSnoozeRuleOutcome(...args),
      fetchInbox: (...args: unknown[]) => mockFetchInbox(...args),
      ackInbox: (...args: unknown[]) => mockAckInbox(...args),
      clearSession: () => mockClearSession(),
      getProfileId: () => 'prof_1'
    }
  };
});

function CoordinatorHarness() {
  useAlertsCoordinator();
  return null;
}

describe('useAlertsCoordinator', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSnoozeRuleOutcome.mockReset().mockResolvedValue('applied');
    mockUnregisterDevice.mockReset().mockResolvedValue(true);
    mockRegisterDevice.mockReset().mockImplementation(async (rawContext, rawParams) => {
      const context = rawContext as RemoteAlertsEligibilityInput;
      const params = rawParams as RegisterDeviceParams;
      const preferences = useAlertsStore.getState().preferences;
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: resolveAlertsApiUrl(context.remoteConfig, context.platform) ?? undefined,
        deviceId: 'dev_1',
        registrationId: null,
        registeredAccountPublicKey: params.accountPublicKey,
        registeredNetwork: params.network,
        lastSyncedPrivacyMode: preferences.privacyMode,
        lastSyncedQuietHoursJson: JSON.stringify(preferences.quietHours),
        lastSyncedCategoriesJson: params.categories ? JSON.stringify(params.categories) : undefined
      });
      return { registered: true, deviceId: 'dev_1' };
    });
    mockFetchInbox.mockReset().mockResolvedValue({ items: [], profileId: 'prof_1' });
    mockPredIncludeDispose = true;
    mockPerpsAvailState = 'unavailable';
    mockPredOpen = false;
    mockReady = true;
    mockIsMobile = false;
    delete (globalThis as { __mockCoordIsDesktop?: boolean }).__mockCoordIsDesktop;
    mockCachedPushToken = null;
    pushRefreshSubscriber = null;
    localStorage.clear();
    mockExtensionStorage.clear();
    useAlertsStore.getState().reset();
    registerPlatformNotificationSink(null);
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'pk_coord', name: 'Main' } as any,
      tokenPrices: {
        MIDEN: { price: 1.5, change24h: 0.1, percentageChange24h: 5, kind: 'market' }
      },
      tokenPricesStatus: 'ready'
    });
  });

  function seedSpotQuoteRules() {
    const faucetId = TEST_TOKEN_IBTC.faucetId;
    const store = useAlertsStore.getState();
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const identity = { accountPublicKey: 'pk_coord', network: 'mainnet', category: 'prices' } as const;
    const price = store.addRule({
      ...identity,
      kind: 'spot_price_target',
      params: { tokenId: faucetId, symbol: 'BTC', direction: 'above', targetPrice: '150' }
    });
    const move = store.addRule({
      ...identity,
      kind: 'spot_pct_move_24h',
      params: { tokenId: faucetId, symbol: 'BTC', direction: 'up', thresholdPct: 10 }
    });
    const ticker = store.addRule({
      ...identity,
      kind: 'spot_price_target',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '150' }
    });
    const legacy = store.addRule({
      ...identity,
      kind: 'spot_price_target',
      params: { tokenId: 'MIDEN', symbol: 'MIDEN', direction: 'above', targetPrice: '1' }
    });
    const now = Date.now();
    useWalletStore.setState({
      tokenPricesStatus: 'ready',
      tokenPrices: {
        BTC: { price: 100, change24h: 1, percentageChange24h: 1, kind: 'market' },
        ETH: { price: 200, change24h: 40, percentageChange24h: 20, kind: 'market' },
        MIDEN: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' }
      }
    });
    return { faucetId, store, scope, identity, price, move, ticker, legacy, now };
  }

  it('uses the current faucet quote for remote sync', () => {
    _setSwapTokensForTest([{ ...TEST_TOKEN_IBTC, priceSymbol: 'ETH' }]);
    try {
      const { faucetId, store, scope, identity, price, move, ticker, legacy } = seedSpotQuoteRules();
      const savedRules = useAlertsStore.getState().rulesByScope[scope] ?? [];
      const remote = buildEffectiveSyncRules({
        allRules: savedRules,
        preferences: store.preferences,
        accountPublicKey: identity.accountPublicKey,
        network: identity.network,
        perpsBurners: [],
        predictionsBurners: [],
        predictionsBurnerSnapshots: {}
      });
      expect(Object.fromEntries(remote.map(rule => [rule.id, rule.params]))).toMatchObject({
        [price.id]: { tokenId: faucetId, symbol: 'ETH' },
        [move.id]: { tokenId: faucetId, symbol: 'ETH' },
        [ticker.id]: { symbol: 'BTC' },
        [legacy.id]: { tokenId: 'MIDEN', symbol: 'MIDEN' }
      });
      expect(savedRules.find(rule => rule.id === price.id)?.params).toMatchObject({
        tokenId: faucetId,
        symbol: 'BTC'
      });
      expect(remote.find(rule => rule.id === ticker.id)?.params).not.toHaveProperty('tokenId');
    } finally {
      _setSwapTokensForTest(undefined);
    }
  });

  it('uses the current faucet quote for local firing', async () => {
    _setSwapTokensForTest([{ ...TEST_TOKEN_IBTC, priceSymbol: 'ETH' }]);
    try {
      const { scope, price, move, legacy, now } = seedSpotQuoteRules();
      evaluateActiveSpotRules(scope, now);
      await waitFor(() => {
        const items = useAlertsStore.getState().inboxByScope[scope];
        expect(items?.map(item => item.ruleId).sort()).toEqual([price.id, move.id, legacy.id].sort());
      });
    } finally {
      _setSwapTokensForTest(undefined);
    }
  });

  it('keeps stale spot observations from firing after the price list refreshes', async () => {
    _setSwapTokensForTest([{ ...TEST_TOKEN_IBTC, priceSymbol: 'ETH' }]);
    try {
      const { scope, price, move, legacy, now } = seedSpotQuoteRules();
      const { tokenPrices } = useWalletStore.getState();
      const eth = tokenPrices.ETH!;
      useWalletStore.setState({
        tokenPrices: { ...tokenPrices, ETH: { ...eth, observedAt: now - 120_000 } }
      });

      await act(async () => evaluateActiveSpotRules(scope, now, now));
      expect(useAlertsStore.getState().inboxByScope[scope]?.map(item => item.ruleId)).toEqual([legacy.id]);

      useWalletStore.setState({
        tokenPrices: { ...tokenPrices, ETH: { ...eth, observedAt: now } }
      });
      await act(async () => evaluateActiveSpotRules(scope, now, now));
      expect(
        useAlertsStore
          .getState()
          .inboxByScope[scope]?.map(item => item.ruleId)
          .sort()
      ).toEqual([price.id, move.id, legacy.id].sort());
    } finally {
      _setSwapTokensForTest(undefined);
    }
  });

  it.each([
    { pairing: 'unlisted', network: 'mainnet', quoteState: 'unlisted' },
    { pairing: 'provider outage', network: 'mainnet', quoteState: 'unknown' },
    { pairing: 'other network', network: 'testnet', quoteState: 'unknown' }
  ])('classifies a missing faucet mapping in the $pairing case', ({ pairing, network, quoteState }) => {
    const previous = mockSnapshot;
    mockSpotPriceAssets = new Map();
    try {
      const unlisted = testSwapPairsToken({ ...TEST_TOKEN_IBTC, priceSymbol: undefined });
      mockSnapshot = {
        ...previous,
        config: { ...previous.config, swap: { etaUrl: 'https://swap.example' } },
        derived: {
          swap: {
            pairs:
              pairing === 'provider outage'
                ? { state: 'error', message: 'Mock solver unavailable' }
                : { state: 'ok', value: { tokens: [unlisted], pairs: [] } }
          }
        }
      };
      const store = useAlertsStore.getState();
      const rule = store.addRule({
        accountPublicKey: 'pk_coord',
        network,
        category: 'prices',
        kind: 'spot_price_target',
        params: { tokenId: TEST_TOKEN_IBTC.faucetId, symbol: 'BTC', direction: 'above', targetPrice: '150' }
      });
      const [projected] = buildEffectiveSyncRules({
        allRules: [rule],
        preferences: store.preferences,
        accountPublicKey: 'pk_coord',
        network: 'mainnet',
        perpsBurners: [],
        predictionsBurners: [],
        predictionsBurnerSnapshots: {}
      });
      expect(projected).toMatchObject({
        id: rule.id,
        armRevision: rule.armRevision,
        params: { ...rule.params, quoteState }
      });
      expect(rule.params).not.toHaveProperty('quoteState');
    } finally {
      mockSpotPriceAssets = undefined;
      mockSnapshot = previous;
    }
  });

  function addSavedPriceRules(accountPublicKey: string, count: number) {
    const store = useAlertsStore.getState();
    return Array.from({ length: count }, (_, index) =>
      store.addRule({
        id: `saved_${accountPublicKey}_${index}`,
        accountPublicKey,
        network: 'mainnet',
        kind: 'spot_price_target',
        category: 'prices',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
      })
    );
  }

  it('retries pending Snoozes on native polls with an empty inbox', async () => {
    jest.useFakeTimers();
    mockIsMobile = true;
    useAlertsStore.setState({ hydrated: true });
    const store = useAlertsStore.getState();
    store.setPreferences({ enabled: true, remotePushOptIn: true });
    const pushToken = 'apns_snooze_fixture';
    mockCachedPushToken = pushToken;
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const eventId = 'watch_snooze_event';
    const ruleId = 'watch_snooze_rule';
    const armRevision = 9;
    let retryAt = 0;
    mockSnoozeRuleOutcome
      .mockRejectedValueOnce(new Error('Temporarily unavailable'))
      .mockImplementationOnce(async () => {
        retryAt = Date.now();
        return 'applied';
      });
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);

      const tappedAt = Date.now();
      await act(async () => {
        store.setRemoteSyncState({
          registrationId: 'reg_snooze_fixture',
          pushTokenHash: hashPushTokenForState(detectPerpsPlatform(), pushToken)
        });
        store.recordInboxItem(scope, {
          id: eventId,
          notificationId: 123,
          dedupKey: eventId,
          ruleId,
          ruleArmRev: armRevision,
          kind: 'perps_fill',
          category: 'perps',
          severity: 'normal',
          accountPublicKey: 'pk_coord',
          network: 'mainnet',
          redactedTitle: 'Bread',
          redactedBody: 'Open Bread',
          detailedTitle: 'Order filled',
          detailedBody: 'Order filled',
          route: '/alerts',
          createdAt: tappedAt - 1_000
        });
        await flushAlertsPersistence();
        await settlePendingOsSnoozes({ eventId, ruleId, scope, tappedAt });
        await waitForOsSnoozeClaims();
      });
      expect(mockSnoozeRuleOutcome).toHaveBeenCalledTimes(1);
      expect(useAlertsStore.getState().osSnoozeIntents[eventId]).toMatchObject({ tappedAt });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(60_100);
        await waitForOsSnoozeClaims();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(2);
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockSnoozeRuleOutcome).toHaveBeenCalledTimes(2);
      expect(retryAt).toBeGreaterThan(tappedAt);
      expect(mockSnoozeRuleOutcome).toHaveBeenLastCalledWith(
        expect.any(Object),
        ruleId,
        ALERT_DEFAULT_SNOOZE_MS - (retryAt - tappedAt),
        undefined,
        armRevision,
        undefined,
        tappedAt + ALERT_DEFAULT_SNOOZE_MS
      );
      expect(useAlertsStore.getState().osSnoozeIntents[eventId]).toMatchObject({ tappedAt, settled: true });
    } finally {
      view.unmount();
      jest.useRealTimers();
    }
  });

  it('pauses a synced rule without sending a truncated snapshot when the profile exceeds capacity', async () => {
    jest.useFakeTimers();
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
    const [existing] = addSavedPriceRules('pk_coord', 50);
    addSavedPriceRules('pk_other_account', 1);
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });

      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);
      expect(mockSyncRules.mock.calls.length).toBe(0);
      expect(useAlertsStore.getState().remoteSyncState.lastError).toMatch(/rule.*limit|50.*rule/i);
      expect(mockPauseRule).not.toHaveBeenCalled();
      const scope = buildAlertScopeKey('pk_coord', 'mainnet');
      const registrationId = 'reg_pause_fixture';
      await act(async () => {
        useAlertsStore.getState().setRemoteSyncState({ registrationId, lastSyncAt: Date.now() - 1 });
        useAlertsStore.getState().toggleRuleStatus(scope, existing!.id);
        await flushAlertsPersistence();
        await jest.advanceTimersByTimeAsync(60_100);
      });
      const paused = useAlertsStore.getState().rulesByScope[scope]?.find(rule => rule.id === existing!.id);
      expect(paused).toMatchObject({ status: 'paused', clientRevision: expect.any(Number) });
      expect(mockPauseRule).toHaveBeenCalledWith(expect.any(Object), existing!.id, {
        deviceId: 'dev_1',
        registrationId,
        clientRevision: paused?.clientRevision
      });
      expect(mockSyncRules).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      jest.useRealTimers();
    }
  });

  it('R5 rule sync preserves saved rules ahead of Watch and excludes disabled and deleted rules', async () => {
    jest.useFakeTimers();
    const initialPerps = usePerpsStore.getState();
    usePerpsStore.setState({
      loaded: true,
      burnerLoadError: null,
      hydratedAccountPublicKey: 'pk_coord',
      hydratedApiUrl: mockSnapshot.config.perps.apiUrl,
      burners: [{ index: 0, address: `0x${'a'.repeat(40)}` }] as typeof initialPerps.burners
    });
    useAlertsStore.setState({ hydrated: true });
    const store = useAlertsStore.getState();
    store.setPreferences({ enabled: true, remotePushOptIn: true, burnerWatchOptIn: true, noteTagWakeupOptIn: false });
    const disabled = store.addRule({
      id: 'disabled_notetag',
      accountPublicKey: 'pk_coord',
      network: 'mainnet',
      kind: 'miden_notetag_wakeup',
      category: 'wallet',
      params: { prefix: 7, bitLength: 14 }
    });
    const [removed, ...savedA] = addSavedPriceRules('pk_coord', 49);
    const savedB = addSavedPriceRules('pk_other_account', 1);
    const savedIds = [...savedA, ...savedB].map(rule => rule.id);
    const rulesSynced = () => (mockSyncRules.mock.calls.at(-1)?.[1] ?? []) as Array<{ id: string }>;
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      expect(mockSyncRules).toHaveBeenCalledTimes(1);
      const firstIds = rulesSynced().map(rule => rule.id);
      expect(firstIds.sort()).toEqual([...savedIds, removed!.id].sort());

      act(() => {
        store.deleteRule(buildAlertScopeKey('pk_coord', 'mainnet'), removed!.id);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      const next = rulesSynced().map(rule => rule.id);
      expect(mockSyncRules).toHaveBeenCalledTimes(2);
      expect(next.filter(id => !id.startsWith('watch_')).sort()).toEqual(savedIds.sort());
      expect(next.filter(id => id.startsWith('watch_'))).toEqual([expect.stringMatching(/^watch_pm_/)]);
      expect(next).not.toContain(disabled.id);
    } finally {
      view.unmount();
      usePerpsStore.setState(initialPerps);
      jest.useRealTimers();
    }
  });

  it('syncs extension rules without fetching or acknowledging the background-owned inbox', async () => {
    const platform = globalThis as { __mockCoordIsExtension?: boolean };
    platform.__mockCoordIsExtension = true;
    jest.useFakeTimers();
    try {
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      useAlertsStore.getState().addRule({
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { symbol: 'MIDEN', direction: 'above', targetPrice: '999' }
      });
      const { unmount } = render(<CoordinatorHarness />);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });

      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockSyncRules).toHaveBeenCalledTimes(1);
      expect(mockFetchInbox).not.toHaveBeenCalled();
      expect(mockAckInbox).not.toHaveBeenCalled();
      unmount();
    } finally {
      jest.useRealTimers();
      delete platform.__mockCoordIsExtension;
    }
  });

  it('reconciles saved category permissions on startup for an older device registration', async () => {
    jest.useFakeTimers();
    const { preferences } = useAlertsStore.getState();
    const categories = { ...preferences.categories, prices: false };
    useAlertsStore.getState().setPreferences({ remotePushOptIn: true, categories });
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setRemoteSyncState({
      profileRegistered: true,
      deviceId: 'dev_1',
      registrationId: null,
      registeredAccountPublicKey: 'pk_coord',
      registeredEndpoint: resolveAlertsApiUrl(mockSnapshot, 'extension') ?? undefined,
      lastSyncedPrivacyMode: preferences.privacyMode,
      lastSyncedQuietHoursJson: JSON.stringify(preferences.quietHours)
    });
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockRegisterDevice).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ categories }));
      view.unmount();
      const restarted = render(<CoordinatorHarness />);
      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(400);
        });
        expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      } finally {
        restarted.unmount();
      }
    } finally {
      view.unmount();
      jest.useRealTimers();
    }
  });

  it('evaluates spot price rules with zero network requests when remote push is opted out', async () => {
    const sink = jest.fn();
    registerPlatformNotificationSink(sink);

    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().addRule({
      id: 'spot_rule_1',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { symbol: 'MIDEN', direction: 'above', targetPrice: '1.2', tokenId: 'MIDEN' }
    });

    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    // Stale quote (>60s) must NOT trigger rule
    evaluateActiveSpotRules(scope, Date.now() - 120_000);
    expect(sink).not.toHaveBeenCalled();

    // Fresh quote triggers cleanly
    await act(async () => evaluateActiveSpotRules(scope, Date.now()));

    expect(sink).toHaveBeenCalledTimes(1);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]!.status).toBe('triggered');
    expect(useAlertsStore.getState().inboxByScope[scope]).toHaveLength(1);

    render(<CoordinatorHarness />);
    await act(async () => {
      await new Promise(r => setTimeout(r, 450));
    });
    // remotePushOptIn defaults false -> ZERO backend auth/device/rule calls!
    expect(mockRegisterDevice).not.toHaveBeenCalled();
    expect(mockSyncRules).not.toHaveBeenCalled();
  });

  it('registers device + syncs rules when remote push opted in, and unregisters upon opt-out', async () => {
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ remotePushOptIn: true, privacyMode: 'private' });

    render(<CoordinatorHarness />);
    await waitFor(() => expect(mockRegisterDevice).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockSyncRules).toHaveBeenCalledTimes(1));

    // Flip privacyMode to rich -> triggers re-registration when store reflects previous register
    act(() => {
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: 'https://alerts.bread.example',
        registeredAccountPublicKey: 'pk_coord',
        deviceId: 'dev_1',
        lastSyncedPrivacyMode: 'private'
      });
      useAlertsStore.getState().setPreferences({ privacyMode: 'rich' });
    });
    await waitFor(() => expect(mockRegisterDevice).toHaveBeenCalledTimes(2));

    // Turn off remotePushOptIn -> cleanly unregisters device
    act(() => {
      useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
    });
    await waitFor(() => expect(mockUnregisterDevice).toHaveBeenCalledTimes(1));

    // Non-crashing calls when Perps / Predictions stores empty
    evaluateActivePerpsMarketRules(buildAlertScopeKey('pk_coord', 'mainnet'));
    evaluateActivePredictionMarketRules(buildAlertScopeKey('pk_coord', 'mainnet'));
  });

  it.each(['unmount', 'opt out'] as const)('handles an in-flight device registration after %s', async transition => {
    jest.useFakeTimers();
    const deviceId = 'dev_pending';
    const requests: string[] = [];
    let finishPut!: () => void;
    const put = new Promise<void>(resolve => {
      finishPut = resolve;
    });
    const client = new AlertsApiClient({
      signer: {
        getPublicKey: async () => 'fixture-key',
        signLogin: async () => 'fixture-signature',
        getE2eePublicKey: async () => 'fixture-e2ee',
        decryptEnvelope: async () => null
      },
      fetchImpl: async (input, init) => {
        const { pathname } = new URL(String(input));
        requests.push(`${init?.method} ${pathname}`);
        let payload: unknown = { deleted: true };
        if (pathname === '/v1/auth/nonce') payload = { nonce: 'fixture-nonce' };
        if (pathname === '/v1/auth/login') {
          payload = { accessToken: 'fixture-token', expiresIn: 600, profileId: 'fixture-profile' };
        }
        if (pathname === '/v1/devices' && init?.method === 'PUT') {
          await put;
          payload = { registrationId: 'reg_pending' };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) } as Response;
      }
    });
    mockRegisterDevice.mockImplementation((...args) =>
      client.registerDevice(...(args as Parameters<AlertsApiClient['registerDevice']>)).then(result => ({
        registered: result.registered,
        deviceId: result.deviceId ?? ''
      }))
    );
    await getStorageProvider().set({ [ALERTS_DEVICE_ID_KEY]: deviceId });
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
    useAlertsStore.setState({ hydrated: true });
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      expect(requests).toContain('PUT /v1/devices');

      if (transition === 'unmount') view.unmount();
      else act(() => useAlertsStore.getState().setPreferences({ remotePushOptIn: false }));

      await act(async () => {
        finishPut();
        await jest.advanceTimersByTimeAsync(2_000);
      });
      expect(mockSyncRules).not.toHaveBeenCalled();
      expect(mockFetchInbox).not.toHaveBeenCalled();
      const optedOut = transition === 'opt out';
      expect(requests.includes(`DELETE /v1/devices/${deviceId}`)).toBe(optedOut);
      expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
        profileRegistered: !optedOut,
        ...(!optedOut ? { deviceId, registrationId: 'reg_pending' } : {})
      });
    } finally {
      finishPut();
      view.unmount();
      jest.useRealTimers();
    }
  });

  describe('retiring alerts devices across endpoints', () => {
    const endpointA = 'https://retire-alerts-a.example';
    const endpointB = 'https://retire-alerts-b.example';
    const deviceA = 'dev_retired_a';

    async function setupRotation() {
      const deletes: { endpoint: string; deviceId: string }[] = [];
      const remoteDevices = new Map<string, string>();
      let oldHostAvailable = false;
      let registration = 0;
      const json = (payload: unknown, status = 200) =>
        ({ ok: status === 200, status, text: async () => JSON.stringify(payload) }) as Response;
      const fetchImpl: typeof fetch = async (input, init) => {
        const { origin, pathname } = new URL(String(input));
        if (pathname === '/v1/auth/nonce') return json({ nonce: 'fixture-nonce' });
        if (pathname === '/v1/auth/login') {
          return json({ accessToken: 'fixture-token', expiresIn: 600, profileId: 'fixture-profile' });
        }
        if (init?.method === 'PUT' && pathname === '/v1/devices') {
          const { deviceId } = JSON.parse(String(init.body)) as { deviceId: string };
          const registrationId = 'fixture-registration-' + ++registration;
          remoteDevices.set(origin + '/' + deviceId, registrationId);
          return json({ registrationId });
        }
        if (init?.method === 'DELETE' && pathname.startsWith('/v1/devices/')) {
          const deviceId = pathname.slice('/v1/devices/'.length);
          deletes.push({ endpoint: origin, deviceId });
          if (origin === endpointA && !oldHostAvailable) return json({}, 503);
          remoteDevices.delete(origin + '/' + deviceId);
          return json({ deleted: true });
        }
        return json({});
      };
      const client = new AlertsApiClient({
        signer: {
          getPublicKey: async () => 'fixture-key',
          signLogin: async () => 'fixture-signature',
          getE2eePublicKey: async () => 'fixture-e2ee',
          decryptEnvelope: async () => null
        },
        fetchImpl,
        sleepMs: async () => {}
      });
      const prefs = useAlertsStore.getState().preferences;
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
      useAlertsStore.setState({ hydrated: true });
      const oldSnapshot = mockSnapshot;
      const setEndpoint = (serviceUrl: string) => {
        mockSnapshot = {
          ...oldSnapshot,
          config: { ...oldSnapshot.config, alerts: { ...oldSnapshot.config.alerts, serviceUrl } }
        };
      };
      setEndpoint(endpointA);
      await getStorageProvider().set({ [ALERTS_DEVICE_ID_KEY]: deviceA });
      await expect(
        client.registerDevice(
          {
            remoteConfig: mockSnapshot,
            preferences: { ...prefs, enabled: true, remotePushOptIn: true },
            platform: 'extension'
          },
          { privacyMode: prefs.privacyMode, accountPublicKey: 'pk_coord' }
        )
      ).resolves.toMatchObject({ registered: true, deviceId: deviceA });
      mockRegisterDevice.mockImplementation((...args) =>
        client.registerDevice(...(args as Parameters<AlertsApiClient['registerDevice']>)).then(result => ({
          registered: result.registered,
          deviceId: result.deviceId ?? ''
        }))
      );
      mockUnregisterDevice.mockImplementation((...args) =>
        client.unregisterDevice(...(args as Parameters<AlertsApiClient['unregisterDevice']>))
      );
      setEndpoint(endpointB);
      return {
        deletes,
        remoteDevices,
        setEndpoint,
        recoverOldHost: () => {
          oldHostAvailable = true;
        },
        restoreSnapshot: () => {
          mockSnapshot = oldSnapshot;
        }
      };
    }

    it('removes the current device while the previous host cleanup fails, then retries that previous host', async () => {
      jest.useFakeTimers();
      const fixture = await setupRotation();
      const view = render(<CoordinatorHarness />);
      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
        });
        const active = useAlertsStore.getState().remoteSyncState;
        expect(active).toMatchObject({ profileRegistered: true, registeredEndpoint: endpointB });
        expect(active.deviceId).not.toBe(deviceA);
        expect(fixture.deletes).toContainEqual({ endpoint: endpointA, deviceId: deviceA });
        expect(fixture.remoteDevices.has(endpointA + '/' + deviceA)).toBe(true);

        act(() => useAlertsStore.getState().setPreferences({ remotePushOptIn: false }));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
        });
        expect(fixture.deletes).toContainEqual({ endpoint: endpointB, deviceId: active.deviceId });
        expect(fixture.remoteDevices.has(endpointB + '/' + active.deviceId)).toBe(false);
        expect(fixture.remoteDevices.has(endpointA + '/' + deviceA)).toBe(true);

        fixture.recoverOldHost();
        await act(async () => {
          await jest.advanceTimersByTimeAsync(65_000);
        });
        expect(fixture.remoteDevices.has(endpointA + '/' + deviceA)).toBe(false);
        expect(fixture.deletes).not.toContainEqual({ endpoint: endpointB, deviceId: deviceA });
      } finally {
        view.unmount();
        fixture.restoreSnapshot();
        jest.useRealTimers();
      }
    });

    it('keeps the replacement alive when retrying a cleanup for a prior same-host device', async () => {
      jest.useFakeTimers();
      const fixture = await setupRotation();
      const view = render(<CoordinatorHarness />);
      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
        });
        expect(fixture.deletes).toContainEqual({ endpoint: endpointA, deviceId: deviceA });
        await getStorageProvider().set({ [ALERTS_DEVICE_ID_KEY]: deviceA });
        fixture.setEndpoint(endpointA);
        view.rerender(<CoordinatorHarness />);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
        });
        expect(useAlertsStore.getState().remoteSyncState.registeredEndpoint).toBe(endpointA);
        const replacement = useAlertsStore.getState().remoteSyncState;
        expect(fixture.remoteDevices.get(endpointA + '/' + replacement.deviceId)).toBe(replacement.registrationId);

        fixture.recoverOldHost();
        await act(async () => {
          await jest.advanceTimersByTimeAsync(65_000);
        });
        expect(Array.from(fixture.remoteDevices.keys()).filter(key => key.startsWith(endpointA + '/'))).toEqual([
          endpointA + '/' + replacement.deviceId
        ]);
        expect(fixture.remoteDevices.get(endpointA + '/' + replacement.deviceId)).toBe(replacement.registrationId);
      } finally {
        view.unmount();
        fixture.restoreSnapshot();
        jest.useRealTimers();
      }
    });
  });

  it('retries the pending device deletion after restoring an opted-out wallet', async () => {
    jest.useFakeTimers();
    const deviceId = 'dev_consent_1';
    const restoredState = {
      ...useAlertsStore.getState().remoteSyncState,
      profileRegistered: false,
      registeredEndpoint: 'https://alerts.bread.example',
      deviceId,
      pendingUnregisterDeviceId: deviceId
    };
    useAlertsStore.setState({ hydrated: true, remoteSyncState: restoredState });
    mockUnregisterDevice.mockRejectedValueOnce(new Error('temporarily unavailable'));
    const { unmount } = render(<CoordinatorHarness />);

    try {
      await act(async () => {});
      expect(mockUnregisterDevice).toHaveBeenCalledTimes(1);
      expect(useAlertsStore.getState().remoteSyncState).toMatchObject({ pendingUnregisterDeviceId: deviceId });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(60_000);
      });
      expect(mockUnregisterDevice.mock.calls.map(([, target]) => target)).toEqual([deviceId, deviceId]);
      expect(useAlertsStore.getState().remoteSyncState).not.toMatchObject({ pendingUnregisterDeviceId: deviceId });
      expect(mockRegisterDevice).not.toHaveBeenCalled();
    } finally {
      unmount();
      mockUnregisterDevice.mockReset().mockResolvedValue(true);
      jest.useRealTimers();
    }
  });

  it('cleans up a late pending device registration after opting out', async () => {
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ remotePushOptIn: false });

    render(<CoordinatorHarness />);
    await act(async () => {});
    expect(mockUnregisterDevice).not.toHaveBeenCalled();

    const deviceId = 'dev_late_permission';
    act(() => {
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: false,
        registeredEndpoint: 'https://alerts.bread.example',
        deviceId,
        pendingUnregisterDeviceId: deviceId
      });
    });

    await waitFor(() => {
      expect(mockUnregisterDevice.mock.calls.map(([, target]) => target)).toEqual([deviceId]);
    });
  });

  it('delivers a zero-cooldown one-shot only once while its first banner is still pending', async () => {
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const now = Date.now();
    const alerts = useAlertsStore.getState();
    alerts.setPreferences({ enabled: true, remotePushOptIn: false });
    const rule = alerts.addRule({
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      cooldownSec: 0,
      params: { symbol: 'MIDEN', direction: 'above', targetPrice: '1.2' }
    });
    let finishBanner!: () => void;
    const bannerPending = new Promise<void>(resolve => {
      finishBanner = resolve;
    });
    const sink = jest.fn(() => bannerPending);
    registerPlatformNotificationSink(sink);

    try {
      await flushAlertsPersistence();
      await act(async () => evaluateActiveSpotRules(scope, now, now));
      await waitFor(() => expect(sink).toHaveBeenCalledTimes(1));

      await act(async () => {
        evaluateActiveSpotRules(scope, now + 1, now + 1);
        await flushAlertsPersistence();
      });
      expect(sink).toHaveBeenCalledTimes(1);
      expect(useAlertsStore.getState().inboxByScope[scope]?.filter(item => item.ruleId === rule.id)).toHaveLength(1);
      expect(useAlertsStore.getState().rulesByScope[scope]?.find(item => item.id === rule.id)).toMatchObject({
        status: 'triggered',
        triggerCount: 1
      });
    } finally {
      await act(async () => finishBanner());
      registerPlatformNotificationSink(null);
    }
  });

  it('delivers a reactivated one-shot inside the previous cooldown and keeps its notification id', async () => {
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const now = Date.now();
    const alerts = useAlertsStore.getState();
    alerts.setPreferences({ enabled: true, remotePushOptIn: false });
    const rule = alerts.addRule({
      id: 'rearmed_spot_one_shot',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      cooldownSec: 300,
      params: { symbol: 'MIDEN', direction: 'above', targetPrice: '1.2' }
    });
    const sink = jest.fn();
    registerPlatformNotificationSink(sink);
    const ruleNow = () => useAlertsStore.getState().rulesByScope[scope]?.find(item => item.id === rule.id);
    const inboxNow = () =>
      (useAlertsStore.getState().inboxByScope[scope] ?? []).filter(item => item.ruleId === rule.id);
    try {
      await flushAlertsPersistence();
      await act(async () => evaluateActiveSpotRules(scope, now, now));
      await waitFor(() =>
        expect(ruleNow()).toMatchObject({ status: 'triggered', lastTriggeredAt: now, triggerCount: 1 })
      );
      expect(sink).toHaveBeenCalledTimes(1);
      expect(inboxNow()).toHaveLength(1);
      const first = inboxNow()[0]!;

      const reactivatedAt = now + 1_000;
      useAlertsStore.getState().toggleRuleStatus(scope, rule.id, reactivatedAt);
      const rearmed = ruleNow()!;
      expect(rearmed.status).toBe('active');
      expect(rearmed.armRevision).not.toBe(rule.armRevision);
      await flushAlertsPersistence();
      await act(async () => evaluateActiveSpotRules(scope, reactivatedAt, reactivatedAt));

      expect(sink).toHaveBeenCalledTimes(2);
      expect(inboxNow()).toHaveLength(2);
      expect(inboxNow()).toContainEqual(
        expect.objectContaining({ ruleArmRev: rearmed.armRevision, notificationId: first.notificationId })
      );
      expect(ruleNow()).toMatchObject({ status: 'triggered', lastTriggeredAt: reactivatedAt, triggerCount: 2 });

      await act(async () => evaluateActiveSpotRules(scope, reactivatedAt + 1, reactivatedAt + 1));
      expect(sink).toHaveBeenCalledTimes(2);
      expect(inboxNow()).toHaveLength(2);
    } finally {
      registerPlatformNotificationSink(null);
    }
  });

  it.each(['banner', 'inbox only'] as const)(
    'leaves a one-shot armed when the mounted coordinator encounters an accepted same-arm %s delivery',
    async delivery => {
      const scope = buildAlertScopeKey('pk_coord', 'mainnet');
      const now = Date.now();
      const muted = delivery === 'inbox only';
      useAlertsStore.setState({ hydrated: true });
      const alerts = useAlertsStore.getState();
      alerts.setPreferences({ enabled: true, remotePushOptIn: false, focusMuteUntilMs: muted ? now + 60_000 : null });
      const draft = {
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        cooldownSec: 300,
        params: { symbol: 'MIDEN', direction: 'above', targetPrice: '1.2' }
      } as const;
      const suffix = muted ? 'muted' : 'shown';
      const rule = alerts.addRule({ ...draft, id: `duplicate_active_spot_arm_${suffix}` });
      const control = alerts.addRule({ ...draft, id: `new_live_spot_arm_${suffix}` });
      const trigger = evaluateSpotPriceRule(
        { ...rule, ...draft },
        { price: 1.5, updatedAtMs: now },
        true,
        now
      ).dispatch;
      if (!trigger) throw new Error('Expected the active threshold to cross');
      const sink = jest.fn();
      registerPlatformNotificationSink(sink);
      const rulesNow = () => useAlertsStore.getState().rulesByScope[scope] ?? [];
      try {
        await flushAlertsPersistence();
        await expect(
          dispatchAlertEvent({ ...trigger, ruleArmRev: rule.armRevision }, { nowMs: now })
        ).resolves.toMatchObject({ status: muted ? 'inbox_only_quiet' : 'dispatched', item: { ruleId: rule.id } });
        expect(rulesNow().find(item => item.id === rule.id)?.status).toBe('active');
        const view = render(<CoordinatorHarness />);
        try {
          await waitFor(() => expect(rulesNow().find(item => item.id === control.id)?.status).toBe('triggered'));
          expect(sink).toHaveBeenCalledTimes(muted ? 0 : 2);
          const active = rulesNow().find(item => item.id === rule.id);
          expect(active).toMatchObject({ status: 'active', triggerCount: 0, armRevision: rule.armRevision });
          expect(active?.lastTriggeredAt).toBeUndefined();
          expect(useAlertsStore.getState().isRuleArmed(rule.id)).toBe(true);
        } finally {
          view.unmount();
        }
      } finally {
        registerPlatformNotificationSink(null);
      }
    }
  );

  it('evaluates spot pct, perps, and prediction market rules directly and consumes pending deep links', async () => {
    const sink = jest.fn();
    registerPlatformNotificationSink(sink);
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const now = Date.now();
    useAlertsStore.setState({ hydrated: true });

    const store = useAlertsStore.getState();
    store.addRule({
      id: 'spot_pct',
      kind: 'spot_pct_move_24h',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { symbol: 'MIDEN', direction: 'up', thresholdPct: 3 }
    });
    await act(async () => evaluateActiveSpotRules(scope, now, now));
    expect(sink).toHaveBeenCalledTimes(1);

    // Perps & predictions active rule evaluation
    store.addRule({
      id: 'perp_p',
      kind: 'perps_price_target',
      category: 'perps',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { coin: 'BTC', direction: 'above', targetPrice: '90000' }
    });
    store.addRule({
      id: 'perp_pct',
      kind: 'perps_pct_move_24h',
      category: 'perps',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { coin: 'BTC', direction: 'up', thresholdPct: 5 }
    });
    store.addRule({
      id: 'pred_odds',
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { venue: 'hyperliquid-hip4', outcomeId: 5, side: 0, direction: 'above', targetProbability: '0.6' }
    });

    usePerpsStore.setState({
      mids: { BTC: '110000' },
      midsSource: perpsSource,
      marketsApiUrl: perpsSource.apiUrl,
      markets: [{ coin: 'BTC', markPx: '110000', prevDayPx: '100000' } as any],
      lastMidUpdateAt: now,
      feedStale: false,
      hasAnyExposure: true,
      burners: [{ index: 0, address: '0x0' } as any],
      burnerSnapshots: {},
      wsStatus: 'disconnected'
    });
    usePredictionsStore.setState({
      markets: [{ outcomeId: 5, title: 'Cut', yesPx: '0.7', observedYesProbability: 0.7 } as any],
      marketsApiUrl: predictionsApiUrl,
      lastMidUpdateAt: now,
      lastMarketSnapshotAt: now,
      feedStale: false,
      hasAnyExposure: true,
      burners: [{ index: 0, address: '0x0' } as any],
      burnerSnapshots: {},
      settledOutcomes: {
        5: { outcomeId: 5, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
      },
      wsStatus: 'disconnected'
    });

    await act(async () => {
      evaluateActivePerpsMarketRules(scope, now);
      evaluateActivePredictionMarketRules(scope, now);
    });
    expect(sink).toHaveBeenCalledTimes(4);

    // Deferred pending deep-link sets mismatch banner and navigates
    await setPendingAlertDeepLink({
      route: '/perps/market/BTC',
      accountPublicKey: 'pk_other',
      alertId: 'a_pending'
    });
    render(<CoordinatorHarness />);
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/perps/market/BTC'));
    expect(useAlertsStore.getState().pendingMismatchAccount).toBe('pk_other');
  });

  it('requires a fresh observed odds quote even with fresh order book data', async () => {
    const now = Date.now();
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const previous = usePredictionsStore.getState();
    const store = useAlertsStore.getState();
    store.setPreferences({ enabled: true, remotePushOptIn: false });
    store.addRule({
      id: 'real_prediction_observation',
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { venue: 'hyperliquid-hip4', outcomeId: 5, side: 0, direction: 'above', targetProbability: '0.4' }
    });
    const market = { outcomeId: 5, title: 'Cut', yesPx: '0.5' };
    const readInbox = () => useAlertsStore.getState().inboxByScope[scope] ?? [];
    try {
      const fresh = { lastMarketSnapshotAt: now };
      const stale = { lastMarketSnapshotAt: now - 60 * 60 * 1000 };
      usePredictionsStore.setState({
        markets: [market] as any,
        marketsApiUrl: predictionsApiUrl,
        lastMidUpdateAt: now,
        feedStale: false,
        ...fresh
      });
      await act(async () => evaluateActivePredictionMarketRules(scope, now));
      expect(readInbox()).toEqual([]);

      const observed = { ...market, observedYesProbability: 0.5 };
      usePredictionsStore.setState({ markets: [observed] as any, ...stale });
      await act(async () => evaluateActivePredictionMarketRules(scope, now));
      expect(readInbox()).toEqual([]);

      usePredictionsStore.setState({ markets: [observed] as any, ...fresh });
      await act(async () => evaluateActivePredictionMarketRules(scope, now));
      expect(readInbox()).toEqual([
        expect.objectContaining({ ruleId: 'real_prediction_observation', kind: 'prediction_odds' })
      ]);
    } finally {
      usePredictionsStore.setState(previous);
    }
  });

  it('keeps a one-shot Predictions odds alert armed when a previous endpoint publishes fresh quotes', async () => {
    const previousSnapshot = mockSnapshot;
    const previousPredictions = usePredictionsStore.getState();
    const previousNetwork = mockNetwork;
    const apiA = 'https://predictions-a.example';
    const apiB = 'https://predictions-b.example';
    const setSource = (apiUrl: string) => {
      mockSnapshot = {
        ...previousSnapshot,
        config: {
          ...previousSnapshot.config,
          predictions: { ...previousSnapshot.config.predictions, apiUrl }
        }
      };
    };
    const market: PredictionOutcomeMarket = {
      venue: 'hyperliquid-hip4',
      outcomeId: 5,
      title: 'Cut',
      shortLabel: 'Cut',
      description: '',
      category: 'other',
      sideSpecs: [
        { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 50, coin: '#50', balanceCoin: '+50', assetId: 50 },
        { side: 1, label: 'No', shortLabel: 'No', encoding: 51, coin: '#51', balanceCoin: '+51', assetId: 51 }
      ],
      yesPx: '0.75',
      noPx: '0.25',
      prevYesPx: '0.5',
      observedYesProbability: 0.75,
      change24hPct: 50,
      dayNtlVlm: '100',
      midPx: '0.75',
      markPx: '0.75',
      settled: false
    };
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const ruleId = 'prediction_odds_feed_owner';
    const ruleStatus = () => useAlertsStore.getState().rulesByScope[scope]?.find(rule => rule.id === ruleId)?.status;
    const matchingInbox = () => (useAlertsStore.getState().inboxByScope[scope] ?? []).filter(i => i.ruleId === ruleId);
    try {
      mockNetwork = 'mainnet';
      setSource(apiA);
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: false });
      useAlertsStore.getState().addRule({
        id: ruleId,
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { venue: 'hyperliquid-hip4', outcomeId: 5, side: 0, direction: 'above', targetProbability: '0.6' }
      });
      usePredictionsStore.getState().setWsStatus('connected');
      usePredictionsStore.getState().applyMarkets([{ ...market, observedYesProbability: 0.5 }], [], apiA);
      const view = render(<CoordinatorHarness />);
      expect(ruleStatus()).toBe('active');

      setSource(apiB);
      view.rerender(<CoordinatorHarness />);
      const lateQuoteAt = Date.now();
      await act(async () => usePredictionsStore.getState().applyMarkets([market], [], apiA));
      expect(usePredictionsStore.getState().marketsApiUrl).toBe(apiA);
      expect(usePredictionsStore.getState().lastMarketSnapshotAt).toBeGreaterThanOrEqual(lateQuoteAt);
      expect(ruleStatus()).toBe('active');
      expect(matchingInbox()).toEqual([]);

      await act(async () => usePredictionsStore.getState().applyMarkets([market], [], apiB));
      expect(usePredictionsStore.getState().marketsApiUrl).toBe(apiB);
      expect(ruleStatus()).toBe('triggered');
      expect(matchingInbox()).toEqual([expect.objectContaining({ ruleId, kind: 'prediction_odds' })]);
    } finally {
      mockSnapshot = previousSnapshot;
      mockNetwork = previousNetwork;
      act(() => usePredictionsStore.setState(previousPredictions));
    }
  });

  it('delivers a Prediction settlement while its crossed odds rule stays armed', async () => {
    jest.useFakeTimers();
    const previous = usePredictionsStore.getState();
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const ruleId = 'settled_market_one_shot';
    mockPredOpen = true;
    useAlertsStore.setState({ hydrated: true });
    const alerts = useAlertsStore.getState();
    alerts.setPreferences({ enabled: true, remotePushOptIn: false });
    alerts.addRule({
      id: ruleId,
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { venue: 'hyperliquid-hip4', outcomeId: 5, side: 0, direction: 'above', targetProbability: '0.6' }
    });
    usePredictionsStore.setState({
      markets: [],
      lastMarketSnapshotAt: null,
      hasAnyExposure: true,
      burners: [{ index: 0, address: '0x0', alias: 'Test burner', createdAt: 0 }],
      burnerSnapshots: {},
      settledOutcomes: {},
      wsStatus: 'disconnected'
    });
    const market = { outcomeId: 5, title: 'Test market', yesPx: '0.65', observedYesProbability: 0.65, settled: true };
    mockPredFetchMarkets.mockResolvedValueOnce({ outcomes: [market], groups: [] });
    const view = render(<CoordinatorHarness />);

    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });

      const readInbox = () => useAlertsStore.getState().inboxByScope[scope] ?? [];
      expect(mockPredFetchMarkets).toHaveBeenCalledTimes(1);
      expect(readInbox()).toContainEqual(expect.objectContaining({ kind: 'prediction_settled' }));
      expect(readInbox().filter(item => item.ruleId === ruleId)).toEqual([]);
      expect(useAlertsStore.getState().rulesByScope[scope]?.find(rule => rule.id === ruleId)?.status).toBe('active');
      expect(useAlertsStore.getState().isRuleArmed(ruleId)).toBe(true);

      act(() => {
        usePredictionsStore.setState({
          markets: [{ ...market, settled: false }] as any,
          lastMarketSnapshotAt: Date.now()
        });
      });
      await waitFor(() =>
        expect(readInbox()).toContainEqual(expect.objectContaining({ ruleId, kind: 'prediction_odds' }))
      );
    } finally {
      view.unmount();
      usePredictionsStore.setState(previous);
      mockPredOpen = false;
      jest.useRealTimers();
    }
  });

  it('fires a cold off-tab prediction rule from the actual market observation', async () => {
    jest.useFakeTimers();
    const previous = usePredictionsStore.getState();
    try {
      mockPredOpen = true;
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: false });
      useAlertsStore.getState().addRule({
        id: 'cold_prediction_odds',
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { venue: 'hyperliquid-hip4', outcomeId: 5, side: 0, direction: 'below', targetProbability: '0.4' }
      });
      usePredictionsStore.setState({
        markets: [],
        lastMidUpdateAt: null,
        feedStale: true,
        wsStatus: 'disconnected',
        hasAnyExposure: false,
        burners: [],
        burnerSnapshots: {}
      });
      const outcome = { outcomeId: 5, title: 'Cut', yesPx: '0.5', observedYesProbability: 0 };
      mockPredFetchMarkets.mockResolvedValueOnce({ outcomes: [outcome], groups: [] });

      render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });

      expect(mockPredFetchMarkets).toHaveBeenCalledTimes(1);
      expect(usePredictionsStore.getState().feedStale).toBe(true);
      const scope = buildAlertScopeKey('pk_coord', 'mainnet');
      expect(useAlertsStore.getState().inboxByScope[scope]).toEqual(
        expect.arrayContaining([expect.objectContaining({ ruleId: 'cold_prediction_odds', kind: 'prediction_odds' })])
      );
    } finally {
      usePredictionsStore.setState(previous);
      jest.useRealTimers();
    }
  });

  it.each([
    ['mark', 'connected'],
    ['mark', 'disconnected'],
    ['oracle', 'connected'],
    ['mid', 'connected']
  ] as const)('waits for an explicit Perps %s price crossing on the %s socket', async (priceBasis, wsStatus) => {
    jest.useFakeTimers();
    const previous = usePerpsStore.getState();
    const asset = { name: 'BTC', szDecimals: 4, maxLeverage: 40 };
    const readContexts = (observed: string) => {
      const context = {
        markPx: priceBasis === 'mark' ? observed : '110',
        midPx: '110',
        oraclePx: priceBasis === 'oracle' ? observed : '110',
        prevDayPx: '100',
        dayNtlVlm: '1000',
        openInterest: '10',
        funding: '0'
      };
      return {
        meta: { universe: [asset] },
        assetCtxs: [context],
        markets: [
          {
            ...context,
            assetIndex: 0,
            coin: asset.name,
            szDecimals: asset.szDecimals,
            maxLeverage: asset.maxLeverage,
            onlyIsolated: false,
            change24hPct: 0,
            fundingRate: context.funding,
            nextFundingTime: Date.now() + 3_600_000
          }
        ]
      };
    };
    mockPerpsAvailState = 'available';
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const ruleId = 'perps_explicit_basis';
    const ruleStatus = () => useAlertsStore.getState().rulesByScope[scope]?.find(rule => rule.id === ruleId)?.status;
    const inbox = () => useAlertsStore.getState().inboxByScope[scope] ?? [];
    const initial = readContexts('95');
    const crossed = readContexts('105');
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: false });
    useAlertsStore.getState().addRule({
      id: ruleId,
      kind: 'perps_price_target',
      category: 'perps',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { coin: 'BTC', direction: 'above', targetPrice: '100', priceBasis }
    });
    usePerpsStore.setState({
      markets: initial.markets,
      marketsApiUrl: perpsSource.apiUrl,
      mids: priceBasis === 'mid' ? {} : { BTC: '110' },
      midsSource: perpsSource,
      lastMidUpdateAt: Date.now(),
      feedStale: false,
      wsStatus,
      hasAnyExposure: false,
      burners: [],
      burnerSnapshots: {}
    });
    mockFetchAllMids.mockResolvedValue({ BTC: '110' });
    mockFetchMetaAndAssetCtxs.mockResolvedValue(initial);
    const sink = jest.fn();
    registerPlatformNotificationSink(sink);
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
        await flushAlertsPersistence();
      });
      expect(ruleStatus()).toBe('active');
      expect(inbox()).toEqual([]);
      expect(sink).not.toHaveBeenCalled();
      expect(mockFetchMetaAndAssetCtxs.mock.calls.length > 0).toBe(priceBasis !== 'mid');

      mockFetchMetaAndAssetCtxs.mockResolvedValue(crossed);
      await act(async () => {
        if (priceBasis === 'mid') usePerpsStore.getState().applyMids({ BTC: '105' }, perpsSource);
        await jest.advanceTimersByTimeAsync(30_100);
        await flushAlertsPersistence();
      });
      expect(ruleStatus()).toBe('triggered');
      expect(inbox()).toEqual([expect.objectContaining({ ruleId, kind: 'price_target' })]);
      expect(sink).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      registerPlatformNotificationSink(null);
      usePerpsStore.setState(previous);
      mockFetchAllMids.mockReset().mockResolvedValue({ BTC: '90000' });
      mockFetchMetaAndAssetCtxs.mockReset().mockResolvedValue(emptyPerpsMarketContexts);
      jest.useRealTimers();
    }
  });

  it('fires an active Perps 24h alert before the Perps tab has loaded market metadata', async () => {
    jest.useFakeTimers();
    try {
      mockPerpsAvailState = 'available';
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: false });
      useAlertsStore.getState().addRule({
        id: 'cold_perps_pct',
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { coin: 'BTC', direction: 'up', thresholdPct: 20 }
      });

      usePerpsStore.setState({
        markets: [],
        mids: { BTC: '95' },
        lastMidUpdateAt: null,
        feedStale: false,
        wsStatus: 'disconnected',
        hasAnyExposure: false,
        burners: [],
        burnerSnapshots: {}
      });
      const asset = { name: 'BTC', szDecimals: 4, maxLeverage: 40 };
      const context = {
        markPx: '100',
        midPx: '125',
        oraclePx: '125',
        prevDayPx: '100',
        dayNtlVlm: '1000',
        openInterest: '10',
        funding: '0'
      };
      mockFetchMetaAndAssetCtxs.mockResolvedValue({
        meta: { universe: [asset] },
        assetCtxs: [context],
        markets: [
          {
            ...context,
            assetIndex: 0,
            coin: asset.name,
            szDecimals: asset.szDecimals,
            maxLeverage: asset.maxLeverage,
            onlyIsolated: false,
            change24hPct: 0,
            fundingRate: context.funding,
            nextFundingTime: Date.now() + 3_600_000
          }
        ]
      });

      render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });

      const scope = buildAlertScopeKey('pk_coord', 'mainnet');
      expect(useAlertsStore.getState().inboxByScope[scope] ?? []).toEqual(
        expect.arrayContaining([expect.objectContaining({ ruleId: 'cold_perps_pct', kind: 'pct_move' })])
      );
      expect(mockFetchMetaAndAssetCtxs).toHaveBeenCalledTimes(1);

      mockFetchMetaAndAssetCtxs.mockClear();
      mockFetchAllMids.mockClear();
      act(() => {
        const store = useAlertsStore.getState();
        store.deleteRule(scope, 'cold_perps_pct');
        store.addRule({
          kind: 'perps_price_target',
          category: 'perps',
          network: 'mainnet',
          accountPublicKey: 'pk_coord',
          params: { coin: 'BTC', direction: 'above', targetPrice: '90000' }
        });
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });
      expect(mockFetchAllMids).toHaveBeenCalledTimes(1);
      expect(mockFetchMetaAndAssetCtxs).not.toHaveBeenCalled();
    } finally {
      mockFetchMetaAndAssetCtxs.mockReset().mockResolvedValue(emptyPerpsMarketContexts);
      jest.useRealTimers();
    }
  });

  it('uses one current feed for both Perps 24h prices', async () => {
    const previousSnapshot = mockSnapshot;
    const previousPerps = usePerpsStore.getState();
    const sourceA = { apiUrl: 'https://perps-a.example', wsUrl: 'wss://perps-a.example/ws' };
    const sourceB = { apiUrl: 'https://perps-b.example', wsUrl: 'wss://perps-b.example/ws' };
    const setSource = (source: typeof sourceA) => {
      mockSnapshot = {
        ...previousSnapshot,
        config: {
          ...previousSnapshot.config,
          perps: { apiUrl: source.apiUrl, wsBaseUrl: source.wsUrl }
        }
      };
    };
    const market = {
      assetIndex: 0,
      coin: 'BTC',
      szDecimals: 4,
      maxLeverage: 40,
      onlyIsolated: false,
      markPx: '105',
      midPx: '105',
      oraclePx: '105',
      prevDayPx: '100',
      change24hPct: 5,
      dayNtlVlm: '1000',
      openInterest: '10',
      fundingRate: '0',
      nextFundingTime: Date.now() + 3_600_000
    };
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const ruleId = 'perps_pct_feed_owner';
    const ruleStatus = () => useAlertsStore.getState().rulesByScope[scope]?.find(rule => rule.id === ruleId)?.status;
    const matchingInbox = () => (useAlertsStore.getState().inboxByScope[scope] ?? []).filter(i => i.ruleId === ruleId);
    try {
      setSource(sourceA);
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: false });
      useAlertsStore.getState().addRule({
        id: ruleId,
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { coin: 'BTC', direction: 'up', thresholdPct: 20 }
      });
      usePerpsStore.getState().applyMarkets([{ ...market, prevDayPx: '125' }], sourceA.apiUrl);
      usePerpsStore.getState().applyMids({ BTC: '130' }, sourceA);
      usePerpsStore.getState().setWsStatus('connected');
      const view = render(<CoordinatorHarness />);
      expect(ruleStatus()).toBe('active');

      await act(async () => {
        setSource(sourceB);
        usePerpsStore.getState().setWsStatus('connecting');
        usePerpsStore.getState().applyMarkets([market], sourceB.apiUrl);
        view.rerender(<CoordinatorHarness />);
      });
      expect(usePerpsStore.getState()).toMatchObject({ marketsApiUrl: sourceB.apiUrl, midsSource: sourceA });
      expect(ruleStatus()).toBe('active');
      expect(matchingInbox()).toEqual([]);

      await act(async () => {
        usePerpsStore.getState().applyMids({ BTC: '105' }, sourceB);
        usePerpsStore.getState().setWsStatus('connected');
      });
      expect(ruleStatus()).toBe('active');
      expect(matchingInbox()).toEqual([]);

      await act(async () => {
        usePerpsStore.getState().applyMids({ BTC: '125' }, sourceB);
      });
      expect(ruleStatus()).toBe('active');
      expect(matchingInbox()).toEqual([expect.objectContaining({ ruleId, kind: 'pct_move' })]);
    } finally {
      mockSnapshot = previousSnapshot;
      act(() => usePerpsStore.setState(previousPerps));
    }
  });

  it('R5 application inbox coordinator continues behind an unstageable full page', async () => {
    const endpoint = 'https://alerts.bread.example';
    const profileId = 'prof_1';
    const deviceId = 'dev_1';
    const scope = buildAlertScopeKey('pk_coord', 'mainnet');
    const now = Date.now();
    const item = {
      ...remoteOrigin(),
      kind: 'price_target',
      category: 'prices',
      severity: 'silent',
      redactedTitle: 'Price alert',
      redactedBody: 'Open Wallet'
    };
    const ordinary = { ...item, id: 'evt_ordinary', createdAt: now - 200 };
    const blocked = Array.from({ length: 100 }, (_, index) => ({
      ...item,
      ...remoteOrigin('pk_unowned_remote'),
      id: `evt_unowned_${index}`,
      createdAt: now - index - 1
    }));
    const boundary = blocked[99]!;
    const older = { ...item, id: 'evt_older', createdAt: boundary.createdAt };
    const newest = { ...item, id: 'evt_newest', createdAt: now };
    const freshQuery = { deviceId };
    const olderQuery = {
      deviceId,
      beforeCreatedAt: String(boundary.createdAt),
      beforeEventId: boundary.id
    };
    const inboxRequests: Array<Record<string, string>> = [];
    const acknowledgements: Array<{ deviceId: string; ids: string[] }> = [];
    let freshItems = [ordinary];

    const response = (payload: unknown) =>
      ({ ok: true, status: 200, text: async () => JSON.stringify(payload) }) as Response;
    const fetchFixture: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== endpoint) throw new Error('Unexpected alerts endpoint');
      if (url.pathname === '/v1/auth/nonce') return response({ nonce: 'fixture_nonce' });
      if (url.pathname === '/v1/auth/login') {
        return response({ accessToken: 'fixture_token', expiresIn: 3600, profileId });
      }
      if (url.pathname === '/v1/inbox' && init?.method === 'GET') {
        const query = Object.fromEntries(url.searchParams);
        inboxRequests.push(query);
        const isOlderPage =
          query.beforeCreatedAt === olderQuery.beforeCreatedAt && query.beforeEventId === olderQuery.beforeEventId;
        return response({ profileId, items: isOlderPage ? [older] : freshItems });
      }
      if (url.pathname === '/v1/inbox/ack' && init?.method === 'POST') {
        acknowledgements.push(JSON.parse(String(init.body)));
        return response({ ok: true });
      }
      throw new Error('Unexpected alerts request');
    };
    const inboxIds = () => (useAlertsStore.getState().inboxByScope[scope] ?? []).map(entry => entry.id).sort();
    const acknowledgedIds = () => acknowledgements.flatMap(ack => ack.ids).sort();

    const client = new AlertsApiClient({
      fetchImpl: fetchFixture,
      signer: {
        getPublicKey: async () => 'fixture_public_key',
        signLogin: async () => 'fixture_signature',
        getE2eePublicKey: async () => null,
        decryptEnvelope: async () => null
      }
    });
    const priorFetchInbox = mockFetchInbox.getMockImplementation()!;
    const priorAckInbox = mockAckInbox.getMockImplementation()!;
    mockFetchInbox.mockImplementation((...args) => Reflect.apply(client.fetchInbox, client, args));
    mockAckInbox.mockImplementation((...args) => Reflect.apply(client.ackInbox, client, args));
    jest.useFakeTimers();
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
    const view = render(<CoordinatorHarness />);
    let delay = 400;
    const poll = async () => {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(delay);
      });
      delay = 60_000;
    };
    try {
      await poll();
      expect(inboxRequests).toEqual([freshQuery]);
      expect(inboxIds()).toEqual([ordinary.id]);
      expect(acknowledgements).toEqual([{ deviceId, ids: [ordinary.id] }]);

      freshItems = blocked;
      await poll();
      expect(inboxRequests).toEqual([freshQuery, freshQuery]);
      expect(inboxIds()).toEqual([ordinary.id]);
      expect(acknowledgedIds()).toEqual([ordinary.id]);

      freshItems = [newest, ...blocked.slice(0, 99)];
      await poll();
      expect(inboxIds()).toContain(newest.id);
      expect(inboxRequests.slice(2)).toEqual([freshQuery, olderQuery]);
      expect(inboxIds()).toEqual([newest.id, older.id, ordinary.id].sort());
      expect(acknowledgedIds()).toEqual([newest.id, older.id, ordinary.id].sort());
      expect(acknowledgements.map(ack => ack.deviceId)).toEqual(acknowledgements.map(() => deviceId));
    } finally {
      view.unmount();
      mockFetchInbox.mockImplementation(priorFetchInbox);
      mockAckInbox.mockImplementation(priorAckInbox);
      jest.useRealTimers();
    }
  });

  it.each(['same scope', 'different account', 'different network', 'different endpoint'] as const)(
    'checks the live %s before applying an already-started Perps poll',
    async transition => {
      jest.useFakeTimers();
      const previousPerps = usePerpsStore.getState();
      const previousWallet = useWalletStore.getState();
      const previousSnapshot = mockSnapshot;
      const previousNetwork = mockNetwork;
      mockPerpsAvailState = 'available';
      useAlertsStore.setState({ hydrated: true });
      const alerts = useAlertsStore.getState();
      alerts.setPreferences({ enabled: true, remotePushOptIn: false });
      alerts.addRule({
        kind: 'perps_price_target',
        category: 'perps',
        network: mockNetwork,
        accountPublicKey: 'pk_coord',
        params: { coin: 'BTC', direction: 'above', targetPrice: '200' }
      });
      usePerpsStore.setState({ mids: {}, lastMidUpdateAt: null, feedStale: false, wsStatus: 'disconnected' });
      const returnedMids = { BTC: '125' };
      let respond!: (mids: Record<string, string>) => void;
      mockFetchAllMids.mockReturnValueOnce(new Promise(resolve => (respond = resolve)));
      const writes: Array<Record<string, string>> = [];
      const unsubscribe = usePerpsStore.subscribe(
        state => state.mids,
        mids => writes.push(mids)
      );
      const view = render(<CoordinatorHarness />);

      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(30_100);
        });
        expect(mockFetchAllMids).toHaveBeenCalledTimes(1);
        await act(async () => {
          if (transition === 'different account') {
            useWalletStore.setState({ currentAccount: { publicKey: 'pk_replacement', name: 'Replacement' } as any });
          } else if (transition === 'different network') {
            mockNetwork = mockNetwork === 'mainnet' ? 'testnet' : 'mainnet';
          } else if (transition === 'different endpoint') {
            mockSnapshot = {
              ...previousSnapshot,
              config: { ...previousSnapshot.config, perps: { apiUrl: 'https://perps-new.example' } }
            };
          }
          respond(returnedMids);
          await jest.advanceTimersByTimeAsync(0);
        });
        const applied = writes.some(mids => mids.BTC === returnedMids.BTC);
        expect(applied).toBe(transition === 'same scope');
      } finally {
        unsubscribe();
        view.unmount();
        mockNetwork = previousNetwork;
        mockSnapshot = previousSnapshot;
        useWalletStore.setState(previousWallet);
        usePerpsStore.setState(previousPerps);
        jest.useRealTimers();
      }
    }
  );

  it('discards a burner snapshot returned after the off-tab Perps endpoint changes', async () => {
    jest.useFakeTimers();
    const previousPerps = usePerpsStore.getState();
    const previousSnapshot = mockSnapshot;
    mockPerpsAvailState = 'available';
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: false });
    usePerpsStore.setState({
      hasAnyExposure: true,
      burners: [{ index: 0, address: '0x0', alias: 'Test burner', createdAt: 0 }],
      burnerSnapshots: {},
      feedStale: false,
      wsStatus: 'disconnected'
    });
    const reply = await mockFetchBurnerSnap();
    mockFetchBurnerSnap.mockClear();
    let respond!: (snapshot: typeof reply) => void;
    mockFetchBurnerSnap.mockReturnValueOnce(new Promise(resolve => (respond = resolve)));
    const view = render(<CoordinatorHarness />);

    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });
      expect(mockFetchBurnerSnap).toHaveBeenCalledTimes(1);
      expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
      mockSnapshot = {
        ...previousSnapshot,
        config: { ...previousSnapshot.config, perps: { apiUrl: 'https://perps-new.example' } }
      };
      await act(async () => {
        respond(reply);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
    } finally {
      view.unmount();
      mockSnapshot = previousSnapshot;
      usePerpsStore.setState(previousPerps);
      jest.useRealTimers();
    }
  });

  it('polls off-tab perps/predictions exposure, syncs encrypted remote inbox, and handles errors/locking', async () => {
    jest.useFakeTimers();
    try {
      mockPerpsAvailState = 'available';
      mockPredOpen = true;
      mockFetchInbox.mockResolvedValueOnce({
        profileId: 'prof_1',
        items: [
          {
            id: 'ev_enc_1',
            ...remoteOrigin(),
            kind: 'liquidation_urgent',
            category: 'perps',
            severity: 'urgent',
            redactedTitle: 'Alert',
            redactedBody: 'Open',
            e2eeEnvelope: 'cipher_b64'
          }
        ]
      });

      const scope = buildAlertScopeKey('pk_coord', 'mainnet');
      usePerpsStore.setState({
        mids: { BTC: '90000' },
        markets: [{ coin: 'BTC', markPx: '90000', prevDayPx: '90000' } as any],
        lastMidUpdateAt: Date.now(),
        feedStale: false,
        hasAnyExposure: true,
        burners: [{ index: 0, address: '0x0' } as any],
        burnerSnapshots: {},
        wsStatus: 'disconnected'
      });
      usePredictionsStore.setState({
        markets: [{ outcomeId: 5, title: 'Cut', yesPx: '0.7' } as any],
        lastMidUpdateAt: Date.now(),
        feedStale: false,
        hasAnyExposure: true,
        burners: [{ index: 0, address: '0x0' } as any],
        burnerSnapshots: {},
        settledOutcomes: {},
        wsStatus: 'disconnected'
      });

      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: 'https://alerts.bread.example',
        registrationId: null,
        registeredAccountPublicKey: 'pk_coord',
        deviceId: 'dev_1',
        lastSyncedPrivacyMode: 'private',
        lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours),
        lastError: null
      });
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true });

      const { rerender, unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(30_100);
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
        }
      });

      expect(mockFetchInbox).toHaveBeenCalled();
      expect(mockDecrypt).toHaveBeenCalled();
      expect(mockAckInbox).toHaveBeenCalled();
      expect(useAlertsStore.getState().inboxByScope[scope]?.some(i => i.id === 'ev_enc_1')).toBe(true);
      expect(useAlertsStore.getState().inboxByScope[scope]?.some(i => i.kind === 'prediction_settled')).toBe(true);

      // Sync error branch sets lastError
      mockFetchInbox.mockRejectedValueOnce(new Error('inbox net fail'));
      await act(async () => {
        jest.advanceTimersByTime(60_100);
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
        }
      });
      expect(useAlertsStore.getState().remoteSyncState.lastError).toBe('inbox net fail');

      // Locking clears session
      mockReady = false;
      rerender(<CoordinatorHarness />);
      expect(mockClearSession).toHaveBeenCalled();
      mockReady = true;

      unmount();
      expect(mockPredDispose).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('scopes an off-tab prediction settlement to account, network, and outcome', async () => {
    jest.useFakeTimers();
    const sink = jest.fn();
    try {
      mockPredOpen = true;
      registerPlatformNotificationSink(null);
      const network = 'mainnet';
      const accountA = 'pk_coord';
      const accountB = 'pk_other_settlement';
      const outcomeId = 5;
      const identityFor = (account: string) => `predictions_settled:${account}:${network}:${outcomeId}`;
      const scopeA = buildAlertScopeKey(accountA, network);
      const scopeB = buildAlertScopeKey(accountB, network);
      const copyOf = (account: string) =>
        useAlertsStore.getState().inboxByScope[account === accountA ? scopeA : scopeB] ?? [];
      useAlertsStore.setState({ hydrated: true });
      usePredictionsStore.setState({
        hasAnyExposure: true,
        burners: [{ index: 0, address: '0x0' } as any],
        burnerSnapshots: {},
        settledOutcomes: {},
        wsStatus: 'disconnected'
      });

      const view = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(30_100);
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });

      expect(copyOf(accountA)).toEqual([
        expect.objectContaining({
          accountPublicKey: accountA,
          dedupKey: identityFor(accountA),
          kind: 'prediction_settled',
          network,
          notificationId: deterministicNotificationId(identityFor(accountA))
        })
      ]);
      const [first] = copyOf(accountA);
      expect(
        `${first!.redactedTitle}${first!.redactedBody}${first!.detailedTitle}${first!.detailedBody}`
      ).not.toContain(accountA);
      expect(copyOf(accountB)).toEqual([]);

      registerPlatformNotificationSink(sink);
      await act(async () => {
        jest.advanceTimersByTime(30_100);
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      expect(copyOf(accountA)).toHaveLength(1);
      expect(sink).not.toHaveBeenCalled();

      act(() => {
        useWalletStore.setState({
          status: WalletStatus.Ready,
          currentAccount: { publicKey: accountB, name: 'Other' } as any,
          tokenPricesStatus: 'ready'
        });
        usePredictionsStore.setState({
          hasAnyExposure: true,
          burners: [{ index: 0, address: '0x0' } as any],
          burnerSnapshots: {},
          settledOutcomes: {},
          wsStatus: 'disconnected'
        });
      });
      view.rerender(<CoordinatorHarness />);
      sink.mockClear();
      await act(async () => {
        jest.advanceTimersByTime(30_100);
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });

      expect(copyOf(accountA)).toHaveLength(1);
      expect(copyOf(accountB)).toEqual([
        expect.objectContaining({
          accountPublicKey: accountB,
          dedupKey: identityFor(accountB),
          kind: 'prediction_settled',
          network,
          notificationId: deterministicNotificationId(identityFor(accountB))
        })
      ]);
      expect(sink).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      registerPlatformNotificationSink(null);
      mockPredOpen = false;
      jest.useRealTimers();
    }
  });

  it('discards an old off-tab quote when the Predictions endpoint changes before cleanup', async () => {
    jest.useFakeTimers();
    const previous = usePredictionsStore.getState();
    const previousConfig = mockSnapshot;
    mockPredOpen = true;
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().addRule({
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: 'mainnet',
      accountPublicKey: 'pk_coord',
      params: { venue: 'hyperliquid-hip4', outcomeId: 5, side: 0, direction: 'above', targetProbability: '0.5' }
    });
    usePredictionsStore.setState({
      markets: [],
      lastMarketSnapshotAt: null,
      hasAnyExposure: false,
      burners: [],
      wsStatus: 'disconnected'
    });
    const market = { outcomeId: 5, title: 'Old quote', yesPx: '0.9', observedYesProbability: 0.9 };
    let resolveMarket!: (value: { outcomes: (typeof market)[]; groups: [] }) => void;
    mockPredFetchMarkets.mockReturnValueOnce(new Promise(resolve => (resolveMarket = resolve)));
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });
      expect(mockPredFetchMarkets).toHaveBeenCalledTimes(1);
      mockSnapshot = {
        ...previousConfig,
        config: {
          ...previousConfig.config,
          predictions: { ...previousConfig.config.predictions, apiUrl: 'https://pred-new.example' }
        }
      };
      await act(async () => {
        resolveMarket({ outcomes: [market], groups: [] });
        await jest.advanceTimersByTimeAsync(0);
        await flushAlertsPersistence();
      });
      expect(usePredictionsStore.getState().markets).toEqual([]);
      expect(usePredictionsStore.getState().lastMarketSnapshotAt).toBeNull();
      expect(useAlertsStore.getState().inboxByScope[buildAlertScopeKey('pk_coord', 'mainnet')] ?? []).toEqual([]);
    } finally {
      view.unmount();
      mockSnapshot = previousConfig;
      usePredictionsStore.setState(previous);
      jest.useRealTimers();
    }
  });

  it.each(['network', 'endpoint'])('discards an off-tab settlement when the %s switches before cleanup', async edge => {
    jest.useFakeTimers();
    const sink = jest.fn();
    mockPredOpen = true;
    registerPlatformNotificationSink(sink);
    useAlertsStore.setState({ hydrated: true });
    usePredictionsStore.setState({
      hasAnyExposure: true,
      burners: [{ index: 0, address: '0x0', alias: 'Burner 1', createdAt: 0 }],
      burnerSnapshots: {},
      settledOutcomes: {},
      wsStatus: 'disconnected'
    });
    const settlement = await mockPredFetchBurner();
    const previousConfig = mockSnapshot;
    let resolveSettlement!: (result: typeof settlement) => void;
    mockPredFetchBurner.mockReturnValueOnce(
      new Promise(resolve => {
        resolveSettlement = resolve;
      })
    );
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });
      expect(mockPredFetchBurner).toHaveBeenCalledTimes(2);
      if (edge === 'network') {
        mockNetwork = 'testnet';
      } else {
        mockSnapshot = {
          ...previousConfig,
          config: {
            ...previousConfig.config,
            predictions: { ...previousConfig.config.predictions, apiUrl: 'https://pred-new.example' }
          }
        };
      }
      await act(async () => {
        resolveSettlement(settlement);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(usePredictionsStore.getState().burnerSnapshots).toEqual({});
      expect(useAlertsStore.getState().inboxByScope[buildAlertScopeKey('pk_coord', 'mainnet')] ?? []).toEqual([]);
      expect(sink).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      registerPlatformNotificationSink(null);
      mockNetwork = 'mainnet';
      mockSnapshot = previousConfig;
      mockPredOpen = false;
      jest.useRealTimers();
    }
  });

  it('suppresses a held off-tab settlement after an eight-day reload under ledger pressure', async () => {
    jest.useFakeTimers();
    const sink = jest.fn();
    try {
      mockPredOpen = true;
      registerPlatformNotificationSink(null);
      const network = 'mainnet';
      const account = 'pk_coord';
      const outcomeId = 5;
      const identity = `predictions_settled:${account}:${network}:${outcomeId}`;
      const scope = buildAlertScopeKey(account, network);
      useAlertsStore.setState({ hydrated: true });
      usePredictionsStore.setState({
        hasAnyExposure: true,
        burners: [{ index: 0, address: '0x0' } as any],
        burnerSnapshots: {},
        settledOutcomes: {},
        wsStatus: 'disconnected'
      });
      await expect(
        dispatchAlertEvent({
          entityKey: identity,
          dedupKey: identity,
          kind: 'prediction_settled',
          category: 'predictions',
          severity: 'normal',
          accountPublicKey: account,
          network,
          redactedTitle: 'Prediction market settled',
          redactedBody: 'Open Bread to check the outcome',
          detailedTitle: 'Outcome settled',
          detailedBody: 'Review the settlement',
          route: `/predictions/event/${outcomeId}`,
          cooldownMs: 365 * 24 * 60 * 60 * 1000
        })
      ).resolves.toMatchObject({ status: 'dispatched' });

      const now = Date.now();
      for (let i = 0, pressureAt = now + 1; i < 405; i++) {
        useAlertsStore.getState().shouldDispatchAndRecord(`ordinary:${i}`, 'normal', 60_000, false, pressureAt);
      }
      await flushAlertsPersistence();
      useAlertsStore.getState().reset();
      jest.setSystemTime(now + 8 * 24 * 60 * 60 * 1000);
      await useAlertsStore.getState().hydrate();
      registerPlatformNotificationSink(sink);
      const existing = await mockPredFetchBurner();
      const firstHolding = existing.snapshot.holdings[0]!;
      const newOutcome = 6;
      const newHolding = {
        ...firstHolding,
        outcomeId: newOutcome,
        settled: { ...firstHolding.settled, outcomeId: newOutcome }
      };
      mockPredFetchBurner.mockResolvedValueOnce({
        snapshot: { ...existing.snapshot, holdings: [firstHolding, newHolding] }
      });

      const view = render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
        await flushAlertsPersistence();
      });

      expect(mockPredFetchBurner).toHaveBeenCalledTimes(2);
      expect(sink).toHaveBeenCalledTimes(1);
      expect(useAlertsStore.getState().inboxByScope[scope]?.map(item => item.dedupKey)).toEqual([
        `predictions_settled:${account}:${network}:${newOutcome}`,
        identity
      ]);
      view.unmount();
    } finally {
      registerPlatformNotificationSink(null);
      mockPredOpen = false;
      useAlertsStore.getState().reset();
      jest.useRealTimers();
    }
  });

  it('handles unready stores, failed off-tab polls, non-Error sync errors, and missing client.dispose()', async () => {
    jest.useFakeTimers();
    const origSnapshot = mockSnapshot;
    try {
      // Unhydrated store triggers hydrate() & tokenPricesStatus !== 'ready' skips spot eval
      useWalletStore.setState({
        status: WalletStatus.Locked,
        currentAccount: null,
        tokenPricesStatus: 'loading' as any
      });
      mockReady = false;
      useAlertsStore.setState({ hydrated: false });
      const h0 = render(<CoordinatorHarness />);
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      h0.unmount();
      useAlertsStore.getState().reset();

      // TokenId lookup + missing symbol/tokenId + Perps market.markPx/prevDayPx + feedStale guards
      mockReady = true;
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_coord', name: 'M' } as any,
        tokenPricesStatus: 'ready',
        tokenPrices: { faucet_1: { price: 2.0, percentageChange24h: 10, kind: 'market' } as any }
      });
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().addRule({
        id: 'spot_by_tokenid',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { symbol: 'missing', tokenId: 'faucet_1', direction: 'above', targetPrice: '1.5' }
      });
      useAlertsStore.getState().addRule({
        id: 'spot_missing_no_tokenid',
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { symbol: 'NOPE', direction: 'above', targetPrice: '1.5' }
      });
      useAlertsStore.getState().addRule({
        id: 'spot_pct_tokenid',
        kind: 'spot_pct_move_24h',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { symbol: 'UNKNOWN', tokenId: 'faucet_1', direction: 'up', thresholdPct: 1 }
      });
      useAlertsStore.getState().addRule({
        id: 'spot_pct_missing_no_tokenid',
        kind: 'spot_pct_move_24h',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { symbol: 'NOPE2', direction: 'up', thresholdPct: 1 }
      });

      // With active spot rules present and tokenPricesStatus !== 'ready', evaluator returns early
      useWalletStore.setState({ tokenPricesStatus: 'loading' as any });
      evaluateActiveSpotRules(buildAlertScopeKey('pk_coord', 'mainnet'), Date.now());
      useWalletStore.setState({ tokenPricesStatus: 'ready' });
      evaluateActiveSpotRules(buildAlertScopeKey('pk_coord', 'mainnet'), Date.now());

      useAlertsStore.getState().addRule({
        id: 'perps_missing_coin',
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { coin: 'DOGE', direction: 'above', targetPrice: '1' }
      });
      useAlertsStore.getState().addRule({
        id: 'perps_zero_coin',
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { coin: 'ETH', direction: 'above', targetPrice: '1' }
      });
      useAlertsStore.getState().addRule({
        id: 'perps_pct_missing',
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { coin: 'DOGE', direction: 'up', thresholdPct: 5 }
      });
      useAlertsStore.getState().addRule({
        id: 'perps_pct_zero',
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { coin: 'ETH', direction: 'up', thresholdPct: 5 }
      });
      useAlertsStore.getState().addRule({
        id: 'perps_pct_sol_valid',
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { coin: 'SOL', direction: 'up', thresholdPct: 10 }
      });
      useAlertsStore.getState().addRule({
        id: 'perps_px_sol_valid',
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { coin: 'SOL', direction: 'above', targetPrice: '120' }
      });
      usePerpsStore.setState({ feedStale: true, lastMidUpdateAt: Date.now() });
      evaluateActivePerpsMarketRules(buildAlertScopeKey('pk_coord', 'mainnet'));
      usePerpsStore.setState({
        feedStale: false,
        mids: { sol: '150', ETH: '0' },
        markets: [
          { coin: 'BTC', markPx: '120000', prevDayPx: 'bad' } as any,
          { coin: 'ETH', markPx: '0', prevDayPx: '0' } as any,
          { coin: 'SOL', markPx: '150', prevDayPx: '100' } as any
        ]
      });
      evaluateActivePerpsMarketRules(buildAlertScopeKey('pk_coord', 'mainnet'));

      useAlertsStore.getState().addRule({
        id: 'pred_missing_market',
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { venue: 'hyperliquid-hip4', outcomeId: 999, side: 0, direction: 'above', targetProbability: '0.5' }
      });
      useAlertsStore.getState().addRule({
        id: 'pred_out_of_range',
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        accountPublicKey: 'pk_coord',
        params: { venue: 'hyperliquid-hip4', outcomeId: 6, side: 0, direction: 'above', targetProbability: '0.5' }
      });
      usePredictionsStore.setState({ feedStale: true, lastMidUpdateAt: Date.now() });
      evaluateActivePredictionMarketRules(buildAlertScopeKey('pk_coord', 'mainnet'));
      usePredictionsStore.setState({
        feedStale: false,
        markets: [
          { outcomeId: 5, title: 'Cut', yesPx: 'NaN' } as any,
          { outcomeId: 6, title: 'OutOfRange', yesPx: '1.5' } as any
        ]
      });
      evaluateActivePredictionMarketRules(buildAlertScopeKey('pk_coord', 'mainnet'));

      // Sync error non-Error fallback + poll errors
      mockPerpsAvailState = 'available';
      mockPredOpen = true;
      mockFetchAllMids.mockRejectedValue(new Error('mids err'));
      mockPredFetchMarkets.mockRejectedValue(new Error('pred err'));
      mockFetchInbox.mockReset();
      mockFetchInbox.mockRejectedValue('string sync err');
      usePerpsStore.setState({ wsStatus: 'disconnected', hasAnyExposure: true, feedStale: false });
      usePredictionsStore.setState({ wsStatus: 'disconnected', hasAnyExposure: true, feedStale: false });
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: 'https://alerts.bread.example',
        registrationId: null,
        registeredAccountPublicKey: 'pk_coord',
        deviceId: 'dev_1',
        lastSyncedPrivacyMode: 'private',
        lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours),
        lastError: null
      });
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true });

      const h1 = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(30_100);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(useAlertsStore.getState().remoteSyncState.lastError).toBe('sync_failed');
      h1.unmount();

      // Recoverable defaults with an encrypted item awaiting an authenticated profile
      mockFetchAllMids.mockResolvedValue({ BTC: '90000', sol: '100.5' });
      mockPredFetchMarkets.mockResolvedValue({ outcomes: [{ outcomeId: 5, title: 'Cut', yesPx: '0.7' }], groups: [] });
      mockFetchInbox.mockReset();
      mockFetchInbox.mockResolvedValue({
        items: [
          {
            id: 'ev_noprof_1',
            ...remoteOrigin(),
            kind: 'liquidation_urgent',
            category: 'perps',
            severity: 'urgent',
            redactedTitle: 'Alert',
            redactedBody: 'Open',
            e2eeEnvelope: 'cipher_b64'
          }
        ]
      });

      // Off-tab perps positions edge cases + null clearinghouse + settledOutcomes fallback + null account + missing client.dispose()
      mockPredIncludeDispose = false;
      mockSnapshot = {
        ...origSnapshot,
        config: {
          ...origSnapshot.config,
          predictions: { apiUrl: 'https://pred.example' }
        }
      };
      mockFetchBurnerSnap
        .mockResolvedValueOnce({
          snapshot: {
            burnerIndex: 0,
            accountValueUsd: '1000',
            spotUsdcUsd: '0',
            openOrders: [],
            clearinghouse: null as any
          } as any
        })
        .mockResolvedValueOnce({
          snapshot: {
            burnerIndex: 1,
            accountValueUsd: '1000',
            spotUsdcUsd: '0',
            openOrders: [],
            clearinghouse: {
              assetPositions: [
                { position: { coin: 'btc', szi: '0', entryPx: '90000', liquidationPx: '80000' } },
                { position: { coin: 'ETH', szi: '1', entryPx: '3000', liquidationPx: '1000' } },
                { position: { coin: 'SOL', szi: '-1', entryPx: '100', liquidationPx: '101' } }
              ]
            }
          } as any
        });
      mockPredFetchBurner.mockResolvedValueOnce({ snapshot: null as any }).mockResolvedValueOnce({
        snapshot: {
          burnerIndex: 1,
          address: '0x1',
          spotWithdrawableUsd: '0',
          outcomeSharesValueUsd: '10',
          openOrders: [],
          holdings: [
            { outcomeId: 5, side: 0, shares: '5' },
            { outcomeId: 99, side: 0, shares: '5' }
          ]
        } as any
      });
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: null });
      usePerpsStore.setState({
        burners: [{ index: 0, address: '0x0' } as any, { index: 1, address: '0x1' } as any],
        hasAnyExposure: true,
        wsStatus: 'disconnected',
        feedStale: false
      });
      usePredictionsStore.setState({
        burners: [{ index: 0, address: '0x0' } as any, { index: 1, address: '0x1' } as any],
        settledOutcomes: { 5: { outcomeId: 5, settledPxBySide: ['1', '0'] } } as any,
        hasAnyExposure: true,
        wsStatus: 'disconnected'
      });
      const h2 = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(30_100);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      h2.unmount();
      expect(mockPredWsReset).toHaveBeenCalled();

      // Connected ws + missing configs skip off-tab polling
      mockSnapshot = origSnapshot;
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_coord', name: 'M' } as any
      });
      usePerpsStore.setState({ wsStatus: 'connected', hasAnyExposure: true, feedStale: false });
      usePredictionsStore.setState({ wsStatus: 'connected', hasAnyExposure: true, feedStale: false });
      const h3 = render(<CoordinatorHarness />);
      h3.unmount();

      usePerpsStore.setState({
        wsStatus: 'disconnected',
        hasAnyExposure: true,
        feedStale: false,
        burners: [{ index: 0, address: '0x0' } as any]
      });
      usePredictionsStore.setState({
        wsStatus: 'disconnected',
        hasAnyExposure: true,
        feedStale: false,
        burners: [{ index: 0, address: '0x0' } as any]
      });
      mockSnapshot = {
        status: 'ready',
        network: 'mainnet',
        config: { ...origSnapshot.config, features: { alertsPush: false } }
      };
      const h4 = render(<CoordinatorHarness />);
      h4.unmount();
      mockSnapshot = origSnapshot;

      // Cancel pending market reads before applying either snapshot.
      let resMids!: (v: Record<string, string>) => void;
      let resMarkets!: (v: any) => void;
      mockFetchAllMids.mockImplementationOnce(
        () =>
          new Promise(r => {
            resMids = r;
          })
      );
      mockPredFetchMarkets.mockImplementationOnce(
        () =>
          new Promise(r => {
            resMarkets = r;
          })
      );
      const h5 = render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });
      expect(resMids).toEqual(expect.any(Function));
      expect(resMarkets).toEqual(expect.any(Function));
      const midsBeforeCancel = usePerpsStore.getState().mids;
      const marketsBeforeCancel = usePredictionsStore.getState().markets;
      h5.unmount();
      await act(async () => {
        resMids({ BTC: '99999' });
        resMarkets({ outcomes: [{ outcomeId: 100, title: 'Stale market', yesPx: '0.7' }], groups: [] });
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(usePerpsStore.getState().mids).toBe(midsBeforeCancel);
      expect(usePredictionsStore.getState().markets).toBe(marketsBeforeCancel);

      // Cancel pending burner reads before applying either snapshot.
      let resBurner!: (v: any) => void;
      let resPredBurner!: (v: any) => void;
      mockFetchAllMids.mockResolvedValue({ BTC: '90000' });
      mockFetchBurnerSnap.mockImplementationOnce(
        () =>
          new Promise(r => {
            resBurner = r;
          })
      );
      mockPredFetchBurner.mockImplementationOnce(
        () =>
          new Promise(r => {
            resPredBurner = r;
          })
      );
      usePerpsStore.setState({
        burners: [{ index: 0, address: '0x0' } as any, { index: 1, address: '0x1' } as any],
        hasAnyExposure: true,
        wsStatus: 'disconnected',
        feedStale: false
      });
      usePredictionsStore.setState({
        burners: [{ index: 0, address: '0x0' } as any, { index: 1, address: '0x1' } as any],
        hasAnyExposure: true,
        wsStatus: 'disconnected',
        feedStale: false
      });
      const h6 = render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });
      expect(resBurner).toEqual(expect.any(Function));
      expect(resPredBurner).toEqual(expect.any(Function));
      const perpsBurnersBeforeCancel = usePerpsStore.getState().burnerSnapshots;
      const predictionsBurnersBeforeCancel = usePredictionsStore.getState().burnerSnapshots;
      h6.unmount();
      await act(async () => {
        resBurner({ snapshot: { burnerIndex: 0, accountValueUsd: '99', clearinghouse: null } });
        resPredBurner({ snapshot: { burnerIndex: 0, outcomeSharesValueUsd: '99', holdings: [] } });
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(usePerpsStore.getState().burnerSnapshots).toBe(perpsBurnersBeforeCancel);
      expect(usePredictionsStore.getState().burnerSnapshots).toBe(predictionsBurnersBeforeCancel);

      // feedStale turns true while fetchAllMids is in-flight AND skips subsequent interval
      let resMids2!: (v: Record<string, string>) => void;
      mockFetchAllMids.mockImplementationOnce(
        () =>
          new Promise(r => {
            resMids2 = r;
          })
      );
      usePerpsStore.setState({ wsStatus: 'disconnected', feedStale: false, hasAnyExposure: true });
      const h7 = render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_100);
      });
      expect(resMids2).toEqual(expect.any(Function));
      const midsBeforeStale = usePerpsStore.getState().mids;
      act(() => usePerpsStore.setState({ feedStale: true }));
      await act(async () => {
        resMids2({ BTC: '99998' });
        await jest.advanceTimersByTimeAsync(30_100);
      });
      expect(usePerpsStore.getState().mids).toBe(midsBeforeStale);
      h7.unmount();

      // Reset sync mock & cover inbox fetch without items + profileRegistered false
      mockSyncRules.mockResolvedValue({ synced: 0 });
    } finally {
      mockSnapshot = origSnapshot;
      mockPredIncludeDispose = true;
      jest.useRealTimers();
    }
  });

  it.each([
    { phase: 'registration', registered: false, mounted: true },
    { phase: 'registration', registered: false, mounted: false },
    { phase: 'rule sync', registered: true, mounted: false }
  ])('completes pending $phase with coordinator mounted: $mounted', async ({ registered, mounted }) => {
    jest.useFakeTimers();
    try {
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
      const endpoint = 'https://alerts.bread.example';
      const { preferences } = useAlertsStore.getState();
      if (registered) {
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          registeredEndpoint: endpoint,
          registrationId: null,
          registeredAccountPublicKey: 'pk_coord',
          registeredNetwork: 'mainnet',
          deviceId: 'dev_1',
          lastSyncedPrivacyMode: 'private',
          lastSyncedQuietHoursJson: JSON.stringify(preferences.quietHours),
          lastSyncedCategoriesJson: JSON.stringify(preferences.categories)
        });
      }
      let expectedBinding = useAlertsStore.getState().remoteSyncState;
      let completeRequest!: () => void;
      if (registered) {
        mockSyncRules.mockImplementationOnce(
          () =>
            new Promise(resolve => {
              completeRequest = () => resolve({ synced: 1 });
            })
        );
      } else {
        const persistRegistration = mockRegisterDevice.getMockImplementation()!;
        mockRegisterDevice.mockImplementationOnce(async (...args) => {
          await new Promise<void>(resolve => {
            completeRequest = resolve;
          });
          const registration = await persistRegistration(...args);
          expectedBinding = useAlertsStore.getState().remoteSyncState;
          return registration;
        });
      }
      const { unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      expect(completeRequest).toEqual(expect.any(Function));
      expect(mockFetchInbox).not.toHaveBeenCalled();
      if (!mounted) unmount();
      if (registered) expectedBinding = useAlertsStore.getState().remoteSyncState;
      await act(async () => {
        completeRequest();
        await jest.advanceTimersByTimeAsync(0);
      });

      const binding = useAlertsStore.getState().remoteSyncState;
      expect(binding).toEqual(expectedBinding);
      expect(binding).toMatchObject({
        profileRegistered: true,
        registeredEndpoint: endpoint,
        registrationId: null,
        registeredAccountPublicKey: 'pk_coord',
        deviceId: 'dev_1'
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(Number(!registered));
      expect(mockSyncRules).toHaveBeenCalledTimes(Number(mounted || registered));
      expect(mockFetchInbox).toHaveBeenCalledTimes(Number(mounted));
      if (mounted) unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('discards a decrypted inbox item when the wallet locks before decryption completes', async () => {
    jest.useFakeTimers();
    try {
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: 'https://alerts.bread.example',
        registrationId: null,
        registeredAccountPublicKey: 'pk_coord',
        deviceId: 'dev_1',
        lastSyncedPrivacyMode: 'private',
        lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours)
      });
      mockFetchInbox.mockResolvedValueOnce({
        profileId: 'prof_1',
        items: [
          {
            id: 'ev_stale_decrypt',
            ...remoteOrigin(),
            kind: 'price_target',
            category: 'prices',
            severity: 'normal',
            redactedTitle: 'Alert',
            redactedBody: 'Open',
            e2eeEnvelope: 'pending_cipher'
          }
        ]
      });
      let resolveDecrypt!: (payload: Awaited<ReturnType<typeof mockDecrypt>>) => void;
      mockDecrypt.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveDecrypt = resolve;
          })
      );
      render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      expect(resolveDecrypt).toEqual(expect.any(Function));
      expect(mockDecrypt).toHaveBeenCalledWith('pending_cipher', {
        profileId: 'prof_1',
        deviceId: 'dev_1',
        eventId: 'ev_stale_decrypt'
      });

      act(() => useWalletStore.setState({ status: WalletStatus.Locked }));
      const scope = buildAlertScopeKey('pk_coord', 'mainnet');
      const inboxAfterLock = useAlertsStore.getState().inboxByScope[scope];
      await act(async () => {
        resolveDecrypt({ detailedTitle: 'Stale alert', detailedBody: 'Open', route: '/alerts' });
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(useAlertsStore.getState().inboxByScope[scope]).toBe(inboxAfterLock);
      expect(mockAckInbox).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stores one mixed-scope inbox poll on each originating account and network', async () => {
    jest.useFakeTimers();
    try {
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registeredEndpoint: 'https://alerts.bread.example',
        registrationId: null,
        registeredAccountPublicKey: 'pk_coord',
        deviceId: 'dev_1',
        lastSyncedPrivacyMode: 'private',
        lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours)
      });
      const owned = [
        { accountPublicKey: 'pk_coord', network: 'mainnet' },
        { accountPublicKey: 'pk_other_coord', network: 'testnet' }
      ];
      const items = owned.map((origin, index) => {
        const rule = useAlertsStore.getState().addRule({
          ...origin,
          kind: 'spot_price_target',
          category: 'prices',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '100000', repeat: true }
        });
        return {
          id: `evt_coord_scope_${index}`,
          ruleId: rule.id,
          ruleArmRev: rule.armRevision,
          kind: 'price_target' as const,
          category: 'prices' as const,
          severity: 'normal' as const,
          redactedTitle: 'Bread Alert',
          redactedBody: 'Open Bread',
          createdAt: 5_000 + index
        };
      });
      const hashedOrigin = { accountPublicKey: 'pk_hash_coord', network: 'localnet' };
      useAlertsStore.getState().addRule({
        ...hashedOrigin,
        kind: 'spot_price_target',
        category: 'prices',
        params: { symbol: 'ETH', direction: 'above', targetPrice: '4000', repeat: true }
      });
      const hashed = {
        id: 'evt_coord_origin',
        kind: 'price_target' as const,
        category: 'prices' as const,
        severity: 'normal' as const,
        redactedTitle: 'Bread Alert',
        redactedBody: 'Open Bread',
        createdAt: 5_002,
        originNetwork: hashedOrigin.network,
        accountRef: accountRefForPublicKey(hashedOrigin.accountPublicKey)
      };
      const unresolved = {
        id: 'evt_coord_unresolved',
        ruleId: 'rule_missing_scope',
        kind: 'price_target' as const,
        category: 'prices' as const,
        severity: 'normal' as const,
        redactedTitle: 'Bread Alert',
        redactedBody: 'Open Bread',
        createdAt: 5_003
      };
      mockFetchInbox.mockResolvedValueOnce({
        profileId: 'prof_1',
        items: [...items, hashed, unresolved]
      });
      render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      for (const [index, origin] of owned.entries()) {
        const itemScope = buildAlertScopeKey(origin.accountPublicKey, origin.network);
        expect(useAlertsStore.getState().inboxByScope[itemScope]).toMatchObject([{ ...origin, id: items[index]!.id }]);
      }
      const hashedScope = buildAlertScopeKey(hashedOrigin.accountPublicKey, hashedOrigin.network);
      expect(useAlertsStore.getState().inboxByScope[hashedScope]).toMatchObject([{ ...hashedOrigin, id: hashed.id }]);
      const storedIds = Object.values(useAlertsStore.getState().inboxByScope)
        .flat()
        .map(item => item.id);
      expect(storedIds).not.toContain(unresolved.id);
      expect(mockAckInbox).toHaveBeenCalledWith(expect.any(Object), [...items.map(item => item.id), hashed.id]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('uploads & refreshes mobile push tokens and dynamically syncs burner/NoteTag watch rules when opted in', async () => {
    jest.useFakeTimers();
    try {
      mockIsMobile = true;
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_mobile_1', name: 'Mobile' } as any
      });
      usePerpsStore.setState({
        loaded: true,
        burnerLoadError: null,
        hydratedAccountPublicKey: 'pk_mobile_1',
        hydratedApiUrl: perpsSource.apiUrl,
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111' } as any]
      });
      usePredictionsStore.setState({
        exposureHydrated: true,
        burnerLoadError: null,
        hydratedAccountPublicKey: 'pk_mobile_1',
        hydratedApiUrl: predictionsApiUrl,
        burners: [{ index: 0, address: '0x2222222222222222222222222222222222222222' } as any],
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x2222222222222222222222222222222222222222',
            spotWithdrawableUsd: '0',
            outcomeSharesValueUsd: '25',
            openOrders: [],
            holdings: [
              // Valid unsettled positive holdings (duplicates + unsorted + capped at 50)
              ...Array.from({ length: 52 }, (_, idx) => ({
                outcomeId: 100 - idx,
                side: 0 as const,
                shares: '5',
                markPx: '0.5',
                marketValueUsd: '2.5'
              })),
              {
                outcomeId: 99,
                side: 1 as const,
                shares: '3',
                markPx: '0.5',
                marketValueUsd: '1.5'
              },
              // Zero-share and already-settled holdings must be excluded from watch outcomeIds
              {
                outcomeId: 999,
                side: 0 as const,
                shares: '0',
                markPx: '0.5',
                marketValueUsd: '0'
              },
              {
                outcomeId: 888,
                side: 0 as const,
                shares: '10',
                markPx: '1',
                marketValueUsd: '10',
                settled: { outcomeId: 888, settledPxBySide: ['1', '0'] }
              }
            ] as any
          } as any
        }
      });
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({
        remotePushOptIn: true,
        burnerWatchOptIn: true,
        noteTagWakeupOptIn: true
      });
      // Pre-seeded user-created burner & NoteTag rules should deduplicate against synthetic watch rules
      const mobileScope = 'pk_mobile_1:mainnet';
      useAlertsStore.getState().addRule({
        kind: 'perps_margin_health',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_mobile_1',
        params: {
          burnerAddress: '0x1111111111111111111111111111111111111111',
          cautionDistancePct: 15,
          urgentDistancePct: 8
        }
      });
      useAlertsStore.getState().addRule({
        kind: 'miden_notetag_wakeup',
        category: 'wallet',
        network: 'mainnet',
        accountPublicKey: 'pk_mobile_1',
        params: { prefix: 7, bitLength: 14 }
      });

      const { unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      expect(mockRegisterMobileToken).toHaveBeenCalledTimes(1);
      expect(mockRegisterDevice).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ pushToken: 'apns_tok_init', accountPublicKey: 'pk_mobile_1' })
      );
      expect(mockSyncRules).toHaveBeenCalled();
      const firstSyncedRules = mockSyncRules.mock.calls.at(-1)?.[1] as Array<{ id: string; kind: string }>;
      const firstSyncedKinds = firstSyncedRules.map(r => r.kind);
      expect(firstSyncedKinds).toEqual(
        expect.arrayContaining([
          'perps_margin_health',
          'perps_fill',
          'prediction_fill',
          'prediction_settlement',
          'miden_notetag_wakeup'
        ])
      );
      // Verify dedup: still only 1 margin health & 1 notetag wakeup rule
      expect(firstSyncedRules.filter(r => r.kind === 'perps_margin_health')).toHaveLength(1);
      expect(firstSyncedRules.filter(r => r.kind === 'miden_notetag_wakeup')).toHaveLength(1);
      const settlementRule = firstSyncedRules.find(r => r.kind === 'prediction_settlement') as
        | { id: string; params: { outcomeIds?: number[] } }
        | undefined;
      expect(settlementRule?.id.startsWith('watch_prs_')).toBe(true);
      expect(settlementRule?.params.outcomeIds).toHaveLength(50);
      expect(settlementRule?.params.outcomeIds?.[0]).toBe(49);
      expect(settlementRule?.params.outcomeIds?.[49]).toBe(98);
      expect(settlementRule?.params.outcomeIds).not.toContain(888);
      expect(settlementRule?.params.outcomeIds).not.toContain(999);
      for (const syncedRule of firstSyncedRules) {
        expect(syncedRule.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      }

      // Clean user-seeded rules & trigger token refresh -> device re-registers and synthetic watch IDs match worker rules
      mockCachedPushToken = 'apns_tok_rotated';
      mockSyncRules.mockClear();
      act(() => {
        for (const r of useAlertsStore.getState().rulesByScope[mobileScope] ?? []) {
          useAlertsStore.getState().deleteRule(mobileScope, r.id);
        }
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          registeredEndpoint: 'https://alerts.bread.example',
          registeredAccountPublicKey: 'pk_mobile_1',
          deviceId: 'dev_1',
          pushTokenHash: 'old_hash',
          lastSyncedPrivacyMode: 'private',
          lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours)
        });
        pushRefreshSubscriber?.('apns_tok_rotated');
      });
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockRegisterDevice).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ pushToken: 'apns_tok_rotated' })
      );
      const syntheticWatchRules = mockSyncRules.mock.calls.at(-1)?.[1] as Array<{ id: string; kind: string }>;
      for (const kind of ['perps_margin_health', 'perps_fill', 'prediction_fill', 'prediction_settlement']) {
        expect(syntheticWatchRules.find(rule => rule.kind === kind)).toEqual(
          expect.objectContaining({ accountPublicKey: 'pk_mobile_1', network: 'mainnet' })
        );
      }
      expect(syntheticWatchRules.some(r => r.id.startsWith('watch_pm_'))).toBe(true);
      expect(syntheticWatchRules.some(r => r.id.startsWith('watch_nt_'))).toBe(true);
      for (const syncedRule of syntheticWatchRules) {
        expect(syncedRule.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      }

      // Toggling burnerWatchOptIn + noteTagWakeupOptIn OFF purges synthetic rules on next sync
      mockSyncRules.mockClear();
      act(() => {
        useAlertsStore.getState().setPreferences({
          burnerWatchOptIn: false,
          noteTagWakeupOptIn: false
        });
      });
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockSyncRules).toHaveBeenCalled();
      expect(mockSyncRules.mock.calls.at(-1)?.[1]).toEqual([]);
      unmount();
    } finally {
      mockIsMobile = false;
      jest.useRealTimers();
    }
  });

  it('does not steal pending deep-link on Extension lock->unlock transition before Unlock reloads', async () => {
    (globalThis as { __mockCoordIsExtension?: boolean }).__mockCoordIsExtension = true;
    const initialUrl = window.location.href;
    const route = '/perps/position/BTC?action=add-margin';
    window.history.replaceState(null, '', `/fullpage.html#${route}`);
    try {
      useWalletStore.setState({
        status: WalletStatus.Locked,
        currentAccount: { publicKey: 'pk_ext_lock', name: 'Ext' } as any
      });
      useAlertsStore.setState({ hydrated: true });
      await setPendingAlertDeepLink({ route });

      const { unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        await Promise.resolve();
      });

      act(() => {
        useWalletStore.setState({ status: WalletStatus.Ready });
      });
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });

      expect(mockNavigate).not.toHaveBeenCalled();
      const stored = await getStorageProvider().get([ALERTS_PENDING_DEEP_LINK_KEY]);
      expect(stored[ALERTS_PENDING_DEEP_LINK_KEY]?.route).toBe(route);
      unmount();
    } finally {
      (globalThis as { __mockCoordIsExtension?: boolean }).__mockCoordIsExtension = false;
      window.history.replaceState(null, '', initialUrl);
      await clearPendingAlertDeepLink();
    }
  });

  it('settles a direct extension alert handoff in an already Ready tab', async () => {
    const platform = globalThis as { __mockCoordIsExtension?: boolean };
    platform.__mockCoordIsExtension = true;
    const initialUrl = window.location.href;
    const notifyRoute = '/perps/market/ETH';
    window.history.replaceState(null, '', '/fullpage.html#/markets/spot');
    useAlertsStore.setState({ hydrated: true });
    const { unmount } = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      await setPendingAlertDeepLink({ route: notifyRoute, alertId: 'evt_ready_tab' });

      act(() => {
        window.history.replaceState(null, '', '#/settings');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await act(async () => {
        await Promise.resolve();
      });
      const stored = () => getStorageProvider().get([ALERTS_PENDING_DEEP_LINK_KEY]);
      expect((await stored())[ALERTS_PENDING_DEEP_LINK_KEY]?.alertId).toBe('evt_ready_tab');

      act(() => {
        window.history.replaceState(null, '', `#${notifyRoute}`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await waitFor(async () => expect((await stored())[ALERTS_PENDING_DEEP_LINK_KEY]).toBeUndefined());
      const repeat = await setPendingAlertDeepLink({
        route: notifyRoute,
        alertId: 'evt_same_url',
        accountPublicKey: 'pk_other'
      });
      act(() => {
        for (const listener of mockExtensionListeners) {
          listener({ [ALERTS_PENDING_DEEP_LINK_KEY]: { newValue: repeat } }, 'local');
        }
      });
      await waitFor(async () => expect((await stored())[ALERTS_PENDING_DEEP_LINK_KEY]).toBeUndefined());
      expect(useAlertsStore.getState().pendingMismatchAccount).toBe('pk_other');
      expect(mockNavigate).not.toHaveBeenCalled();
    } finally {
      unmount();
      await clearPendingAlertDeepLink();
      platform.__mockCoordIsExtension = false;
      window.history.replaceState(null, '', initialUrl);
    }
  });

  it('keeps a different pending alert when a Ready extension fullpage mounts at an existing route', async () => {
    const platform = globalThis as { __mockCoordIsExtension?: boolean };
    const initialUrl = window.location.href;
    platform.__mockCoordIsExtension = true;
    window.history.replaceState(null, '', '/fullpage.html#/markets/spot');
    useAlertsStore.setState({ hydrated: true });
    const pending = await setPendingAlertDeepLink({ route: '/perps/market/ETH', alertId: 'evt_for_another_route' });
    const stored = async () =>
      (await getStorageProvider().get([ALERTS_PENDING_DEEP_LINK_KEY]))[ALERTS_PENDING_DEEP_LINK_KEY];
    expect(await stored()).toEqual(pending);

    let mounted = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await inStorageTurn(ALERTS_PENDING_DEEP_LINK_KEY, async () => {});
      });
      expect(await stored()).toEqual(pending);
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/markets/spot');

      mounted.unmount();
      window.history.replaceState(null, '', '#/perps/market/ETH');
      mounted = render(<CoordinatorHarness />);
      await waitFor(async () => expect(await stored()).toBeUndefined());
      expect(mockNavigate).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      await clearPendingAlertDeepLink();
      delete platform.__mockCoordIsExtension;
      window.history.replaceState(null, '', initialUrl);
    }
  });

  it('leaves a pending link for Unlock on a native Locked-to-Ready transition', async () => {
    useWalletStore.setState({
      status: WalletStatus.Locked,
      currentAccount: { publicKey: 'pk_native_lock', name: 'Native' } as any
    });
    useAlertsStore.setState({ hydrated: true });
    await setPendingAlertDeepLink({ route: '/perps/position/BTC?action=add-margin' });

    const { unmount } = render(<CoordinatorHarness />);
    try {
      act(() => {
        useWalletStore.setState({ status: WalletStatus.Ready });
      });
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      expect(mockNavigate).not.toHaveBeenCalled();
      expect((await consumePendingAlertDeepLink())?.route).toBe('/perps/position/BTC?action=add-margin');
    } finally {
      unmount();
      await clearPendingAlertDeepLink();
    }
  });

  it('opens one cold-ready pending link and leaves the current URL when the link is absent or expired', async () => {
    window.location.hash = '#/markets/spot';
    useWalletStore.setState({ status: WalletStatus.Idle });
    mockReady = false;
    await setPendingAlertDeepLink({ route: '/perps/market/ETH', alertId: 'cold_ready' });
    const ready = render(<CoordinatorHarness />);
    try {
      expect(mockNavigate).not.toHaveBeenCalled();
      act(() => {
        mockReady = true;
        useWalletStore.setState({ status: WalletStatus.Ready });
      });
      await waitFor(() => expect(mockNavigate).toHaveBeenCalledTimes(1));
      expect(mockNavigate).toHaveBeenCalledWith('/perps/market/ETH');
      expect(await consumePendingAlertDeepLink()).toBeNull();
    } finally {
      ready.unmount();
    }

    mockNavigate.mockClear();
    window.location.hash = '#/receive';
    const absent = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
      });
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/receive');
    } finally {
      absent.unmount();
    }

    await getStorageProvider().set({
      [ALERTS_PENDING_DEEP_LINK_KEY]: { route: '/alerts', createdAt: Date.now() - 11 * 60 * 1000 }
    });
    mockNavigate.mockClear();
    window.location.hash = '#/settings';
    const expired = render(<CoordinatorHarness />);
    try {
      await waitFor(async () => {
        const stored = await getStorageProvider().get([ALERTS_PENDING_DEEP_LINK_KEY]);
        expect(stored[ALERTS_PENDING_DEEP_LINK_KEY]).toBeUndefined();
      });
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/settings');
    } finally {
      expired.unmount();
      await clearPendingAlertDeepLink();
    }
  });

  it('caps combined Perps, Predictions, and user burner watch rules at 5 unique burner addresses', async () => {
    jest.useFakeTimers();
    try {
      mockIsMobile = true;
      mockSyncRules.mockClear();
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_burner_cap', name: 'Cap' } as any
      });
      usePerpsStore.setState({
        loaded: true,
        burnerLoadError: null,
        hydratedAccountPublicKey: 'pk_burner_cap',
        hydratedApiUrl: perpsSource.apiUrl,
        burners: [1, 2, 3, 4].map(i => ({ index: i - 1, address: `0x${String(i).repeat(40)}` })) as any
      });
      usePredictionsStore.setState({
        exposureHydrated: true,
        burnerLoadError: null,
        hydratedAccountPublicKey: 'pk_burner_cap',
        hydratedApiUrl: predictionsApiUrl,
        burners: [5, 6, 7, 8].map(i => ({ index: i - 5, address: `0x${String(i).repeat(40)}` })) as any
      });
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({
        remotePushOptIn: true,
        burnerWatchOptIn: true
      });
      useAlertsStore.getState().addRule({
        kind: 'perps_margin_health',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_burner_cap',
        params: {
          burnerAddress: `0x${'a'.repeat(40)}`,
          cautionDistancePct: 15,
          urgentDistancePct: 8
        }
      });

      const { unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      expect(mockSyncRules).toHaveBeenCalled();
      const synced = mockSyncRules.mock.calls.at(-1)?.[1] as Array<{ params?: { burnerAddress?: string } }>;
      const uniqueBurners = new Set(
        synced
          .map(r => (typeof r.params?.burnerAddress === 'string' ? r.params.burnerAddress.toLowerCase() : ''))
          .filter(Boolean)
      );
      expect(uniqueBurners.size).toBeLessThanOrEqual(5);
      expect(uniqueBurners.size).toBe(5);
      unmount();
    } finally {
      mockIsMobile = false;
      jest.useRealTimers();
    }
  });

  it.each([
    { exposure: 'verified provider exposure', current: true },
    { exposure: 'previous provider exposure on the same account', current: false }
  ])('R5 generated Watch rules preserve scope for $exposure', async ({ current }) => {
    const { AlertsApiClient } = jest.requireActual<typeof import('./api-client')>('./api-client');
    const accountPublicKey = 'pk_coord';
    const initialPerps = usePerpsStore.getState();
    const initialPredictions = usePredictionsStore.getState();
    usePerpsStore.setState({
      loaded: true,
      burnerLoadError: null,
      hydratedAccountPublicKey: accountPublicKey,
      hydratedApiUrl: current ? mockSnapshot.config.perps.apiUrl : 'https://old-perps.example',
      burners: [{ index: 0, address: `0x${'a'.repeat(40)}` }] as typeof initialPerps.burners
    });
    usePredictionsStore.setState({
      exposureHydrated: true,
      burnerLoadError: null,
      hydratedAccountPublicKey: accountPublicKey,
      hydratedApiUrl: current ? mockSnapshot.config.predictions.apiUrl : 'https://old-predictions.example',
      burners: [{ index: 0, address: `0x${'b'.repeat(40)}` }] as typeof initialPredictions.burners,
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: `0x${'b'.repeat(40)}`,
          userRole: 'user',
          activated: true,
          spotUsdcUsd: '0',
          perpWithdrawableUsd: '0',
          perpAccountValueUsd: '0',
          outcomeSharesValueUsd: '1',
          clearinghouse: null,
          spotBalances: [],
          holdings: [
            {
              outcomeId: 41,
              side: 0,
              encoding: 410,
              balanceCoin: '+410',
              coin: '#410',
              assetId: 100_000_410,
              shares: '1',
              holdShares: '0',
              availableShares: '1',
              markPx: '1',
              marketValueUsd: '1'
            }
          ],
          openOrders: [],
          updatedAt: Date.now()
        }
      }
    });
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true, burnerWatchOptIn: true });

    const putBodies: string[] = [];
    const response = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }) as Response;
    const client = new AlertsApiClient({
      signer: {
        getPublicKey: async () => 'fixture_public_key',
        signLogin: async () => 'fixture_signature',
        getE2eePublicKey: async () => null,
        decryptEnvelope: async () => null
      },
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.origin !== 'https://alerts.bread.example') throw new Error('Unexpected alerts endpoint');
        if (url.pathname === '/v1/auth/nonce') return response({ nonce: 'fixture_nonce' });
        if (url.pathname === '/v1/auth/login') {
          return response({ accessToken: 'fixture_token', expiresIn: 3600, profileId: 'prof_1' });
        }
        if (url.pathname === '/v1/rules/sync' && init?.method === 'PUT') {
          putBodies.push(String(init.body));
          return response({ ok: true });
        }
        throw new Error('Unexpected alerts request');
      }
    });
    const originalSync = mockSyncRules.getMockImplementation()!;
    mockSyncRules.mockImplementation((...args) => Reflect.apply(client.syncRules, client, args));
    jest.useFakeTimers();
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });
      expect(putBodies).toHaveLength(1);
      const body = JSON.parse(putBodies[0]!) as {
        rules: Array<{ kind: string; accountRef?: string; network: string }>;
        incompleteWatchCategories: string[];
      };
      expect(putBodies[0]).not.toContain(accountPublicKey);
      const expectedKinds = current
        ? ['perps_margin_health', 'perps_fill', 'prediction_fill', 'prediction_settlement']
        : [];
      const expectedRules = expectedKinds.map(kind => ({
        kind,
        accountRef: accountRefForPublicKey(accountPublicKey),
        network: 'mainnet'
      }));
      expect(body.rules.map(({ kind, accountRef, network }) => ({ kind, accountRef, network }))).toEqual(expectedRules);
      expect(body.incompleteWatchCategories).toEqual(current ? [] : ['perps', 'predictions']);
    } finally {
      view.unmount();
      mockSyncRules.mockImplementation(originalSync);
      usePerpsStore.setState(initialPerps);
      usePredictionsStore.setState(initialPredictions);
      jest.useRealTimers();
    }
  });

  it('completes register -> syncRules -> ackInbox without self-cancelling and avoids sync churn on price ticks', async () => {
    jest.useFakeTimers();
    try {
      mockRegisterDevice.mockClear();
      mockSyncRules.mockClear();
      mockFetchInbox.mockClear();
      mockAckInbox.mockClear();
      mockFetchInbox.mockResolvedValueOnce({
        items: [
          {
            id: 'ev_sync_1',
            ...remoteOrigin('pk_storm'),
            kind: 'price_target',
            category: 'prices',
            severity: 'normal',
            redactedTitle: 'Alert',
            redactedBody: 'Open'
          }
        ]
      });

      const scope = buildAlertScopeKey('pk_storm', 'mainnet');
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_storm', name: 'Storm' } as any
      });
      useAlertsStore.setState({
        hydrated: true,
        remoteSyncState: { profileRegistered: false, lastError: null }
      });
      useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      useAlertsStore.getState().addRule({
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_storm',
        params: { symbol: 'MIDEN', direction: 'above', targetPrice: '999' }
      });
      useWalletStore.setState({
        tokenPrices: { MIDEN: { price: 1.0, percentageChange24h: 0 } } as any
      });

      mockRegisterDevice.mockImplementationOnce(async () => {
        const prefs = useAlertsStore.getState().preferences;
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          registeredEndpoint: 'https://alerts.bread.example',
          deviceId: 'dev_storm',
          registrationId: null,
          registeredAccountPublicKey: 'pk_storm',
          registeredNetwork: 'mainnet',
          lastSyncedPrivacyMode: prefs.privacyMode,
          lastSyncedQuietHoursJson: JSON.stringify(prefs.quietHours),
          lastSyncedCategoriesJson: JSON.stringify(prefs.categories)
        });
        return { registered: true, deviceId: 'dev_storm' };
      });

      const { rerender, unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });

      // Must complete registerDevice -> syncRules -> fetchInbox -> ackInbox in ONE pass without cancelling itself
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockSyncRules).toHaveBeenCalledTimes(1);
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);
      expect(mockAckInbox).toHaveBeenCalledTimes(1);
      expect(mockDecrypt).not.toHaveBeenCalled();

      // Non-triggering price ticks and focusMute changes MUST NOT mutate rulesByScope or restart remote sync
      const rulesRefAfterInit = useAlertsStore.getState().rulesByScope;
      for (const px of [1.1, 1.2, 1.3]) {
        act(() => {
          useWalletStore.setState({
            tokenPrices: { MIDEN: { price: px, percentageChange24h: 0 } } as any
          });
        });
        rerender(<CoordinatorHarness />);
      }
      act(() => {
        useAlertsStore.getState().setPreferences({ focusMuteUntilMs: Date.now() + 15 * 60_000 });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(1000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      expect(useAlertsStore.getState().rulesByScope).toBe(rulesRefAfterInit);
      expect(mockSyncRules).toHaveBeenCalledTimes(1);
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);

      // 60s inbox poll interval must read fresh remoteSyncState instead of re-registering with stale closure
      await act(async () => {
        jest.advanceTimersByTime(60_000);
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(2);
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(scope).toContain('pk_storm');
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([false, true])(
    'does not delete an unbound legacy registration at the current endpoint on opt-out (pending: %s)',
    async pending => {
      jest.useFakeTimers();
      const previousSnapshot = mockSnapshot;
      mockSnapshot = {
        ...previousSnapshot,
        config: {
          ...previousSnapshot.config,
          alerts: { ...previousSnapshot.config.alerts, serviceUrl: 'https://alerts-current.example' }
        }
      };
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: false });
      useAlertsStore.getState().setRemoteSyncState({
        deviceId: 'legacy_device',
        registrationId: 'legacy_registration',
        profileRegistered: true,
        registeredAccountPublicKey: 'pk_coord',
        ...(pending ? { pendingUnregisterDeviceId: 'legacy_device' } : {})
      });
      mockUnregisterDevice.mockResolvedValue(false);

      const coordinator = render(<CoordinatorHarness />);
      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(3_200);
        });
        expect(mockUnregisterDevice).not.toHaveBeenCalled();
        expect(mockFetchInbox).not.toHaveBeenCalled();
      } finally {
        coordinator.unmount();
        mockSnapshot = previousSnapshot;
        jest.useRealTimers();
      }
    }
  );

  it('guards cold-start unregister, preserves state on failed unregister, serializes pollers with fresh markets, and notifies on desktop', async () => {
    const prevSnapshot = mockSnapshot;
    const originalApplyMarkets = usePredictionsStore.getState().applyMarkets;
    const sink = jest.fn();
    registerPlatformNotificationSink(sink);
    jest.useFakeTimers();
    try {
      // 1) Cold-start loading remote config must NOT unregister or wipe existing remote registration
      mockSnapshot = { ...prevSnapshot, status: 'loading', config: null };
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        registrationId: null,
        deviceId: 'dev_cold',
        registeredAccountPublicKey: 'pk_coord',
        registeredEndpoint: 'https://alerts.bread.example',
        lastSyncedPrivacyMode: 'private'
      });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });

      const { rerender, unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(mockUnregisterDevice).not.toHaveBeenCalled();
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(true);
      expect(useAlertsStore.getState().remoteSyncState.deviceId).toBe('dev_cold');

      // 2) Ready snapshot + opt-out calls unregister, and preserves registration state if server unregister fails
      mockSnapshot = prevSnapshot;
      mockUnregisterDevice.mockResolvedValueOnce(false);
      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockUnregisterDevice).toHaveBeenCalledTimes(1);
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(true);
      expect(useAlertsStore.getState().remoteSyncState.deviceId).toBe('dev_cold');

      // Rejected unregister must be caught silently and preserve registration state
      mockUnregisterDevice.mockRejectedValueOnce(new Error('network_down'));
      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      });
      rerender(<CoordinatorHarness />);
      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(true);
      expect(useAlertsStore.getState().remoteSyncState.deviceId).toBe('dev_cold');

      // 3) Off-tab Perps & Predictions pollers serialize overlapping ticks and read fresh markets after applyMarkets
      mockPerpsAvailState = 'available';
      mockPredOpen = true;
      act(() => {
        usePerpsStore.setState({
          wsStatus: 'disconnected',
          feedStale: false,
          hasAnyExposure: true,
          burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111' } as any],
          burnerSnapshots: {}
        });
        usePredictionsStore.setState({
          wsStatus: 'disconnected',
          hasAnyExposure: true,
          markets: [],
          settledOutcomes: {},
          burners: [{ index: 0, address: '0x2222222222222222222222222222222222222222' } as any],
          burnerSnapshots: {},
          applyMarkets: outcomes => {
            usePredictionsStore.setState({ markets: outcomes });
          }
        });
      });

      let resolveMids!: (val: Record<string, string>) => void;
      mockFetchAllMids.mockImplementationOnce(
        () =>
          new Promise<Record<string, string>>(resolve => {
            resolveMids = resolve;
          })
      );
      let resolveMarkets!: (val: {
        outcomes: Array<{ outcomeId: number; title: string; yesPx: string }>;
        groups: unknown[];
      }) => void;
      mockPredFetchMarkets.mockImplementationOnce(
        () =>
          new Promise<{ outcomes: Array<{ outcomeId: number; title: string; yesPx: string }>; groups: unknown[] }>(
            resolve => {
              resolveMarkets = resolve;
            }
          )
      );

      rerender(<CoordinatorHarness />);
      // Tick 1 starts both pollers and waits
      await act(async () => {
        jest.advanceTimersByTime(30_000);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(mockFetchAllMids).toHaveBeenCalledTimes(1);
      expect(mockPredFetchMarkets).toHaveBeenCalledTimes(1);

      // Tick 2 while Tick 1 is still in flight MUST NOT start overlapping fetches
      await act(async () => {
        jest.advanceTimersByTime(30_000);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(mockFetchAllMids).toHaveBeenCalledTimes(1);
      expect(mockPredFetchMarkets).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveMids({ BTC: '90000' });
        resolveMarkets({ outcomes: [{ outcomeId: 99, title: 'Fresh', yesPx: '0.8' }], groups: [] });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      expect(mockPredFetchBurner).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        [expect.objectContaining({ outcomeId: 99 })],
        undefined
      );

      // Next interval AFTER completion must run again (finally resets inFlight = false)
      await act(async () => {
        jest.advanceTimersByTime(30_000);
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      expect(mockFetchAllMids).toHaveBeenCalledTimes(2);
      expect(mockPredFetchMarkets).toHaveBeenCalledTimes(2);

      // 4) Desktop inbox delivers urgent alerts when the preference allows it,
      //    and syncRemote inFlight guard serializes overlapping 60s polls then releases in finally
      sink.mockClear();
      (globalThis as { __mockCoordIsDesktop?: boolean }).__mockCoordIsDesktop = true;
      mockFetchInbox.mockClear();
      act(() => {
        useAlertsStore.setState({
          remoteSyncState: {
            profileRegistered: true,
            deviceId: 'dev_desk',
            registeredEndpoint: 'https://alerts.bread.example',
            registeredAccountPublicKey: 'pk_coord',
            lastSyncedPrivacyMode: 'private',
            lastSyncedQuietHoursJson: JSON.stringify({
              enabled: true,
              startMin: 0,
              endMin: 1439,
              allowUrgent: true,
              timezone: 'UTC'
            })
          }
        });
        useAlertsStore.getState().setPreferences({
          remotePushOptIn: true,
          quietHours: { enabled: true, startMin: 0, endMin: 1439, allowUrgent: true, timezone: 'UTC' }
        });
      });

      let resolveSlowInbox!: (val: { profileId?: string; items: unknown[] }) => void;
      mockFetchInbox.mockImplementationOnce(
        () =>
          new Promise<{ profileId?: string; items: unknown[] }>(resolve => {
            resolveSlowInbox = resolve;
          })
      );
      rerender(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);
      expect(
        mockFetchInbox.mock.calls.map(
          ([context]) => (context as RemoteAlertsEligibilityInput).remoteConfig?.config?.alerts?.serviceUrl
        )
      ).toEqual(['https://alerts.bread.example']);

      // 60s timer tick while first syncRemote is still awaiting fetchInbox MUST NOT start overlapping fetchInbox
      await act(async () => {
        jest.advanceTimersByTime(60_000);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveSlowInbox({
          profileId: 'prof_desk',
          items: [
            {
              id: 'ev_desk_1',
              ...remoteOrigin(),
              kind: 'price_target',
              category: 'prices',
              severity: 'urgent',
              redactedTitle: 'Bread Alert',
              redactedBody: 'Open Bread'
            }
          ]
        });
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      expect(sink).toHaveBeenCalledWith(expect.objectContaining({ alertId: 'ev_desk_1' }), expect.any(Function));

      // Next 60s poll after resolve must run again (finally resets syncRemote inFlight = false)
      await act(async () => {
        jest.advanceTimersByTime(60_000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(2);

      unmount();
    } finally {
      usePredictionsStore.setState({ applyMarkets: originalApplyMarkets });
      mockSnapshot = prevSnapshot;
      delete (globalThis as { __mockCoordIsDesktop?: boolean }).__mockCoordIsDesktop;
      jest.useRealTimers();
    }
  });

  it('namespaces synthetic watch rules per device with non-zero updatedAt and syncs prediction holding updates', async () => {
    jest.useFakeTimers();
    try {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_watch_1', name: 'A1' } as any
      });
      useAlertsStore.setState({
        hydrated: true,
        remoteSyncState: {
          profileRegistered: true,
          deviceId: 'dev_multi_one',
          registeredAccountPublicKey: 'pk_watch_1',
          lastSyncedPrivacyMode: 'private',
          lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours)
        }
      });
      useAlertsStore.getState().setPreferences({
        remotePushOptIn: true,
        burnerWatchOptIn: true,
        noteTagWakeupOptIn: true
      });
      usePredictionsStore.setState({
        exposureHydrated: true,
        burnerLoadError: null,
        hydratedAccountPublicKey: 'pk_watch_1',
        hydratedApiUrl: predictionsApiUrl,
        burners: [{ index: 0, address: '0x2222222222222222222222222222222222222222' } as any],
        burnerSnapshots: {
          0: {
            holdings: [{ outcomeId: 101, side: 0, shares: '4', markPx: '0.5', marketValueUsd: '2' }]
          } as any
        }
      });

      const { rerender, unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      const synced1 = mockSyncRules.mock.calls.at(-1)?.[1] as Array<{
        id: string;
        kind: string;
        updatedAt: number;
        params: { outcomeIds?: number[]; prefix?: number };
      }>;
      const prs1 = synced1.find(r => r.kind === 'prediction_settlement');
      const nt1 = synced1.find(r => r.kind === 'miden_notetag_wakeup');
      expect(prs1?.updatedAt).toBeGreaterThan(0);
      expect(nt1?.updatedAt).toBeGreaterThan(0);
      expect(prs1?.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(nt1?.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(prs1?.params.outcomeIds).toEqual([101]);

      // Updating outcomeIds triggers a second sync with updated outcomeIds and positive updatedAt
      act(() => {
        usePredictionsStore.setState({
          burnerSnapshots: {
            0: {
              holdings: [
                { outcomeId: 101, side: 0, shares: '4', markPx: '0.5', marketValueUsd: '2' },
                { outcomeId: 205, side: 0, shares: '5', markPx: '0.6', marketValueUsd: '3' }
              ]
            } as any
          }
        });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      const synced2 = mockSyncRules.mock.calls.at(-1)?.[1] as Array<{
        id: string;
        kind: string;
        updatedAt: number;
        params: { outcomeIds?: number[] };
      }>;
      const prs2 = synced2.find(r => r.kind === 'prediction_settlement');
      expect(prs2?.params.outcomeIds).toEqual([101, 205]);
      expect(prs2?.updatedAt).toBeGreaterThan(0);
      expect(prs2?.id).toBe(prs1?.id);

      // Coordinator delegates device scoping to AlertsApiClient.syncRules (single scoping boundary)
      act(() => {
        useAlertsStore.setState({
          remoteSyncState: {
            ...useAlertsStore.getState().remoteSyncState,
            deviceId: 'dev_multi_two'
          }
        });
        usePredictionsStore.setState({
          burnerSnapshots: {
            0: {
              holdings: [{ outcomeId: 309, side: 0, shares: '2', markPx: '0.5', marketValueUsd: '1' }]
            } as any
          }
        });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      const synced3 = mockSyncRules.mock.calls.at(-1)?.[1] as Array<{ id: string; kind: string }>;
      const prs3 = synced3.find(r => r.kind === 'prediction_settlement');
      const nt3 = synced3.find(r => r.kind === 'miden_notetag_wakeup');
      expect(prs3?.id).toBe(prs1?.id);
      expect(nt3?.id).toBe(nt1?.id);
      expect(prs3?.id).not.toMatch(/_d[0-9a-f]{10}$/);
      expect(nt3?.id).not.toMatch(/_d[0-9a-f]{10}$/);
      const _unusedRejectDeviceId: Parameters<typeof import('./useAlertsCoordinator').buildEffectiveSyncRules>[0] = {
        allRules: [],
        preferences: useAlertsStore.getState().preferences,
        accountPublicKey: null,
        network: 'mainnet',
        perpsBurners: [],
        predictionsBurners: [],
        predictionsBurnerSnapshots: {},
        // @ts-expect-error deviceId was removed from buildEffectiveSyncRules (F-09)
        deviceId: 'dev_multi_one'
      };
      void _unusedRejectDeviceId;
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('resets prevRuleSigRef on opt-out and forces rule sync when re-registering without local rule changes', async () => {
    jest.useFakeTimers();
    try {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_reopt_1', name: 'Reopt' } as any
      });
      useAlertsStore.setState({
        hydrated: true,
        remoteSyncState: { profileRegistered: false, lastError: null }
      });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
      useAlertsStore.getState().addRule({
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_reopt_1',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
      });

      mockRegisterDevice.mockImplementation(async () => {
        const prefs = useAlertsStore.getState().preferences;
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          registeredEndpoint: 'https://alerts.bread.example',
          deviceId: 'dev_reopt_1',
          registrationId: null,
          registeredAccountPublicKey: 'pk_reopt_1',
          registeredNetwork: 'mainnet',
          lastSyncedPrivacyMode: prefs.privacyMode,
          lastSyncedQuietHoursJson: JSON.stringify(prefs.quietHours),
          lastSyncedCategoriesJson: JSON.stringify(prefs.categories)
        });
        return { registered: true, deviceId: 'dev_reopt_1' };
      });

      const { rerender, unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockSyncRules).toHaveBeenCalledTimes(1);

      // Opt out -> unregisterDevice wipes remote rules
      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockUnregisterDevice).toHaveBeenCalledTimes(1);
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(false);

      // Opt back in during same session without changing rules -> must re-register AND re-sync rules
      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(2);
      expect(mockSyncRules).toHaveBeenCalledTimes(2);

      // Even when unregisterDevice returns false (leaving profileRegistered: true, so needsRegister=false on re-opt-in),
      // opt-out MUST still reset prevRuleSigRef so re-opting in forces syncRules without needing local rule changes
      mockUnregisterDevice.mockResolvedValueOnce(false);
      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockUnregisterDevice).toHaveBeenCalledTimes(2);
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(true);

      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(2);
      expect(mockSyncRules).toHaveBeenCalledTimes(3);
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('refreshes remote inbox on focus/visible resume with 5s cooldown and skips hidden or unmounted', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
    const origVisDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let visState: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visState
    });
    try {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_resume_1', name: 'Resume' } as any
      });
      useAlertsStore.setState({
        hydrated: true,
        remoteSyncState: {
          profileRegistered: true,
          deviceId: 'dev_resume_1',
          registeredAccountPublicKey: 'pk_resume_1',
          lastSyncedPrivacyMode: 'private',
          lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours),
          lastError: null
        }
      });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });

      const { unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);

      // Within 5s cooldown -> focus event is throttled
      await act(async () => {
        jest.advanceTimersByTime(2_000);
        window.dispatchEvent(new Event('focus'));
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);

      // After 5s cooldown while hidden -> visibilitychange is skipped
      await act(async () => {
        jest.advanceTimersByTime(4_000);
        visState = 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);

      // Visible resume after cooldown -> immediate fetchInbox
      await act(async () => {
        visState = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(2);

      // Unmount removes resume listeners cleanly
      unmount();
      await act(async () => {
        jest.advanceTimersByTime(6_000);
        window.dispatchEvent(new Event('focus'));
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(mockFetchInbox).toHaveBeenCalledTimes(2);
    } finally {
      if (origVisDesc) {
        Object.defineProperty(document, 'visibilityState', origVisDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState;
      }
      jest.useRealTimers();
    }
  });

  it('reconciles worker one-shot fires on inbox poll and re-syncs durable reactivatedAt across remounts', async () => {
    jest.useFakeTimers();
    try {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_react_coord', name: 'ReactCoord' } as any
      });
      useAlertsStore.setState({
        hydrated: true,
        remoteSyncState: {
          profileRegistered: true,
          deviceId: 'dev_react_coord',
          registeredAccountPublicKey: 'pk_react_coord',
          lastSyncedPrivacyMode: 'private',
          lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours),
          lastError: null
        }
      });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
      const rule = useAlertsStore.getState().addRule(
        {
          kind: 'spot_price_target',
          category: 'prices',
          network: 'mainnet',
          accountPublicKey: 'pk_react_coord',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
        },
        1000
      );

      mockFetchInbox.mockResolvedValueOnce({
        profileId: 'prof_react',
        items: [
          {
            id: 'ev_coord_oneshot_1',
            ruleId: rule.id,
            kind: 'price_target',
            category: 'prices',
            severity: 'normal',
            redactedTitle: 'Bread Alert',
            redactedBody: 'Triggered',
            createdAt: 2000
          }
        ]
      });

      const firstMount = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      const scope = `pk_react_coord:mainnet`;
      expect(useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === rule.id)!.status).toBe('triggered');

      // Reactivate offline (syncRules fails), unmount, then remount once back online -> syncRules converges with reactivatedAt
      mockSyncRules.mockRejectedValueOnce(new Error('offline'));
      act(() => {
        useAlertsStore.getState().toggleRuleStatus(scope, rule.id, 3000);
      });
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      firstMount.unmount();

      mockFetchInbox.mockResolvedValue({ profileId: 'prof_react', items: [] });
      const secondMount = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      const syncedRules = mockSyncRules.mock.calls.at(-1)?.[1] as Array<{
        id: string;
        status: string;
        reactivatedAt?: number;
      }>;
      const syncedTarget = syncedRules.find(r => r.id === rule.id);
      expect(syncedTarget?.status).toBe('active');
      expect(syncedTarget?.reactivatedAt).toBe(3000);

      // Without unmounting: rapid active -> paused -> active inside one debounce triggers syncRules strictly from reactivatedAt change
      mockSyncRules.mockClear();
      act(() => {
        useAlertsStore.getState().toggleRuleStatus(scope, rule.id, 4000);
        useAlertsStore.getState().toggleRuleStatus(scope, rule.id, 4001);
      });
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(mockSyncRules).toHaveBeenCalled();
      const rapidSynced = mockSyncRules.mock.calls.at(-1)?.[1] as Array<{ id: string; reactivatedAt?: number }>;
      expect(rapidSynced.find(r => r.id === rule.id)?.reactivatedAt).toBe(4001);
      secondMount.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('serializes opt-out against in-flight registerDevice and opt-back-in against in-flight unregisterDevice', async () => {
    jest.useFakeTimers();
    try {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_inflight_race', name: 'Race' } as any
      });
      useAlertsStore.setState({
        hydrated: true,
        remoteSyncState: { profileRegistered: false, lastError: null }
      });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });

      let releaseRegister!: () => void;
      const regDeferred = new Promise<void>(resolve => {
        releaseRegister = resolve;
      });
      let regEnteredResolve!: () => void;
      const regEntered = new Promise<void>(resolve => {
        regEnteredResolve = resolve;
      });

      mockRegisterDevice.mockImplementationOnce(async () => {
        regEnteredResolve();
        await regDeferred;
        const prefs = useAlertsStore.getState().preferences;
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          deviceId: 'dev_race_1',
          registeredAccountPublicKey: 'pk_inflight_race',
          registeredEndpoint: 'https://alerts.bread.example',
          lastSyncedPrivacyMode: prefs.privacyMode,
          lastSyncedQuietHoursJson: JSON.stringify(prefs.quietHours)
        });
        return { registered: true, deviceId: 'dev_race_1' };
      });

      const { rerender, unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await regEntered;

      // Opt out BEFORE registerDevice resolves: unregister must wait cleanly, no late syncRules emitted, final profileRegistered=false
      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      });
      rerender(<CoordinatorHarness />);
      expect(mockUnregisterDevice).not.toHaveBeenCalled();

      await act(async () => {
        releaseRegister();
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      expect(mockSyncRules).not.toHaveBeenCalled();
      expect(mockUnregisterDevice).toHaveBeenCalledTimes(1);
      expect(mockUnregisterDevice).toHaveBeenCalledWith(
        mockSnapshot,
        'dev_race_1',
        'extension',
        undefined,
        expect.any(Function),
        'https://alerts.bread.example'
      );
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(false);

      // Now seed active registration, start unregisterDevice in-flight, then opt BACK IN before unregister resolves:
      // opt-back-in must wait for unregister to clear profileRegistered=false, then re-register & sync cleanly
      act(() => {
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          registeredEndpoint: 'https://alerts.bread.example',
          deviceId: 'dev_race_2',
          registeredAccountPublicKey: 'pk_inflight_race',
          lastSyncedPrivacyMode: 'private',
          lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours)
        });
        useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      mockRegisterDevice.mockClear();
      mockSyncRules.mockClear();
      mockUnregisterDevice.mockClear();

      let releaseUnreg!: () => void;
      const unregDeferred = new Promise<void>(resolve => {
        releaseUnreg = resolve;
      });
      let unregEnteredResolve!: () => void;
      const unregEntered = new Promise<void>(resolve => {
        unregEnteredResolve = resolve;
      });
      mockUnregisterDevice.mockImplementationOnce(async () => {
        unregEnteredResolve();
        await unregDeferred;
        return true;
      });

      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await unregEntered;

      // Opt back in while DELETE is still in flight
      mockRegisterDevice.mockImplementationOnce(async () => {
        const prefs = useAlertsStore.getState().preferences;
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          registeredEndpoint: 'https://alerts.bread.example',
          deviceId: 'dev_race_3',
          registeredAccountPublicKey: 'pk_inflight_race',
          lastSyncedPrivacyMode: prefs.privacyMode,
          lastSyncedQuietHoursJson: JSON.stringify(prefs.quietHours)
        });
        return { registered: true, deviceId: 'dev_race_3' };
      });
      act(() => {
        useAlertsStore.getState().setPreferences({ remotePushOptIn: true });
      });
      rerender(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // Must NOT register or sync rules until pending unregister completes
      expect(mockRegisterDevice).not.toHaveBeenCalled();
      expect(mockSyncRules).not.toHaveBeenCalled();

      await act(async () => {
        releaseUnreg();
        for (let i = 0; i < 16; i++) await Promise.resolve();
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockSyncRules).toHaveBeenCalledTimes(1);
      const passedRegCtx = mockRegisterDevice.mock.calls.at(-1)?.[0] as {
        resolveCurrentPreferences?: () => { remotePushOptIn: boolean };
      };
      const passedSyncCtx = mockSyncRules.mock.calls.at(-1)?.[0] as {
        resolveCurrentPreferences?: () => { remotePushOptIn: boolean };
      };
      expect(passedRegCtx.resolveCurrentPreferences?.().remotePushOptIn).toBe(true);
      expect(passedSyncCtx.resolveCurrentPreferences?.().remotePushOptIn).toBe(true);
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(true);
      expect(useAlertsStore.getState().remoteSyncState.deviceId).toBe('dev_race_3');
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a deferred registration on the endpoint that created it', async () => {
    jest.useFakeTimers();
    const previous = mockSnapshot;
    const endpointA = 'https://alerts-a.example';
    const endpointB = 'https://alerts-b.example';
    const snapshotAt = (serviceUrl: string) => ({
      ...previous,
      config: {
        ...previous.config,
        features: { ...previous.config.features, alertsPush: true },
        alerts: { ...previous.config.alerts, serviceUrl }
      }
    });
    const committedEndpoints: string[] = [];
    const unsubscribe = useAlertsStore.subscribe(
      state => state.remoteSyncState.registeredEndpoint,
      endpoint => {
        if (endpoint) committedEndpoints.push(endpoint);
      }
    );
    try {
      mockSnapshot = snapshotAt(endpointA);
      let releaseA!: () => void;
      const gateA = new Promise<void>(resolve => {
        releaseA = resolve;
      });
      mockRegisterDevice.mockImplementation(async (rawContext: unknown) => {
        const context = rawContext as RemoteAlertsEligibilityInput;
        const serviceUrl = resolveAlertsApiUrl(context.remoteConfig, context.platform);
        if (serviceUrl === endpointA) {
          await gateA;
        }
        const liveUrl = resolveAlertsApiUrl(
          context.resolveCurrentRemoteConfig?.() ?? context.remoteConfig,
          context.platform
        );
        if (liveUrl !== serviceUrl) return { registered: false, deviceId: '' };
        const endpoint = serviceUrl === endpointB ? endpointB : endpointA;
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          deviceId: 'dev_same',
          registrationId: endpoint === endpointA ? 'reg_a' : 'reg_b',
          registeredEndpoint: endpoint,
          registeredAccountPublicKey: 'pk_coord',
          lastSyncedPrivacyMode: useAlertsStore.getState().preferences.privacyMode,
          lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours)
        });
        return { registered: true, deviceId: 'dev_same' };
      });
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true, privacyMode: 'private' });
      const { rerender, unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 12; i++) await Promise.resolve();
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);

      mockSnapshot = snapshotAt(endpointB);
      rerender(<CoordinatorHarness />);
      await act(async () => {
        releaseA();
        for (let i = 0; i < 20; i++) await Promise.resolve();
      });
      await act(async () => {
        jest.advanceTimersByTime(400);
        for (let i = 0; i < 30; i++) await Promise.resolve();
      });

      expect(committedEndpoints).toEqual([endpointB]);
      expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
        profileRegistered: true,
        registeredEndpoint: endpointB,
        deviceId: 'dev_same',
        registrationId: 'reg_b'
      });
      const inboxEndpoints = mockFetchInbox.mock.calls.map(
        ([context]) => (context as RemoteAlertsEligibilityInput).remoteConfig?.config?.alerts?.serviceUrl
      );
      expect([...new Set(inboxEndpoints)]).toEqual([endpointB]);
      unmount();
    } finally {
      unsubscribe();
      mockSnapshot = previous;
      mockRegisterDevice.mockReset().mockResolvedValue({ registered: true, deviceId: 'dev_1' });
      jest.useRealTimers();
    }
  });

  it('rechecks scope after a relay upgrade without interrupting ordinary Inbox polling', async () => {
    jest.useFakeTimers();
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
    const register = mockRegisterDevice.getMockImplementation()!;
    let acceptsScope = false;
    mockRegisterDevice.mockImplementation(async (...args) => {
      const result = await register(...args);
      useAlertsStore.getState().setRemoteSyncState({
        registrationId: 'fixture-uuid',
        registeredScopeConfirmed: acceptsScope,
        lastSyncAt: Date.now()
      });
      return result;
    });
    const view = render(<CoordinatorHarness />);
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockFetchInbox).toHaveBeenCalledTimes(1);
      expect(useAlertsStore.getState().remoteSyncState.registeredScopeConfirmed).toBeFalsy();
      acceptsScope = true;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(4 * 60_000);
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockFetchInbox).toHaveBeenCalledTimes(5);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2 * 60_000);
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(2);
      expect(useAlertsStore.getState().remoteSyncState.registeredScopeConfirmed).toBe(true);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(6 * 60_000);
      });
      expect(mockRegisterDevice).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      jest.useRealTimers();
    }
  });

  it('does not fetch or delete an unbound legacy registration at the current endpoint', async () => {
    jest.useFakeTimers();
    let finishRegistration!: () => void;
    const registration = new Promise<void>(resolve => {
      finishRegistration = resolve;
    });
    try {
      useAlertsStore.setState({ hydrated: true });
      useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true, privacyMode: 'private' });
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        deviceId: 'dev_legacy',
        registrationId: 'reg_legacy',
        registeredAccountPublicKey: 'pk_coord',
        lastSyncedPrivacyMode: 'private',
        lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours)
      });
      mockRegisterDevice.mockImplementation(async () => {
        await registration;
        useAlertsStore.getState().setRemoteSyncState({
          profileRegistered: true,
          deviceId: 'dev_fresh',
          registrationId: 'reg_fresh',
          registeredEndpoint: 'https://alerts.bread.example',
          registeredAccountPublicKey: 'pk_coord',
          lastSyncedPrivacyMode: 'private',
          lastSyncedQuietHoursJson: JSON.stringify(useAlertsStore.getState().preferences.quietHours)
        });
        return { registered: true, deviceId: 'dev_fresh' };
      });
      const fetchedDeviceIds: Array<string | null> = [];
      const client = new AlertsApiClient({
        signer: {
          getPublicKey: async () => 'fixture-key',
          signLogin: async () => 'fixture-signature',
          getE2eePublicKey: async () => 'fixture-e2ee',
          decryptEnvelope: async () => null
        },
        fetchImpl: async input => {
          const url = new URL(String(input));
          let payload: unknown = { nonce: 'fixture-nonce' };
          if (url.pathname === '/v1/auth/login') {
            payload = { accessToken: 'fixture-token', expiresIn: 600, profileId: 'fixture-profile' };
          }
          if (url.pathname === '/v1/inbox') {
            fetchedDeviceIds.push(url.searchParams.get('deviceId'));
            payload = { items: [] };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify(payload) } as Response;
        }
      });
      mockFetchInbox.mockImplementation(async (...args) => {
        const page = await client.fetchInbox(...(args as Parameters<AlertsApiClient['fetchInbox']>));
        return { items: page.items, profileId: page.profileId ?? undefined };
      });

      render(<CoordinatorHarness />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(400);
      });

      expect(mockUnregisterDevice).not.toHaveBeenCalled();
      expect(mockRegisterDevice).toHaveBeenCalledTimes(1);
      expect(mockFetchInbox).not.toHaveBeenCalled();
      await act(async () => {
        finishRegistration();
        await jest.advanceTimersByTimeAsync(400);
      });
      expect(fetchedDeviceIds).toEqual(['dev_fresh']);
      expect(useAlertsStore.getState().remoteSyncState.deviceId).toBe('dev_fresh');
      expect(useAlertsStore.getState().remoteSyncState.registeredEndpoint).toBe('https://alerts.bread.example');
    } finally {
      finishRegistration();
      mockRegisterDevice.mockReset().mockResolvedValue({ registered: true, deviceId: 'dev_1' });
      jest.useRealTimers();
    }
  });

  it('resolves mixed-case kPEPE mids in off-tab margin health poll instead of falling back to entryPx', async () => {
    const prevAvail = mockPerpsAvailState;
    jest.useFakeTimers();
    try {
      mockPerpsAvailState = 'available';
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'pk_kpepe_poll', name: 'Pepe' } as any
      });
      useAlertsStore.setState({ hydrated: true });
      usePerpsStore.setState({
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111' } as any],
        hasAnyExposure: true,
        wsStatus: 'disconnected',
        feedStale: false
      });

      mockFetchAllMids.mockResolvedValue({ kPEPE: '0.01' });
      mockFetchBurnerSnap.mockResolvedValue({
        snapshot: {
          burnerIndex: 0,
          accountValueUsd: '100',
          spotUsdcUsd: '0',
          openOrders: [],
          clearinghouse: {
            assetPositions: [{ position: { coin: 'KPEPE', szi: '100', entryPx: '0.02', liquidationPx: '0.0095' } }]
          }
        }
      });

      const { unmount } = render(<CoordinatorHarness />);
      await act(async () => {
        jest.advanceTimersByTime(30_100);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      const inbox = useAlertsStore.getState().inboxByScope['pk_kpepe_poll:mainnet'] ?? [];
      expect(
        inbox.some(item => item.kind === 'liquidation_urgent' && item.route.includes('/perps/position/KPEPE'))
      ).toBe(true);
      unmount();

      // evaluateActivePerpsMarketRules prioritizes canonical market.coin exact/upper mids over lowercase rule alias
      useAlertsStore.getState().addRule({
        id: 'perps_price_market_prec',
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_kpepe_poll',
        params: { coin: 'kpepe', direction: 'above', targetPrice: '0.02' }
      });
      useAlertsStore.getState().addRule({
        id: 'perps_pct_market_prec',
        kind: 'perps_pct_move_24h',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_kpepe_poll',
        params: { coin: 'kpepe', direction: 'up', thresholdPct: 100 }
      });
      usePerpsStore.setState({
        markets: [{ coin: 'kPEPE', prevDayPx: '0.01', markPx: '0.01' } as any],
        mids: { KPEPE: '0.025', kpepe: '0.010' },
        midsSource: perpsSource,
        marketsApiUrl: perpsSource.apiUrl,
        lastMidUpdateAt: Date.now(),
        feedStale: false
      });
      await act(async () => evaluateActivePerpsMarketRules('pk_kpepe_poll:mainnet', Date.now()));
      const precRules = useAlertsStore.getState().rulesByScope['pk_kpepe_poll:mainnet'] ?? [];
      const precInbox = useAlertsStore.getState().inboxByScope['pk_kpepe_poll:mainnet'] ?? [];
      expect(precRules.find(r => r.id === 'perps_price_market_prec')?.status).toBe('triggered');
      expect(precInbox.some(item => item.ruleId === 'perps_pct_market_prec')).toBe(true);
    } finally {
      mockPerpsAvailState = prevAvail;
      jest.useRealTimers();
    }
  });

  it('syncs unread badge on mount, read, mark-all-read, clear, account switch, and skips when locked', () => {
    const badgeUpdater = jest.fn();
    const store = useAlertsStore.getState();
    const scopeMain = buildAlertScopeKey('pk_coord', 'mainnet');
    const scopeAlt = buildAlertScopeKey('pk_alt', 'mainnet');

    const makeInboxItem = (id: string, severity: 'urgent' | 'normal', accountPublicKey: string) => ({
      id,
      notificationId: 1,
      dedupKey: `dedup_${id}`,
      kind: 'price_target' as const,
      category: 'prices' as const,
      severity,
      accountPublicKey,
      network: 'mainnet',
      redactedTitle: 'Alert',
      redactedBody: 'Body',
      detailedTitle: 'Alert',
      detailedBody: 'Body',
      route: '/alerts',
      createdAt: 100
    });

    try {
      registerUnreadBadgeUpdater(badgeUpdater);
      useAlertsStore.setState({ hydrated: true });
      store.recordInboxItem(scopeMain, makeInboxItem('badge_urgent', 'urgent', 'pk_coord'));
      store.recordInboxItem(scopeMain, makeInboxItem('badge_normal', 'normal', 'pk_coord'));

      render(<CoordinatorHarness />);
      expect(badgeUpdater).toHaveBeenLastCalledWith(2, true);

      act(() => {
        useAlertsStore.getState().markInboxRead(scopeMain, 'badge_urgent');
      });
      expect(badgeUpdater).toHaveBeenLastCalledWith(1, false);

      act(() => {
        useAlertsStore.getState().markAllInboxRead(scopeMain);
      });
      expect(badgeUpdater).toHaveBeenLastCalledWith(0, false);

      act(() => {
        useAlertsStore.getState().recordInboxItem(scopeMain, makeInboxItem('badge_again', 'normal', 'pk_coord'));
      });
      expect(badgeUpdater).toHaveBeenLastCalledWith(1, false);

      act(() => {
        useAlertsStore.getState().clearInbox(scopeMain);
      });
      expect(badgeUpdater).toHaveBeenLastCalledWith(0, false);

      // Account switch syncs to the newly active account's unread state
      act(() => {
        useAlertsStore.getState().recordInboxItem(scopeAlt, makeInboxItem('badge_alt', 'urgent', 'pk_alt'));
        useWalletStore.setState({ currentAccount: { publicKey: 'pk_alt', name: 'Alt' } as any });
      });
      expect(badgeUpdater).toHaveBeenLastCalledWith(1, true);

      // Locking preserves existing badge rather than overwriting with 0
      const callsBeforeLock = badgeUpdater.mock.calls.length;
      act(() => {
        useWalletStore.setState({ status: WalletStatus.Locked });
      });
      expect(badgeUpdater).toHaveBeenCalledTimes(callsBeforeLock);
    } finally {
      registerUnreadBadgeUpdater(null);
    }
  });
});
