import React from 'react';

import { act, render, renderHook, waitFor } from '@testing-library/react';
import { mutate, SWRConfig } from 'swr';

import { PageActiveContext } from 'app/layouts/page-active';
import { putToStorage, rereadStorageCache } from 'lib/miden/front/storage';
import { PERPS_DEFAULT_MAINNET_WS_URL } from 'lib/perps/config';
import { usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { _resetTokenListForTest } from 'lib/token-list/runtime';
import { usePerpsRuntime } from 'screens/perps/usePerpsRuntime';
import { usePredictionsRuntime } from 'screens/predictions/usePredictionsRuntime';

import {
  HIDE_BALANCES_STORAGE_KEY,
  REDACTED_AMOUNT_TEXT,
  formatPrivateAmount,
  useEnsurePublicMarketQuotes,
  useHideBalances,
  useMarketsCatalog,
  useMarketsPublicFeeds,
  usePublicMarketsCatalog
} from './hooks';
import type { BuildSpotCatalogInput } from './spot-catalog';
import type { SpotMarketRow } from './types';

const memStore = new Map<string, unknown>();
const mockStorageGet = jest.fn(async (keys: string[]) => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (memStore.has(k)) out[k] = memStore.get(k);
  return out;
});

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => false,
  isDesktop: () => true,
  isMobile: () => false
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: (keys: string[]) => mockStorageGet(keys),
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) memStore.set(k, v);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) memStore.delete(k);
    },
    clear: async () => memStore.clear()
  })
}));

const mockFetchPerpsMarkets = jest.fn();
const mockFetchPredMarkets = jest.fn();

jest.mock('screens/perps/usePerpsRuntime', () => ({
  usePerpsRuntime: jest.fn()
}));

jest.mock('screens/predictions/usePredictionsRuntime', () => ({
  usePredictionsRuntime: jest.fn()
}));

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: jest.fn(() => ({
    fetchMetaAndAssetCtxs: mockFetchPerpsMarkets
  }))
}));

const STABLE_EMPTY_BALANCES: never[] = [];
const STABLE_EMPTY_METADATA = {};
const STABLE_EMPTY_SWAP_TOKENS: never[] = [];
const STABLE_EMPTY_QUOTES = {};

jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: 'acct-hooks-test' }),
  useAllBalances: () => ({ data: STABLE_EMPTY_BALANCES, isLoading: false }),
  useAllTokensBaseMetadata: () => STABLE_EMPTY_METADATA
}));

jest.mock('lib/miden/swap/use-swap-tokens', () => ({
  useSwapTokens: () => STABLE_EMPTY_SWAP_TOKENS
}));

jest.mock('lib/prices/display-cache', () => ({
  ...jest.requireActual('lib/prices/display-cache'),
  useCachedDisplayQuotes: () => STABLE_EMPTY_QUOTES
}));

const mockBuildSpotCatalog = jest.fn<SpotMarketRow[], [BuildSpotCatalogInput]>(() => []);

jest.mock('./spot-catalog', () => ({
  buildSpotCatalog: (input: BuildSpotCatalogInput) => mockBuildSpotCatalog(input)
}));

jest.mock('lib/perps/use-perps-availability', () => ({
  usePerpsAvailability: jest.fn(() => ({ canOpenPerps: true }))
}));

jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: jest.fn(() => ({ canOpenPredictions: true }))
}));

jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: jest.fn(() => ({}))
}));

jest.mock('lib/predictions/venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: jest.fn(() => ({
    fetchMarkets: mockFetchPredMarkets,
    dispose: jest.fn()
  }))
}));

const createDefaultBridgeSnapshot = (network: 'testnet' | 'mainnet' = 'testnet') => ({
  network,
  status: 'ready' as const,
  config: {
    features: { perps: true, predictions: true },
    geo: {},
    perps: {
      apiUrl: 'https://perps.example',
      wsBaseUrl: 'wss://perps.example/ws',
      isTestnet: true,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: '2026-12-01'
    },
    predictions: {
      venue: 'hyperliquid-hip4',
      apiUrl: 'https://pred.example',
      wsBaseUrl: 'wss://pred.example/ws',
      isTestnet: true,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      termsVersion: '2026-12-01'
    }
  },
  derived: null,
  lastFetch: null,
  geo: {
    state: 'ready' as const,
    allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true }
  }
});

let mockBridgeSnapshot = createDefaultBridgeSnapshot();

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: jest.fn(() => mockBridgeSnapshot)
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: jest.fn(() => mockBridgeSnapshot)
}));

jest.mock('lib/remote-config/values', () => ({
  selectMidenUsdcFaucetId: jest.fn(() => null),
  selectNativeEthFaucets: jest.fn(() => []),
  selectSwapTokenFaucetId: jest.fn(() => null),
  selectSwapPairs: jest.fn(() => null),
  selectPerpsConfig: jest.fn(() => ({ apiUrl: 'https://perps.example' })),
  selectPredictionsConfig: jest.fn(() => ({
    venue: 'hyperliquid-hip4',
    apiUrl: 'https://pred.example',
    wsBaseUrl: 'wss://pred.example/ws'
  }))
}));

