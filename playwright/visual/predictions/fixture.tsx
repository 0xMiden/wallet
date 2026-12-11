// Store seeder for the fast headless Predictions visual harness.
import {
  ACCOUNT_PUB,
  ACTIVE_SNAPSHOT,
  buildBookForMid,
  buildCandlesForMid,
  BURNER_0,
  DAY_MS,
  EMPTY_SNAPSHOT,
  FIXTURE_GROUPS,
  FIXTURE_MARKETS,
  getVisualFixtureMode,
  NOW_MS,
  SETTLED_104,
  type VisualFixtureMode
} from './stubs';
import { buildWatchlistStorageKey, useMarketsWatchlistStore } from '../../../src/lib/markets/watchlist-store';
import { buildPredictionsPrefsStorageKey, usePredictionsStore } from '../../../src/lib/predictions/store';

export { getVisualFixtureMode, type VisualFixtureMode };

export function seedPredictionsFixtureStore(mode: VisualFixtureMode = getVisualFixtureMode()): void {
  const isExposed = mode === 'active' || mode === 'closeOnly';
  const snap = isExposed ? ACTIVE_SNAPSHOT : EMPTY_SNAPSHOT;
  const prefsKey = buildPredictionsPrefsStorageKey(ACCOUNT_PUB, 'testnet');
  useMarketsWatchlistStore.setState({
    hydrated: true,
    legacyMigrationPending: false,
    storageListenerPending: false,
    storageKey: buildWatchlistStorageKey(ACCOUNT_PUB, 'testnet'),
    items: [{ key: 'predictions:101', kind: 'predictions', id: '101', addedAt: NOW_MS - DAY_MS }]
  });
  usePredictionsStore.setState({
    loaded: true,
    exposureChecking: false,
    burnerLoadError: null,
    closeOnly: mode === 'closeOnly',
    prefsScopeKey: prefsKey,
    prefsHydratedScopeKey: prefsKey,
    acceptedTermsVersion: mode === 'onboarding' ? undefined : '1',
    burners: [{ index: 0, address: BURNER_0, alias: 'Predictions 1', createdAt: NOW_MS - 7 * DAY_MS }],
    activeBurnerIndex: 0,
    burnerSnapshots: { 0: snap },
    markets: FIXTURE_MARKETS,
    questionGroups: FIXTURE_GROUPS,
    settledOutcomes: { 104: SETTLED_104 },
    orderBooks: {
      101: buildBookForMid(101, 0.64),
      103: buildBookForMid(103, 0.46)
    },
    candles: {
      '101:0:1h': buildCandlesForMid(0.64),
      '103:0:1h': buildCandlesForMid(0.46)
    },
    hasActiveTransfers: false,
    hasAnyExposure: isExposed,
    totalExposureUsd: isExposed ? 132 : 0,
    wsStatus: 'connected',
    lastMidUpdateAt: NOW_MS,
    feedStale: false
  });
}
