import { clearStorage } from 'lib/miden/reset';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { PREDICTIONS_PREFS_STORAGE_KEY } from 'lib/predictions/config';

import {
  MARKETS_WATCHLIST_STORAGE_KEY,
  MAX_RECENT_MARKET_SEARCHES,
  makeWatchlistKey,
  useMarketsWatchlistStore
} from './watchlist-store';

const KEY_PREFIX = '__test_kv__:';

const mockStorageProvider = {
  get: jest.fn(async (keys: string[]) => {
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const raw = localStorage.getItem(KEY_PREFIX + k);
      if (raw !== null) out[k] = JSON.parse(raw);
    }
    return out;
  }),
  set: jest.fn(async (items: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(items)) {
      localStorage.setItem(KEY_PREFIX + k, JSON.stringify(v));
    }
  }),
  remove: jest.fn(async (keys: string[]) => {
    for (const k of keys) localStorage.removeItem(KEY_PREFIX + k);
  }),
  clear: jest.fn(async () => {
    localStorage.clear();
  })
};

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => false,
  isDesktop: () => true,
  isMobile: () => false
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => mockStorageProvider
}));

describe('markets watchlist store', () => {
  beforeEach(async () => {
    localStorage.clear();
    useMarketsWatchlistStore.getState().resetPrefs();
  });

  it('toggles Spot, Perps, and Predictions items and persists them', async () => {
    const store = useMarketsWatchlistStore.getState();
    expect(await store.toggleWatchlist('spot', 'token-miden')).toBe(true);
    expect(await store.toggleWatchlist('perps', 'BTC')).toBe(true);
    expect(await store.toggleWatchlist('predictions', '42')).toBe(true);

    expect(useMarketsWatchlistStore.getState().isWatchlisted('spot', 'token-miden')).toBe(true);
    expect(useMarketsWatchlistStore.getState().isWatchlisted('perps', 'BTC')).toBe(true);
    expect(useMarketsWatchlistStore.getState().isWatchlisted('predictions', '42')).toBe(true);

    expect(await store.toggleWatchlist('perps', 'BTC')).toBe(false);
    expect(useMarketsWatchlistStore.getState().isWatchlisted('perps', 'BTC')).toBe(false);

    const stored = await getStorageProvider().get([MARKETS_WATCHLIST_STORAGE_KEY]);
    expect(stored[MARKETS_WATCHLIST_STORAGE_KEY]).toMatchObject({
      version: 1,
      migratedPredictions: true
    });
  });

  it('idempotently migrates legacy predictions watchlist ids on first hydrate', async () => {
    await getStorageProvider().set({
      [PREDICTIONS_PREFS_STORAGE_KEY]: {
        proMode: false,
        slippageBps: 100,
        builderFeeConsentedBps: 0,
        watchlist: [101, 202]
      }
    });

    await useMarketsWatchlistStore.getState().hydrate();
    const state = useMarketsWatchlistStore.getState();
    expect(state.hydrated).toBe(true);
    expect(state.items.map(i => i.key)).toEqual(
      expect.arrayContaining([makeWatchlistKey('predictions', '101'), makeWatchlistKey('predictions', '202')])
    );

    await useMarketsWatchlistStore.getState().hydrate();
    expect(useMarketsWatchlistStore.getState().items).toHaveLength(2);
  });

  it('caps recent searches cleanly and clears on demand', async () => {
    const store = useMarketsWatchlistStore.getState();
    for (const term of ['btc', 'eth', 'sol', 'miden', 'fed', 'gold', 'ETH']) {
      await store.addRecentSearch(term);
    }
    const searches = useMarketsWatchlistStore.getState().recentSearches;
    expect(searches).toHaveLength(MAX_RECENT_MARKET_SEARCHES);
    expect(searches[0]).toBe('ETH');

    await store.clearRecentSearches();
    expect(useMarketsWatchlistStore.getState().recentSearches).toEqual([]);
  });

  it('clears in-memory watchlist state on destructive storage clear', async () => {
    await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'ETH');
    expect(useMarketsWatchlistStore.getState().items).toHaveLength(1);

    await clearStorage(false);
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
    expect(useMarketsWatchlistStore.getState().recentSearches).toEqual([]);
  });
});