describe('markets privacy & public quote hooks', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    const { selectPerpsConfig, selectPredictionsConfig } = jest.requireMock('lib/remote-config/values') as {
      selectPerpsConfig: jest.Mock;
      selectPredictionsConfig: jest.Mock;
    };
    selectPerpsConfig.mockReturnValue({ apiUrl: 'https://perps.example' });
    selectPredictionsConfig.mockReturnValue({
      venue: 'hyperliquid-hip4',
      apiUrl: 'https://pred.example',
      wsBaseUrl: 'wss://pred.example/ws'
    });
    mockBuildSpotCatalog.mockImplementation(() => []);
    mockBridgeSnapshot = createDefaultBridgeSnapshot();
    memStore.clear();
    _resetTokenListForTest({
      fetch: jest.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ version: { major: 1, minor: 0, patch: 0 }, tokens: [] })
      })) as unknown as typeof fetch
    });
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: null });
    usePerpsStore.setState({
      markets: [],
      marketsApiUrl: null,
      hasAnyExposure: false,
      exposureChecking: false,
      hydratedAccountPublicKey: null,
      hydratedApiUrl: null
    });
    usePredictionsStore.setState({
      markets: [],
      marketsApiUrl: null,
      hasAnyExposure: false,
      exposureChecking: false,
      hydratedAccountPublicKey: null,
      hydratedApiUrl: null
    });
    await rereadStorageCache();
  });

  it('reads command_hide_balances without suspending and updates reactively', async () => {
    await putToStorage(HIDE_BALANCES_STORAGE_KEY, true);
    const { result } = renderHook(() => useHideBalances());

    await waitFor(() => expect(result.current).toBe(true));
    expect(formatPrivateAmount('$1,234.56', result.current)).toBe(REDACTED_AMOUNT_TEXT);

    await act(async () => {
      await putToStorage(HIDE_BALANCES_STORAGE_KEY, false);
    });
    await waitFor(() => expect(result.current).toBe(false));
    expect(formatPrivateAmount('$1,234.56', result.current)).toBe('$1,234.56');
  });

  it('refreshes Perps & Predictions public quotes via one-shot REST without opening runtimes', async () => {
    mockFetchPerpsMarkets.mockResolvedValue({
      markets: [
        {
          assetIndex: 0,
          coin: 'BTC',
          szDecimals: 4,
          maxLeverage: 40,
          onlyIsolated: false,
          markPx: '98420',
          oraclePx: '98420',
          midPx: '98420',
          prevDayPx: '96200',
          change24hPct: 2.31,
          dayNtlVlm: '1000000',
          openInterest: '10',
          fundingRate: '0.0001',
          nextFundingTime: 0
        }
      ]
    });
    mockFetchPredMarkets.mockResolvedValue({
      outcomes: [
        {
          venue: 'hyperliquid-hip4',
          outcomeId: 101,
          title: 'Will BTC exceed $100k?',
          shortLabel: 'BTC > $100k',
          description: '',
          category: 'crypto',
          sideSpecs: [
            { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 0, coin: '#101Y', balanceCoin: '#101Y', assetId: 1 },
            { side: 1, label: 'No', shortLabel: 'No', encoding: 1, coin: '#101N', balanceCoin: '#101N', assetId: 2 }
          ],
          yesPx: '0.64',
          noPx: '0.36',
          prevYesPx: '0.58',
          change24hPct: 6.7,
          dayNtlVlm: '500000',
          midPx: '0.64',
          markPx: '0.64',
          settled: false
        }
      ],
      groups: []
    });

    renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));

    await waitFor(() => expect(usePerpsStore.getState().markets).toHaveLength(1));
    await waitFor(() => expect(usePredictionsStore.getState().markets).toHaveLength(1));
    expect(usePerpsRuntime).not.toHaveBeenCalled();
    expect(usePredictionsRuntime).not.toHaveBeenCalled();
  });

  it('commits in-flight public quotes across config object churn when URL/key remain unchanged and drops stale URL switches', async () => {
    const { selectPerpsConfig, selectPredictionsConfig } = jest.requireMock('lib/remote-config/values') as {
      selectPerpsConfig: jest.Mock;
      selectPredictionsConfig: jest.Mock;
    };
    const { useBridgeConfigSnapshot } = jest.requireMock('lib/remote-config/use-feature-availability') as {
      useBridgeConfigSnapshot: jest.Mock;
    };

    let resolvePerps!: (val: { markets: unknown[] }) => void;
    let resolvePred!: (val: { outcomes: unknown[]; groups: unknown[] }) => void;
    mockFetchPerpsMarkets.mockImplementationOnce(() => new Promise(res => (resolvePerps = res)));
    mockFetchPredMarkets.mockImplementationOnce(() => new Promise(res => (resolvePred = res)));

    const { rerender } = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));

    // Trigger effect re-run with a new bridgeConfig reference but identical perps/predictions endpoints.
    useBridgeConfigSnapshot.mockReturnValueOnce({ ...mockBridgeSnapshot });
    rerender();

    resolvePerps({
      markets: [
        {
          assetIndex: 0,
          coin: 'ETH',
          szDecimals: 3,
          maxLeverage: 40,
          onlyIsolated: false,
          markPx: '3200',
          oraclePx: '3200',
          midPx: '3200',
          prevDayPx: '3100',
          change24hPct: 3.2,
          dayNtlVlm: '100',
          openInterest: '1',
          fundingRate: '0.0001',
          nextFundingTime: 0
        }
      ]
    });
    await waitFor(() => expect(usePerpsStore.getState().markets).toHaveLength(1));

    // Switch active predictions endpoint before the slow request resolves -> stale payload must be ignored.
    selectPredictionsConfig.mockReturnValueOnce({
      venue: 'hyperliquid-hip4',
      apiUrl: 'https://pred-switched.example',
      wsBaseUrl: 'wss://pred-switched.example/ws'
    });
    resolvePred({
      outcomes: [
        {
          venue: 'hyperliquid-hip4',
          outcomeId: 999,
          title: 'Stale Outcome',
          shortLabel: 'Stale',
          description: '',
          category: 'crypto',
          sideSpecs: [],
          yesPx: '0.5',
          noPx: '0.5',
          prevYesPx: '0.5',
          change24hPct: 0,
          dayNtlVlm: '1',
          midPx: '0.5',
          markPx: '0.5',
          settled: false
        }
      ],
      groups: []
    });
    await Promise.resolve();
    expect(usePredictionsStore.getState().markets).toEqual([]);
    expect(selectPerpsConfig).toHaveBeenCalled();
  });

  it('fails closed to redacted (true) while command_hide_balances is pending or rejects', async () => {
    await mutate(HIDE_BALANCES_STORAGE_KEY, undefined, { revalidate: false });
    let resolvePending!: (v: Record<string, unknown>) => void;
    mockStorageGet.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePending = resolve;
        })
    );

    const makeWrapper = () => {
      const cache = new Map();
      return ({ children }: { children: React.ReactNode }) => (
        <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>{children}</SWRConfig>
      );
    };
    const { result, unmount } = renderHook(() => useHideBalances(), { wrapper: makeWrapper() });
    expect(result.current).toBe(true);

    await act(async () => {
      resolvePending({});
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current).toBe(false));
    unmount();

    mockStorageGet.mockRejectedValueOnce(new Error('storage offline'));
    const failed = renderHook(() => useHideBalances(), { wrapper: makeWrapper() });
    expect(failed.result.current).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(failed.result.current).toBe(true);
  });

  it('gates useMarketsPublicFeeds on PageActiveContext so inactive tabs pause public runtimes', () => {
    const Probe: React.FC = () => {
      useMarketsPublicFeeds({
        activeLens: 'pulse',
        searchOpen: false,
        perpsAvailable: true,
        predictionsAvailable: true
      });
      return null;
    };

    const { rerender } = render(
      <PageActiveContext.Provider value={true}>
        <Probe />
      </PageActiveContext.Provider>
    );
    expect(usePerpsRuntime).toHaveBeenLastCalledWith({
      active: true,
      publicOnly: true,
      skipTransferReconcile: true
    });
    expect(usePredictionsRuntime).toHaveBeenLastCalledWith({
      active: true,
      publicOnly: true,
      skipAlerts: true
    });

    rerender(
      <PageActiveContext.Provider value={false}>
        <Probe />
      </PageActiveContext.Provider>
    );
    expect(usePerpsRuntime).toHaveBeenLastCalledWith({
      active: false,
      publicOnly: true,
      skipTransferReconcile: true
    });
    expect(usePredictionsRuntime).toHaveBeenLastCalledWith({
      active: false,
      publicOnly: true,
      skipAlerts: true
    });
  });

  it('keeps public feeds active for both venues during Search even when a venue lens is selected', () => {
    const Probe: React.FC<{ activeLens: 'pulse' | 'spot' | 'perps' | 'predictions'; searchOpen: boolean }> = ({
      activeLens,
      searchOpen
    }) => {
      useMarketsPublicFeeds({
        activeLens,
        searchOpen,
        perpsAvailable: true,
        predictionsAvailable: true
      });
      return null;
    };

    const { rerender } = render(
      <PageActiveContext.Provider value={true}>
        <Probe activeLens="perps" searchOpen={false} />
      </PageActiveContext.Provider>
    );
    expect(usePerpsRuntime).toHaveBeenLastCalledWith({
      active: false,
      publicOnly: true,
      skipTransferReconcile: true
    });
    expect(usePredictionsRuntime).toHaveBeenLastCalledWith({
      active: false,
      publicOnly: true,
      skipAlerts: true
    });

    rerender(
      <PageActiveContext.Provider value={true}>
        <Probe activeLens="perps" searchOpen={true} />
      </PageActiveContext.Provider>
    );
    expect(usePerpsRuntime).toHaveBeenLastCalledWith({
      active: true,
      publicOnly: true,
      skipTransferReconcile: true
    });
    expect(usePredictionsRuntime).toHaveBeenLastCalledWith({
      active: true,
      publicOnly: true,
      skipAlerts: true
    });

    rerender(
      <PageActiveContext.Provider value={true}>
        <Probe activeLens="predictions" searchOpen={true} />
      </PageActiveContext.Provider>
    );
    expect(usePerpsRuntime).toHaveBeenLastCalledWith({
      active: true,
      publicOnly: true,
      skipTransferReconcile: true
    });
    expect(usePredictionsRuntime).toHaveBeenLastCalledWith({
      active: true,
      publicOnly: true,
      skipAlerts: true
    });
  });

  it('requires non-null selectPerpsConfig and discards in-flight Perps/Predictions quotes on null config or wallet lock', async () => {
    const { selectPerpsConfig, selectPredictionsConfig } = jest.requireMock('lib/remote-config/values') as {
      selectPerpsConfig: jest.Mock;
      selectPredictionsConfig: jest.Mock;
    };

    // 1. Initial null Perps/Predictions config aborts quote fetches on mainnet instead of falling back to hardcoded URL.
    mockBridgeSnapshot = createDefaultBridgeSnapshot('mainnet');
    selectPerpsConfig.mockReturnValue(null);
    selectPredictionsConfig.mockReturnValue(null);
    const view1 = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));
    await Promise.resolve();
    expect(mockFetchPerpsMarkets).not.toHaveBeenCalled();
    expect(mockFetchPredMarkets).not.toHaveBeenCalled();
    view1.unmount();

    // 2. Perps config flipping to null mid-flight discards resolving markets.
    selectPerpsConfig.mockReturnValue({ apiUrl: 'https://perps.example' });
    let resolvePerpsNull!: (val: { markets: unknown[] }) => void;
    mockFetchPerpsMarkets.mockImplementationOnce(() => new Promise(res => (resolvePerpsNull = res)));
    const view2 = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: false }));
    expect(mockFetchPerpsMarkets).toHaveBeenCalledTimes(1);
    selectPerpsConfig.mockReturnValue(null);
    await act(async () => {
      resolvePerpsNull({ markets: [{ coin: 'BTC', markPx: '95000' }] });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().markets).toEqual([]);
    view2.unmount();

    // 3. Locking wallet while Perps and Predictions quote fetches are in flight discards both responses.
    selectPerpsConfig.mockReturnValue({ apiUrl: 'https://perps.example' });
    selectPredictionsConfig.mockReturnValue({
      venue: 'hyperliquid-hip4',
      apiUrl: 'https://pred.example',
      wsBaseUrl: 'wss://pred.example/ws'
    });
    let resolvePerpsLock!: (val: { markets: unknown[] }) => void;
    let resolvePredLock!: (val: { outcomes: unknown[]; groups: unknown[] }) => void;
    mockFetchPerpsMarkets.mockImplementationOnce(() => new Promise(res => (resolvePerpsLock = res)));
    mockFetchPredMarkets.mockImplementationOnce(() => new Promise(res => (resolvePredLock = res)));
    renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));
    expect(mockFetchPerpsMarkets).toHaveBeenCalledTimes(2);
    expect(mockFetchPredMarkets).toHaveBeenCalledTimes(1);

    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Locked });
      resolvePerpsLock({ markets: [{ coin: 'ETH', markPx: '3200' }] });
      resolvePredLock({ outcomes: [{ outcomeId: 77, title: 'Locked Outcome' }], groups: [] });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().markets).toEqual([]);
    expect(usePredictionsStore.getState().markets).toEqual([]);

    // 4. Starting locked never initiates Perps/Predictions REST fetches.
    renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));
    await Promise.resolve();
    expect(mockFetchPerpsMarkets).toHaveBeenCalledTimes(2);
    expect(mockFetchPredMarkets).toHaveBeenCalledTimes(1);
  });

  it('passes { load: false } to usePerpsAvailability across passive market quote & catalog hooks and discards quotes when kill-switched or geo-blocked without exposure', async () => {
    const { usePerpsAvailability } = jest.requireMock('lib/perps/use-perps-availability') as {
      usePerpsAvailability: jest.Mock;
    };
    const { usePredictionsAvailability } = jest.requireMock('lib/predictions/use-predictions-availability') as {
      usePredictionsAvailability: jest.Mock;
    };

    let resolvePerpsKill!: (val: { markets: unknown[] }) => void;
    let resolvePredKill!: (val: { outcomes: unknown[]; groups: unknown[] }) => void;
    mockFetchPerpsMarkets.mockImplementationOnce(() => new Promise(res => (resolvePerpsKill = res)));
    mockFetchPredMarkets.mockImplementationOnce(() => new Promise(res => (resolvePredKill = res)));

    const quoteView = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));
    expect(usePerpsAvailability).toHaveBeenCalledWith({ load: false });
    expect(usePredictionsAvailability).toHaveBeenCalledWith({ load: false });

    // Flip remote feature kill-switches off mid-flight while config URLs remain populated and exposure is false.
    mockBridgeSnapshot.config.features.perps = false;
    mockBridgeSnapshot.config.features.predictions = false;
    await act(async () => {
      resolvePerpsKill({ markets: [{ coin: 'BTC', markPx: '95000' }] });
      resolvePredKill({ outcomes: [{ outcomeId: 88, title: 'Killed Outcome' }], groups: [] });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().markets).toEqual([]);
    expect(usePredictionsStore.getState().markets).toEqual([]);
    quoteView.unmount();

    // Geo-block with zero exposure also discards resolving quotes even when feature flags and URLs stay active.
    mockBridgeSnapshot = createDefaultBridgeSnapshot();
    let resolvePerpsGeo!: (val: { markets: unknown[] }) => void;
    let resolvePredGeo!: (val: { outcomes: unknown[]; groups: unknown[] }) => void;
    mockFetchPerpsMarkets.mockImplementationOnce(() => new Promise(res => (resolvePerpsGeo = res)));
    mockFetchPredMarkets.mockImplementationOnce(() => new Promise(res => (resolvePredGeo = res)));
    const geoView = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));

    mockBridgeSnapshot.geo.allowed.perps = false;
    mockBridgeSnapshot.geo.allowed.predictions = false;
    await act(async () => {
      resolvePerpsGeo({ markets: [{ coin: 'ETH', markPx: '3200' }] });
      resolvePredGeo({ outcomes: [{ outcomeId: 89, title: 'GeoBlocked Outcome' }], groups: [] });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().markets).toEqual([]);
    expect(usePredictionsStore.getState().markets).toEqual([]);
    geoView.unmount();

    // Geo-block WITH existing exposure (Close-Only Safe Mode) still keeps resolving quotes to unwind.
    usePerpsStore.setState({ markets: [], hasAnyExposure: true });
    usePredictionsStore.setState({ markets: [], hasAnyExposure: true });
    let resolvePerpsSafeMode!: (val: { markets: unknown[] }) => void;
    let resolvePredSafeMode!: (val: { outcomes: unknown[]; groups: unknown[] }) => void;
    mockFetchPerpsMarkets.mockImplementationOnce(() => new Promise(res => (resolvePerpsSafeMode = res)));
    mockFetchPredMarkets.mockImplementationOnce(() => new Promise(res => (resolvePredSafeMode = res)));
    const safeModeView = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));
    await act(async () => {
      resolvePerpsSafeMode({ markets: [{ coin: 'ETH', markPx: '3200' }] });
      resolvePredSafeMode({ outcomes: [{ outcomeId: 90, title: 'Safe Mode Outcome' }], groups: [] });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().markets).toHaveLength(1);
    expect(usePredictionsStore.getState().markets).toHaveLength(1);
    safeModeView.unmount();

    // Verify usePublicMarketsCatalog and useMarketsCatalog forward { load: false } as well.
    usePerpsAvailability.mockClear();
    usePredictionsAvailability.mockClear();
    const publicCatalog = renderHook(() => usePublicMarketsCatalog());
    expect(usePerpsAvailability).toHaveBeenLastCalledWith({ load: false });
    expect(usePredictionsAvailability).toHaveBeenLastCalledWith({ load: false });
    publicCatalog.unmount();

    usePerpsAvailability.mockClear();
    usePredictionsAvailability.mockClear();
    const fullCatalog = renderHook(() => useMarketsCatalog());
    expect(usePerpsAvailability).toHaveBeenLastCalledWith({ load: false });
    expect(usePredictionsAvailability).toHaveBeenLastCalledWith({ load: false });
    fullCatalog.unmount();

    // Disallow stale Perps exposure when hydratedAccountPublicKey !== currentAccount, and detect Predictions apiUrlMismatch when config omits apiUrl.
    const { selectPredictionsConfig } = jest.requireMock('lib/remote-config/values') as {
      selectPredictionsConfig: jest.Mock;
    };
    mockBridgeSnapshot = createDefaultBridgeSnapshot();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acctB' } as never });
    usePerpsStore.setState({ markets: [], hasAnyExposure: false, exposureChecking: false });
    let resolvePerpsScope!: (val: { markets: unknown[] }) => void;
    mockFetchPerpsMarkets.mockImplementationOnce(() => new Promise(res => (resolvePerpsScope = res)));
    const perpsMismatchView = renderHook(() =>
      useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: false })
    );

    mockBridgeSnapshot.geo.allowed.perps = false;
    await act(async () => {
      usePerpsStore.setState({
        markets: [],
        hasAnyExposure: true,
        exposureChecking: false,
        hydratedAccountPublicKey: 'acctA',
        hydratedApiUrl: 'https://perps.example'
      });
      resolvePerpsScope({ markets: [{ coin: 'BTC', markPx: '95000' }] });
      await Promise.resolve();
    });
    expect(usePerpsStore.getState().markets).toEqual([]);
    perpsMismatchView.unmount();

    selectPredictionsConfig.mockReturnValue({ venue: 'hyperliquid-hip4' });
    usePredictionsStore.setState({
      markets: [],
      hasAnyExposure: true,
      exposureChecking: false,
      hydratedApiUrl: 'https://api.hyperliquid-testnet.xyz'
    });
    let resolvePredUrlMismatch!: (val: { outcomes: unknown[]; groups: unknown[] }) => void;
    mockFetchPredMarkets.mockImplementationOnce(() => new Promise(res => (resolvePredUrlMismatch = res)));
    const predMismatchView = renderHook(() =>
      useEnsurePublicMarketQuotes({ needsPerps: false, needsPredictions: true })
    );
    mockBridgeSnapshot.geo.allowed.predictions = false;
    await act(async () => {
      resolvePredUrlMismatch({ outcomes: [{ outcomeId: 91, title: 'Url Mismatch Outcome' }], groups: [] });
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().markets).toEqual([]);
    predMismatchView.unmount();
  });

  it('re-fetches public Perps and Predictions quotes when config apiUrl changes even while hydratedApiUrl is null', async () => {
    const { selectPerpsConfig, selectPredictionsConfig } = jest.requireMock('lib/remote-config/values') as {
      selectPerpsConfig: jest.Mock;
      selectPredictionsConfig: jest.Mock;
    };

    mockFetchPerpsMarkets
      .mockResolvedValueOnce({ markets: [{ coin: 'BTC', markPx: '90000' }] })
      .mockResolvedValueOnce({ markets: [{ coin: 'ETH', markPx: '3500' }] });
    mockFetchPredMarkets
      .mockResolvedValueOnce({ outcomes: [{ outcomeId: 1, title: 'Old Outcome' }], groups: [] })
      .mockResolvedValueOnce({ outcomes: [{ outcomeId: 2, title: 'New Outcome' }], groups: [] });

    const { rerender } = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));
    await waitFor(() => expect(usePerpsStore.getState().markets.map(m => m.coin)).toEqual(['BTC']));
    await waitFor(() => expect(usePredictionsStore.getState().markets.map(m => m.outcomeId)).toEqual([1]));
    expect(usePerpsStore.getState().hydratedApiUrl).toBeNull();
    expect(usePredictionsStore.getState().hydratedApiUrl).toBeNull();

    mockBridgeSnapshot = createDefaultBridgeSnapshot();
    selectPerpsConfig.mockReturnValue({ apiUrl: 'https://perps-b.example' });
    selectPredictionsConfig.mockReturnValue({
      venue: 'hyperliquid-hip4',
      apiUrl: 'https://pred-b.example',
      wsBaseUrl: 'wss://pred-b.example/ws'
    });
    rerender();

    await waitFor(() => expect(usePerpsStore.getState().markets.map(m => m.coin)).toEqual(['ETH']));
    await waitFor(() => expect(usePredictionsStore.getState().markets.map(m => m.outcomeId)).toEqual([2]));
    expect(mockFetchPerpsMarkets).toHaveBeenCalledTimes(2);
    expect(mockFetchPredMarkets).toHaveBeenCalledTimes(2);
  });

  it('loads token lists via useLoadedList and refreshes spotRows when metadata changes with unchanged faucet IDs', async () => {
    const actualSpotCatalog = jest.requireActual<typeof import('./spot-catalog')>('./spot-catalog');
    mockBuildSpotCatalog.mockImplementation(input => actualSpotCatalog.buildSpotCatalog(input));

    const tokenListData = new Map<string, unknown>();
    let resolveFetch!: (value: Response) => void;
    const fetchMock = jest.fn(
      () =>
        new Promise<Response>(resolve => {
          resolveFetch = resolve;
        })
    );
    const listStorage = {
      get: async (keys: string[]) =>
        Object.fromEntries(keys.filter(k => tokenListData.has(k)).map(k => [k, tokenListData.get(k)])),
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) tokenListData.set(k, v);
      },
      remove: async (keys: string[]) => {
        for (const k of keys) tokenListData.delete(k);
      },
      clear: async () => tokenListData.clear()
    };

    mockBridgeSnapshot = createDefaultBridgeSnapshot('mainnet');
    const faucetId = 'mm1ap6sq54y4ugv65g5rafvpmp2mg79kmry';
    tokenListData.set('token_list_cache_v2:mainnet', {
      fetchedAt: Date.now() - 1_000,
      body: {
        version: { major: 1, minor: 0, patch: 0 },
        tokens: [{ network: 'mainnet', faucetId, symbol: 'MDN1', name: 'Miden', decimals: 6 }]
      }
    });
    _resetTokenListForTest({ storage: listStorage, fetch: fetchMock as unknown as typeof fetch });

    const pub = renderHook(() => usePublicMarketsCatalog());
    const priv = renderHook(() => useMarketsCatalog());

    try {
      await waitFor(() => {
        expect(pub.result.current.spotRows[0]?.symbol).toBe('MDN1');
        expect(priv.result.current.spotRows[0]?.symbol).toBe('MDN1');
      });
      expect(pub.result.current.spotRows[0]?.decimals).toBe(6);
      expect(pub.result.current.spotRows[0]?.logoUrl).toBeUndefined();

      const updatedLogo = `https://raw.githubusercontent.com/0xMiden/token-list/main/logos/${faucetId}/logo.png`;
      await act(async () => {
        resolveFetch({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              version: { major: 1, minor: 0, patch: 1 },
              tokens: [
                {
                  network: 'mainnet',
                  faucetId,
                  symbol: 'MDN2',
                  name: 'Miden Updated',
                  decimals: 8,
                  logoURI: updatedLogo
                }
              ]
            })
        } as unknown as Response);
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(pub.result.current.spotRows[0]?.symbol).toBe('MDN2');
        expect(priv.result.current.spotRows[0]?.symbol).toBe('MDN2');
      });
      expect(pub.result.current.spotRows).toHaveLength(1);
      expect(priv.result.current.spotRows).toHaveLength(1);
      expect(pub.result.current.spotRows[0]).toMatchObject({
        symbol: 'MDN2',
        decimals: 8,
        logoUrl: updatedLogo
      });
      expect(priv.result.current.spotRows[0]).toMatchObject({
        symbol: 'MDN2',
        decimals: 8,
        logoUrl: updatedLogo
      });
      const pubCalls = mockBuildSpotCatalog.mock.calls.filter(call => call[0].balances === undefined);
      const privCalls = mockBuildSpotCatalog.mock.calls.filter(call => call[0].balances !== undefined);
      expect(pubCalls.at(-1)?.[0].tokenList?.symbols?.get(faucetId)).toBe('MDN2');
      expect(privCalls.at(-1)?.[0].tokenList?.symbols?.get(faucetId)).toBe('MDN2');
    } finally {
      pub.unmount();
      priv.unmount();
    }

    // Separately verify adding a second faucet ID propagates to both catalog hooks.
    const faucetId2 = 'mm1aq7sq54y4ugv65g5rafvpmp2mg79kmrz';
    let resolveDiscoveryFetch!: (res: Response) => void;
    _resetTokenListForTest({
      storage: listStorage,
      fetch: jest.fn(
        () =>
          new Promise<Response>(resolve => {
            resolveDiscoveryFetch = resolve;
          })
      ) as unknown as typeof fetch
    });
    const pub2 = renderHook(() => usePublicMarketsCatalog());
    const priv2 = renderHook(() => useMarketsCatalog());
    try {
      await waitFor(() => expect(pub2.result.current.spotRows.map(r => r.symbol)).toEqual(['MDN2']));
      await act(async () => {
        resolveDiscoveryFetch({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              version: { major: 1, minor: 0, patch: 2 },
              tokens: [
                { network: 'mainnet', faucetId, symbol: 'MDN2', name: 'Miden Updated', decimals: 8 },
                { network: 'mainnet', faucetId: faucetId2, symbol: 'NEW2', name: 'New Verified Token', decimals: 6 }
              ]
            })
        } as unknown as Response);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(pub2.result.current.spotRows.map(r => r.symbol)).toEqual(['MDN2', 'NEW2']);
        expect(priv2.result.current.spotRows.map(r => r.symbol)).toEqual(['MDN2', 'NEW2']);
      });
    } finally {
      pub2.unmount();
      priv2.unmount();
    }
  });

  it('guards populated stores on REST commit, logs fetch warnings, and filters catalogs by expected marketsApiUrl', async () => {
    const { selectPerpsConfig, selectPredictionsConfig } = jest.requireMock('lib/remote-config/values') as {
      selectPerpsConfig: jest.Mock;
      selectPredictionsConfig: jest.Mock;
    };

    let resolvePerps!: (val: { markets: unknown[] }) => void;
    let resolvePred!: (val: { outcomes: unknown[]; groups: unknown[] }) => void;
    mockFetchPerpsMarkets.mockImplementationOnce(() => new Promise(res => (resolvePerps = res)));
    mockFetchPredMarkets.mockImplementationOnce(() => new Promise(res => (resolvePred = res)));

    const quoteHook = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));
    expect(mockFetchPerpsMarkets).toHaveBeenCalledTimes(1);
    expect(mockFetchPredMarkets).toHaveBeenCalledTimes(1);

    await act(async () => {
      usePerpsStore.getState().applyMarkets([{ coin: 'FRESH-PERP', markPx: '123' }] as never, 'https://perps.example');
      usePredictionsStore
        .getState()
        .applyMarkets([{ outcomeId: 901, title: 'Fresh Pred' }] as never, [], 'https://pred.example');
      resolvePerps({ markets: [{ coin: 'STALE-PERP', markPx: '1' }] });
      resolvePred({ outcomes: [{ outcomeId: 1, title: 'Stale Pred' }], groups: [] });
      await Promise.resolve();
    });

    expect(usePerpsStore.getState().markets.map(m => m.coin)).toEqual(['FRESH-PERP']);
    expect(usePredictionsStore.getState().markets.map(m => m.outcomeId)).toEqual([901]);
    quoteHook.unmount();

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      usePerpsStore.setState({ markets: [], marketsApiUrl: null });
      usePredictionsStore.setState({ markets: [], marketsApiUrl: null });
      mockFetchPerpsMarkets.mockRejectedValueOnce(new Error('perps rest failed'));
      mockFetchPredMarkets.mockRejectedValueOnce(new Error('pred rest failed'));

      const failHook = renderHook(() => useEnsurePublicMarketQuotes({ needsPerps: true, needsPredictions: true }));
      await waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(2));
      failHook.unmount();
    } finally {
      warnSpy.mockRestore();
    }

    // Mismatched marketsApiUrl must never leak across network catalogs.
    usePerpsStore
      .getState()
      .applyMarkets([{ coin: 'WRONG-NET', markPx: '99' }] as never, 'https://other-perps.example');
    usePredictionsStore
      .getState()
      .applyMarkets([{ outcomeId: 777, title: 'Wrong Net' }] as never, [], 'https://other-pred.example');

    const mismatchPub = renderHook(() => usePublicMarketsCatalog());
    const mismatchPriv = renderHook(() => useMarketsCatalog());
    expect(mismatchPub.result.current.perpsMarkets).toEqual([]);
    expect(mismatchPub.result.current.predictionMarkets).toEqual([]);
    expect(mismatchPriv.result.current.perpsMarkets).toEqual([]);
    expect(mismatchPriv.result.current.predictionMarkets).toEqual([]);
    mismatchPub.unmount();
    mismatchPriv.unmount();

    // Null config with null marketsApiUrl must return empty arrays stably without null === null leaks or loops.
    selectPerpsConfig.mockReturnValue(null);
    selectPredictionsConfig.mockReturnValue(null);
    usePerpsStore.setState({ markets: [{ coin: 'NULL-NET', markPx: '10' }] as never, marketsApiUrl: null });
    usePredictionsStore.setState({ markets: [{ outcomeId: 888, title: 'Null Net' }] as never, marketsApiUrl: null });

    const nullPub = renderHook(() => usePublicMarketsCatalog());
    const nullPriv = renderHook(() => useMarketsCatalog());
    expect(nullPub.result.current.perpsMarkets).toEqual([]);
    expect(nullPub.result.current.predictionMarkets).toEqual([]);
    expect(nullPriv.result.current.perpsMarkets).toEqual([]);
    expect(nullPriv.result.current.predictionMarkets).toEqual([]);
    nullPub.unmount();
    nullPriv.unmount();
  });

  it('only shares current Perps mids from the active API and WebSocket', () => {
    const { selectPerpsConfig } = jest.requireMock('lib/remote-config/values') as { selectPerpsConfig: jest.Mock };
    const apiUrl = 'https://perps.example';
    const wsUrl = 'wss://perps.example/ws';
    const market = { coin: 'ETH', markPx: '100' } as never;
    selectPerpsConfig.mockReturnValue({ apiUrl, wsBaseUrl: wsUrl });
    usePerpsStore.getState().applyMarkets([market], apiUrl);
    usePerpsStore.setState({ feedStale: false });
    usePerpsStore.getState().applyMids({ ETH: '110' }, { apiUrl, wsUrl });

    const { result, rerender } = renderHook(() => [
      useMarketsCatalog().perpsMarkets,
      usePublicMarketsCatalog().perpsMarkets
    ]);
    expect(result.current.map(markets => markets[0]?.liveMidPrice)).toEqual(['110', '110']);

    const nextWsUrl = 'wss://perps.example/next';
    selectPerpsConfig.mockReturnValue({ apiUrl, wsBaseUrl: nextWsUrl });
    rerender();
    expect(result.current).toEqual([[market], [market]]);

    act(() => usePerpsStore.getState().applyMids({ ETH: '115' }, { apiUrl, wsUrl: nextWsUrl }));
    expect(result.current.map(markets => markets[0]?.liveMidPrice)).toEqual(['115', '115']);
    expect(result.current.map(markets => markets[0]?.markPx)).toEqual(['100', '100']);

    act(() =>
      usePerpsStore.getState().applyMids({ ETH: '999' }, { apiUrl: 'https://perps-old.example', wsUrl: nextWsUrl })
    );
    expect(result.current).toEqual([[market], [market]]);

    selectPerpsConfig.mockReturnValue({ apiUrl });
    rerender();
    act(() => usePerpsStore.getState().applyMids({ ETH: '120' }, { apiUrl, wsUrl: PERPS_DEFAULT_MAINNET_WS_URL }));
    expect(result.current.map(markets => markets[0]?.liveMidPrice)).toEqual(['120', '120']);

    for (const invalidMid of ['0', '-12', 'Infinity', 'unavailable']) {
      act(() =>
        usePerpsStore.getState().applyMids({ ETH: invalidMid }, { apiUrl, wsUrl: PERPS_DEFAULT_MAINNET_WS_URL })
      );
      expect(result.current).toEqual([[market], [market]]);
    }
    act(() => usePerpsStore.getState().applyMids({ ETH: '120' }, { apiUrl, wsUrl: PERPS_DEFAULT_MAINNET_WS_URL }));
    act(() => usePerpsStore.setState({ feedStale: true }));
    expect(result.current).toEqual([[market], [market]]);
  });

  it('releases in-flight keys and disposes prediction client after synchronous throws (F16)', async () => {
    const { buildPerpsInfoClient } = jest.requireMock('lib/perps/info-client') as {
      buildPerpsInfoClient: jest.Mock;
    };
    const { createPredictionVenueClient } = jest.requireMock(
      'lib/predictions/venues/hyperliquid-hip4/venue-client'
    ) as {
      createPredictionVenueClient: jest.Mock;
    };
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // 1. Perps synchronous client constructor throw + recovery on demand toggle.
      buildPerpsInfoClient.mockImplementationOnce(() => {
        throw new Error('sync perps ctor boom');
      });
      mockFetchPerpsMarkets.mockResolvedValue({ markets: [{ coin: 'RECOVERED-PERP', markPx: '42' }] });
      const perpsCtorHook = renderHook(
        ({ needsPerps }: { needsPerps: boolean }) =>
          useEnsurePublicMarketQuotes({ needsPerps, needsPredictions: false }),
        { initialProps: { needsPerps: true } }
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      perpsCtorHook.rerender({ needsPerps: false });
      perpsCtorHook.rerender({ needsPerps: true });
      await waitFor(() => expect(usePerpsStore.getState().markets.map(m => m.coin)).toEqual(['RECOVERED-PERP']));
      perpsCtorHook.unmount();

      // 2. Perps synchronous fetchMetaAndAssetCtxs throw + recovery on demand toggle.
      warnSpy.mockClear();
      usePerpsStore.setState({ markets: [], marketsApiUrl: null });
      mockFetchPerpsMarkets.mockImplementationOnce(() => {
        throw new Error('sync perps fetch boom');
      });
      const perpsFetchHook = renderHook(
        ({ needsPerps }: { needsPerps: boolean }) =>
          useEnsurePublicMarketQuotes({ needsPerps, needsPredictions: false }),
        { initialProps: { needsPerps: true } }
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      perpsFetchHook.rerender({ needsPerps: false });
      perpsFetchHook.rerender({ needsPerps: true });
      await waitFor(() => expect(usePerpsStore.getState().markets.map(m => m.coin)).toEqual(['RECOVERED-PERP']));
      perpsFetchHook.unmount();

      // 3. Predictions synchronous venue-client constructor throw + recovery on demand toggle.
      warnSpy.mockClear();
      createPredictionVenueClient.mockImplementationOnce(() => {
        throw new Error('sync pred ctor boom');
      });
      mockFetchPredMarkets.mockResolvedValue({
        outcomes: [{ outcomeId: 303, title: 'Recovered Pred' }],
        groups: []
      });
      const predCtorHook = renderHook(
        ({ needsPredictions }: { needsPredictions: boolean }) =>
          useEnsurePublicMarketQuotes({ needsPerps: false, needsPredictions }),
        { initialProps: { needsPredictions: true } }
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      predCtorHook.rerender({ needsPredictions: false });
      predCtorHook.rerender({ needsPredictions: true });
      await waitFor(() => expect(usePredictionsStore.getState().markets.map(m => m.outcomeId)).toEqual([303]));
      predCtorHook.unmount();

      // 4. Predictions synchronous fetchMarkets throw disposes constructed venueClient and recovers.
      warnSpy.mockClear();
      usePredictionsStore.setState({ markets: [], marketsApiUrl: null });
      const syncDispose = jest.fn();
      createPredictionVenueClient.mockReturnValueOnce({
        fetchMarkets: jest.fn(() => {
          throw new Error('sync pred fetch boom');
        }),
        dispose: syncDispose
      });
      const predFetchHook = renderHook(
        ({ needsPredictions }: { needsPredictions: boolean }) =>
          useEnsurePublicMarketQuotes({ needsPerps: false, needsPredictions }),
        { initialProps: { needsPredictions: true } }
      );
      expect(syncDispose).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      predFetchHook.rerender({ needsPredictions: false });
      predFetchHook.rerender({ needsPredictions: true });
      await waitFor(() => expect(usePredictionsStore.getState().markets.map(m => m.outcomeId)).toEqual([303]));
      predFetchHook.unmount();
    } finally {
      warnSpy.mockRestore();
    }
  });
});
