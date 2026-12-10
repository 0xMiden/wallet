import { rereadStorageCache } from 'lib/miden/front/storage';
import { clearStorage } from 'lib/miden/reset';
import {
  applyEndpointOverride,
  clearEndpointOverride,
  getEffectiveNetworkName
} from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { PREDICTIONS_PREFS_STORAGE_KEY } from 'lib/predictions/config';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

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
    useWalletStore.setState({ status: WalletStatus.Idle, currentAccount: null });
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

  it('scopes storage key per account and network, excludes intra-branch legacy shims, scopes predictions_prefs_v1, and guards post-await races', async () => {
    const defaultNetwork = getEffectiveNetworkName();
    expect(buildWatchlistStorageKey()).toBe(MARKETS_WATCHLIST_STORAGE_KEY);
    expect(buildWatchlistStorageKey('acct-alpha')).toBe(`${MARKETS_WATCHLIST_STORAGE_KEY}:acct-alpha:default`);
    expect(buildWatchlistStorageKey('acct-alpha', 'mainnet')).toBe(
      `${MARKETS_WATCHLIST_STORAGE_KEY}:acct-alpha:mainnet`
    );

    // Seed unreleased intra-branch keys and unscoped predictions prefs plus acct-a scoped predictions prefs
    await getStorageProvider().set({
      [MARKETS_WATCHLIST_STORAGE_KEY]: {
        version: 1,
        items: [{ key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: 100 }],
        recentSearches: ['BTC'],
        migratedPredictions: true
      },
      'markets_watchlist_v1:acct-alpha': {
        version: 1,
        items: [{ key: 'perps:ETH', kind: 'perps', id: 'ETH', addedAt: 150 }],
        recentSearches: ['ETH'],
        migratedPredictions: true
      },
      [PREDICTIONS_PREFS_STORAGE_KEY]: {
        proMode: false,
        slippageBps: 100,
        builderFeeConsentedBps: 0,
        watchlist: [999]
      },
      [`${PREDICTIONS_PREFS_STORAGE_KEY}:acct-alpha:testnet`]: {
        proMode: false,
        slippageBps: 100,
        builderFeeConsentedBps: 0,
        watchlist: [101]
      }
    });

    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-alpha', networkScope: 'testnet' });
    expect(useMarketsWatchlistStore.getState().storageKey).toBe('markets_watchlist_v1:acct-alpha:testnet');
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['predictions:101']);

    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-beta', networkScope: 'testnet' });
    expect(useMarketsWatchlistStore.getState().storageKey).toBe('markets_watchlist_v1:acct-beta:testnet');
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);

    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-alpha' });
    const scopedKey = `markets_watchlist_v1:acct-alpha:${defaultNetwork}`;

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

  it('auto-resolves active ready account scope on unhydrated mutators and refuses writes when locked', async () => {
    const defaultNetwork = getEffectiveNetworkName();
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-alpha' } as never
    });
    const scopedAlphaKey = `markets_watchlist_v1:acct-alpha:${defaultNetwork}`;
    await getStorageProvider().set({
      [scopedAlphaKey]: {
        version: 1,
        items: [{ key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: 100 }],
        recentSearches: [],
        migratedPredictions: true
      }
    });
    expect(await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'SOL')).toBe(true);
    expect(useMarketsWatchlistStore.getState().storageKey).toBe(scopedAlphaKey);
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['perps:SOL', 'perps:BTC']);
    const leakedUnscoped = await getStorageProvider().get([MARKETS_WATCHLIST_STORAGE_KEY]);
    expect(leakedUnscoped[MARKETS_WATCHLIST_STORAGE_KEY]).toBeUndefined();

    useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: { publicKey: 'acct-alpha' } as never });
    useMarketsWatchlistStore.getState().resetOnLock();
    await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'LOCKED');
    await useMarketsWatchlistStore.getState().addRecentSearch('LOCKED');
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
    expect(useMarketsWatchlistStore.getState().recentSearches).toEqual([]);
    expect(
      (await getStorageProvider().get([MARKETS_WATCHLIST_STORAGE_KEY]))[MARKETS_WATCHLIST_STORAGE_KEY]
    ).toBeUndefined();
  });

  it('aborts all six mutators after await if resetOnLock runs during suspended hydrate', async () => {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-race' } as never });
    const mutatorActions: Array<() => Promise<unknown>> = [
      () => useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'DOGE'),
      () => useMarketsWatchlistStore.getState().removeMany('perps', ['DOGE']),
      () => useMarketsWatchlistStore.getState().seedStarterWatchlist([{ kind: 'perps', id: 'DOGE' }]),
      () => useMarketsWatchlistStore.getState().updateSnapshots({ 'perps:DOGE': { title: 'DOGE' } }),
      () => useMarketsWatchlistStore.getState().addRecentSearch('DOGE'),
      () => useMarketsWatchlistStore.getState().clearRecentSearches()
    ];
    for (const runMutator of mutatorActions) {
      await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-race', networkScope: 'testnet' });
      let releaseMutatorRead!: (v: Record<string, unknown>) => void;
      useMarketsWatchlistStore.setState({ hydrated: false });
      mockStorageProvider.get.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseMutatorRead = resolve;
          })
      );
      const pending = runMutator();
      await Promise.resolve();
      useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: null });
      useMarketsWatchlistStore.getState().resetOnLock();
      releaseMutatorRead({
        'markets_watchlist_v1:acct-race:testnet': {
          version: 1,
          items: [{ key: 'perps:DOGE', kind: 'perps', id: 'DOGE', addedAt: 10 }],
          recentSearches: ['OLD'],
          migratedPredictions: true
        }
      });
      await pending;
      expect(useMarketsWatchlistStore.getState().items).toEqual([]);
      expect(useMarketsWatchlistStore.getState().recentSearches).toEqual([]);
      expect(
        (await getStorageProvider().get([MARKETS_WATCHLIST_STORAGE_KEY]))[MARKETS_WATCHLIST_STORAGE_KEY]
      ).toBeUndefined();
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-race' } as never });
    }
  });

  it('aborts hydrate and rereadWatchlistFromStorage when locked, Ready without account, or locked mid-await', async () => {
    await getStorageProvider().set({
      [MARKETS_WATCHLIST_STORAGE_KEY]: {
        version: 1,
        items: [{ key: 'perps:LEAK', kind: 'perps', id: 'LEAK', addedAt: 1 }],
        recentSearches: ['LEAK'],
        migratedPredictions: true
      },
      'markets_watchlist_v1:acct-alpha:testnet': {
        version: 1,
        items: [{ key: 'perps:ETH', kind: 'perps', id: 'ETH', addedAt: 2 }],
        recentSearches: ['ETH'],
        migratedPredictions: true
      }
    });

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-alpha' } as never });
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-alpha', networkScope: 'testnet' });
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['perps:ETH']);

    useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: null });
    useMarketsWatchlistStore.getState().resetOnLock();

    await rereadStorageCache();
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-alpha', networkScope: 'testnet' });
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
    expect(useMarketsWatchlistStore.getState().recentSearches).toEqual([]);
    expect(useMarketsWatchlistStore.getState().hydrated).toBe(false);
    expect(useMarketsWatchlistStore.getState().storageKey).toBe(MARKETS_WATCHLIST_STORAGE_KEY);

    // Ready without accountPublicKey must also refuse unscoped MARKETS_WATCHLIST_STORAGE_KEY hydration
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: null });
    await useMarketsWatchlistStore.getState().hydrate();
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
    expect(useMarketsWatchlistStore.getState().hydrated).toBe(false);

    // Transitioning directly to Locked while fetchFromStorage is suspended aborts without resetOnLock
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-suspend' } as never });
    let releaseRead!: (v: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseRead = resolve;
        })
    );
    const pendingHydrate = useMarketsWatchlistStore
      .getState()
      .hydrate({ accountPublicKey: 'acct-suspend', networkScope: 'testnet' });
    await Promise.resolve();
    useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: { publicKey: 'acct-suspend' } as never });
    releaseRead({
      'markets_watchlist_v1:acct-suspend:testnet': {
        version: 1,
        items: [{ key: 'perps:SOL', kind: 'perps', id: 'SOL', addedAt: 5 }],
        recentSearches: ['SOL'],
        migratedPredictions: false
      }
    });
    await pendingHydrate;
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
    expect(useMarketsWatchlistStore.getState().hydrated).toBe(false);
  });

  it('resets watchlist on live in-place effective network switch and writes mutations to the new network key', async () => {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-alpha' } as never });
    const testnetKey = buildWatchlistStorageKey('acct-alpha', MIDEN_NETWORK_NAME.TESTNET);
    const mainnetKey = buildWatchlistStorageKey('acct-alpha', MIDEN_NETWORK_NAME.MAINNET);
    await getStorageProvider().set({
      [testnetKey]: {
        version: 1,
        items: [{ key: 'spot:mtst1test', kind: 'spot', id: 'mtst1test', addedAt: 10 }],
        recentSearches: ['TEST'],
        migratedPredictions: true
      }
    });
    await useMarketsWatchlistStore
      .getState()
      .hydrate({ accountPublicKey: 'acct-alpha', networkScope: MIDEN_NETWORK_NAME.TESTNET });
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['spot:mtst1test']);

    try {
      await applyEndpointOverride({
        rpcUrl: 'https://rpc.mainnet.example',
        proverUrl: '',
        noteTransportUrl: '',
        faucetUrl: '',
        faucetApiUrl: '',
        explorerUrl: '',
        guardianUrl: '',
        allowNoGuardian: false,
        networkName: MIDEN_NETWORK_NAME.MAINNET,
        presetName: 'mainnet'
      });

      expect(useMarketsWatchlistStore.getState().hydrated).toBe(false);
      expect(useMarketsWatchlistStore.getState().items).toEqual([]);

      expect(await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'SOL')).toBe(true);
      expect(useMarketsWatchlistStore.getState().storageKey).toBe(mainnetKey);

      const stored = await getStorageProvider().get([testnetKey, mainnetKey]);
      expect((stored[testnetKey] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
        'spot:mtst1test'
      ]);
      expect((stored[mainnetKey] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual(['perps:SOL']);
    } finally {
      await clearEndpointOverride();
    }
  });

  it('deduplicates concurrent hydrate calls for the same storageKey and hydrateEpoch', async () => {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-fanout' } as never });
    await getStorageProvider().set({
      [`${PREDICTIONS_PREFS_STORAGE_KEY}:acct-fanout:testnet`]: {
        proMode: false,
        slippageBps: 100,
        builderFeeConsentedBps: 0,
        watchlist: [101]
      }
    });

    mockStorageProvider.get.mockClear();
    mockStorageProvider.set.mockClear();

    await Promise.all(
      Array.from({ length: 20 }, () =>
        useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-fanout', networkScope: 'testnet' })
      )
    );

    expect(mockStorageProvider.get).toHaveBeenCalledTimes(2);
    expect(mockStorageProvider.set).toHaveBeenCalledTimes(1);
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['predictions:101']);
  });
});
