import {
  ACTIVE_PREDICTIONS_SNAPSHOT,
  buildBookForMid,
  buildCandlesForMid,
  BURNER_0,
  DAY_MS,
  FIXTURE_GROUPS,
  FIXTURE_MARKETS,
  FIXTURE_PERPS_ACTIVE_SNAPSHOT,
  FIXTURE_PERPS_EMPTY_SNAPSHOT,
  FIXTURE_PERPS_MARKETS,
  FIXTURE_PERPS_MIDS,
  getVisualFixtureMode,
  NOW_MS,
  SPOT_FAUCET_MIDEN,
  type VisualFixtureMode
} from './stubs';
import { useMarketsWatchlistStore } from '../../../src/lib/markets/watchlist-store';
import { usePerpsStore } from '../../../src/lib/perps/store';
import { usePredictionsStore } from '../../../src/lib/predictions/store';

export function seedMarketsFixtureStores(mode: VisualFixtureMode = getVisualFixtureMode()): void {
  const onboarding = mode === 'onboarding';
  const loading = mode === 'loading';
  const closeOnly = mode === 'closeOnly';

  useMarketsWatchlistStore.setState({
    hydrated: true,
    items: [
      { key: `spot:${SPOT_FAUCET_MIDEN}`, kind: 'spot', id: SPOT_FAUCET_MIDEN, addedAt: NOW_MS - DAY_MS },
      { key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: NOW_MS - DAY_MS + 1 },
      { key: 'predictions:101', kind: 'predictions', id: '101', addedAt: NOW_MS - DAY_MS + 2 }
    ],
    recentSearches: ['BTC', 'MIDEN'],
    activeLens: 'pulse'
  });

  usePerpsStore.setState({
    loaded: !loading,
    burnerLoadError: null,
    closeOnly,
    acceptedTermsVersion: onboarding || loading ? undefined : '1',
    burners: [{ index: 0, address: BURNER_0, alias: 'Perps 1', createdAt: NOW_MS - 7 * DAY_MS }],
    activeBurnerIndex: 0,
    burnerSnapshots: loading ? {} : { 0: onboarding ? FIXTURE_PERPS_EMPTY_SNAPSHOT : FIXTURE_PERPS_ACTIVE_SNAPSHOT },
    hasAnyExposure: !onboarding && !loading,
    totalExposureUsd: onboarding || loading ? 0 : 1485.4,
    markets: FIXTURE_PERPS_MARKETS,
    mids: FIXTURE_PERPS_MIDS,
    feedStale: false
  });

  usePredictionsStore.setState({
    loaded: true,
    exposureChecking: false,
    burnerLoadError: null,
    closeOnly,
    acceptedTermsVersion: onboarding ? undefined : '1',
    burners: [{ index: 0, address: BURNER_0, alias: 'Predictions 1', createdAt: NOW_MS - 7 * DAY_MS }],
    activeBurnerIndex: 0,
    burnerSnapshots: { 0: ACTIVE_PREDICTIONS_SNAPSHOT },
    markets: FIXTURE_MARKETS,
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
    watchlist: [101],
    hasActiveTransfers: false,
    hasAnyExposure: true,
    totalExposureUsd: 247,
    wsStatus: 'connected',
    lastMidUpdateAt: NOW_MS,
    feedStale: false
  });

  if (loading) {
    window.setTimeout(() => {
      usePerpsStore.setState({
        loaded: true,
        acceptedTermsVersion: '1',
        burnerSnapshots: { 0: FIXTURE_PERPS_ACTIVE_SNAPSHOT }
      });
    }, 600);
  }
}
