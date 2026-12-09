import { rereadStorageCache } from 'lib/miden/front/storage';
import { clearStorage } from 'lib/miden/reset';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { PREDICTIONS_PREFS_STORAGE_KEY } from 'lib/predictions/config';

import {
  buildWatchlistStorageKey,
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

  it('scopes storage key per account and network, migrates legacy list, persists snapshots, and protects against concurrent hydrate races', async () => {
    const defaultNetwork = getEffectiveNetworkName();
    expect(buildWatchlistStorageKey()).toBe(MARKETS_WATCHLIST_STORAGE_KEY);
    expect(buildWatchlistStorageKey('acct-alpha')).toBe(`${MARKETS_WATCHLIST_STORAGE_KEY}:acct-alpha:default`);
    expect(buildWatchlistStorageKey('acct-alpha', 'mainnet')).toBe(
      `${MARKETS_WATCHLIST_STORAGE_KEY}:acct-alpha:mainnet`
    );

    // Seed legacy unscoped watchlist + migrate on scoped hydrate
    await getStorageProvider().set({
      [MARKETS_WATCHLIST_STORAGE_KEY]: {
        version: 1,
        items: [{ key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: 100 }],
        recentSearches: ['BTC'],
        migratedPredictions: true
      }
    });

    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-alpha' });
    const scopedKey = `markets_watchlist_v1:acct-alpha:${defaultNetwork}`;
    expect(useMarketsWatchlistStore.getState().storageKey).toBe(scopedKey);
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toContain('perps:BTC');

    // Legacy unscoped key was cleared after migration so Account B never inherits Account A's watchlist
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-beta', networkScope: 'testnet' });
    expect(useMarketsWatchlistStore.getState().storageKey).toBe('markets_watchlist_v1:acct-beta:testnet');
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);

    // Copy-on-migrate from legacy account-only key (markets_watchlist_v1:<acct>) preserves source for sibling networks
    await getStorageProvider().set({
      'markets_watchlist_v1:acct-gamma': {
        version: 1,
        items: [{ key: 'perps:ETH', kind: 'perps', id: 'ETH', addedAt: 150 }],
        recentSearches: ['ETH'],
        migratedPredictions: true
      }
    });
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-gamma', networkScope: 'testnet' });
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['perps:ETH']);
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-gamma', networkScope: 'mainnet' });
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['perps:ETH']);

    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-alpha' });

    // Persists & updates snapshot metadata, sanitizing non-finite changePct values
    await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'SOL', {
      title: 'SOL-PERP',
      subtitle: '20x Perp',
      priceText: '$214.60',
      changePct: -3.4
    });
    expect(useMarketsWatchlistStore.getState().items.find(i => i.key === 'perps:SOL')?.snapshot).toEqual({
      title: 'SOL-PERP',
      subtitle: '20x Perp',
      priceText: '$214.60',
      changePct: -3.4
    });

    await useMarketsWatchlistStore.getState().updateSnapshots({
      'perps:SOL': { title: 'SOL-PERP', subtitle: '20x Perp', priceText: '$220.00', changePct: Number.NaN }
    });
    expect(useMarketsWatchlistStore.getState().items.find(i => i.key === 'perps:SOL')?.snapshot).toEqual({
      title: 'SOL-PERP',
      subtitle: '20x Perp',
      priceText: '$220.00'
    });

    // Trigger reread handler registered via lib/miden/front/storage
    await getStorageProvider().set({
      [scopedKey]: {
        version: 1,
        items: [{ key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 200 }],
        recentSearches: ['ETH'],
        migratedPredictions: true
      }
    });
    useMarketsWatchlistStore.setState({ hydrated: true });
    await rereadStorageCache();
    await useMarketsWatchlistStore.getState().hydrate();
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['spot:faucet-eth']);

    // Stale in-flight hydrate cannot overwrite concurrent lock/reset or mutations
    let releaseRead!: (v: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseRead = resolve;
        })
    );
    const raceHydrate = useMarketsWatchlistStore
      .getState()
      .hydrate({ accountPublicKey: 'acct-race', networkScope: 'testnet' });
    await Promise.resolve();
    useMarketsWatchlistStore.getState().resetPrefs();
    releaseRead({
      'markets_watchlist_v1:acct-race:testnet': {
        version: 1,
        items: [{ key: 'perps:DOGE', kind: 'perps', id: 'DOGE', addedAt: 300 }],
        recentSearches: ['DOGE'],
        migratedPredictions: true
      }
    });
    await raceHydrate;
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
  });
});
