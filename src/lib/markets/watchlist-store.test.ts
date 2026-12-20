import { act, renderHook } from '@testing-library/react';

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

import { useHydrateMarketsWatchlist } from './use-hydrate-watchlist';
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
  isExtension: () => Boolean((globalThis as Record<string, unknown>).__wlMockExt),
  isDesktop: () => !Boolean((globalThis as Record<string, unknown>).__wlMockExt),
  isMobile: () => false
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () =>
    ((globalThis as Record<string, unknown>).__wlMockStorage as typeof mockStorageProvider | undefined) ??
    mockStorageProvider
}));

describe('markets watchlist store', () => {
  beforeEach(async () => {
    localStorage.clear();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-default' } as never });
    useMarketsWatchlistStore.getState().resetPrefs();
  });

  it('toggles Spot, Perps, and Predictions items and persists them', async () => {
    const defaultNetwork = getEffectiveNetworkName();
    const scopedDefaultKey = buildWatchlistStorageKey('acct-default', defaultNetwork);
    const store = useMarketsWatchlistStore.getState();
    expect(await store.toggleWatchlist('spot', 'token-miden')).toBe(true);
    expect(await store.toggleWatchlist('perps', 'BTC')).toBe(true);
    expect(await store.toggleWatchlist('predictions', '42')).toBe(true);

    expect(useMarketsWatchlistStore.getState().isWatchlisted('spot', 'token-miden')).toBe(true);
    expect(useMarketsWatchlistStore.getState().isWatchlisted('perps', 'BTC')).toBe(true);
    expect(useMarketsWatchlistStore.getState().isWatchlisted('predictions', '42')).toBe(true);

    expect(await store.toggleWatchlist('perps', 'BTC')).toBe(false);
    expect(useMarketsWatchlistStore.getState().isWatchlisted('perps', 'BTC')).toBe(false);

    const stored = await getStorageProvider().get([scopedDefaultKey]);
    expect(stored[scopedDefaultKey]).toMatchObject({
      version: 1,
      migratedPredictions: true
    });
  });

  it('recovers usable entries from older watchlist records with malformed fields', async () => {
    const network = getEffectiveNetworkName();
    const accountPublicKey = 'acct-default';
    const key = buildWatchlistStorageKey(accountPublicKey, network);
    await getStorageProvider().set({
      [key]: {
        version: 1,
        migratedPredictions: true,
        items: [
          null,
          { kind: 'unknown', id: 'ETH' },
          { kind: 'perps', id: '  ' },
          { kind: 'predictions', id: 42 },
          {
            kind: 'perps',
            id: ' ETH ',
            addedAt: 123,
            membershipId: 'old-membership',
            snapshot: { title: ' Ether ', subtitle: 123, priceText: ' $1,200.00 ', changePct: '2' }
          },
          { kind: 'perps', id: 'ETH', addedAt: 999 },
          {
            kind: 'predictions',
            id: '42',
            addedAt: 'invalid',
            membershipId: 'x'.repeat(65),
            snapshot: { title: ' ', subtitle: 'No title' }
          }
        ],
        recentSearches: [null, ' ETH ', 'eth', '  ', 'BTC']
      }
    });

    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey, networkScope: network });

    expect(useMarketsWatchlistStore.getState()).toMatchObject({
      hydrated: true,
      recentSearches: ['ETH', 'BTC'],
      items: [
        {
          key: 'perps:ETH',
          kind: 'perps',
          id: 'ETH',
          addedAt: 123,
          membershipId: 'old-membership',
          snapshot: { title: 'Ether', priceText: '$1,200.00' }
        },
        { key: 'predictions:42', kind: 'predictions', id: '42', addedAt: 0 }
      ]
    });
    expect(useMarketsWatchlistStore.getState().items[0]?.snapshot).toEqual({ title: 'Ether', priceText: '$1,200.00' });
    expect(useMarketsWatchlistStore.getState().items[1]).not.toHaveProperty('snapshot');
    expect(useMarketsWatchlistStore.getState().items[1]).not.toHaveProperty('membershipId');
  });

  it('idempotently migrates legacy predictions watchlist ids on first hydrate', async () => {
    const defaultNetwork = getEffectiveNetworkName();
    const legacyScopedKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-default:${defaultNetwork}`;
    await getStorageProvider().set({
      [legacyScopedKey]: {
        proMode: false,
        slippageBps: 100,
        builderFeeConsentedBps: 0,
        watchlist: [101, 202]
      }
    });

    await useMarketsWatchlistStore
      .getState()
      .hydrate({ accountPublicKey: 'acct-default', networkScope: defaultNetwork });
    const state = useMarketsWatchlistStore.getState();
    expect(state.hydrated).toBe(true);
    expect(state.items.map(i => i.key)).toEqual(
      expect.arrayContaining([makeWatchlistKey('predictions', '101'), makeWatchlistKey('predictions', '202')])
    );

    await useMarketsWatchlistStore.getState().hydrate();
    expect(useMarketsWatchlistStore.getState().items).toHaveLength(2);
  });

  it.each([true, false])(
    'keeps a replacement record unmigrated after a completed migration (wrote=%s)',
    async wrote => {
      const networkScope = getEffectiveNetworkName();
      const accountPublicKey = 'acct-default';
      const key = buildWatchlistStorageKey(accountPublicKey, networkScope);
      const legacyKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:${accountPublicKey}:${networkScope}`;
      if (wrote) await getStorageProvider().set({ [legacyKey]: { watchlist: [81] } });
      await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey, networkScope });
      expect(useMarketsWatchlistStore.getState().legacyMigrationPending).toBe(false);
      expect(useMarketsWatchlistStore.getState().items).toHaveLength(wrote ? 1 : 0);

      await getStorageProvider().set({
        [legacyKey]: { watchlist: [82, 83] },
        [key]: {
          version: 1,
          migratedPredictions: false,
          removedLegacyKeys: ['predictions:82'],
          items: [],
          recentSearches: []
        }
      });
      await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'BTC');
      const stored = await getStorageProvider().get([key]);
      expect(stored[key]).toMatchObject({ migratedPredictions: false, removedLegacyKeys: ['predictions:82'] });
    }
  );

  it.each(['toggle', 'seed', 'migration'])(
    'persists distinct watchlist memberships after %s and re-addition in the same millisecond',
    async source => {
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const accountPublicKey = 'acct-default';
      const networkScope = getEffectiveNetworkName();
      const key = buildWatchlistStorageKey(accountPublicKey, networkScope);
      const provider = getStorageProvider();
      const kind = source === 'migration' ? 'predictions' : 'perps';
      const id = source === 'migration' ? '81' : 'BTC';
      const itemKey = makeWatchlistKey(kind, id);
      const store = useMarketsWatchlistStore.getState();
      try {
        if (source === 'seed') {
          await store.seedStarterWatchlist([{ kind, id }]);
        } else if (source === 'migration') {
          await provider.set({
            [`${PREDICTIONS_PREFS_STORAGE_KEY}:${accountPublicKey}:${networkScope}`]: { watchlist: [81] }
          });
          await store.hydrate({ accountPublicKey, networkScope });
        } else {
          await store.toggleWatchlist(kind, id);
        }
        const original = useMarketsWatchlistStore.getState().items[0];
        expect(original?.membershipId).toEqual(expect.any(String));
        expect((await provider.get([key]))[key]).toMatchObject({
          items: [{ key: itemKey, membershipId: original?.membershipId }]
        });

        const stale = store.updateSnapshots({ [itemKey]: { title: 'old membership' } });
        await store.toggleWatchlist(kind, id);
        await store.toggleWatchlist(kind, id, { title: 'new membership' });
        await stale;
        const replacement = useMarketsWatchlistStore.getState().items[0];
        expect(replacement?.addedAt).toBe(original?.addedAt);
        expect(replacement?.membershipId).toEqual(expect.any(String));
        expect(replacement?.membershipId).not.toBe(original?.membershipId);
        expect((await provider.get([key]))[key]).toMatchObject({
          items: [{ key: itemKey, membershipId: replacement?.membershipId, snapshot: { title: 'new membership' } }]
        });
        store.resetOnLock();
        await store.hydrate({ accountPublicKey, networkScope });
        expect(useMarketsWatchlistStore.getState().items[0]).toMatchObject({
          key: itemKey,
          addedAt: now,
          membershipId: replacement?.membershipId,
          snapshot: { title: 'new membership' }
        });
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('does not finish a pending legacy migration from a removed primary baseline', async () => {
    const accountPublicKey = 'acct-default';
    const networkScope = getEffectiveNetworkName();
    const key = buildWatchlistStorageKey(accountPublicKey, networkScope);
    const legacyKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:${accountPublicKey}:${networkScope}`;
    const provider = getStorageProvider();
    const previous = { key: 'predictions:81', kind: 'predictions', id: '81', addedAt: 100 };
    await provider.set({
      [legacyKey]: { watchlist: [81, 82] },
      [key]: { version: 1, items: [previous], recentSearches: [], migratedPredictions: false }
    });
    mockStorageProvider.set.mockRejectedValueOnce(new Error('migration write failed'));
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey, networkScope });
    expect(useMarketsWatchlistStore.getState().legacyMigrationPending).toBe(true);
    expect(useMarketsWatchlistStore.getState().items.map(item => item.key)).toEqual([
      'predictions:81',
      'predictions:82'
    ]);
    mockStorageProvider.set.mockImplementationOnce(async () => {
      await provider.remove([key]);
      throw new Error('migration retry failed');
    });
    await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'BTC');
    expect((await provider.get([key]))[key]).toMatchObject({ migratedPredictions: false });
  });

  it.each(['deleted', 'replaced'])('restores the %s disk baseline when a watchlist put fails', async change => {
    const accountPublicKey = 'acct-default';
    const networkScope = getEffectiveNetworkName();
    const key = buildWatchlistStorageKey(accountPublicKey, networkScope);
    const provider = getStorageProvider();
    const oldItem = { key: 'perps:OLD', kind: 'perps', id: 'OLD', addedAt: 100 };
    const peerItem = { key: 'perps:PEER', kind: 'perps', id: 'PEER', addedAt: 100 };
    await provider.set({ [key]: { version: 1, items: [oldItem], recentSearches: [], migratedPredictions: true } });
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey, networkScope });
    if (change === 'deleted') await provider.remove([key]);
    else
      await provider.set({
        [key]: { version: 1, items: [peerItem], recentSearches: ['peer'], migratedPredictions: false }
      });

    mockStorageProvider.set.mockRejectedValueOnce(new Error('local search put failed'));
    await useMarketsWatchlistStore.getState().addRecentSearch('unpersisted');
    expect(useMarketsWatchlistStore.getState()).toMatchObject({
      items: change === 'deleted' ? [] : [peerItem],
      recentSearches: change === 'deleted' ? [] : ['peer'],
      legacyMigrationPending: true
    });
  });

  it('leaves migration pending when a previously persisted watchlist disappears without a notification', async () => {
    const accountPublicKey = 'acct-default';
    const networkScope = getEffectiveNetworkName();
    const key = buildWatchlistStorageKey(accountPublicKey, networkScope);
    const legacyKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:${accountPublicKey}:${networkScope}`;
    const provider = getStorageProvider();
    await provider.set({ [legacyKey]: { watchlist: [81] } });
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey, networkScope });
    expect((await provider.get([key]))[key]).toMatchObject({ migratedPredictions: true });
    await provider.remove([key]);
    await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'BTC');
    expect((await provider.get([key]))[key]).toMatchObject({ migratedPredictions: false });
  });

  it('does not replace a committed watchlist change with a stale listener-retry read', async () => {
    const networkScope = getEffectiveNetworkName();
    const accountPublicKey = 'acct-default';
    const key = buildWatchlistStorageKey(accountPublicKey, networkScope);
    const empty = { version: 1, migratedPredictions: true, items: [], recentSearches: [] };
    await getStorageProvider().set({ [key]: empty });
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey, networkScope });
    useMarketsWatchlistStore.setState({ storageListenerPending: true });

    let releaseRead!: (value: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseRead = resolve;
        })
    );
    const hydration = useMarketsWatchlistStore.getState().hydrate({ accountPublicKey, networkScope });
    expect(releaseRead).toBeDefined();
    await getStorageProvider().set({ [key]: { ...empty, migratedPredictions: false } });
    await expect(useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'BTC')).resolves.toBe(true);
    expect(useMarketsWatchlistStore.getState().isWatchlisted('perps', 'BTC')).toBe(true);
    expect(useMarketsWatchlistStore.getState().legacyMigrationPending).toBe(true);
    releaseRead({ [key]: empty });
    await hydration;
    expect(useMarketsWatchlistStore.getState().isWatchlisted('perps', 'BTC')).toBe(true);
    expect(useMarketsWatchlistStore.getState().legacyMigrationPending).toBe(true);
  });

  it('keeps the locked rollback baseline when an older listener-retry read completes afterward', async () => {
    const scope = { accountPublicKey: 'acct-default', networkScope: getEffectiveNetworkName() };
    const key = buildWatchlistStorageKey(scope.accountPublicKey, scope.networkScope);
    const stale = {
      version: 1,
      migratedPredictions: true,
      items: [{ key: 'perps:OLD', kind: 'perps', id: 'OLD', addedAt: 100 }],
      recentSearches: ['old']
    };
    const replacement = {
      ...stale,
      migratedPredictions: false,
      items: [{ key: 'perps:NEW', kind: 'perps', id: 'NEW', addedAt: 200 }],
      recentSearches: ['new']
    };
    const provider = getStorageProvider();
    await provider.set({ [key]: stale });
    const store = useMarketsWatchlistStore.getState();
    await store.hydrate(scope);
    useMarketsWatchlistStore.setState({ storageListenerPending: true });
    let releaseRead!: (value: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseRead = resolve;
        })
    );
    const hydration = store.hydrate(scope);
    expect(releaseRead).toBeDefined();

    await provider.set({ [key]: replacement });
    mockStorageProvider.set.mockRejectedValueOnce(new Error('local search write rejected'));
    await store.addRecentSearch('unpersisted');
    releaseRead({ [key]: stale });
    await hydration;

    expect(useMarketsWatchlistStore.getState()).toMatchObject({
      items: replacement.items,
      recentSearches: replacement.recentSearches,
      legacyMigrationPending: true
    });
  });

  it('retains a legacy star when its tombstone-only primary disappears before the locked migration read', async () => {
    const scope = { accountPublicKey: 'acct-default', networkScope: getEffectiveNetworkName() };
    const key = buildWatchlistStorageKey(scope.accountPublicKey, scope.networkScope);
    const legacyKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:${scope.accountPublicKey}:${scope.networkScope}`;
    const tombstoned = { version: 1, items: [], recentSearches: [], removedLegacyKeys: ['predictions:81'] };
    const provider = getStorageProvider();
    await provider.set({ [key]: tombstoned, [legacyKey]: { watchlist: [81] } });
    mockStorageProvider.get.mockResolvedValueOnce({ [key]: tombstoned }).mockImplementationOnce(async () => {
      await provider.remove([key]);
      return { [legacyKey]: { watchlist: [81] } };
    });

    await useMarketsWatchlistStore.getState().hydrate(scope);

    const persisted = (await provider.get([key]))[key] as
      | { migratedPredictions?: boolean; items: unknown[] }
      | undefined;
    expect(persisted?.migratedPredictions === true && persisted.items.length === 0).toBe(false);
  });

  it('preserves a pending snapshot when retrying the same provisional legacy membership', async () => {
    const scope = { accountPublicKey: 'acct-default', networkScope: getEffectiveNetworkName() };
    const key = buildWatchlistStorageKey(scope.accountPublicKey, scope.networkScope);
    const legacyKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:${scope.accountPublicKey}:${scope.networkScope}`;
    const provider = getStorageProvider();
    await provider.set({ [legacyKey]: { watchlist: [81] } });
    mockStorageProvider.set.mockRejectedValueOnce(new Error('first migration put failed'));
    const store = useMarketsWatchlistStore.getState();
    await store.hydrate(scope);
    const provisional = useMarketsWatchlistStore.getState().items[0];

    await store.updateSnapshots({ 'predictions:81': { title: 'Refreshed legacy market' } });

    expect((await provider.get([key]))[key]).toMatchObject({
      items: [{ membershipId: provisional?.membershipId, snapshot: { title: 'Refreshed legacy market' } }]
    });
  });

  it('keeps a peer replacement snapshot while a refresh waits for watchlist hydration', async () => {
    const scope = { accountPublicKey: 'acct-default', networkScope: getEffectiveNetworkName() };
    const key = buildWatchlistStorageKey(scope.accountPublicKey, scope.networkScope);
    const item = { key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: 200 };
    const initial = {
      version: 1,
      migratedPredictions: false,
      items: [{ ...item, membershipId: 'prior' }],
      recentSearches: []
    };
    const provider = getStorageProvider();
    await provider.set({ [key]: initial });
    mockStorageProvider.get
      .mockResolvedValueOnce({ [key]: initial })
      .mockRejectedValueOnce(new Error('legacy unavailable'));
    await useMarketsWatchlistStore.getState().hydrate(scope);
    expect(useMarketsWatchlistStore.getState().legacyMigrationPending).toBe(true);

    let release!: (data: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        })
    );
    const refresh = useMarketsWatchlistStore.getState().updateSnapshots({ 'perps:BTC': { title: 'Old metadata' } });
    expect(release).toBeDefined();
    const updated = {
      ...initial,
      migratedPredictions: true,
      items: [{ ...item, membershipId: 'replacement', snapshot: { title: 'Peer metadata' } }]
    };
    await provider.set({ [key]: updated });
    release({ [key]: updated });
    await refresh;
    expect(useMarketsWatchlistStore.getState().items[0]?.snapshot?.title).toBe('Peer metadata');
    expect((await provider.get([key]))[key]).toMatchObject(updated);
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

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-alpha' } as never });
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-alpha', networkScope: 'testnet' });
    expect(useMarketsWatchlistStore.getState().storageKey).toBe('markets_watchlist_v1:acct-alpha:testnet');
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['predictions:101']);

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-beta' } as never });
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-beta', networkScope: 'testnet' });
    expect(useMarketsWatchlistStore.getState().storageKey).toBe('markets_watchlist_v1:acct-beta:testnet');
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-alpha' } as never });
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
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-race' } as never });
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

  it('aborts all six mutators after await if resetOnLock runs during suspended storage read', async () => {
    const scopeKey = 'markets_watchlist_v1:acct-race:testnet';
    const mutatorActions: Array<() => Promise<unknown>> = [
      () => useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'NEW_COIN'),
      () => useMarketsWatchlistStore.getState().removeMany('perps', ['DOGE']),
      () => useMarketsWatchlistStore.getState().seedStarterWatchlist([{ kind: 'perps', id: 'SEED_COIN' }]),
      () => useMarketsWatchlistStore.getState().updateSnapshots({ 'perps:DOGE': { title: 'DOGE Updated' } }),
      () => useMarketsWatchlistStore.getState().addRecentSearch('DOGE'),
      () => useMarketsWatchlistStore.getState().clearRecentSearches()
    ];
    for (const runMutator of mutatorActions) {
      localStorage.clear();
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-race' } as never });
      useMarketsWatchlistStore.getState().resetPrefs();
      await getStorageProvider().set({
        [scopeKey]: {
          version: 1,
          items: [{ key: 'perps:DOGE', kind: 'perps', id: 'DOGE', addedAt: 10 }],
          recentSearches: ['OLD'],
          migratedPredictions: true
        }
      });
      await rereadStorageCache();
      await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-race', networkScope: 'testnet' });

      // Clear storage cache and force the write turn's fetchFromStorage to suspend on mockStorageProvider.get.
      await rereadStorageCache();
      mockStorageProvider.set.mockClear();
      let releaseMutatorRead!: (v: Record<string, unknown>) => void;
      mockStorageProvider.get.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseMutatorRead = resolve;
          })
      );
      const pending = runMutator();
      await new Promise(resolve => setTimeout(resolve, 350));
      useMarketsWatchlistStore.getState().resetOnLock();
      releaseMutatorRead({
        [scopeKey]: {
          version: 1,
          items: [{ key: 'perps:DOGE', kind: 'perps', id: 'DOGE', addedAt: 10 }],
          recentSearches: ['OLD'],
          migratedPredictions: true
        }
      });
      await pending;
      expect(useMarketsWatchlistStore.getState().items).toEqual([]);
      expect(useMarketsWatchlistStore.getState().recentSearches).toEqual([]);
      expect(mockStorageProvider.set).not.toHaveBeenCalled();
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

    // Transitioning directly to Locked while fetchFromStorage is suspended aborts cleanly via subscriber and post-read check.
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

    // Isolate the post-read check without subscriber-triggered resetOnLock().
    try {
      await jest.isolateModulesAsync(async () => {
        let walletState = { status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-post-read' } };
        jest.doMock('lib/store', () => ({
          useWalletStore: Object.assign(() => walletState, {
            getState: () => walletState,
            subscribe: () => () => undefined
          })
        }));
        let releaseIsolatedRead!: (v: unknown) => void;
        jest.doMock('lib/miden/front/storage', () => ({
          fetchFromStorage: jest.fn(
            () =>
              new Promise(resolve => {
                releaseIsolatedRead = resolve;
              })
          ),
          inStorageTurn: jest.fn(async (_k: string, fn: () => Promise<void>) => fn()),
          onStorageChanged: jest.fn(() => Object.assign(() => undefined, { attached: Promise.resolve(true) })),
          putToStorage: jest.fn(),
          registerStorageReread: jest.fn(() => () => undefined)
        }));
        const { useMarketsWatchlistStore: isolatedStore } = await import('./watchlist-store');
        const isolatedHydrate = isolatedStore
          .getState()
          .hydrate({ accountPublicKey: 'acct-post-read', networkScope: 'testnet' });
        await new Promise(resolve => setTimeout(resolve, 0));
        walletState = { status: WalletStatus.Locked, currentAccount: { publicKey: 'acct-post-read' } };
        releaseIsolatedRead({
          version: 1,
          items: [{ key: 'perps:SOL', kind: 'perps', id: 'SOL', addedAt: 5 }],
          recentSearches: ['SOL'],
          migratedPredictions: true
        });
        await isolatedHydrate;
        expect(isolatedStore.getState().items).toEqual([]);
        expect(isolatedStore.getState().hydrated).toBe(false);
      });
    } finally {
      jest.dontMock('lib/store');
      jest.dontMock('lib/miden/front/storage');
    }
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

    // 1 primary read + 1 legacy read + 1 atomic in-turn merge read shared across all 20 callers.
    expect(mockStorageProvider.get).toHaveBeenCalledTimes(3);
    expect(mockStorageProvider.set).toHaveBeenCalledTimes(1);
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['predictions:101']);
  });

  it('guards extension onStorageChanged echoes, cross-tab hydrate races, lock state, rereadWatchlistFromStorage, and queued writes', async () => {
    let extListener:
      | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
      | null = null;
    const disk: Record<string, unknown> = {};
    let releaseGet: ((val: Record<string, unknown>) => void) | null = null;
    let holdNextGet = false;
    const holdSetResolvers: Array<() => void> = [];
    let holdAllSets = false;

    const extStorage = {
      local: {
        get: jest.fn((keys: string[]) => {
          if (holdNextGet) {
            holdNextGet = false;
            return new Promise<Record<string, unknown>>(resolve => {
              releaseGet = resolve;
            });
          }
          const out: Record<string, unknown> = {};
          for (const k of keys) {
            if (k in disk) out[k] = disk[k];
          }
          return Promise.resolve(out);
        }),
        set: jest.fn(async (items: Record<string, unknown>) => {
          if (holdAllSets) {
            await new Promise<void>(resolve => {
              holdSetResolvers.push(resolve);
            });
          }
          for (const [k, v] of Object.entries(items)) {
            disk[k] = v;
          }
        }),
        remove: jest.fn(async () => undefined)
      },
      onChanged: {
        addListener: jest.fn(
          (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
            extListener = fn;
          }
        ),
        removeListener: jest.fn()
      }
    };

    (globalThis as Record<string, unknown>).__wlMockExt = true;
    (globalThis as Record<string, unknown>).__wlMockStorage = extStorage.local;
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('webextension-polyfill', () => ({
          __esModule: true,
          default: {
            storage: extStorage,
            runtime: { id: 'ext-watchlist-f34', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
          }
        }));

        const { useWalletStore: walletStore } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const { rereadStorageCache: rereadCache } = await import('lib/miden/front/storage');
        const { buildWatchlistStorageKey: buildKey, useMarketsWatchlistStore: store } =
          await import('./watchlist-store');

        const scopedKey = buildKey('acct-ext-f34', getEffectiveNetworkName());
        walletStore.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-ext-f34' } as never });
        disk[scopedKey] = {
          version: 1,
          items: [{ key: 'spot:miden', kind: 'spot', id: 'miden', addedAt: 1 }],
          recentSearches: ['old-query'],
          migratedPredictions: true
        };

        const waitForSuspendedGet = async (): Promise<(val: Record<string, unknown>) => void> => {
          for (let i = 0; i < 10 && releaseGet === null; i += 1) {
            await new Promise(resolve => setTimeout(resolve, 0));
          }
          expect(releaseGet).not.toBeNull();
          const release = releaseGet!;
          releaseGet = null;
          return release;
        };

        // 1. Cross-tab onStorageChanged arriving while hydrate() is suspended must survive hydrate completion.
        const oldWatchlist = disk[scopedKey];
        releaseGet = null;
        holdNextGet = true;
        const h1 = store.getState().hydrate({ accountPublicKey: 'acct-ext-f34' });
        const releaseH1 = await waitForSuspendedGet();
        expect(extListener).not.toBeNull();
        const remoteEth = {
          version: 1,
          items: [{ key: 'perps:ETH', kind: 'perps', id: 'ETH', addedAt: 10 }],
          recentSearches: ['eth'],
          migratedPredictions: true
        };
        disk[scopedKey] = remoteEth;
        extListener!(
          {
            [scopedKey]: {
              newValue: remoteEth
            }
          },
          'local'
        );
        releaseH1({ [scopedKey]: oldWatchlist });
        await h1;
        expect(store.getState().items.map(i => i.key)).toEqual(['perps:ETH']);
        expect(store.getState().recentSearches).toEqual(['eth']);

        // 2. Overlapping mutations + own-write onChanged echo from write #1 must NOT clobber write #2.
        holdAllSets = true;
        const p1 = store.getState().toggleWatchlist('perps', 'BTC');
        await Promise.resolve();
        const p2 = store.getState().addRecentSearch('btc');
        await Promise.resolve();
        // Echo of write #1 (without 'btc' recentSearch) arrives while write #2 is dirty/pending.
        extListener!(
          {
            [scopedKey]: {
              newValue: {
                version: 1,
                items: [
                  { key: 'perps:BTC', kind: 'perps', id: 'BTC', addedAt: 11 },
                  { key: 'perps:ETH', kind: 'perps', id: 'ETH', addedAt: 10 }
                ],
                recentSearches: ['eth'],
                migratedPredictions: true
              }
            }
          },
          'local'
        );
        expect(store.getState().items.map(i => i.key)).toEqual(['perps:BTC', 'perps:ETH']);
        expect(store.getState().recentSearches).toEqual(['btc', 'eth']);
        holdAllSets = false;
        while (holdSetResolvers.length > 0) {
          holdSetResolvers.shift()!();
          await Promise.resolve();
        }
        await Promise.all([p1, p2]);
        expect(store.getState().recentSearches).toEqual(['btc', 'eth']);
        expect((disk[scopedKey] as { recentSearches: string[] }).recentSearches).toEqual(['btc', 'eth']);

        // 3. rereadStorageCache() during an in-flight hydrate() invalidates stale inFlightHydrate and issues a fresh read.
        store.getState().resetPrefs();
        releaseGet = null;
        holdNextGet = true;
        const staleHydrate = store.getState().hydrate({ accountPublicKey: 'acct-ext-f34' });
        const releaseStaleGet = await waitForSuspendedGet();
        const freshDisk = {
          version: 1,
          items: [{ key: 'spot:fresh', kind: 'spot', id: 'fresh', addedAt: 99 }],
          recentSearches: ['fresh'],
          migratedPredictions: true
        };
        disk[scopedKey] = freshDisk;
        const rereadPromise = rereadCache();
        expect(rereadPromise).not.toBe(staleHydrate);
        releaseStaleGet({ [scopedKey]: { version: 1, items: [], recentSearches: [], migratedPredictions: true } });
        await Promise.all([staleHydrate, rereadPromise]);
        expect(store.getState().items.map(i => i.key)).toEqual(['spot:fresh']);

        // 4. Locked-wallet onStorageChanged must be ignored, and queued persistSnapshot must abort after resetOnLock().
        holdAllSets = true;
        const tLock1 = store.getState().toggleWatchlist('perps', 'DOGE');
        await Promise.resolve();
        const tLock2 = store.getState().addRecentSearch('doge');
        await Promise.resolve();
        const setCountBeforeLock = extStorage.local.set.mock.calls.length;
        walletStore.setState({ status: WS.Locked, currentAccount: null });
        store.getState().resetOnLock();
        extListener!(
          {
            [scopedKey]: {
              newValue: {
                version: 1,
                items: [{ key: 'perps:LEAK', kind: 'perps', id: 'LEAK', addedAt: 1 }],
                recentSearches: ['leak'],
                migratedPredictions: true
              }
            }
          },
          'local'
        );
        expect(store.getState().items).toEqual([]);
        holdAllSets = false;
        while (holdSetResolvers.length > 0) {
          holdSetResolvers.shift()!();
          await Promise.resolve();
        }
        await Promise.all([tLock1, tLock2]);
        expect(extStorage.local.set.mock.calls.length).toBe(setCountBeforeLock);

        // 5a. Same-field overlapping items writes: awaiting write #1 completion while write #2 stays held still prevents echo clobber.
        walletStore.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-ext-f34' } as never });
        await store.getState().hydrate({ accountPublicKey: 'acct-ext-f34' });
        holdAllSets = true;
        const ov1 = store.getState().toggleWatchlist('perps', 'OV1');
        await new Promise(resolve => setTimeout(resolve, 0));
        const ov2 = store.getState().toggleWatchlist('perps', 'OV2');
        await Promise.resolve();
        expect(holdSetResolvers).toHaveLength(1);
        // Settle write #1 to completion (including persistSnapshot finally) while write #2 remains parked at set barrier!
        holdSetResolvers.shift()!();
        await ov1;
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(holdSetResolvers).toHaveLength(1);
        extListener!(
          {
            [scopedKey]: {
              newValue: {
                version: 1,
                items: [{ key: 'perps:OV1', kind: 'perps', id: 'OV1', addedAt: 20 }],
                recentSearches: [],
                migratedPredictions: true
              }
            }
          },
          'local'
        );
        expect(store.getState().items.map(i => i.key)).toContain('perps:OV2');
        holdAllSets = false;
        while (holdSetResolvers.length > 0) {
          holdSetResolvers.shift()!();
          await Promise.resolve();
        }
        await ov2;
        expect((disk[scopedKey] as { items: Array<{ key: string }> }).items.map(i => i.key)).toContain('perps:OV2');

        // 5b. Same-field overlapping recentSearches writes: settling write #1 while write #2 stays parked preserves queued search against echo.
        holdAllSets = true;
        const sr1 = store.getState().addRecentSearch('search-1');
        await new Promise(resolve => setTimeout(resolve, 0));
        const sr2 = store.getState().addRecentSearch('search-2');
        await Promise.resolve();
        expect(holdSetResolvers).toHaveLength(1);
        holdSetResolvers.shift()!();
        await sr1;
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(holdSetResolvers).toHaveLength(1);
        extListener!(
          {
            [scopedKey]: {
              newValue: {
                version: 1,
                items: (disk[scopedKey] as { items: unknown[] }).items,
                recentSearches: ['search-1'],
                migratedPredictions: true
              }
            }
          },
          'local'
        );
        expect(store.getState().recentSearches[0]).toBe('search-2');
        holdAllSets = false;
        while (holdSetResolvers.length > 0) {
          holdSetResolvers.shift()!();
          await Promise.resolve();
        }
        await sr2;
        expect((disk[scopedKey] as { recentSearches: string[] }).recentSearches[0]).toBe('search-2');

        // 6. rereadStorageCache() overlapping a queued/in-flight write clears pending dirty counters cleanly so later cross-tab onChanged updates still apply.
        holdAllSets = true;
        const rereadMut = store.getState().toggleWatchlist('perps', 'WEDGE_TEST');
        await new Promise(resolve => setTimeout(resolve, 0));
        await rereadCache();
        holdAllSets = false;
        while (holdSetResolvers.length > 0) {
          holdSetResolvers.shift()!();
          await Promise.resolve();
        }
        await rereadMut;
        extListener!(
          {
            [scopedKey]: {
              newValue: {
                version: 1,
                items: [{ key: 'spot:after-reread', kind: 'spot', id: 'after-reread', addedAt: 50 }],
                recentSearches: ['after-reread'],
                migratedPredictions: true
              }
            }
          },
          'local'
        );
        expect(store.getState().items.map(i => i.key)).toEqual(['spot:after-reread']);

        // 7a. Direct scope switch hydrate(scopeB) with queued write on scopeA aborts stale write & resets pending counter.
        const scopeA = buildKey('acct-ab', 'testnet');
        const scopeB = buildKey('acct-ab', 'mainnet');
        walletStore.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-ab' } as never });
        disk[scopeA] = {
          version: 1,
          items: [{ key: 'spot:v1', kind: 'spot', id: 'v1', addedAt: 1 }],
          recentSearches: [],
          migratedPredictions: true
        };
        disk[scopeB] = {
          version: 1,
          items: [{ key: 'spot:b0', kind: 'spot', id: 'b0', addedAt: 1 }],
          recentSearches: [],
          migratedPredictions: true
        };
        await store.getState().hydrate({ accountPublicKey: 'acct-ab', networkScope: 'testnet' });
        holdAllSets = true;
        const mutOnA = store.getState().addRecentSearch('stale-on-a');
        await Promise.resolve();
        await store.getState().hydrate({ accountPublicKey: 'acct-ab', networkScope: 'mainnet' });
        expect(store.getState().items.map(i => i.key)).toEqual(['spot:b0']);
        holdAllSets = false;
        while (holdSetResolvers.length > 0) {
          holdSetResolvers.shift()!();
          await Promise.resolve();
        }
        await mutOnA;
        expect((disk[scopeA] as { recentSearches: string[] }).recentSearches).toEqual([]);

        // 7b. A -> B -> A stale read protection + queued counter stays clean when returning to scopeA.
        releaseGet = null;
        holdNextGet = true;
        const slowHydrateA = store.getState().hydrate({ accountPublicKey: 'acct-ab', networkScope: 'testnet' });
        const releaseSlowA = await waitForSuspendedGet();
        await store.getState().hydrate({ accountPublicKey: 'acct-ab', networkScope: 'mainnet' });
        // Switch back to scopeA with updated disk V2 while slowHydrateA (V1) hasn't resolved yet.
        disk[scopeA] = {
          version: 1,
          items: [{ key: 'spot:v2', kind: 'spot', id: 'v2', addedAt: 2 }],
          recentSearches: ['fresh-a'],
          migratedPredictions: true
        };
        await store.getState().hydrate({ accountPublicKey: 'acct-ab', networkScope: 'testnet' });
        expect(store.getState().items.map(i => i.key)).toEqual(['spot:v2']);
        releaseSlowA({
          [scopeA]: {
            version: 1,
            items: [{ key: 'spot:v1', kind: 'spot', id: 'v1', addedAt: 1 }],
            recentSearches: ['stale-a'],
            migratedPredictions: true
          }
        });
        await slowHydrateA;
        expect(store.getState().items.map(i => i.key)).toEqual(['spot:v2']);
        extListener!(
          {
            [scopeA]: {
              newValue: {
                version: 1,
                items: [{ key: 'spot:cross-a', kind: 'spot', id: 'cross-a', addedAt: 3 }],
                recentSearches: ['cross-a'],
                migratedPredictions: true
              }
            }
          },
          'local'
        );
        expect(store.getState().recentSearches).toEqual(['cross-a']);

        // 8. Concurrent cross-tab edit on untouched field survives persistSnapshot readMergeUntouched (both directions).
        walletStore.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-ext-f34' } as never });
        await store.getState().hydrate({ accountPublicKey: 'acct-ext-f34', networkScope: 'testnet' });
        (disk[scopedKey] as { recentSearches: string[] }).recentSearches = ['other-tab-search'];
        await store.getState().toggleWatchlist('perps', 'SOL');
        expect((disk[scopedKey] as { items: Array<{ key: string }> }).items.map(i => i.key)).toContain('perps:SOL');
        expect((disk[scopedKey] as { recentSearches: string[] }).recentSearches).toEqual(['other-tab-search']);

        (disk[scopedKey] as { items: Array<{ key: string; kind: string; id: string; addedAt: number }> }).items = [
          { key: 'spot:other-tab-item', kind: 'spot', id: 'other-tab-item', addedAt: 88 }
        ];
        await store.getState().addRecentSearch('local-tab-search');
        expect((disk[scopedKey] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
          'spot:other-tab-item'
        ]);
        expect((disk[scopedKey] as { recentSearches: string[] }).recentSearches[0]).toBe('local-tab-search');

        // 9. Transient storage read failures never mark watchlist hydrated or overwrite untouched/unmigrated data on disk.
        const failScope = buildKey('acct-read-fail', 'testnet');
        walletStore.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-read-fail' } as never });
        disk[failScope] = {
          version: 1,
          items: [{ key: 'spot:keep-me', kind: 'spot', id: 'keep-me', addedAt: 5 }],
          recentSearches: ['keep-search'],
          migratedPredictions: false
        };
        const legacyFailKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-read-fail:testnet`;
        disk[legacyFailKey] = {
          proMode: false,
          slippageBps: 100,
          builderFeeConsentedBps: 0,
          watchlist: [404]
        };

        // 9a: Primary hydrate read rejection leaves hydrated=false and aborts subsequent toggleWatchlist if read still rejects.
        extStorage.local.get.mockRejectedValueOnce(new Error('primary read failed'));
        await store.getState().hydrate({ accountPublicKey: 'acct-read-fail', networkScope: 'testnet' });
        expect(store.getState().hydrated).toBe(false);
        const setCallsBeforeFailMut = extStorage.local.set.mock.calls.length;
        extStorage.local.get.mockRejectedValueOnce(new Error('mutator read failed'));
        await store.getState().toggleWatchlist('perps', 'ETH');
        expect(extStorage.local.set.mock.calls.length).toBe(setCallsBeforeFailMut);
        expect((disk[failScope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual(['spot:keep-me']);

        // 9b: Primary hydrate succeeds while legacy read rejects -> writes preserve migratedPredictions=false so follow-up hydrate() retries without resetPrefs().
        extStorage.local.get.mockImplementationOnce((keys: string[]) =>
          Promise.resolve({ [keys[0]!]: disk[failScope] })
        );
        extStorage.local.get.mockRejectedValueOnce(new Error('legacy read failed'));
        await store.getState().hydrate({ accountPublicKey: 'acct-read-fail', networkScope: 'testnet' });
        expect(store.getState().hydrated).toBe(true);
        expect(store.getState().items.map(i => i.key)).toEqual(['spot:keep-me']);
        expect((disk[failScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(false);

        extStorage.local.get.mockImplementationOnce((keys: string[]) =>
          Promise.resolve({ [keys[0]!]: disk[failScope] })
        );
        extStorage.local.get.mockRejectedValueOnce(new Error('legacy still down'));
        await store.getState().toggleWatchlist('perps', 'POST_FAIL');
        expect((disk[failScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(false);

        // Retry hydrate() cleanly without calling resetPrefs() once legacy storage recovers.
        await store.getState().hydrate({ accountPublicKey: 'acct-read-fail', networkScope: 'testnet' });
        expect(store.getState().items.map(i => i.key)).toEqual(['perps:POST_FAIL', 'spot:keep-me', 'predictions:404']);
        expect((disk[failScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(true);

        // 9c: readMergeUntouched read rejection in persistSnapshot aborts instead of clobbering untouched disk field.
        const setCallsBeforeMergeFail = extStorage.local.set.mock.calls.length;
        extStorage.local.get.mockRejectedValueOnce(new Error('merge read failed'));
        await store.getState().addRecentSearch('abort-merge');
        expect(extStorage.local.set.mock.calls.length).toBe(setCallsBeforeMergeFail);
        expect((disk[failScope] as { recentSearches: string[] }).recentSearches).toEqual(['keep-search']);
      });
    } finally {
      (globalThis as Record<string, unknown>).__wlMockExt = false;
      (globalThis as Record<string, unknown>).__wlMockStorage = undefined;
    }
  });

  it('awaits onStorageChanged attached promise before calling fetchFromStorage in hydrate and aborts on scope change', async () => {
    let releaseAttached!: (attached: boolean) => void;
    let attachedPromise = new Promise<boolean>(resolve => {
      releaseAttached = resolve;
    });
    const fetchMock = jest.fn(async () => null);
    const onChangedMock = jest.fn(() => Object.assign(() => undefined, { attached: attachedPromise }));

    await jest.isolateModulesAsync(async () => {
      jest.doMock('lib/miden/front/storage', () => ({
        fetchFromStorage: fetchMock,
        inStorageTurn: async (_key: string, fn: () => Promise<void>) => fn(),
        onStorageChanged: (key: string) =>
          key.startsWith(`${MARKETS_WATCHLIST_STORAGE_KEY}:`) ? onChangedMock() : () => undefined,
        putToStorage: jest.fn(async () => undefined),
        registerStorageReread: jest.fn()
      }));

      const { useMarketsWatchlistStore: isolatedStore } = await import('./watchlist-store');
      const { useWalletStore: isoWallet } = await import('lib/store');
      const { WalletStatus: WS } = await import('lib/shared/types');
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-attach' } as never });
      const hydratePromise = isolatedStore
        .getState()
        .hydrate({ accountPublicKey: 'acct-attach', networkScope: 'testnet' });
      await Promise.resolve();
      expect(onChangedMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();

      releaseAttached(true);
      await hydratePromise;
      expect(fetchMock).toHaveBeenNthCalledWith(1, 'markets_watchlist_v1:acct-attach:testnet');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Resetting scope while awaiting attached aborts before calling fetchFromStorage.
      attachedPromise = new Promise<boolean>(resolve => {
        releaseAttached = resolve;
      });
      fetchMock.mockClear();
      isolatedStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-attach-abort' } as never });
      const abortedHydrate = isolatedStore
        .getState()
        .hydrate({ accountPublicKey: 'acct-attach-abort', networkScope: 'testnet' });
      await Promise.resolve();
      expect(fetchMock).not.toHaveBeenCalled();
      isolatedStore.getState().resetOnLock();
      releaseAttached(true);
      await abortedHydrate;
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('retries failed legacy prediction migration automatically on useHydrateMarketsWatchlist remount and toggleWatchlist', async () => {
    const net = getEffectiveNetworkName();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f59-hook' } as never });
    const hookScope = buildWatchlistStorageKey('acct-f59-hook', net);
    const hookLegacyKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f59-hook:${net}`;
    await getStorageProvider().set({
      [hookLegacyKey]: { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [701] }
    });

    mockStorageProvider.get.mockImplementationOnce(async () => ({}));
    mockStorageProvider.get.mockRejectedValueOnce(new Error('legacy down'));

    const hookView1 = renderHook(() => useHydrateMarketsWatchlist());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(useMarketsWatchlistStore.getState().hydrated).toBe(true);
    expect(useMarketsWatchlistStore.getState().legacyMigrationPending).toBe(true);
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
    hookView1.unmount();

    // Remounting useHydrateMarketsWatchlist retries migration once legacy storage recovers.
    const hookView2 = renderHook(() => useHydrateMarketsWatchlist());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(useMarketsWatchlistStore.getState().legacyMigrationPending).toBe(false);
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['predictions:701']);
    const persisted = await getStorageProvider().get([hookScope]);
    expect((persisted[hookScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(true);
    hookView2.unmount();

    // Also verifies toggleWatchlist retries pending legacy migration after a transient failure once legacy recovers.
    useMarketsWatchlistStore.getState().resetPrefs();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f59-mut' } as never });
    const mutScope = buildWatchlistStorageKey('acct-f59-mut', net);
    const mutLegacyKey = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f59-mut:${net}`;
    await getStorageProvider().set({
      [mutLegacyKey]: { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [709] }
    });
    mockStorageProvider.get.mockImplementationOnce(async () => ({}));
    mockStorageProvider.get.mockRejectedValueOnce(new Error('legacy down before mutator'));
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-f59-mut', networkScope: net });
    expect(useMarketsWatchlistStore.getState().legacyMigrationPending).toBe(true);
    expect(await useMarketsWatchlistStore.getState().toggleWatchlist('perps', 'BTC')).toBe(true);
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['perps:BTC', 'predictions:709']);
    const persistedMut = await getStorageProvider().get([mutScope]);
    expect((persistedMut[mutScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(true);
  });

  it('preserves resolved effectiveScope across partial-scope hydrate() before rereadStorageCache (F86)', async () => {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f86' } as never });
    const devnetKey = buildWatchlistStorageKey('acct-f86', 'devnet');
    await getStorageProvider().set({
      [devnetKey]: {
        version: 1,
        items: [{ key: 'spot:initial', kind: 'spot', id: 'initial', addedAt: 10 }],
        recentSearches: [],
        migratedPredictions: true
      }
    });
    await useMarketsWatchlistStore.getState().hydrate({ accountPublicKey: 'acct-f86', networkScope: 'testnet' });
    await useMarketsWatchlistStore.getState().hydrate({ networkScope: 'devnet' });
    expect(useMarketsWatchlistStore.getState().storageKey).toBe(devnetKey);

    await getStorageProvider().set({
      [devnetKey]: {
        version: 1,
        items: [{ key: 'spot:reread', kind: 'spot', id: 'reread', addedAt: 20 }],
        recentSearches: [],
        migratedPredictions: true
      }
    });
    await rereadStorageCache();
    expect(useMarketsWatchlistStore.getState().hydrated).toBe(true);
    expect(useMarketsWatchlistStore.getState().storageKey).toBe(devnetKey);
    expect(useMarketsWatchlistStore.getState().items.map(i => i.key)).toEqual(['spot:reread']);
  });

  it('retries failed listener attach on useHydrateMarketsWatchlist remount for the same scope (F71)', async () => {
    const polyfill = (await import('webextension-polyfill')).default;
    const origOnChanged = polyfill.storage.onChanged;
    const addListenerSpy = jest.fn();
    try {
      (globalThis as Record<string, unknown>).__wlMockExt = true;
      (polyfill.storage as { onChanged?: unknown }).onChanged = undefined;
      useMarketsWatchlistStore.getState().resetPrefs();
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f71-hook' } as never });

      const h1 = renderHook(() => useHydrateMarketsWatchlist());
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(useMarketsWatchlistStore.getState().hydrated).toBe(true);
      expect(useMarketsWatchlistStore.getState().storageListenerPending).toBe(true);
      expect(addListenerSpy).not.toHaveBeenCalled();
      h1.unmount();

      (polyfill.storage as { onChanged?: unknown }).onChanged = {
        addListener: addListenerSpy,
        removeListener: jest.fn(),
        hasListener: jest.fn(() => false),
        hasListeners: jest.fn(() => false)
      };
      const h2 = renderHook(() => useHydrateMarketsWatchlist());
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(addListenerSpy).toHaveBeenCalledTimes(1);
      expect(useMarketsWatchlistStore.getState().storageListenerPending).toBe(false);
      h2.unmount();
    } finally {
      polyfill.storage.onChanged = origOnChanged;
      (globalThis as Record<string, unknown>).__wlMockExt = false;
      useMarketsWatchlistStore.getState().resetPrefs();
    }
  });

  it('guards legacy migration cross-tab resurrection/clobber, echo pending flags, and retries failed listener attach', async () => {
    let extListener:
      | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
      | null = null;
    let releaseTurnLock: (() => void) | null = null;
    let holdNextTurn = false;
    const attachOutcomes: boolean[] = [false, true];
    const disk: Record<string, unknown> = {};
    const attachWatchlist = jest.fn((key: string, cb: (val: unknown) => void) => {
      extListener = (changes, area) => {
        if (area === 'local' && key in changes) cb(changes[key]!.newValue);
      };
      const outcome = attachOutcomes.shift() ?? true;
      return Object.assign(() => undefined, { attached: Promise.resolve(outcome) });
    });

    await jest.isolateModulesAsync(async () => {
      jest.doMock('lib/miden/front/storage', () => ({
        fetchFromStorage: jest.fn(async (key: string) => (key in disk ? disk[key] : null)),
        inStorageTurn: jest.fn(async (_key: string, fn: () => Promise<void>) => {
          if (holdNextTurn) {
            holdNextTurn = false;
            await new Promise<void>(resolve => {
              releaseTurnLock = resolve;
            });
          }
          await fn();
        }),
        onStorageChanged: (key: string, cb: (val: unknown) => void) =>
          key.startsWith(`${MARKETS_WATCHLIST_STORAGE_KEY}:`) ? attachWatchlist(key, cb) : () => undefined,
        putToStorage: jest.fn(async (key: string, val: unknown) => {
          disk[key] = val;
        }),
        registerStorageReread: jest.fn()
      }));

      const { useMarketsWatchlistStore: isoStore } = await import('./watchlist-store');
      const { useWalletStore: isoWallet } = await import('lib/store');
      const { WalletStatus: WS } = await import('lib/shared/types');
      const frontStorage = await import('lib/miden/front/storage');
      const fetchMock = frontStorage.fetchFromStorage as jest.Mock;
      const putMock = frontStorage.putToStorage as jest.Mock;
      const onChangedMock = attachWatchlist;
      const net = getEffectiveNetworkName();

      // 1. Failed attach allows next hydrate to re-subscribe even while hydrated remains true.
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-retry-attach' } as never });
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-retry-attach', networkScope: net });
      expect(onChangedMock).toHaveBeenCalledTimes(1);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-retry-attach', networkScope: net });
      expect(onChangedMock).toHaveBeenCalledTimes(2);

      // 2. onStorageChanged with migratedPredictions: false (or omitted / undefined) leaves legacyMigrationPending retryable.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f59-echo-pending' } as never });
      const pendingScope = `markets_watchlist_v1:acct-f59-echo-pending:${net}`;
      const pendingLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f59-echo-pending:${net}`;
      disk[pendingScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      disk[pendingLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [702] };
      fetchMock.mockRejectedValueOnce(new Error('initial fail'));
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f59-echo-pending', networkScope: net });
      expect(extListener).not.toBeNull();
      extListener!(
        { [pendingScope]: { newValue: { version: 1, items: [], recentSearches: [], migratedPredictions: false } } },
        'local'
      );
      expect(isoStore.getState().hydrated).toBe(true);
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f59-echo-pending', networkScope: net });
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:702']);
      expect(isoStore.getState().legacyMigrationPending).toBe(false);

      // Same retryability when storage removal (newValue === undefined) resets sync.
      extListener!({ [pendingScope]: { newValue: undefined } }, 'local');
      expect(isoStore.getState().legacyMigrationPending).toBe(true);

      // 3. Concurrent cross-tab confirmation while hydrate is suspended on legacy read must NOT resurrect unstarred legacy items.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f59-no-resurrect' } as never });
      const resScope = `markets_watchlist_v1:acct-f59-no-resurrect:${net}`;
      const resLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f59-no-resurrect:${net}`;
      disk[resLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [404] };
      let releaseLegacy!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(async () => null);
      fetchMock.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseLegacy = resolve;
          })
      );
      const resHydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-f59-no-resurrect', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      disk[resScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
      extListener!(
        { [resScope]: { newValue: { version: 1, items: [], recentSearches: [], migratedPredictions: true } } },
        'local'
      );
      releaseLegacy(disk[resLegacy]);
      await resHydrate;
      expect(isoStore.getState().items).toEqual([]);

      // 4. Delayed echo (migratedPredictions: false) + cross-tab disk write while hydrate's persistSnapshot waits on inStorageTurn.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f59-turn-merge' } as never });
      const mergeScope = `markets_watchlist_v1:acct-f59-turn-merge:${net}`;
      const mergeLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f59-turn-merge:${net}`;
      disk[mergeScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      disk[mergeLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [505] };
      holdNextTurn = true;
      const mergeHydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-f59-turn-merge', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseTurnLock).not.toBeNull();
      extListener!(
        { [mergeScope]: { newValue: { version: 1, items: [], recentSearches: [], migratedPredictions: false } } },
        'local'
      );
      disk[mergeScope] = {
        version: 1,
        items: [{ key: 'spot:cross', kind: 'spot', id: 'cross', addedAt: 99 }],
        recentSearches: ['cross-search'],
        migratedPredictions: false
      };
      releaseTurnLock!();
      await mergeHydrate;
      const persistedMerged = disk[mergeScope] as {
        items: Array<{ key: string }>;
        recentSearches: string[];
        migratedPredictions?: boolean;
      };
      expect(persistedMerged.migratedPredictions).toBe(true);
      expect(persistedMerged.items.map(i => i.key)).toEqual(['spot:cross', 'predictions:505']);
      expect(persistedMerged.recentSearches).toEqual(['cross-search']);

      // 5a. putToStorage failure during hydrate() migration keeps legacyMigrationPending=true and allows addRecentSearch to recover cleanly.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f65-put-fail' } as never });
      const putFailScope = `markets_watchlist_v1:acct-f65-put-fail:${net}`;
      const putFailLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f65-put-fail:${net}`;
      disk[putFailScope] = {
        version: 1,
        items: [{ key: 'spot:keep-f65', kind: 'spot', id: 'keep-f65', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: false
      };
      disk[putFailLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [701] };
      putMock.mockRejectedValueOnce(new Error('quota exceeded during migration'));
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f65-put-fail', networkScope: net });
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      expect((disk[putFailScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(false);
      await isoStore.getState().addRecentSearch('eth');
      expect(isoStore.getState().legacyMigrationPending).toBe(false);
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:keep-f65', 'predictions:701']);
      expect(disk[putFailScope] as { migratedPredictions?: boolean; recentSearches: string[] }).toMatchObject({
        migratedPredictions: true,
        recentSearches: ['eth']
      });

      // 5b. Internal persistSnapshot merge-read failure keeps legacyMigrationPending=true without marking migratedPredictions.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f65-merge-fail' } as never });
      const mergeFailScope = `markets_watchlist_v1:acct-f65-merge-fail:${net}`;
      const mergeFailLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f65-merge-fail:${net}`;
      disk[mergeFailScope] = {
        version: 1,
        items: [{ key: 'spot:keep2', kind: 'spot', id: 'keep2', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: false
      };
      disk[mergeFailLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [702] };
      fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
      fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
      fetchMock.mockRejectedValueOnce(new Error('persistSnapshot merge read failed'));
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f65-merge-fail', networkScope: net });
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f65-merge-fail', networkScope: net });
      expect(isoStore.getState().legacyMigrationPending).toBe(false);
      expect((disk[mergeFailScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(true);
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:keep2', 'predictions:702']);

      // 5c. Double putToStorage failure during migration still lets toggleWatchlist unstar cleanly without resurrecting on follow-up hydrate.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f65-unstar' } as never });
      const unstarScope = `markets_watchlist_v1:acct-f65-unstar:${net}`;
      const unstarLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f65-unstar:${net}`;
      disk[unstarScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      disk[unstarLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [703] };
      putMock.mockRejectedValueOnce(new Error('quota 1'));
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f65-unstar', networkScope: net });
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:703']);
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      putMock.mockRejectedValueOnce(new Error('quota 2 on retry hydrate'));
      await isoStore.getState().toggleWatchlist('predictions', '703');
      expect(isoStore.getState().items).toEqual([]);
      expect(isoStore.getState().legacyMigrationPending).toBe(false);
      expect(disk[unstarScope] as { items: unknown[]; migratedPredictions?: boolean }).toMatchObject({
        items: [],
        migratedPredictions: true
      });
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f65-unstar', networkScope: net });
      expect(isoStore.getState().items).toEqual([]);

      // 5d. Genuine overlapping toggleWatchlist during in-turn migration persist never resurrects the unstarred item.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f74-overlap' } as never });
      const ovlScope = `markets_watchlist_v1:acct-f74-overlap:${net}`;
      const ovlLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f74-overlap:${net}`;
      disk[ovlScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      disk[ovlLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [704] };
      attachOutcomes.push(false, false, true);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f74-overlap', networkScope: net });
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:704']);
      // Reset to unmigrated disk state while holding the storage turn lock so the unstar overlaps live migration.
      disk[ovlScope] = {
        version: 1,
        items: [],
        recentSearches: [],
        migratedPredictions: false
      };
      holdNextTurn = true;
      fetchMock.mockClear();
      const ovlWrite = isoStore.getState().toggleWatchlist('predictions', '704');
      await new Promise(resolve => setTimeout(resolve, 0));
      const ovlReHydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-f74-overlap', networkScope: net });
      releaseTurnLock!();
      await Promise.all([ovlWrite, ovlReHydrate]);
      expect(fetchMock.mock.calls.map(([key]) => key)).toEqual([ovlScope, ovlScope, ovlLegacy, ovlScope]);
      expect(isoStore.getState().items).toEqual([]);
      expect((disk[ovlScope] as { items: unknown[] }).items).toEqual([]);

      // 6. WalletStatus.Idle with null account fails closed for hydrate, mutators, and storage events.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Idle, currentAccount: null });
      fetchMock.mockClear();
      putMock.mockClear();
      await isoStore.getState().hydrate();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(isoStore.getState().hydrated).toBe(false);
      expect(await isoStore.getState().toggleWatchlist('perps', 'BTC')).toBe(false);
      await isoStore.getState().addRecentSearch('btc');
      expect(isoStore.getState().items).toEqual([]);
      expect(isoStore.getState().recentSearches).toEqual([]);
      expect(putMock).not.toHaveBeenCalled();

      // 8. Aborted hydrate #1 attachedOk=false must NOT clobber hydrate #2's listener handle (F72).
      isoStore.getState().resetPrefs();
      let releaseSub1!: (ok: boolean) => void;
      const unsub2Spy = jest.fn();
      onChangedMock
        .mockImplementationOnce((_key: string, cb: (val: unknown) => void) => {
          extListener = (changes, area) => {
            if (area === 'local' && _key in changes) cb(changes[_key]!.newValue);
          };
          return Object.assign(() => undefined, {
            attached: new Promise<boolean>(resolve => {
              releaseSub1 = resolve;
            })
          });
        })
        .mockImplementationOnce((_key: string, cb: (val: unknown) => void) => {
          extListener = (changes, area) => {
            if (area === 'local' && _key in changes) cb(changes[_key]!.newValue);
          };
          return Object.assign(unsub2Spy, { attached: Promise.resolve(true) });
        });
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f72' } as never });
      const abortedH = isoStore.getState().hydrate({ accountPublicKey: 'acct-f72', networkScope: net });
      await Promise.resolve();
      isoStore.getState().resetOnLock();
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f72', networkScope: net });
      releaseSub1(false);
      await abortedH;
      isoStore.getState().resetOnLock();
      expect(unsub2Spy).toHaveBeenCalledTimes(1);

      // 9. Re-entrant hydrate while toggleWatchlist write is in-flight must preserve optimistic BTC and skip resurrecting unstarred legacy item (F73).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f73-write' } as never });
      const f73Scope = `markets_watchlist_v1:acct-f73-write:${net}`;
      disk[f73Scope] = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
      attachOutcomes.push(false, false, true);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f73-write', networkScope: net });
      holdNextTurn = true;
      fetchMock.mockClear();
      const f73Toggle = isoStore.getState().toggleWatchlist('perps', 'BTC');
      await new Promise(resolve => setTimeout(resolve, 0));
      const f73ReHydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-f73-write', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['perps:BTC']);
      releaseTurnLock!();
      await Promise.all([f73Toggle, f73ReHydrate]);
      expect(fetchMock).toHaveBeenCalled();
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['perps:BTC']);
      expect((disk[f73Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual(['perps:BTC']);

      // 10. Mismatched account scope passed to hydrate() while wallet active account is another Ready account is rejected (F75).
      isoStore.getState().resetPrefs();
      const f75ScopeA = `markets_watchlist_v1:acct-f75-a:${net}`;
      disk[f75ScopeA] = {
        version: 1,
        items: [{ key: 'spot:secret', kind: 'spot', id: 'secret', addedAt: 1 }],
        recentSearches: ['secret'],
        migratedPredictions: true
      };
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f75-b' } as never });
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f75-a', networkScope: net });
      expect(isoStore.getState().items).toEqual([]);
      expect(isoStore.getState().storageKey).toBe(MARKETS_WATCHLIST_STORAGE_KEY);

      // 11. Stale sync.legacyReadCompleted must reset on unmigrated/malformed onStorageChanged reverts and failed legacy retry reads (F79).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f79' } as never });
      const f79Scope = `markets_watchlist_v1:acct-f79:${net}`;
      const f79Legacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f79:${net}`;
      disk[f79Scope] = {
        version: 1,
        items: [{ key: 'spot:init', kind: 'spot', id: 'init', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: true
      };
      disk[f79Legacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [901] };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f79', networkScope: net });
      const remoteUnmigrated = {
        version: 1,
        items: [{ key: 'spot:remote', kind: 'spot', id: 'remote', addedAt: 2 }],
        recentSearches: [],
        migratedPredictions: false
      };
      disk[f79Scope] = remoteUnmigrated;
      extListener!({ [f79Scope]: { newValue: remoteUnmigrated } }, 'local');
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
      fetchMock.mockRejectedValueOnce(new Error('legacy retry failed'));
      await isoStore.getState().toggleWatchlist('spot', 'added');
      expect((disk[f79Scope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(false);
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f79', networkScope: net });
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:added', 'spot:remote', 'predictions:901']);

      // Malformed payload in onStorageChanged also resets legacyReadCompleted cleanly.
      disk[f79Scope] = 'corrupt-payload';
      extListener!({ [f79Scope]: { newValue: 'corrupt-payload' } }, 'local');
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
      fetchMock.mockRejectedValueOnce(new Error('legacy retry failed 2'));
      await isoStore.getState().toggleWatchlist('spot', 'afterCorrupt');
      expect((disk[f79Scope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(false);
      expect(isoStore.getState().legacyMigrationPending).toBe(true);

      // 12. persistSnapshot post-await reconciliation must not clobber concurrent onStorageChanged + toggleWatchlist (F80).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f80' } as never });
      const f80Scope = `markets_watchlist_v1:acct-f80:${net}`;
      const f80Legacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f80:${net}`;
      disk[f80Scope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      disk[f80Legacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [902] };
      let holdNextPut = true;
      let releasePut!: () => void;
      putMock.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            if (holdNextPut) {
              holdNextPut = false;
              releasePut = resolve;
            } else {
              resolve();
            }
          })
      );
      const f80Hydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-f80', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      disk[f80Scope] = {
        version: 1,
        items: [{ key: 'spot:remoteB', kind: 'spot', id: 'remoteB', addedAt: 5 }],
        recentSearches: ['remote'],
        migratedPredictions: true
      };
      extListener!(
        {
          [f80Scope]: {
            newValue: {
              version: 1,
              items: [{ key: 'spot:remoteB', kind: 'spot', id: 'remoteB', addedAt: 5 }],
              recentSearches: ['remote'],
              migratedPredictions: true
            }
          }
        },
        'local'
      );
      const f80Toggle = isoStore.getState().toggleWatchlist('spot', 'localC');
      releasePut!();
      await Promise.all([f80Hydrate, f80Toggle]);
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:localC', 'spot:remoteB']);
      expect(isoStore.getState().recentSearches).toEqual(['remote']);
      expect((disk[f80Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
        'spot:localC',
        'spot:remoteB'
      ]);

      // 12b. Delayed stale onStorageChanged arriving during suspended putToStorage does NOT clobber committed peer items (4p2#1).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f80-only' } as never });
      const f80OnlyScope = `markets_watchlist_v1:acct-f80-only:${net}`;
      const f80OnlyLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f80-only:${net}`;
      disk[f80OnlyScope] = {
        version: 1,
        items: [{ key: 'spot:peerBeforeTurn', kind: 'spot', id: 'peerBeforeTurn', addedAt: 6 }],
        recentSearches: ['peer-before-turn'],
        migratedPredictions: false
      };
      disk[f80OnlyLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [903] };
      let releaseOnlyPut!: () => void;
      putMock.mockImplementationOnce(
        async (key: string, val: unknown) =>
          new Promise<void>(resolve => {
            releaseOnlyPut = () => {
              disk[key] = val;
              resolve();
            };
          })
      );
      const f80OnlyH = isoStore.getState().hydrate({ accountPublicKey: 'acct-f80-only', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      extListener!(
        {
          [f80OnlyScope]: {
            newValue: {
              version: 1,
              items: [{ key: 'spot:staleOlderEvent', kind: 'spot', id: 'staleOlderEvent', addedAt: 1 }],
              recentSearches: ['stale-older'],
              migratedPredictions: true
            }
          }
        },
        'local'
      );
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:staleOlderEvent']);
      releaseOnlyPut!();
      await f80OnlyH;
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:peerBeforeTurn', 'predictions:903']);
      expect(isoStore.getState().recentSearches).toEqual(['peer-before-turn']);
      expect((disk[f80OnlyScope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
        'spot:peerBeforeTurn',
        'predictions:903'
      ]);

      // 12c. The completed disk read remains authoritative over an unversioned onStorageChanged value (F87 / F80).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f80-diskm' } as never });
      const f80DmScope = `markets_watchlist_v1:acct-f80-diskm:${net}`;
      const f80DmLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f80-diskm:${net}`;
      disk[f80DmScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      disk[f80DmLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [904] };
      let releaseDmFetch!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
      fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<unknown>(resolve => {
            releaseDmFetch = resolve;
          })
      );
      const f80DmH = isoStore.getState().hydrate({ accountPublicKey: 'acct-f80-diskm', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseDmFetch).toBeDefined();
      extListener!(
        {
          [f80DmScope]: {
            newValue: {
              version: 1,
              items: [{ key: 'spot:freshMidRead', kind: 'spot', id: 'freshMidRead', addedAt: 8 }],
              recentSearches: ['freshQuery'],
              migratedPredictions: true
            }
          }
        },
        'local'
      );
      releaseDmFetch!({
        version: 1,
        items: [{ key: 'spot:staleDisk', kind: 'spot', id: 'staleDisk', addedAt: 1 }],
        recentSearches: ['staleQuery'],
        migratedPredictions: true
      });
      await f80DmH;
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:staleDisk']);
      expect(isoStore.getState().recentSearches).toEqual(['staleQuery']);

      // 13. Non-hydrate paths (onStorageChanged & persistSnapshot) fail closed when storageKey mismatches active Ready wallet account (F78 / F87).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f78-a' } as never });
      const f78KeyA = `markets_watchlist_v1:acct-f78-a:${net}`;
      disk[f78KeyA] = {
        version: 1,
        items: [{ key: 'spot:a1', kind: 'spot', id: 'a1', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: true
      };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f78-a', networkScope: net });
      putMock.mockClear();
      const f78WalletSpy = jest.spyOn(isoWallet, 'getState').mockReturnValue({
        ...isoWallet.getState(),
        status: WS.Ready,
        currentAccount: { publicKey: 'acct-f78-b' } as never
      });
      try {
        extListener!(
          {
            [f78KeyA]: {
              newValue: {
                version: 1,
                items: [{ key: 'spot:leaked', kind: 'spot', id: 'leaked', addedAt: 2 }],
                recentSearches: [],
                migratedPredictions: true
              }
            }
          },
          'local'
        );
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:a1']);
        expect(putMock).not.toHaveBeenCalled();
        f78WalletSpy.mockReturnValue({
          ...isoWallet.getState(),
          status: WS.Locked,
          currentAccount: { publicKey: 'acct-f78-a' } as never
        });
        await isoStore.getState().addRecentSearch('blocked-search');
        expect(putMock).not.toHaveBeenCalled();
      } finally {
        f78WalletSpy.mockRestore();
      }

      // Async persistSnapshot barrier: park on fetchFromStorage while acct-f78-a active, switch wallet before putToStorage
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f78-async' } as never });
      const f78AsyncKey = `markets_watchlist_v1:acct-f78-async:${net}`;
      disk[f78AsyncKey] = {
        version: 1,
        items: [{ key: 'spot:keepA', kind: 'spot', id: 'keepA', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: true
      };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f78-async', networkScope: net });
      putMock.mockClear();
      let releaseF78Fetch!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<unknown>(resolve => {
            releaseF78Fetch = resolve;
          })
      );
      const pendingToggle = isoStore.getState().toggleWatchlist('spot', 'newAsync');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseF78Fetch).toBeDefined();
      const asyncSwitchSpy = jest.spyOn(isoWallet, 'getState').mockReturnValue({
        ...isoWallet.getState(),
        status: WS.Ready,
        currentAccount: { publicKey: 'acct-f78-other' } as never
      });
      try {
        releaseF78Fetch!(disk[f78AsyncKey]);
        await pendingToggle;
        expect(putMock).not.toHaveBeenCalled();
      } finally {
        asyncSwitchSpy.mockRestore();
      }

      // 14. In-flight toggleWatchlist write must NOT mark migratedPredictions=true after intervening onStorageChanged unmigrated revert (F85).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f85' } as never });
      const f85Scope = `markets_watchlist_v1:acct-f85:${net}`;
      const f85Legacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f85:${net}`;
      disk[f85Scope] = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
      disk[f85Legacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [905] };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f85', networkScope: net });
      expect(isoStore.getState().legacyMigrationPending).toBe(false);
      let releaseF85Fetch!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<unknown>(resolve => {
            releaseF85Fetch = resolve;
          })
      );
      const f85Toggle = isoStore.getState().toggleWatchlist('spot', 'userStar');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseF85Fetch).toBeDefined();
      const revertPayload = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      disk[f85Scope] = revertPayload;
      extListener!({ [f85Scope]: { newValue: revertPayload } }, 'local');
      releaseF85Fetch!(revertPayload);
      await f85Toggle;
      expect((disk[f85Scope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(false);
      expect(isoStore.getState().legacyMigrationPending).toBe(true);

      // 15. Cross-tab reverts while putToStorage/fetchFromStorage are suspended + stale disk unmigrated check (F89).
      // 15a. Malformed payload arriving while migration putToStorage is in flight preserves legacyMigrationPending=true.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f89-mig' } as never });
      const f89MigScope = `markets_watchlist_v1:acct-f89-mig:${net}`;
      const f89MigLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f89-mig:${net}`;
      disk[f89MigScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      disk[f89MigLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [906] };
      let releaseMigPut!: () => void;
      putMock.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            releaseMigPut = resolve;
          })
      );
      const migH = isoStore.getState().hydrate({ accountPublicKey: 'acct-f89-mig', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseMigPut).toBeDefined();
      extListener!({ [f89MigScope]: { newValue: 'corrupt-mid-put' } }, 'local');
      releaseMigPut!();
      await migH;
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f89-mig', networkScope: net });
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:906']);

      // 15a-bis. Valid unmigrated payload arriving while field-write putToStorage is in flight preserves legacyMigrationPending=true.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f89-put' } as never });
      const f89PutScope = `markets_watchlist_v1:acct-f89-put:${net}`;
      const f89PutLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f89-put:${net}`;
      disk[f89PutScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
      disk[f89PutLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [907] };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f89-put', networkScope: net });
      let releaseFieldPut!: () => void;
      putMock.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            releaseFieldPut = resolve;
          })
      );
      const fieldPutToggle = isoStore.getState().toggleWatchlist('spot', 'inFlightStar');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseFieldPut).toBeDefined();
      extListener!(
        {
          [f89PutScope]: {
            newValue: { version: 1, items: [], recentSearches: [], migratedPredictions: false }
          }
        },
        'local'
      );
      releaseFieldPut!();
      await fieldPutToggle;
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      disk[f89PutScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f89-put', networkScope: net });
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:907']);

      // 15b. Direct unmigrated disk state (without onStorageChanged) prevents addRecentSearch from stamping migratedPredictions=true,
      // and touchItems unstar on direct unmigrated disk tombstones removed keys so follow-up hydrate does not resurrect them (F89 / F96).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f89-disk' } as never });
      const f89DiskScope = `markets_watchlist_v1:acct-f89-disk:${net}`;
      disk[f89DiskScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f89-disk', networkScope: net });
      disk[f89DiskScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      await isoStore.getState().addRecentSearch('q1');
      expect((disk[f89DiskScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(false);
      expect(isoStore.getState().legacyMigrationPending).toBe(true);

      // Direct unmigrated disk on hydrated scope + touchItems unstar tombstones removed key across follow-up hydrate:
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f89-tombstone' } as never });
      const f89TombScope = `markets_watchlist_v1:acct-f89-tombstone:${net}`;
      const f89TombLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f89-tombstone:${net}`;
      disk[f89TombScope] = {
        version: 1,
        items: [{ key: 'predictions:908', kind: 'predictions', id: '908', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: true
      };
      disk[f89TombLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [908] };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f89-tombstone', networkScope: net });
      disk[f89TombScope] = {
        version: 1,
        items: [{ key: 'predictions:908', kind: 'predictions', id: '908', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: false
      };
      await isoStore.getState().toggleWatchlist('predictions', '908');
      expect((disk[f89TombScope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(false);
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f89-tombstone', networkScope: net });
      expect(isoStore.getState().items).toEqual([]);

      // 15c. A delayed onStorageChanged value cannot replace the locked read used by toggleWatchlist.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f89-fetch' } as never });
      const f89FetchScope = `markets_watchlist_v1:acct-f89-fetch:${net}`;
      disk[f89FetchScope] = { version: 1, items: [], recentSearches: ['staleSearch'], migratedPredictions: true };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f89-fetch', networkScope: net });
      let releaseF89Fetch!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<unknown>(resolve => {
            releaseF89Fetch = resolve;
          })
      );
      const toggle89 = isoStore.getState().toggleWatchlist('spot', 'localStar');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseF89Fetch).toBeDefined();
      extListener!(
        {
          [f89FetchScope]: {
            newValue: {
              version: 1,
              items: [],
              recentSearches: ['crossTabSearch'],
              migratedPredictions: false
            }
          }
        },
        'local'
      );
      releaseF89Fetch!({
        version: 1,
        items: [],
        recentSearches: ['staleSearch'],
        migratedPredictions: true
      });
      await toggle89;
      expect(disk[f89FetchScope]).toMatchObject({
        recentSearches: ['staleSearch'],
        migratedPredictions: true
      });
      expect(isoStore.getState().legacyMigrationPending).toBe(false);

      // 16. updateSnapshots debounces bursts and merges only metadata without clobbering cross-tab membership edits (F92).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f92' } as never });
      const f92Scope = `markets_watchlist_v1:acct-f92:${net}`;
      disk[f92Scope] = {
        version: 1,
        items: [{ key: 'spot:btc', kind: 'spot', id: 'btc', addedAt: 1, snapshot: { title: 'BTC', priceText: '$1' } }],
        recentSearches: [],
        migratedPredictions: true
      };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f92', networkScope: net });
      putMock.mockClear();
      const s1 = isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$10' } });
      expect(isoStore.getState().items[0]?.snapshot?.priceText).toBe('$10');
      const s2 = isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$20' } });
      const s3 = isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$30' } });
      expect(isoStore.getState().items[0]?.snapshot?.priceText).toBe('$30');
      await Promise.all([s1, s2, s3]);
      expect(putMock).toHaveBeenCalledTimes(1);
      expect(
        (disk[f92Scope] as { items: Array<{ snapshot?: { priceText?: string } }> }).items[0]?.snapshot?.priceText
      ).toBe('$30');

      // The locked read for updateSnapshots remains its persistence base when an unversioned event arrives during the read (F96).
      let releaseF92Fetch!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<unknown>(resolve => {
            releaseF92Fetch = resolve;
          })
      );
      const s4 = isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$40' } });
      await new Promise(resolve => setTimeout(resolve, 180));
      expect(releaseF92Fetch).toBeDefined();
      const stalePreEventDisk = disk[f92Scope];
      const crossTabItems = [
        { key: 'spot:cross', kind: 'spot', id: 'cross', addedAt: 2 },
        { key: 'spot:btc', kind: 'spot', id: 'btc', addedAt: 1, snapshot: { title: 'BTC', priceText: '$30' } }
      ];
      disk[f92Scope] = { version: 1, items: crossTabItems, recentSearches: [], migratedPredictions: true };
      extListener!(
        {
          [f92Scope]: {
            newValue: { version: 1, items: crossTabItems, recentSearches: [], migratedPredictions: true }
          }
        },
        'local'
      );
      releaseF92Fetch!(stalePreEventDisk);
      await s4;
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:btc']);
      expect(isoStore.getState().items.find(i => i.key === 'spot:btc')?.snapshot?.priceText).toBe('$40');
      expect((disk[f92Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual(['spot:btc']);

      // 16b. Direct disk membership merge without onStorageChanged, concurrent local updateSnapshots($40 -> $50),
      // skipPut live/migration reconciliation, addRecentSearch echo preservation during 150ms debounce, and corrupt cancel (F95/F96).
      // Direct disk add without extListener preserves added item alongside updated snapshot:
      disk[f92Scope] = {
        version: 1,
        items: [
          { key: 'spot:directDisk', kind: 'spot', id: 'directDisk', addedAt: 3 },
          { key: 'spot:btc', kind: 'spot', id: 'btc', addedAt: 1, snapshot: { title: 'BTC', priceText: '$40' } }
        ],
        recentSearches: [],
        migratedPredictions: true
      };
      await isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$45' } });
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:directDisk', 'spot:btc']);
      expect((disk[f92Scope] as { items: Array<{ key: string; snapshot?: { priceText?: string } }> }).items).toEqual([
        { key: 'spot:directDisk', kind: 'spot', id: 'directDisk', addedAt: 3 },
        {
          key: 'spot:btc',
          kind: 'spot',
          id: 'btc',
          addedAt: 1,
          snapshot: { title: 'BTC', priceText: '$45' }
        }
      ]);

      // Concurrent updateSnapshots($50) arriving while $48 fetchFromStorage is suspended is NOT reverted to $48:
      let releaseMidSnapFetch!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<unknown>(resolve => {
            releaseMidSnapFetch = resolve;
          })
      );
      const s48 = isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$48' } });
      await new Promise(resolve => setTimeout(resolve, 180));
      expect(releaseMidSnapFetch).toBeDefined();
      const s50 = isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$50' } });
      expect(isoStore.getState().items.find(i => i.key === 'spot:btc')?.snapshot?.priceText).toBe('$50');
      releaseMidSnapFetch!(disk[f92Scope]);
      await Promise.all([s48, s50]);
      expect(isoStore.getState().items.find(i => i.key === 'spot:btc')?.snapshot?.priceText).toBe('$50');
      expect(
        (disk[f92Scope] as { items: Array<{ key: string; snapshot?: { priceText?: string } }> }).items.find(
          i => i.key === 'spot:btc'
        )?.snapshot?.priceText
      ).toBe('$50');

      // Stale disk echo arriving during 150ms debounce preserves pending $55 snapshot:
      const s55 = isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$55' } });
      extListener!(
        {
          [f92Scope]: {
            newValue: {
              version: 1,
              items: (disk[f92Scope] as { items: unknown[] }).items,
              recentSearches: ['sideSearch'],
              migratedPredictions: true
            }
          }
        },
        'local'
      );
      expect(isoStore.getState().items.find(i => i.key === 'spot:btc')?.snapshot?.priceText).toBe('$55');
      await s55;
      expect(
        (disk[f92Scope] as { items: Array<{ key: string; snapshot?: { priceText?: string } }> }).items.find(
          i => i.key === 'spot:btc'
        )?.snapshot?.priceText
      ).toBe('$55');

      // skipPut equality fast-path still reconciles live items removal and unmigrated disk state (F95):
      putMock.mockClear();
      disk[f92Scope] = { version: 1, items: [], recentSearches: ['sideSearch'], migratedPredictions: false };
      await isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$60' } });
      expect(putMock).not.toHaveBeenCalled();
      expect(isoStore.getState().items).toEqual([]);
      expect(isoStore.getState().legacyMigrationPending).toBe(true);

      // Corrupt onStorageChanged cancels armed debounce timer before any putToStorage can resurrect pre-corruption items:
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f95-corrupt' } as never });
      const f95Scope = `markets_watchlist_v1:acct-f95-corrupt:${net}`;
      disk[f95Scope] = {
        version: 1,
        items: [{ key: 'spot:btc', kind: 'spot', id: 'btc', addedAt: 1, snapshot: { title: 'BTC', priceText: '$10' } }],
        recentSearches: [],
        migratedPredictions: true
      };
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f95-corrupt', networkScope: net });
      putMock.mockClear();
      const sCorrupt = isoStore.getState().updateSnapshots({ 'spot:btc': { title: 'BTC', priceText: '$99' } });
      extListener!({ [f95Scope]: { newValue: 'corrupt-during-debounce' } }, 'local');
      await sCorrupt;
      await new Promise(resolve => setTimeout(resolve, 180));
      expect(putMock).not.toHaveBeenCalled();

      // 17. Explicit networkScope: null resets cached networkScope to getEffectiveNetworkName() cleanly (F93).
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f93' } as never });
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f93', networkScope: 'mainnet' });
      expect(isoStore.getState().storageKey).toBe('markets_watchlist_v1:acct-f93:mainnet');
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f93', networkScope: null });
      expect(isoStore.getState().storageKey).toBe(`markets_watchlist_v1:acct-f93:${net}`);
      const registeredReread = (frontStorage.registerStorageReread as jest.Mock).mock.calls.at(-1)?.[0] as
        | (() => Promise<void>)
        | undefined;
      expect(registeredReread).toBeDefined();
      await registeredReread!();
      expect(isoStore.getState().storageKey).toBe(`markets_watchlist_v1:acct-f93:${net}`);

      // 18. hydrate() fences against onStorageChanged reverts across both primary and legacy storage reads (F97).
      // 18a. Stale migratedPredictions: true primary read must not override mid-flight unmigrated revert.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f97-prim' } as never });
      const f97PrimScope = `markets_watchlist_v1:acct-f97-prim:${net}`;
      const f97PrimLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f97-prim:${net}`;
      disk[f97PrimLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [911] };
      let releaseF97Primary!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<unknown>(resolve => {
            releaseF97Primary = resolve;
          })
      );
      const h97Prim = isoStore.getState().hydrate({ accountPublicKey: 'acct-f97-prim', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseF97Primary).toBeDefined();
      disk[f97PrimScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
      extListener!(
        {
          [f97PrimScope]: {
            newValue: { version: 1, items: [], recentSearches: [], migratedPredictions: false }
          }
        },
        'local'
      );
      releaseF97Primary!({
        version: 1,
        items: [{ key: 'spot:stale', kind: 'spot', id: 'stale', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: true
      });
      await h97Prim;
      expect(isoStore.getState().legacyMigrationPending).toBe(true);
      await isoStore.getState().hydrate({ accountPublicKey: 'acct-f97-prim', networkScope: net });
      expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:911']);

      // 18b. Empty legacy read fallback must not falsely mark legacyMigrationPending=false after mid-flight revert.
      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f97-leg' } as never });
      const f97LegScope = `markets_watchlist_v1:acct-f97-leg:${net}`;
      const f97LegLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f97-leg:${net}`;
      disk[f97LegScope] = undefined;
      disk[f97LegLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [] };
      let releaseF97Legacy!: (val: unknown) => void;
      fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<unknown>(resolve => {
            releaseF97Legacy = resolve;
          })
      );
      const h97Leg = isoStore.getState().hydrate({ accountPublicKey: 'acct-f97-leg', networkScope: net });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(releaseF97Legacy).toBeDefined();
      extListener!({ [f97LegScope]: { newValue: 'corrupt-mid-legacy' } }, 'local');
      releaseF97Legacy!(disk[f97LegLegacy]);
      await h97Leg;
      expect(isoStore.getState().legacyMigrationPending).toBe(true);

      isoStore.getState().resetPrefs();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-late-snapshot-echo' } as never });
      const lateScope = { accountPublicKey: 'acct-late-snapshot-echo', networkScope: net };
      const lateKey = `markets_watchlist_v1:acct-late-snapshot-echo:${net}`;
      const lateItem = { key: 'spot:BTC', kind: 'spot', id: 'BTC', addedAt: 1 };
      const emptyWatchlist = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
      disk[lateKey] = { ...emptyWatchlist, items: [lateItem] };
      await isoStore.getState().hydrate(lateScope);

      const refresh = isoStore.getState().updateSnapshots({ 'spot:BTC': { title: 'Bitcoin' } });
      extListener!({ [lateKey]: { newValue: emptyWatchlist } }, 'local');
      expect(isoStore.getState().items).toEqual([]);
      await refresh;

      expect(disk[lateKey]).toMatchObject({ items: [{ ...lateItem, snapshot: { title: 'Bitcoin' } }] });
    });
  });

  it('F1-F5 state-machine invariants: concurrent same-field composition, failure rollback, aborted hydrate catches, fresh-account migration flag, and outcome 0', async () => {
    const disk: Record<string, unknown> = {};
    const listeners = new Map<string, Set<(val: unknown) => void>>();
    const turnQueues = new Map<string, Promise<unknown>>();
    let rereadListener: (() => void | Promise<void>) | null = null;
    let holdNextTurnResolve: (() => void) | null = null;
    let holdNextTurn = false;

    const emitStorage = (key: string, val: unknown) => {
      for (const cb of listeners.get(key) ?? []) cb(val);
    };

    const enqueueTurn = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      const prev = turnQueues.get(key) ?? Promise.resolve();
      const next = prev
        .catch(() => undefined)
        .then(async () => {
          if (holdNextTurn) {
            holdNextTurn = false;
            await new Promise<void>(resolve => {
              holdNextTurnResolve = resolve;
            });
          }
          return fn();
        });
      turnQueues.set(key, next);
      return next;
    };

    await jest.isolateModulesAsync(async () => {
      const fetchMock = jest.fn(async (key: string) => (key in disk ? disk[key] : null));
      const putMock = jest.fn(async (key: string, val: unknown) => {
        disk[key] = val;
      });
      jest.doMock('lib/miden/front/storage', () => ({
        fetchFromStorage: fetchMock,
        inStorageTurn: jest.fn((key: string, fn: () => Promise<unknown>) => enqueueTurn(key, fn)),
        onStorageChanged: jest.fn((key: string, cb: (val: unknown) => void) => {
          const set = listeners.get(key) ?? new Set();
          set.add(cb);
          listeners.set(key, set);
          return Object.assign(() => set.delete(cb), { attached: Promise.resolve(true) });
        }),
        putToStorage: putMock,
        registerStorageReread: jest.fn((cb: () => void | Promise<void>) => {
          rereadListener = cb;
          return () => {
            rereadListener = null;
          };
        })
      }));

      const { useMarketsWatchlistStore: isoStore } = await import('./watchlist-store');
      const { useWalletStore: isoWallet } = await import('lib/store');
      const { WalletStatus: WS } = await import('lib/shared/types');
      const net = getEffectiveNetworkName();
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        // F5: outcome ID 0 is preserved during legacy prediction watchlist migration.
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f5-zero' } as never });
        const f5Scope = `markets_watchlist_v1:acct-f5-zero:${net}`;
        const f5Legacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f5-zero:${net}`;
        disk[f5Legacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [0, 7] };
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f5-zero', networkScope: net });
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:0', 'predictions:7']);
        expect((disk[f5Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
          'predictions:0',
          'predictions:7'
        ]);

        // F4: fresh empty account first write records migratedPredictions: true and triggers no redundant re-hydrate write.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f4-fresh' } as never });
        const f4Scope = `markets_watchlist_v1:acct-f4-fresh:${net}`;
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f4-fresh', networkScope: net });
        expect(disk[f4Scope]).toBeUndefined();
        await isoStore.getState().toggleWatchlist('perps', 'BTC');
        expect((disk[f4Scope] as { migratedPredictions?: boolean }).migratedPredictions).toBe(true);
        const putsAfterFirstWrite = putMock.mock.calls.length;
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f4-fresh', networkScope: net });
        expect(putMock.mock.calls.length).toBe(putsAfterFirstWrite);

        // F1: concurrent same-field mutations & stale-local remove/seed/clear intents merge onto disk cleanly.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f1-merge' } as never });
        const f1Scope = `markets_watchlist_v1:acct-f1-merge:${net}`;
        disk[f1Scope] = {
          version: 1,
          items: [{ key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 }],
          recentSearches: [],
          migratedPredictions: true
        };
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f1-merge', networkScope: net });
        // Simulate another surface adding perps:EXT to disk before onStorageChanged delivers it here,
        // while two overlapping mutators run concurrently in this surface.
        disk[f1Scope] = {
          version: 1,
          items: [
            { key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 },
            { key: 'perps:EXT', kind: 'perps', id: 'EXT', addedAt: 2 }
          ],
          recentSearches: ['ext-query'],
          migratedPredictions: true
        };
        holdNextTurn = true;
        const tA = isoStore.getState().toggleWatchlist('perps', 'AAA');
        await new Promise(resolve => setTimeout(resolve, 0));
        const tB = isoStore.getState().toggleWatchlist('perps', 'BBB');
        holdNextTurnResolve!();
        await Promise.all([tA, tB]);
        expect((disk[f1Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
          'perps:BBB',
          'perps:AAA',
          'spot:faucet-eth',
          'perps:EXT'
        ]);
        holdNextTurn = true;
        const sA = isoStore.getState().addRecentSearch('ALPHA');
        await new Promise(resolve => setTimeout(resolve, 0));
        const sB = isoStore.getState().addRecentSearch('BETA');
        holdNextTurnResolve!();
        await Promise.all([sA, sB]);
        expect((disk[f1Scope] as { recentSearches: string[] }).recentSearches).toEqual(['BETA', 'ALPHA', 'ext-query']);
        // Stale-local removeMany, seedStarterWatchlist, and clearRecentSearches still update disk when local state lags disk.
        disk[f1Scope] = {
          version: 1,
          items: [
            { key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 },
            { key: 'perps:DEL', kind: 'perps', id: 'DEL', addedAt: 2 }
          ],
          recentSearches: ['stale-disk-search'],
          migratedPredictions: true
        };
        isoStore.setState({
          items: [{ key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 }],
          recentSearches: []
        });
        await isoStore.getState().removeMany('perps', ['DEL']);
        expect((disk[f1Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual(['spot:faucet-eth']);
        isoStore.setState({
          items: [{ key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 }],
          recentSearches: []
        });
        await isoStore.getState().seedStarterWatchlist([{ kind: 'spot', id: 'faucet-eth' }]);
        expect((disk[f1Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual(['spot:faucet-eth']);
        await isoStore.getState().seedStarterWatchlist([{ kind: 'perps', id: 'SOL' }]);
        expect((disk[f1Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
          'spot:faucet-eth',
          'perps:SOL'
        ]);
        await isoStore.getState().clearRecentSearches();
        expect((disk[f1Scope] as { recentSearches: string[] }).recentSearches).toEqual([]);

        // F2: failed persistence rolls back optimistic state, logs console.warn, returns actual membership, and lets snapshot retry.
        warnSpy.mockClear();
        putMock.mockRejectedValueOnce(new Error('disk full'));
        const addFailed = await isoStore.getState().toggleWatchlist('perps', 'FAIL_ADD');
        expect(addFailed).toBe(false);
        expect(isoStore.getState().items.map(i => i.key)).not.toContain('perps:FAIL_ADD');
        expect(warnSpy).toHaveBeenCalled();

        warnSpy.mockClear();
        putMock.mockRejectedValueOnce(new Error('search fail'));
        await isoStore.getState().addRecentSearch('FAIL_Q');
        expect(isoStore.getState().recentSearches).toEqual([]);
        expect(warnSpy).toHaveBeenCalled();

        warnSpy.mockClear();
        fetchMock.mockRejectedValueOnce(new Error('read before persist fail'));
        const readFailToggle = await isoStore.getState().toggleWatchlist('perps', 'FAIL_READ_ADD');
        expect(readFailToggle).toBe(false);
        expect(isoStore.getState().items.map(i => i.key)).not.toContain('perps:FAIL_READ_ADD');
        expect(warnSpy).toHaveBeenCalled();

        warnSpy.mockClear();
        await isoStore.getState().toggleWatchlist('perps', 'SNAP_RETRY');
        putMock.mockRejectedValueOnce(new Error('snap fail'));
        await isoStore.getState().updateSnapshots({ 'perps:SNAP_RETRY': { title: 'V1' } });
        expect(isoStore.getState().items.find(i => i.key === 'perps:SNAP_RETRY')?.snapshot).toBeUndefined();
        expect(warnSpy).toHaveBeenCalled();
        await isoStore.getState().updateSnapshots({ 'perps:SNAP_RETRY': { title: 'V1' } });
        expect(isoStore.getState().items.find(i => i.key === 'perps:SNAP_RETRY')?.snapshot).toEqual({ title: 'V1' });

        // F2 + 3p2: failed hydrate migration write preserves migration retry while honoring unstarring before retry.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-mig-retry' } as never });
        const migScope = `markets_watchlist_v1:acct-mig-retry:${net}`;
        const migLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-mig-retry:${net}`;
        disk[migLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [10, 20] };
        putMock.mockRejectedValueOnce(new Error('initial migrate write fail'));
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-mig-retry', networkScope: net });
        expect(isoStore.getState().legacyMigrationPending).toBe(true);
        await isoStore.getState().toggleWatchlist('predictions', '10');
        await isoStore.getState().addRecentSearch('retry-trigger');
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-mig-retry', networkScope: net });
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:20']);
        expect((disk[migScope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual(['predictions:20']);

        // F3 + 3p: aborted read rejections never mutate new epoch/scope state; deletion clears instead of replaying ops.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f3-a' } as never });
        let rejectA!: (err: Error) => void;
        fetchMock.mockImplementationOnce(
          () =>
            new Promise((_, rej) => {
              rejectA = rej;
            })
        );
        const hA = isoStore.getState().hydrate({ accountPublicKey: 'acct-f3-a', networkScope: net });
        await new Promise(resolve => setTimeout(resolve, 0));
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f3-b' } as never });
        const f3B = `markets_watchlist_v1:acct-f3-b:${net}`;
        disk[f3B] = {
          version: 1,
          items: [{ key: 'spot:faucet-miden', kind: 'spot', id: 'faucet-miden', addedAt: 5 }],
          recentSearches: [],
          migratedPredictions: true
        };
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f3-b', networkScope: net });
        warnSpy.mockClear();
        rejectA(new Error('stale A primary failed'));
        await hA;
        expect(warnSpy).not.toHaveBeenCalled();
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:faucet-miden']);
        expect(isoStore.getState().legacyMigrationPending).toBe(false);

        // Non-aborted hydrate primary failure logs console.warn and preserves clean retry.
        warnSpy.mockClear();
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-primary-err' } as never });
        fetchMock.mockRejectedValueOnce(new Error('hydrate primary boom'));
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-primary-err', networkScope: net });
        expect(warnSpy).toHaveBeenCalledWith('Failed to read markets watchlist during hydrate', expect.any(Error));
        // Switching back A -> B -> A re-hydrates A cleanly without poisoned targetSync flags.
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f3-a' } as never });
        const f3A = `markets_watchlist_v1:acct-f3-a:${net}`;
        disk[f3A] = {
          version: 1,
          items: [{ key: 'perps:A_ITEM', kind: 'perps', id: 'A_ITEM', addedAt: 9 }],
          recentSearches: [],
          migratedPredictions: true
        };
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f3-a', networkScope: net });
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['perps:A_ITEM']);

        // Storage deletion (null) aborts in-flight writes and clears pending ops cleanly.
        let resolveSlowPut!: () => void;
        putMock.mockImplementationOnce(
          () =>
            new Promise<void>(resolve => {
              resolveSlowPut = resolve;
            })
        );
        const wipedWrite = isoStore.getState().toggleWatchlist('perps', 'WIPED_OP');
        await new Promise(resolve => setTimeout(resolve, 0));
        delete disk[f3A];
        emitStorage(f3A, null);
        expect(isoStore.getState().items).toEqual([]);
        resolveSlowPut();
        await wipedWrite;
        expect(isoStore.getState().items).toEqual([]);
        expect(rereadListener).not.toBeNull();

        // Non-migrated onStorageChanged after a failed migration clears stale pendingMigrationCandidates,
        // and hydrate waits for activeWrites before reading primary storage.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-mig-revert' } as never });
        const revScope = `markets_watchlist_v1:acct-mig-revert:${net}`;
        const revLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-mig-revert:${net}`;
        disk[revLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [99] };
        putMock.mockRejectedValueOnce(new Error('fail first mig'));
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-mig-revert', networkScope: net });
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:99']);
        const nonMigRemote = {
          version: 1,
          items: [{ key: 'spot:OTHER', kind: 'spot', id: 'OTHER', addedAt: 1 }],
          recentSearches: [],
          migratedPredictions: false
        };
        disk[revScope] = nonMigRemote;
        emitStorage(revScope, nonMigRemote);
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:OTHER']);

        // Mid-commitScopeWrite revert inside fetchFromStorage aborts migration write; hydrate waits on activeWrites.
        let resolveMigRead!: (val: unknown) => void;
        const origFetchImpl = fetchMock.getMockImplementation()!;
        let pausedMigRead = false;
        const migReadPaused = new Promise<void>(resolveReady => {
          fetchMock.mockImplementation(async (key: string) => {
            if (key === revScope && pausedMigRead) {
              pausedMigRead = false;
              resolveReady();
              return new Promise(resolve => {
                resolveMigRead = resolve;
              });
            }
            const res = await origFetchImpl(key);
            if (key === revLegacy) pausedMigRead = true;
            return res;
          });
        });
        const migReadHydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-mig-revert', networkScope: net });
        await migReadPaused;
        emitStorage(revScope, 'corrupt');
        resolveMigRead(nonMigRemote);
        await migReadHydrate;
        fetchMock.mockImplementation(origFetchImpl);
        expect((disk[revScope] as { migratedPredictions: boolean }).migratedPredictions).toBe(false);

        // hydrate() waits for already-active write (activeWrites > 0) before starting fetchFromStorage.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-wait-active' } as never });
        const waitScope = `markets_watchlist_v1:acct-wait-active:${net}`;
        const waitLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-wait-active:${net}`;
        disk[waitScope] = {
          version: 1,
          items: [{ key: 'spot:BASE', kind: 'spot', id: 'BASE', addedAt: 1 }],
          recentSearches: [],
          migratedPredictions: false
        };
        warnSpy.mockClear();
        fetchMock.mockImplementationOnce(async () => origFetchImpl(waitScope));
        fetchMock.mockRejectedValueOnce(new Error('legacy wait-active fail'));
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-wait-active', networkScope: net });
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to read legacy prediction watchlist during hydrate',
          expect.any(Error)
        );
        expect(isoStore.getState().legacyMigrationPending).toBe(true);
        disk[waitLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [] };
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-wait-active', networkScope: net });
        expect(isoStore.getState().legacyMigrationPending).toBe(false);
        let releaseWritePut!: () => void;
        putMock.mockImplementationOnce(
          async (key: string, val: unknown) =>
            new Promise<void>(resolve => {
              releaseWritePut = () => {
                disk[key] = val;
                resolve();
              };
            })
        );
        const activeToggle = isoStore.getState().toggleWatchlist('perps', 'WAIT_ME');
        await new Promise(resolve => setTimeout(resolve, 0));
        isoStore.setState({ storageListenerPending: true });
        const fetchesBeforeHydrate = fetchMock.mock.calls.filter(call => call[0] === waitScope).length;
        const waitedHydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-wait-active', networkScope: net });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(fetchMock.mock.calls.filter(call => call[0] === waitScope).length).toBe(fetchesBeforeHydrate);
        releaseWritePut();
        await Promise.all([activeToggle, waitedHydrate]);
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['perps:WAIT_ME', 'spot:BASE']);

        // Write queued behind an active write skips fetchFromStorage if resetOnLock() runs before its turn.
        let releaseFirstPut!: () => void;
        putMock.mockImplementationOnce(
          async (key: string, val: unknown) =>
            new Promise<void>(resolve => {
              releaseFirstPut = () => {
                disk[key] = val;
                resolve();
              };
            })
        );
        const firstQueued = isoStore.getState().toggleWatchlist('perps', 'HOLD_QUEUE');
        await new Promise(resolve => setTimeout(resolve, 0));
        const fetchesBeforeAbortedWrite = fetchMock.mock.calls.filter(call => call[0] === waitScope).length;
        const staleQueued = isoStore.getState().toggleWatchlist('perps', 'SKIP_READ');
        isoStore.getState().resetOnLock();
        releaseFirstPut();
        await Promise.all([firstQueued, staleQueued]);
        expect(fetchMock.mock.calls.filter(call => call[0] === waitScope).length).toBe(fetchesBeforeAbortedWrite);

        // F13 + 4p#1: delayed pre-read and mid-read onStorageChanged events never override locked reads,
        // and a delayed migrated event does not skip migrating an unmigrated disk record.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f13' } as never });
        const f13Scope = `markets_watchlist_v1:acct-f13:${net}`;
        const f13OldSnap = {
          version: 1,
          items: [{ key: 'spot:OLD', kind: 'spot', id: 'OLD', addedAt: 1 }],
          recentSearches: [],
          migratedPredictions: true
        };
        disk[f13Scope] = f13OldSnap;
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f13', networkScope: net });
        emitStorage(f13Scope, f13OldSnap);
        disk[f13Scope] = {
          version: 1,
          items: [
            { key: 'perps:PEER_STAR', kind: 'perps', id: 'PEER_STAR', addedAt: 2 },
            { key: 'spot:OLD', kind: 'spot', id: 'OLD', addedAt: 1 }
          ],
          recentSearches: ['peer-q'],
          migratedPredictions: true
        };
        await isoStore.getState().addRecentSearch('local-q');
        expect((disk[f13Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
          'perps:PEER_STAR',
          'spot:OLD'
        ]);
        expect((disk[f13Scope] as { recentSearches: string[] }).recentSearches).toEqual(['local-q', 'peer-q']);

        // Mid-read delayed older onStorageChanged while fetchFromStorage suspends preserves newer disk write.
        let releaseMidRead!: (val: unknown) => void;
        const f13NewerDisk = {
          version: 1,
          items: [{ key: 'perps:NEWER_DISK', kind: 'perps', id: 'NEWER_DISK', addedAt: 10 }],
          recentSearches: ['newer-q'],
          migratedPredictions: true
        };
        disk[f13Scope] = f13NewerDisk;
        fetchMock.mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseMidRead = resolve;
            })
        );
        const midReadSearch = isoStore.getState().addRecentSearch('q2');
        await new Promise(resolve => setTimeout(resolve, 0));
        emitStorage(f13Scope, f13OldSnap);
        releaseMidRead(f13NewerDisk);
        await midReadSearch;
        expect((disk[f13Scope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
          'perps:NEWER_DISK'
        ]);

        // Delayed migratedPredictions:true event during hydrate does not skip persisting unmigrated disk record.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f13-mig' } as never });
        const f13MigScope = `markets_watchlist_v1:acct-f13-mig:${net}`;
        const f13MigLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f13-mig:${net}`;
        disk[f13MigScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
        disk[f13MigLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [88] };
        let releasePrimary88!: (val: unknown) => void;
        fetchMock.mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releasePrimary88 = resolve;
            })
        );
        const f13MigHydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-f13-mig', networkScope: net });
        await new Promise(resolve => setTimeout(resolve, 0));
        emitStorage(f13MigScope, { version: 1, items: [], recentSearches: [], migratedPredictions: true });
        releasePrimary88(disk[f13MigScope]);
        await f13MigHydrate;
        expect(
          (disk[f13MigScope] as { migratedPredictions?: boolean; items: Array<{ key: string }> }).migratedPredictions
        ).toBe(true);
        expect((disk[f13MigScope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
          'predictions:88'
        ]);

        // Delayed migratedPredictions:true event during legacy read also verifies disk before skipping migration.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f13-leg' } as never });
        const f13LegScope = `markets_watchlist_v1:acct-f13-leg:${net}`;
        const f13LegLegacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f13-leg:${net}`;
        disk[f13LegScope] = { version: 1, items: [], recentSearches: [], migratedPredictions: false };
        disk[f13LegLegacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [89] };
        let releaseLegacy89!: (val: unknown) => void;
        fetchMock.mockImplementationOnce(async () => disk[f13LegScope]);
        fetchMock.mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseLegacy89 = resolve;
            })
        );
        const f13LegHydrate = isoStore.getState().hydrate({ accountPublicKey: 'acct-f13-leg', networkScope: net });
        await new Promise(resolve => setTimeout(resolve, 0));
        emitStorage(f13LegScope, { version: 1, items: [], recentSearches: [], migratedPredictions: true });
        releaseLegacy89(disk[f13LegLegacy]);
        await f13LegHydrate;
        expect(
          (disk[f13LegScope] as { migratedPredictions?: boolean; items: Array<{ key: string }> }).migratedPredictions
        ).toBe(true);
        expect((disk[f13LegScope] as { items: Array<{ key: string }> }).items.map(i => i.key)).toEqual([
          'predictions:89'
        ]);

        // F14 + 4p#2 + 4p2#3: snapshot patches bind to membership addedAt and prune absent/replaced rows.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f14' } as never });
        const f14Scope = `markets_watchlist_v1:acct-f14:${net}`;
        disk[f14Scope] = {
          version: 1,
          items: [{ key: 'perps:P14', kind: 'perps', id: 'P14', addedAt: 100 }],
          recentSearches: [],
          migratedPredictions: true
        };
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f14', networkScope: net });
        const staleSnapPromise = isoStore.getState().updateSnapshots({ 'perps:P14': { title: 'STALE_P14' } });
        disk[f14Scope] = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
        emitStorage(f14Scope, disk[f14Scope]);
        await staleSnapPromise;
        await isoStore.getState().toggleWatchlist('perps', 'P14', { title: 'FRESH_P14' });
        expect(isoStore.getState().items.find(i => i.key === 'perps:P14')?.snapshot?.title).toBe('FRESH_P14');

        const replacementRow = { key: 'perps:REP', kind: 'perps', id: 'REP', addedAt: 200 };
        const replacementState = { version: 1, recentSearches: [], migratedPredictions: true };
        disk[f14Scope] = { ...replacementState, items: [{ ...replacementRow, membershipId: 'previous' }] };
        emitStorage(f14Scope, disk[f14Scope]);
        const repSnap = isoStore.getState().updateSnapshots({ 'perps:REP': { title: 'STALE_REP' } });
        expect(isoStore.getState().items[0]?.snapshot?.title).toBe('STALE_REP');
        disk[f14Scope] = {
          ...replacementState,
          items: [{ ...replacementRow, membershipId: 'replacement', snapshot: { title: 'PEER_NEW' } }]
        };
        await isoStore.getState().addRecentSearch('before-debounce');
        const optimisticReplacementTitle = isoStore.getState().items[0]?.snapshot?.title;
        await repSnap;
        const savedReplacementTitle = (disk[f14Scope] as { items: Array<{ snapshot?: { title: string } }> }).items[0]
          ?.snapshot?.title;

        // F15 + 4p#3 + 4p2#2: removal racing onStorageChanged removes immediately, and unmigrated tombstones persist across reset.
        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f15' } as never });
        const f15Scope = `markets_watchlist_v1:acct-f15:${net}`;
        const f15Legacy = `${PREDICTIONS_PREFS_STORAGE_KEY}:acct-f15:${net}`;
        const preRemoveDisk = {
          version: 1,
          items: [
            { key: 'predictions:77', kind: 'predictions', id: '77', addedAt: 1 },
            { key: 'predictions:78', kind: 'predictions', id: '78', addedAt: 2 },
            { key: 'spot:PEER_KEEP', kind: 'spot', id: 'PEER_KEEP', addedAt: 3 }
          ],
          recentSearches: [],
          migratedPredictions: false
        };
        disk[f15Scope] = preRemoveDisk;
        fetchMock.mockImplementationOnce(async () => preRemoveDisk);
        fetchMock.mockRejectedValueOnce(new Error('legacy unavailable'));
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f15', networkScope: net });
        let releaseF15Put!: () => void;
        putMock.mockImplementationOnce(
          async (key: string, val: unknown) =>
            new Promise<void>(resolve => {
              releaseF15Put = () => {
                disk[key] = val;
                resolve();
              };
            })
        );
        fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
        fetchMock.mockRejectedValueOnce(new Error('legacy unavailable during remove'));
        const rem77 = isoStore.getState().removeMany('predictions', ['77']);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:78', 'spot:PEER_KEEP']);
        emitStorage(f15Scope, { ...preRemoveDisk, items: preRemoveDisk.items.slice(0, 2) });
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:78']);
        releaseF15Put();
        await rem77;
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['predictions:78', 'spot:PEER_KEEP']);
        fetchMock.mockImplementationOnce(async (key: string) => disk[key]);
        fetchMock.mockRejectedValueOnce(new Error('legacy unavailable during toggle'));
        await isoStore.getState().toggleWatchlist('predictions', '78');
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:PEER_KEEP']);

        // Reset session completely and re-hydrate once legacy storage comes back: neither 77 nor 78 resurrects,
        // and confirming migration clears persisted removedLegacyKeys atomically (4p2#2).
        expect((disk[f15Scope] as { removedLegacyKeys?: string[] }).removedLegacyKeys).toEqual([
          'predictions:77',
          'predictions:78'
        ]);
        isoStore.getState().resetOnLock();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f15' } as never });
        disk[f15Legacy] = { proMode: false, slippageBps: 100, builderFeeConsentedBps: 0, watchlist: [77, 78, 79] };
        await isoStore.getState().hydrate({ accountPublicKey: 'acct-f15', networkScope: net });
        expect(isoStore.getState().items.map(i => i.key)).toEqual(['spot:PEER_KEEP', 'predictions:79']);
        expect((disk[f15Scope] as { removedLegacyKeys?: string[] }).removedLegacyKeys).toBeUndefined();

        isoStore.getState().resetPrefs();
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-queued-unstar' } as never });
        const queuedScope = { accountPublicKey: 'acct-queued-unstar', networkScope: net };
        const queuedKey = `markets_watchlist_v1:acct-queued-unstar:${net}`;
        disk[`${PREDICTIONS_PREFS_STORAGE_KEY}:acct-queued-unstar:${net}`] = { watchlist: [81] };
        putMock.mockRejectedValueOnce(new Error('initial migration write failed'));
        await isoStore.getState().hydrate(queuedScope);
        expect(isoStore.getState().items.map(item => item.key)).toEqual(['predictions:81']);

        let rejectMigration!: (error: Error) => void;
        putMock
          .mockImplementationOnce(
            () =>
              new Promise<void>((_, reject) => {
                rejectMigration = reject;
              })
          )
          .mockImplementationOnce(async (key, value) => {
            disk[key] = value;
          })
          .mockRejectedValueOnce(new Error('queued unstar write failed'));
        const star = isoStore.getState().toggleWatchlist('spot', 'FIRST');
        const unstar = isoStore.getState().toggleWatchlist('predictions', '81');
        await new Promise(resolve => setTimeout(resolve, 0));
        rejectMigration(new Error('retry migration write failed'));
        await Promise.all([star, unstar]);

        expect(isoStore.getState().items.map(item => item.key)).toEqual(['spot:FIRST', 'predictions:81']);
        expect(disk[queuedKey]).toMatchObject({ migratedPredictions: true });
        isoStore.getState().resetOnLock();
        await isoStore.getState().hydrate(queuedScope);
        expect(isoStore.getState().items.map(item => item.key)).toEqual(['spot:FIRST', 'predictions:81']);

        isoStore.getState().resetPrefs();
        const accountPublicKey = 'acct-peer-migration';
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: accountPublicKey } as never });
        const peerKey = `markets_watchlist_v1:${accountPublicKey}:${net}`;
        disk[`${PREDICTIONS_PREFS_STORAGE_KEY}:${accountPublicKey}:${net}`] = { watchlist: [82] };
        putMock.mockRejectedValueOnce(new Error('local migration failed'));
        await isoStore.getState().hydrate({ accountPublicKey, networkScope: net });
        expect(isoStore.getState().items.map(item => item.key)).toEqual(['predictions:82']);
        putMock.mockImplementationOnce(async () => {
          disk[peerKey] = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
          throw new Error('local retry failed before the peer migrated and unstarred');
        });
        await isoStore.getState().addRecentSearch('after-peer-unstar');

        const peerFailedScope = { accountPublicKey: 'acct-peer-migration-failed-write', networkScope: net };
        isoStore.getState().resetPrefs();
        isoWallet.setState({
          status: WS.Ready,
          currentAccount: { publicKey: peerFailedScope.accountPublicKey } as never
        });
        const peerFailedKey = `markets_watchlist_v1:${peerFailedScope.accountPublicKey}:${net}`;
        disk[`${PREDICTIONS_PREFS_STORAGE_KEY}:${peerFailedScope.accountPublicKey}:${net}`] = { watchlist: [83] };
        putMock.mockRejectedValueOnce(new Error('local migration failed'));
        await isoStore.getState().hydrate(peerFailedScope);
        expect(isoStore.getState().items.map(item => item.key)).toEqual(['predictions:83']);
        putMock
          .mockImplementationOnce(async () => {
            disk[peerFailedKey] = { version: 1, items: [], recentSearches: [], migratedPredictions: true };
            throw new Error('local retry failed before peer unstar');
          })
          .mockRejectedValueOnce(new Error('search write failed'));
        await isoStore.getState().addRecentSearch('failed-after-peer-unstar');
        expect(isoStore.getState()).toMatchObject({ items: [], recentSearches: [], legacyMigrationPending: false });

        const rollbackScope = { accountPublicKey: 'acct-late-rollback-notification', networkScope: net };
        isoStore.getState().resetPrefs();
        isoWallet.setState({
          status: WS.Ready,
          currentAccount: { publicKey: rollbackScope.accountPublicKey } as never
        });
        const rollbackKey = buildWatchlistStorageKey(rollbackScope.accountPublicKey, net);
        const staleRecord = { version: 1, items: [], recentSearches: ['old'], migratedPredictions: true };
        const lockedPeerRecord = {
          ...staleRecord,
          items: [{ key: 'perps:PEER', kind: 'perps', id: 'PEER', addedAt: 10 }],
          recentSearches: ['peer']
        };
        disk[rollbackKey] = staleRecord;
        await isoStore.getState().hydrate(rollbackScope);
        disk[rollbackKey] = lockedPeerRecord;
        let rejectRollbackPut!: (error: Error) => void;
        putMock.mockImplementationOnce(
          () =>
            new Promise<void>((_, reject) => {
              rejectRollbackPut = reject;
            })
        );
        const rollback = isoStore.getState().addRecentSearch('local pending search');
        await new Promise(resolve => setTimeout(resolve, 0));
        emitStorage(rollbackKey, staleRecord);
        rejectRollbackPut(new Error('local write rejected'));
        await rollback;
        expect(isoStore.getState()).toMatchObject({
          items: lockedPeerRecord.items,
          recentSearches: lockedPeerRecord.recentSearches
        });

        expect({
          optimisticReplacementTitle,
          savedReplacementTitle,
          peerUnstarred: disk[peerKey]
        }).toMatchObject({
          optimisticReplacementTitle: 'PEER_NEW',
          savedReplacementTitle: 'PEER_NEW',
          peerUnstarred: { items: [], recentSearches: ['after-peer-unstar'] }
        });
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
