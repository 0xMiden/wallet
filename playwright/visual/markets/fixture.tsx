import {
  ACCOUNT_PUB,
  ACTIVE_PREDICTIONS_SNAPSHOT,
  buildBookForMid,
  buildCandlesForMid,
  BURNER_0,
  DAY_MS,
  FIXTURE_GROUPS,
  FIXTURE_MARKETS,
  FIXTURE_PERPS_ACTIVE_SNAPSHOT,
  FIXTURE_PERPS_CONFIG,
  FIXTURE_PERPS_EMPTY_SNAPSHOT,
  FIXTURE_PERPS_MARKETS,
  FIXTURE_PERPS_MIDS,
  FIXTURE_PREDICTIONS_CONFIG,
  getVisualFixtureMode,
  NOW_MS,
  putToStorage,
  SPOT_FAUCET_MIDEN,
  type VisualFixtureMode
} from './stubs';
import { buildWatchlistStorageKey, type PersistedWatchlistData } from '../../../src/lib/markets/watchlist-store';
import { usePerpsStore } from '../../../src/lib/perps/store';
import { buildPredictionsPrefsStorageKey, usePredictionsStore } from '../../../src/lib/predictions/store';

type SnapshotPhase = 'pending' | 'resolved';

declare global {
  interface Window {
    __marketsVisual?: {
      setPerpsPhase: (phase: SnapshotPhase) => void;
      setPredictionsPhase: (phase: SnapshotPhase) => void;
    };
  }
}

export function seedMarketsFixtureStores(mode: VisualFixtureMode = getVisualFixtureMode()): void {
  const onboarding = mode === 'onboarding';
  const loading = mode === 'loading';
  const predictionsLoading = mode === 'predictions-loading';
  const closeOnly = mode === 'closeOnly';
  const predPrefsKey = buildPredictionsPrefsStorageKey(ACCOUNT_PUB, 'testnet');
  const watchlistKey = buildWatchlistStorageKey(ACCOUNT_PUB, 'testnet');

  void putToStorage<PersistedWatchlistData>(watchlistKey, {
    version: 1,
    items: [
      { key: `spot:${SPOT_FAUCET_MIDEN}`, kind: 'spot', id: SPOT_FAUCET_MIDEN, addedAt: NOW_MS - DAY_MS },
      { key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: NOW_MS - DAY_MS + 1 },
      { key: 'predictions:101', kind: 'predictions', id: '101', addedAt: NOW_MS - DAY_MS + 2 }
    ],
    recentSearches: ['BTC', 'MIDEN'],
    migratedPredictions: true
  });

  usePerpsStore.setState({
    loaded: !loading,
    prefsHydrated: !loading,
    proMode: new URLSearchParams(window.location.search).get('perpsPro') === '1',
    burnerLoadError: null,
    closeOnly,
    acceptedTermsVersion: onboarding || loading ? undefined : '1',
    burners: loading ? [] : [{ index: 0, address: BURNER_0, alias: 'Perps 1', createdAt: NOW_MS - 7 * DAY_MS }],
    activeBurnerIndex: 0,
    burnerSnapshots: loading
      ? {}
      : onboarding
        ? { 0: FIXTURE_PERPS_EMPTY_SNAPSHOT }
        : { 0: FIXTURE_PERPS_ACTIVE_SNAPSHOT },
    hasAnyExposure: !onboarding && !loading,
    totalExposureUsd: onboarding || loading ? 0 : 1485.4,
    markets: FIXTURE_PERPS_MARKETS,
    marketsApiUrl: FIXTURE_PERPS_CONFIG.apiUrl,
    mids: FIXTURE_PERPS_MIDS,
    feedStale: false
  });

  usePredictionsStore.setState({
    loaded: !predictionsLoading,
    prefsScopeKey: predPrefsKey,
    prefsHydratedScopeKey: predictionsLoading ? null : predPrefsKey,
    exposureChecking: false,
    burnerLoadError: null,
    closeOnly,
    acceptedTermsVersion: onboarding || predictionsLoading ? undefined : '1',
    burners: onboarding || predictionsLoading
      ? []
      : [{ index: 0, address: BURNER_0, alias: 'Predictions 1', createdAt: NOW_MS - 7 * DAY_MS }],
    activeBurnerIndex: 0,
    burnerSnapshots: onboarding || predictionsLoading ? {} : { 0: ACTIVE_PREDICTIONS_SNAPSHOT },
    markets: FIXTURE_MARKETS,
    marketsApiUrl: FIXTURE_PREDICTIONS_CONFIG.apiUrl,
    questionGroups: FIXTURE_GROUPS,
    settledOutcomes: {},
    orderBooks: {
      101: buildBookForMid(101, 0.64),
      103: buildBookForMid(103, 0.46)
    },
    candles: {
      '101:0:1h': buildCandlesForMid(0.64),
      '103:0:1h': buildCandlesForMid(0.46)
    },
    hasActiveTransfers: false,
    hasAnyExposure: !onboarding && !predictionsLoading,
    hasRestoredBurners: false,
    totalExposureUsd: onboarding || predictionsLoading ? 0 : 247,
    wsStatus: 'connected',
    lastMidUpdateAt: NOW_MS,
    feedStale: false
  });

  if (loading || predictionsLoading) {
    window.__marketsVisual = {
      setPerpsPhase: phase => {
        const resolved = phase === 'resolved';
        usePerpsStore.setState({
          loaded: true,
          prefsHydrated: true,
          acceptedTermsVersion: resolved ? '1' : undefined,
          burners: [{ index: 0, address: BURNER_0, alias: 'Perps 1', createdAt: NOW_MS - 7 * DAY_MS }],
          burnerSnapshots: resolved ? { 0: FIXTURE_PERPS_ACTIVE_SNAPSHOT } : {},
          hasAnyExposure: resolved,
          totalExposureUsd: resolved ? 1485.4 : 0
        });
      },
      setPredictionsPhase: phase => {
        const resolved = phase === 'resolved';
        usePredictionsStore.setState({
          loaded: true,
          prefsHydratedScopeKey: predPrefsKey,
          acceptedTermsVersion: resolved ? '1' : undefined,
          burners: [{ index: 0, address: BURNER_0, alias: 'Predictions 1', createdAt: NOW_MS - 7 * DAY_MS }],
          burnerSnapshots: resolved ? { 0: ACTIVE_PREDICTIONS_SNAPSHOT } : {},
          hasAnyExposure: resolved,
          totalExposureUsd: resolved ? 247 : 0
        });
      }
    };
  }
}
