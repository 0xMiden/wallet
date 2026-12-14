import { createHash } from 'node:crypto';
import type { Address } from 'viem';

import { getStorageProvider } from 'lib/platform/storage-adapter';
import { type WalletAccount, WalletStatus } from 'lib/shared/types';
import { storageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

import { PERPS_PREFS_STORAGE_KEY, PERPS_SLIPPAGE_DEFAULT_BPS } from './config';
import { usePerpsStore } from './store';
import type { PerpsBurnerAccountSnapshot } from './types';

let mockDurableWalletPresent = true;

jest.mock('lib/miden/back/safe-storage', () => {
  const actual = jest.requireActual<typeof import('lib/miden/back/safe-storage')>('lib/miden/back/safe-storage');
  return {
    ...actual,
    readVaultMarkerFingerprint: jest.fn(async () => (mockDurableWalletPresent ? 'synthetic-wallet-fingerprint' : null))
  };
});

const B0: Address = '0x1111111111111111111111111111111111111111';
const B1: Address = '0x2222222222222222222222222222222222222222';

function makeSnapshot(
  burnerIndex: number,
  address: Address,
  accountValueUsd: string,
  hasPos = false
): PerpsBurnerAccountSnapshot {
  return {
    burnerIndex,
    address,
    userRole: Number(accountValueUsd) > 0 ? 'user' : 'missing',
    activated: Number(accountValueUsd) > 0,
    accountValueUsd,
    withdrawableUsd: accountValueUsd,
    spotUsdcUsd: '0',
    clearinghouse: hasPos
      ? {
          marginSummary: {
            accountValue: accountValueUsd,
            totalNtlPos: '100',
            totalRawUsd: accountValueUsd,
            totalMarginUsed: '10'
          },
          crossMarginSummary: {
            accountValue: accountValueUsd,
            totalNtlPos: '100',
            totalRawUsd: accountValueUsd,
            totalMarginUsed: '10'
          },
          crossMaintenanceMarginUsed: '5',
          withdrawable: '0',
          assetPositions: [
            {
              type: 'oneWay',
              position: {
                coin: 'BTC',
                szi: '0.01',
                leverage: { type: 'cross', value: 10 },
                entryPx: '95000',
                positionValue: '950',
                unrealizedPnl: '12',
                returnOnEquity: '0.12',
                liquidationPx: '86000',
                marginUsed: '95',
                maxLeverage: 50
              }
            }
          ],
          time: 100
        }
      : null,
    openOrders: [],
    updatedAt: 100
  };
}

describe('usePerpsStore', () => {
  it('replaces Perps mids when either source endpoint changes', () => {
    expect(usePerpsStore.getInitialState().midsSource).toBeNull();
    const store = usePerpsStore.getState();
    const source = { apiUrl: 'https://perps-a.example', wsUrl: 'wss://perps-a.example/ws' };
    const nextSocket = { ...source, wsUrl: 'wss://perps-b.example/ws' };
    const nextApi = { ...nextSocket, apiUrl: 'https://perps-b.example' };

    store.applyMids({ ETH: '100', BTC: '300' }, source);
    store.applyMids({ ETH: '110' }, source);
    expect(usePerpsStore.getState().mids).toEqual({ ETH: '110', BTC: '300' });

    store.applyMids({ ETH: '210' }, nextSocket);
    expect(usePerpsStore.getState().mids).toEqual({ ETH: '210' });
    expect(usePerpsStore.getState().midsSource).toEqual(nextSocket);

    store.applyMids({ BTC: '400' }, nextApi);
    expect(usePerpsStore.getState().mids).toEqual({ BTC: '400' });
    expect(usePerpsStore.getState().midsSource).toEqual(nextApi);

    store.resetOnLock();
    expect(usePerpsStore.getState()).toMatchObject({ mids: {}, midsSource: null });
  });

  beforeEach(() => {
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-perps-default' } as never
    });
    usePerpsStore.getState().resetOnLock();
  });

  it('retains the last market cache when publication has no source API URL', () => {
    const store = usePerpsStore.getState();
    type PublishArgs = Parameters<typeof store.applyMarkets>;
    const apiUrl: PublishArgs extends [unknown, string] ? string : never = 'https://perps-a.example';
    const markets = [{ coin: 'BTC', markPx: '100' } as never];
    store.applyMarkets(markets, apiUrl);

    Reflect.apply(store.applyMarkets, store, [[], undefined]);
    expect(usePerpsStore.getState()).toMatchObject({ markets, marketsApiUrl: apiUrl });

    store.applyMarkets([], '');
    expect(usePerpsStore.getState()).toMatchObject({ markets, marketsApiUrl: apiUrl });

    store.applyMarkets([], apiUrl);
    expect(usePerpsStore.getState()).toMatchObject({ markets: [], marketsApiUrl: apiUrl });
  });

  it('distinguishes loaded=false initial sentinel from $0 hydrated state and aggregates multi-burner exposure', () => {
    expect(usePerpsStore.getState().loaded).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    usePerpsStore.getState().hydrateBurners([
      { index: 0, address: B0, alias: 'Main', createdAt: 1 },
      { index: 1, address: B1, alias: 'Desk', createdAt: 2 }
    ]);
    usePerpsStore.getState().applyBurnerSnapshot(makeSnapshot(0, B0, '0'));
    expect(usePerpsStore.getState().loaded).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    usePerpsStore.getState().applyBurnerSnapshot(makeSnapshot(1, B1, '25.5', true));
    expect(usePerpsStore.getState().totalExposureUsd).toBeCloseTo(25.5);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);

    usePerpsStore.getState().resetOnLock();
    expect(usePerpsStore.getState().loaded).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
  });

  it('prunes stale burnerSnapshots on hydrateBurners and resets store when unlocked currentAccount changes', () => {
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-a' } as unknown as WalletAccount
    });

    usePerpsStore.getState().hydrateBurners([
      { index: 0, address: B0, alias: 'Main', createdAt: 1 },
      { index: 1, address: B1, alias: 'Desk', createdAt: 2 }
    ]);
    usePerpsStore.getState().applyBurnerSnapshot(makeSnapshot(0, B0, '10'));
    usePerpsStore.getState().applyBurnerSnapshot(makeSnapshot(1, B1, '25.5', true));
    expect(usePerpsStore.getState().totalExposureUsd).toBeCloseTo(35.5);

    // Dropping burner 1 must prune burnerSnapshots[1] and recompute exposure.
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    expect(usePerpsStore.getState().burnerSnapshots[1]).toBeUndefined();
    expect(usePerpsStore.getState().totalExposureUsd).toBeCloseTo(10);

    // Replacing burner 0's address at the same index must also prune the stale snapshot.
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: B1, alias: 'Replaced', createdAt: 2 }]);
    expect(usePerpsStore.getState().burnerSnapshots[0]).toBeUndefined();
    expect(usePerpsStore.getState().totalExposureUsd).toBe(0);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    usePerpsStore.getState().setHydratedAccountPublicKey('acct-a');
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe('acct-a');

    // Switching unlocked account publicKey resets Perps state.
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-b' } as unknown as WalletAccount
    });
    expect(usePerpsStore.getState().loaded).toBe(false);
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBeNull();
    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);
  });

  it('tracks exposureHydrated and hydratedApiUrl independently from loaded and resets both on resetOnLock', async () => {
    jest.isolateModules(() => {
      const { usePerpsStore: freshStore } = require('./store') as typeof import('./store');
      expect(freshStore.getState().exposureHydrated).toBe(false);
      expect(freshStore.getState().hydratedApiUrl).toBeNull();
      expect(freshStore.getState().exposureChecking).toBe(true);
      expect(freshStore.getState().hasActiveTransfers).toBe(false);
    });

    const store = usePerpsStore.getState();
    expect(store.exposureHydrated).toBe(false);
    expect(store.hydratedApiUrl).toBeNull();
    expect(store.exposureChecking).toBe(true);
    expect(store.hasActiveTransfers).toBe(false);

    // First burner snapshot sets loaded=true without falsely marking exposureHydrated=true.
    store.hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    store.applyBurnerSnapshot(makeSnapshot(0, B0, '0'));
    expect(usePerpsStore.getState().loaded).toBe(true);
    expect(usePerpsStore.getState().exposureHydrated).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    // Active non-terminal funding transfers maintain hasAnyExposure even with $0 HyperCore balance.
    store.setHasActiveTransfers(true);
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    store.hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    store.applyBurnerSnapshot(makeSnapshot(0, B0, '0'));
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    store.setHasActiveTransfers(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    store.setHydratedAccountPublicKey('acct-a', 'https://api.hyperliquid-testnet.xyz');
    store.setExposureHydrated(true);
    store.setExposureChecking(false);
    expect(usePerpsStore.getState()).toMatchObject({
      exposureHydrated: true,
      exposureChecking: false,
      hydratedAccountPublicKey: 'acct-a',
      hydratedApiUrl: 'https://api.hyperliquid-testnet.xyz'
    });

    // Updating account without explicit apiUrl preserves hydratedApiUrl; passing null clears both.
    store.setHydratedAccountPublicKey('acct-b');
    expect(usePerpsStore.getState().hydratedApiUrl).toBe('https://api.hyperliquid-testnet.xyz');
    store.setHydratedAccountPublicKey(null);
    expect(usePerpsStore.getState().hydratedApiUrl).toBeNull();

    store.setHydratedAccountPublicKey('acct-a', 'https://api.hyperliquid-testnet.xyz');
    store.setExposureHydrated(true);
    store.setHasActiveTransfers(true);
    store.setBurnerLoadError('no-evm-key');
    expect(usePerpsStore.getState().burnerLoadError).toBe('no-evm-key');

    // Hydrating burners clears any prior burnerLoadError cleanly.
    store.hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    expect(usePerpsStore.getState().burnerLoadError).toBeNull();

    store.setBurnerLoadError('load-failed');
    store.setHasRestoredBurners(true);
    expect(usePerpsStore.getState().hasRestoredBurners).toBe(true);
    // Sibling preference setters must preserve hasRestoredBurners in persisted storage (run setProMode last so it cannot mask bugs).
    store.setSlippageBps(75);
    store.setBuilderFeeConsent(5);
    store.acceptTerms('v2');
    store.setProMode(true);

    usePerpsStore.getState().resetOnLock();
    expect(usePerpsStore.getState()).toMatchObject({
      loaded: false,
      exposureHydrated: false,
      exposureChecking: true,
      hasActiveTransfers: false,
      hasAnyExposure: false,
      hydratedAccountPublicKey: null,
      hydratedApiUrl: null,
      burnerLoadError: null,
      hasRestoredBurners: true
    });

    // Clear in-memory state and re-hydrate persisted preferences from storage.
    usePerpsStore.setState({ proMode: false, hasRestoredBurners: false });
    await usePerpsStore.getState().hydratePrefs();
    expect(usePerpsStore.getState().proMode).toBe(true);
    expect(usePerpsStore.getState().hasRestoredBurners).toBe(true);
  });

  it('resets persisted prefs on empty/partial hydratePrefs, storageCleared, and serializes hydratePrefs/setter races (C-67 / F-72)', async () => {
    const store = usePerpsStore.getState();
    const provider = getStorageProvider();
    const backing = new Map<string, unknown>();
    const getPerpsPrefs = jest.fn(async (keys: string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (backing.has(k)) out[k] = backing.get(k);
      }
      return out;
    });
    const getSpy = jest
      .spyOn(provider, 'get')
      .mockImplementation(async keys => (keys.includes(PERPS_PREFS_STORAGE_KEY) ? getPerpsPrefs(keys) : {}));
    const setSpy = jest.spyOn(provider, 'set').mockImplementation(async items => {
      for (const [k, v] of Object.entries(items)) backing.set(k, v);
    });

    try {
      store.setSlippageBps(75);
      store.setBuilderFeeConsent(5);
      store.acceptTerms('v2');
      store.setHasRestoredBurners(true);
      store.setProMode(true);
      await usePerpsStore.getState().hydratePrefs();

      // 1. Empty storage on hydratePrefs() after non-reloading wipe must reset all 5 persisted fields to defaults.
      backing.delete(PERPS_PREFS_STORAGE_KEY);
      await usePerpsStore.getState().hydratePrefs();
      expect(usePerpsStore.getState()).toMatchObject({
        proMode: false,
        slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
        builderFeeConsentedBps: 0,
        acceptedTermsVersion: undefined,
        hasRestoredBurners: false
      });

      // 2. Partial stored prefs normalize omitted fields to defaults.
      store.setSlippageBps(90);
      store.setBuilderFeeConsent(3);
      store.acceptTerms('v2');
      store.setHasRestoredBurners(true);
      await usePerpsStore.getState().hydratePrefs();
      backing.set(PERPS_PREFS_STORAGE_KEY, { proMode: true });
      await usePerpsStore.getState().hydratePrefs();
      expect(usePerpsStore.getState()).toMatchObject({
        proMode: true,
        slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
        builderFeeConsentedBps: 0,
        acceptedTermsVersion: undefined,
        hasRestoredBurners: false
      });

      // 3. storageCleared() (Mobile/Desktop/clearClientStorage) immediately clears all 5 fields in memory.
      store.setSlippageBps(75);
      store.setBuilderFeeConsent(5);
      store.acceptTerms('v2');
      store.setHasRestoredBurners(true);
      store.setProMode(true);
      await usePerpsStore.getState().hydratePrefs();
      storageCleared();
      expect(usePerpsStore.getState()).toMatchObject({
        proMode: false,
        slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
        builderFeeConsentedBps: 0,
        acceptedTermsVersion: undefined,
        hasRestoredBurners: false
      });

      // Direct resetPrefs() call clears all 5 persisted fields while leaving non-pref state intact.
      store.setProMode(true);
      store.acceptTerms('v4');
      usePerpsStore.getState().resetPrefs();
      expect(usePerpsStore.getState()).toMatchObject({
        proMode: false,
        slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
        builderFeeConsentedBps: 0,
        acceptedTermsVersion: undefined,
        hasRestoredBurners: false
      });

      // 4. Setter called before initial hydration preserves existing unmodified keys stored on disk.
      backing.set(PERPS_PREFS_STORAGE_KEY, {
        proMode: true,
        slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
        builderFeeConsentedBps: 4,
        acceptedTermsVersion: 'v9',
        hasRestoredBurners: true
      });
      store.setSlippageBps(120);
      await usePerpsStore.getState().hydratePrefs();
      expect(backing.get(PERPS_PREFS_STORAGE_KEY)).toEqual({
        proMode: true,
        slippageBps: 120,
        builderFeeConsentedBps: 4,
        builderFeeConsentedByAddress: {},
        acceptedTermsVersion: 'v9',
        hasRestoredBurners: true
      });

      // 5. Synchronous setters during in-flight hydratePrefs() win over stale storage snapshot, while unmodified fields hydrate.
      storageCleared();
      let releaseRead!: (value: Record<string, unknown>) => void;
      getPerpsPrefs.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseRead = resolve;
          })
      );
      const pendingHydrate = usePerpsStore.getState().hydratePrefs();
      await new Promise(resolve => setTimeout(resolve, 0));
      store.acceptTerms('v3');
      store.setHasRestoredBurners(true);
      releaseRead({
        [PERPS_PREFS_STORAGE_KEY]: {
          proMode: true,
          slippageBps: 65,
          builderFeeConsentedBps: 2,
          acceptedTermsVersion: 'v1',
          hasRestoredBurners: false
        }
      });
      await pendingHydrate;
      expect(usePerpsStore.getState()).toMatchObject({
        proMode: true,
        slippageBps: 65,
        builderFeeConsentedBps: 2,
        acceptedTermsVersion: 'v3',
        hasRestoredBurners: true
      });

      // 6. storageCleared() mid-flight cancels pending stale hydratePrefs() and pre-wipe writes.
      getPerpsPrefs.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseRead = resolve;
          })
      );
      const staleHydrate = usePerpsStore.getState().hydratePrefs();
      await new Promise(resolve => setTimeout(resolve, 0));
      storageCleared();
      backing.delete(PERPS_PREFS_STORAGE_KEY);
      releaseRead({
        [PERPS_PREFS_STORAGE_KEY]: {
          proMode: true,
          slippageBps: 99,
          builderFeeConsentedBps: 8,
          acceptedTermsVersion: 'leaked',
          hasRestoredBurners: true
        }
      });
      await staleHydrate;
      expect(usePerpsStore.getState()).toMatchObject({
        proMode: false,
        slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
        builderFeeConsentedBps: 0,
        acceptedTermsVersion: undefined,
        hasRestoredBurners: false
      });
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });

  it('settles prefsHydrated when storage read rejects without clobbering concurrent resetPrefs', async () => {
    const provider = getStorageProvider();
    const getSpy = jest.spyOn(provider, 'get');
    try {
      usePerpsStore.setState({ prefsHydrated: false, acceptedTermsVersion: undefined });
      getSpy.mockRejectedValueOnce(new Error('storage offline'));
      await usePerpsStore.getState().hydratePrefs();
      expect(usePerpsStore.getState().prefsHydrated).toBe(true);

      let rejectRead!: (err: Error) => void;
      usePerpsStore.setState({ prefsHydrated: false });
      getSpy.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRead = reject;
          })
      );
      const pending = usePerpsStore.getState().hydratePrefs();
      await new Promise(resolve => setTimeout(resolve, 0));
      usePerpsStore.getState().resetPrefs();
      expect(usePerpsStore.getState().prefsHydrated).toBe(false);
      rejectRead(new Error('stale rejection'));
      await pending;
      expect(usePerpsStore.getState().prefsHydrated).toBe(false);
    } finally {
      getSpy.mockRestore();
    }
  });

  it('resets persisted prefs on Extension browser.storage.onChanged local key removal (C-67 / F-72)', async () => {
    let listener:
      | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
      | null = null;
    const storedPrefs: Record<string, unknown> = {};
    const getPerpsPrefs = jest.fn(async () => storedPrefs);
    const mockStorage = {
      local: {
        get: async (keys: string[]) => (keys.includes(PERPS_PREFS_STORAGE_KEY) ? getPerpsPrefs() : {}),
        set: jest.fn(async (items: Record<string, unknown>) => {
          Object.assign(storedPrefs, items);
        }),
        remove: jest.fn(async () => {})
      },
      onChanged: {
        addListener: jest.fn(
          (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
            listener = (changes, areaName) => {
              if (areaName === 'local' && PERPS_PREFS_STORAGE_KEY in changes) {
                const newValue = changes[PERPS_PREFS_STORAGE_KEY]?.newValue;
                if (newValue === undefined) delete storedPrefs[PERPS_PREFS_STORAGE_KEY];
                else storedPrefs[PERPS_PREFS_STORAGE_KEY] = newValue;
              }
              fn(changes, areaName);
            };
          }
        ),
        removeListener: jest.fn()
      }
    };

    await jest.isolateModulesAsync(async () => {
      jest.doMock('lib/platform', () => ({
        ...jest.requireActual('lib/platform'),
        isExtension: () => true
      }));
      jest.doMock('lib/platform/storage-adapter', () => ({
        getStorageProvider: () => mockStorage.local
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: mockStorage,
          runtime: {
            id: 'test-ext',
            onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
          }
        }
      }));

      try {
        const { usePerpsStore: isolatedStore } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-c67-ext' } as never });
        const s = isolatedStore.getState();
        s.setProMode(true);
        s.acceptTerms('v4');
        s.setHasRestoredBurners(true);
        await isolatedStore.getState().hydratePrefs();

        expect(mockStorage.onChanged.addListener).toHaveBeenCalled();
        expect(listener).not.toBeNull();

        // Non-local area does not mutate prefs.
        listener!({ [PERPS_PREFS_STORAGE_KEY]: { newValue: undefined } }, 'sync');
        expect(isolatedStore.getState().acceptedTermsVersion).toBe('v4');

        // Non-dirty fields update directly from newValue while dirty local fields stay protected.
        isolatedStore.getState().setSlippageBps(222);
        listener!(
          {
            [PERPS_PREFS_STORAGE_KEY]: {
              oldValue: {},
              newValue: {
                proMode: true,
                slippageBps: 55,
                builderFeeConsentedBps: 7,
                builderFeeConsentedByAddress: { [B0]: 5, [B1]: 7 },
                acceptedTermsVersion: 'v9'
              }
            }
          },
          'local'
        );
        expect(isolatedStore.getState()).toMatchObject({
          prefsHydrated: true,
          proMode: true,
          slippageBps: 222,
          builderFeeConsentedBps: 7,
          builderFeeConsentedByAddress: { [B0.toLowerCase()]: 5, [B1.toLowerCase()]: 7 },
          acceptedTermsVersion: 'v9'
        });

        // Local removal resets persisted prefs and preserves prefsHydrated.
        listener!({ [PERPS_PREFS_STORAGE_KEY]: { oldValue: { proMode: true }, newValue: undefined } }, 'local');
        expect(isolatedStore.getState()).toMatchObject({
          prefsHydrated: true,
          proMode: false,
          slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
          builderFeeConsentedBps: 0,
          acceptedTermsVersion: undefined,
          hasRestoredBurners: false
        });

        expect(isolatedStore.getState().builderFeeConsentedByAddress).toEqual({});

        // Transient write failure does not permanently block subsequent onChanged updates.
        mockStorage.local.set.mockRejectedValueOnce(new Error('quota transient'));
        isolatedStore.getState().setSlippageBps(321);
        await new Promise(resolve => setTimeout(resolve, 0));
        listener!({ [PERPS_PREFS_STORAGE_KEY]: { newValue: { slippageBps: 175 } } }, 'local');
        expect(isolatedStore.getState().slippageBps).toBe(175);

        // 1. Pre-hydration mutation whose write runs AFTER hydratePrefs settles uses live hydrated state instead of callSnapshot.
        isolatedStore.getState().resetPrefs();
        getPerpsPrefs.mockResolvedValueOnce({
          [PERPS_PREFS_STORAGE_KEY]: {
            proMode: true,
            slippageBps: 200,
            builderFeeConsentedBps: 8,
            acceptedTermsVersion: 'v-disk-live',
            hasRestoredBurners: true
          }
        });
        await isolatedStore.getState().hydratePrefs();
        expect(isolatedStore.getState().acceptedTermsVersion).toBe('v-disk-live');

        isolatedStore.getState().resetPrefs();
        let resolveHydrate!: (val: Record<string, unknown>) => void;
        getPerpsPrefs.mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              resolveHydrate = resolve;
            })
        );
        const pendingHydrate = isolatedStore.getState().hydratePrefs();
        await Promise.resolve();
        let releaseQueuedWrite!: () => void;
        mockStorage.local.set.mockImplementationOnce(
          () =>
            new Promise<void>(resolve => {
              releaseQueuedWrite = resolve;
            })
        );
        getPerpsPrefs.mockResolvedValueOnce({
          [PERPS_PREFS_STORAGE_KEY]: {
            proMode: false,
            slippageBps: 100,
            builderFeeConsentedBps: 9,
            acceptedTermsVersion: 'v-hydrated',
            hasRestoredBurners: true
          }
        });
        isolatedStore.getState().setSlippageBps(300);
        await new Promise(resolve => setTimeout(resolve, 0));
        // Queue second write BEFORE hydratePrefs/onChanged flips proMode & hydrated state.
        isolatedStore.getState().setSlippageBps(350);
        resolveHydrate({
          [PERPS_PREFS_STORAGE_KEY]: {
            proMode: false,
            slippageBps: 100,
            builderFeeConsentedBps: 9,
            acceptedTermsVersion: 'v-hydrated',
            hasRestoredBurners: true
          }
        });
        await Promise.resolve();
        listener!(
          {
            [PERPS_PREFS_STORAGE_KEY]: {
              newValue: {
                proMode: true,
                slippageBps: 100,
                builderFeeConsentedBps: 9,
                acceptedTermsVersion: 'v-hydrated',
                hasRestoredBurners: true
              }
            }
          },
          'local'
        );
        releaseQueuedWrite();
        await pendingHydrate;
        await new Promise(resolve => setTimeout(resolve, 0));
        const lastPersisted = mockStorage.local.set.mock.calls.at(-1)?.[0]?.[PERPS_PREFS_STORAGE_KEY] as
          | Record<string, unknown>
          | undefined;
        expect(lastPersisted).toMatchObject({
          proMode: true,
          slippageBps: 350,
          acceptedTermsVersion: 'v-hydrated',
          hasRestoredBurners: true
        });

        // 2. Cross-tab onChanged arriving while hydratePrefs() is awaiting stale disk read is preserved.
        isolatedStore.getState().resetPrefs();
        let releaseStaleHydrate!: (val: Record<string, unknown>) => void;
        getPerpsPrefs.mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              releaseStaleHydrate = resolve;
            })
        );
        const staleHydratePromise = isolatedStore.getState().hydratePrefs();
        await Promise.resolve();
        listener!(
          {
            [PERPS_PREFS_STORAGE_KEY]: {
              newValue: { proMode: true, acceptedTermsVersion: 'v-remote' }
            }
          },
          'local'
        );
        releaseStaleHydrate({ [PERPS_PREFS_STORAGE_KEY]: { proMode: false, acceptedTermsVersion: 'v-stale' } });
        await staleHydratePromise;
        expect(isolatedStore.getState()).toMatchObject({
          prefsHydrated: true,
          proMode: true,
          acceptedTermsVersion: 'v-remote'
        });

        // 3. Pre-hydration storage.get rejection inside mutateAndPersistPref aborts instead of overwriting disk with DEFAULT_PERPS_PREFS.
        isolatedStore.getState().resetPrefs();
        const setCountBeforeGetErr = mockStorage.local.set.mock.calls.length;
        getPerpsPrefs.mockRejectedValueOnce(new Error('disk offline'));
        isolatedStore.getState().setSlippageBps(222);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mockStorage.local.set.mock.calls.length).toBe(setCountBeforeGetErr);

        // 4. Failed hydratePrefs() read settles prefsHydrated for UI without trusting defaults on subsequent mutations or blocking retries.
        const { useWalletStore: isolatedWalletStore } = await import('lib/store');
        isolatedWalletStore.setState({
          status: WalletStatus.Ready,
          currentAccount: { publicKey: 'acct-perps-disk' } as never
        });
        const seededDisk = {
          proMode: false,
          slippageBps: 75,
          builderFeeConsentedBps: 10,
          acceptedTermsVersion: 'v-keep-me',
          hasRestoredBurners: true
        };
        isolatedStore.getState().resetPrefs();
        getPerpsPrefs.mockRejectedValueOnce(new Error('initial read failed'));
        await isolatedStore.getState().hydratePrefs();
        expect(isolatedStore.getState().prefsHydrated).toBe(true);

        // Subsequent setter while storage still fails aborts instead of clobbering seededDisk.
        getPerpsPrefs.mockRejectedValueOnce(new Error('follow-up read failed'));
        const setCountBeforeFollowupFail = mockStorage.local.set.mock.calls.length;
        isolatedStore.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mockStorage.local.set.mock.calls.length).toBe(setCountBeforeFollowupFail);

        // Subsequent setter after storage recovers merges seededDisk fields instead of wiping them with defaults.
        getPerpsPrefs.mockResolvedValueOnce({ [PERPS_PREFS_STORAGE_KEY]: seededDisk });
        isolatedStore.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(mockStorage.local.set.mock.calls.at(-1)?.[0]?.[PERPS_PREFS_STORAGE_KEY]).toMatchObject({
          proMode: true,
          slippageBps: 75,
          builderFeeConsentedBps: 10,
          acceptedTermsVersion: 'v-keep-me',
          hasRestoredBurners: true
        });

        // Retry hydratePrefs() after initial read failure loads stored prefs.
        isolatedStore.getState().resetPrefs();
        getPerpsPrefs.mockRejectedValueOnce(new Error('transient read error'));
        await isolatedStore.getState().hydratePrefs();
        getPerpsPrefs.mockResolvedValueOnce({ [PERPS_PREFS_STORAGE_KEY]: seededDisk });
        await isolatedStore.getState().hydratePrefs();
        expect(isolatedStore.getState()).toMatchObject({
          prefsHydrated: true,
          acceptedTermsVersion: 'v-keep-me',
          hasRestoredBurners: true,
          slippageBps: 75
        });

        // 5. Disallowed/locked wallet blocks hydratePrefs, mutations, and onChanged listener updates; locking resets prefs & storage clear stays un-trusted while locked.
        isolatedStore.getState().resetPrefs();
        isolatedWalletStore.setState({ status: WalletStatus.Locked, currentAccount: null });
        const getCountWhileLocked = getPerpsPrefs.mock.calls.length;
        const setCountWhileLocked = mockStorage.local.set.mock.calls.length;
        getPerpsPrefs.mockResolvedValueOnce({ [PERPS_PREFS_STORAGE_KEY]: seededDisk });
        await isolatedStore.getState().hydratePrefs();
        isolatedStore.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        listener!({ [PERPS_PREFS_STORAGE_KEY]: { newValue: seededDisk } }, 'local');
        expect(getPerpsPrefs.mock.calls.length).toBe(getCountWhileLocked);
        expect(mockStorage.local.set.mock.calls.length).toBe(setCountWhileLocked);
        expect(isolatedStore.getState().acceptedTermsVersion).toBeUndefined();
        expect(isolatedStore.getState().prefsHydrated).toBe(false);

        // 6. resetOnLock clears markets; locking wallet clears prefs; storageCleared while locked does NOT trust prefsHydrated.
        const { storageCleared } = await import('lib/storage-cleared');
        isolatedWalletStore.setState({
          status: WalletStatus.Ready,
          currentAccount: { publicKey: 'acct-lock-clean' } as never
        });
        isolatedStore.getState().applyMarkets([{ coin: 'BTC', markPx: '90000' } as never], 'https://perps-a.example');
        expect(isolatedStore.getState().marketsApiUrl).toBe('https://perps-a.example');
        isolatedStore.getState().acceptTerms('v-prelock');
        expect(isolatedStore.getState().markets).toHaveLength(1);
        isolatedWalletStore.setState({ status: WalletStatus.Locked, currentAccount: null });
        expect(isolatedStore.getState().markets).toEqual([]);
        expect(isolatedStore.getState().marketsApiUrl).toBeNull();
        expect(isolatedStore.getState().acceptedTermsVersion).toBeUndefined();
        expect(isolatedStore.getState().prefsHydrated).toBe(false);

        storageCleared();
        expect(isolatedStore.getState().prefsHydrated).toBe(false);

        // Unlocking without hydratePrefs must still read disk instead of trusting defaults after a locked clear.
        getPerpsPrefs.mockReset();
        getPerpsPrefs.mockImplementation(async () => ({}));
        isolatedWalletStore.setState({
          status: WalletStatus.Ready,
          currentAccount: { publicKey: 'acct-after-locked-clear' } as never
        });
        const getCountBeforeUnlockWrite = getPerpsPrefs.mock.calls.length;
        getPerpsPrefs.mockResolvedValueOnce({
          [PERPS_PREFS_STORAGE_KEY]: { acceptedTermsVersion: 'v-survived-clear' }
        });
        isolatedStore.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(getPerpsPrefs.mock.calls.length).toBeGreaterThan(getCountBeforeUnlockWrite);
        expect(mockStorage.local.set.mock.calls.at(-1)?.[0]?.[PERPS_PREFS_STORAGE_KEY]).toMatchObject({
          proMode: true,
          acceptedTermsVersion: 'v-survived-clear'
        });

        // Clearing while Ready & unlocked marks prefsHydrated as ready.
        isolatedStore.setState({ prefsHydrated: false });
        storageCleared();
        expect(isolatedStore.getState().prefsHydrated).toBe(true);

        isolatedStore.getState().setBuilderFeeConsent(5, B0);
        expect(isolatedStore.getState().builderFeeConsentedByAddress).toEqual({ [B0.toLowerCase()]: 5 });
        await new Promise(resolve => setTimeout(resolve, 0));
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });

    // 7. hydratePrefs() awaits extension storage.onChanged listener attachment BEFORE calling storage.get().
    await jest.isolateModulesAsync(async () => {
      let isExt = false;
      const events: string[] = [];
      let attachedListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      let releaseGet!: (val: Record<string, unknown>) => void;
      const deferredStorage = {
        local: {
          get: jest.fn(() => {
            events.push('get');
            return new Promise<Record<string, unknown>>(resolve => {
              releaseGet = resolve;
            });
          }),
          set: jest.fn(async (_items: Record<string, unknown>) => undefined),
          remove: jest.fn(async () => undefined)
        },
        onChanged: {
          addListener: jest.fn(
            (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
              events.push('addListener');
              attachedListener = fn;
            }
          ),
          removeListener: jest.fn()
        }
      };
      jest.doMock('lib/platform', () => ({
        ...jest.requireActual('lib/platform'),
        isExtension: () => isExt
      }));
      jest.doMock('lib/platform/storage-adapter', () => ({
        getStorageProvider: () => deferredStorage.local
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: deferredStorage,
          runtime: { id: 'ext-deferred-perps', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePerpsStore: deferredStore } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        isoWallet.setState({
          status: WalletStatus.Ready,
          currentAccount: { publicKey: 'acct-deferred-perps' } as never
        });
        deferredStore.getState().resetPrefs();
        isExt = true;
        const hydratePending = deferredStore.getState().hydratePrefs();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(events).toEqual(['addListener', 'get']);
        expect(attachedListener).not.toBeNull();

        attachedListener!(
          { [PERPS_PREFS_STORAGE_KEY]: { newValue: { proMode: true, acceptedTermsVersion: 'v-cross-tab' } } },
          'local'
        );
        releaseGet({ [PERPS_PREFS_STORAGE_KEY]: { proMode: false, acceptedTermsVersion: 'v-stale' } });
        await hydratePending;
        expect(deferredStore.getState()).toMatchObject({
          prefsHydrated: true,
          proMode: true,
          acceptedTermsVersion: 'v-cross-tab'
        });
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('resets prefs and clears queued dirty writes on Ready->Idle and account->null transitions, clears runtime on storageCleared, and resets markets on endpoint change', async () => {
    await jest.isolateModulesAsync(async () => {
      let endpointListener: (() => void) | null = null;
      let extListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      let releaseGet: ((val: Record<string, unknown>) => void) | null = null;
      let signalHeldGet: (() => void) | undefined;
      const waitForHeldRead = () =>
        new Promise<void>(resolve => {
          signalHeldGet = resolve;
        });
      const disk: Record<string, unknown> = {};

      const mockExt = {
        local: {
          get: jest.fn((keys: string[]) => {
            if (signalHeldGet) {
              signalHeldGet();
              signalHeldGet = undefined;
              return new Promise<Record<string, unknown>>(resolve => {
                releaseGet = resolve;
              });
            }
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in disk) out[k] = disk[k];
            return Promise.resolve(out);
          }),
          set: jest.fn(async (items: Record<string, unknown>) => {
            Object.assign(disk, items);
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

      jest.doMock('lib/platform', () => ({
        ...jest.requireActual('lib/platform'),
        isExtension: () => true
      }));
      jest.doMock('lib/platform/storage-adapter', () => ({
        getStorageProvider: () => mockExt.local
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: mockExt,
          runtime: { id: 'ext-perps-f60', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        ...jest.requireActual('lib/miden-chain/effective-endpoints'),
        subscribeEffectiveEndpoints: jest.fn((fn: () => void) => {
          endpointListener = fn;
          return () => {
            endpointListener = null;
          };
        })
      }));

      try {
        const { usePerpsStore: isoStore } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { storageCleared: isoStorageCleared } = await import('lib/storage-cleared');

        // 1. Pre-hydration write interrupted by Ready->Idle (with currentAccount kept) resets prefs & clears dirty state.
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-idle' } as never });
        const idleReadStarted = waitForHeldRead();
        isoStore.getState().setProMode(true);
        await idleReadStarted;
        isoWallet.setState({ status: WalletStatus.Idle, currentAccount: { publicKey: 'acct-idle' } as never });
        expect(isoStore.getState().proMode).toBe(false);
        expect(isoStore.getState().prefsHydrated).toBe(false);

        releaseGet!({});
        await new Promise(resolve => setTimeout(resolve, 0));
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-idle' } as never });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(extListener).not.toBeNull();
        extListener!({ [PERPS_PREFS_STORAGE_KEY]: { newValue: { proMode: true, slippageBps: 70 } } }, 'local');
        expect(isoStore.getState().proMode).toBe(true);

        // Next setter must not resurrect aborted dirty patch after currentAccount -> null.
        isoStore.getState().resetPrefs();
        const nullAccountReadStarted = waitForHeldRead();
        isoStore.getState().setProMode(true);
        await nullAccountReadStarted;
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: null });
        expect(isoStore.getState().proMode).toBe(false);
        releaseGet!({});
        await new Promise(resolve => setTimeout(resolve, 0));
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-restored' } as never });
        isoStore.getState().setSlippageBps(85);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect((disk[PERPS_PREFS_STORAGE_KEY] as { proMode?: boolean }).proMode).toBe(false);

        // 2. storageCleared clears markets, burners, loaded, and prefs; endpoint override resets marketsApiUrl.
        isoStore.getState().hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
        isoStore.getState().applyBurnerSnapshot(makeSnapshot(0, B0, '10'));
        isoStore.getState().applyMarkets([{ coin: 'BTC', markPx: '95000' } as never], 'https://perps-a.example');
        expect(isoStore.getState().marketsApiUrl).toBe('https://perps-a.example');
        isoStorageCleared();
        expect(isoStore.getState().markets).toEqual([]);
        expect(isoStore.getState().marketsApiUrl).toBeNull();
        expect(isoStore.getState().burners).toEqual([]);
        expect(isoStore.getState().loaded).toBe(false);

        isoStore.getState().applyMarkets([{ coin: 'ETH', markPx: '3200' } as never], 'https://perps-b.example');
        expect(endpointListener).not.toBeNull();
        endpointListener!();
        expect(isoStore.getState().markets).toEqual([]);
        expect(isoStore.getState().marketsApiUrl).toBeNull();

        // 3. Single Ready(acctA)->Idle(null) transition resets prefs unconditionally and fails closed while Idle+null.
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f67' } as never });
        await isoStore.getState().hydratePrefs();
        isoStore.getState().setProMode(true);
        isoStore.getState().acceptTerms('v-f67');
        expect(isoStore.getState().proMode).toBe(true);
        expect(isoStore.getState().acceptedTermsVersion).toBe('v-f67');
        expect(isoStore.getState().prefsHydrated).toBe(true);

        isoWallet.setState({ status: WalletStatus.Idle, currentAccount: null });
        expect(isoStore.getState().proMode).toBe(false);
        expect(isoStore.getState().acceptedTermsVersion).toBeUndefined();
        expect(isoStore.getState().prefsHydrated).toBe(false);

        mockExt.local.get.mockClear();
        await isoStore.getState().hydratePrefs();
        isoStore.getState().setProMode(true);
        expect(mockExt.local.get).not.toHaveBeenCalled();
        expect(isoStore.getState().proMode).toBe(false);
        expect(isoStore.getState().prefsHydrated).toBe(false);
        extListener!({ [PERPS_PREFS_STORAGE_KEY]: { newValue: { proMode: true, slippageBps: 70 } } }, 'local');
        expect(isoStore.getState().proMode).toBe(false);
        isoStorageCleared();
        expect(isoStore.getState().prefsHydrated).toBe(false);
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
        jest.dontMock('lib/miden-chain/effective-endpoints');
      }
    });
  });

  it('retries extension listener attach when initial browser.storage lacks onChanged', async () => {
    await jest.isolateModulesAsync(async () => {
      let hasOnChanged = false;
      const addListenerSpy = jest.fn();
      const storageMock = {
        local: {
          get: jest.fn(async () => ({})),
          set: jest.fn(async () => undefined),
          remove: jest.fn(async () => undefined)
        },
        get onChanged() {
          return hasOnChanged ? { addListener: addListenerSpy, removeListener: jest.fn() } : undefined;
        }
      };

      jest.doMock('lib/platform', () => ({
        ...jest.requireActual('lib/platform'),
        isExtension: () => true
      }));
      jest.doMock('lib/platform/storage-adapter', () => ({
        getStorageProvider: () => storageMock.local
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: storageMock,
          runtime: { id: 'ext-perps-f71', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePerpsStore: isoStore } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f71' } as never });

        await isoStore.getState().hydratePrefs();
        expect(addListenerSpy).not.toHaveBeenCalled();

        hasOnChanged = true;
        await isoStore.getState().hydratePrefs();
        expect(addListenerSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('preserves remote slippage after the pending local write fails and Pro mode changes', async () => {
    await jest.isolateModulesAsync(async () => {
      const prefsKey = PERPS_PREFS_STORAGE_KEY;
      let disk = { proMode: false, slippageBps: 100 };
      type PreferenceListener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => void;
      let onChanged: PreferenceListener | undefined;
      const storage = {
        get: jest.fn(async () => ({ [prefsKey]: disk })),
        set: jest.fn(async (items: Record<string, typeof disk>) => {
          disk = items[prefsKey]!;
        }),
        remove: jest.fn(async () => undefined)
      };
      jest.doMock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => true }));
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          runtime: { onMessage: { addListener: jest.fn() } },
          storage: {
            onChanged: {
              addListener: (listener: PreferenceListener) => {
                onChanged = listener;
              }
            }
          }
        }
      }));

      try {
        const { usePerpsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-perps-race' } as never });
        await store.getState().hydratePrefs();
        expect(store.getState().slippageBps).toBe(100);
        expect(onChanged).toBeDefined();

        let rejectWrite!: (error: Error) => void;
        const writeStarted = new Promise<void>(started => {
          storage.set.mockImplementationOnce(() => {
            started();
            return new Promise<void>((_, reject) => {
              rejectWrite = reject;
            });
          });
        });
        store.getState().setSlippageBps(321);
        await writeStarted;
        disk = { ...disk, slippageBps: 175 };
        onChanged?.({ [prefsKey]: { newValue: disk } }, 'local');
        expect(store.getState().slippageBps).toBe(321);

        rejectWrite(new Error('temporary storage failure'));
        store.getState().setProMode(true);
        await store.getState().hydratePrefs();

        expect(disk).toMatchObject({ proMode: true, slippageBps: 175 });
        expect(store.getState().slippageBps).toBe(175);
      } finally {
        jest.dontMock('webextension-polyfill');
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('preserves a newer durable preference the current tab has not received', async () => {
    await jest.isolateModulesAsync(async () => {
      const key = PERPS_PREFS_STORAGE_KEY;
      let disk = { proMode: false, slippageBps: 100 };
      const storage = {
        get: jest.fn(async () => ({ [key]: disk })),
        set: jest.fn(async (items: Record<string, typeof disk>) => {
          disk = items[key]!;
        }),
        remove: jest.fn(async () => undefined)
      };
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));

      try {
        const { usePerpsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-perps-peer' } as never });
        await store.getState().hydratePrefs();
        expect(store.getState().slippageBps).toBe(100);

        disk = { ...disk, slippageBps: 175 };
        store.getState().setProMode(true);
        await store.getState().hydratePrefs();

        expect(disk).toMatchObject({ proMode: true, slippageBps: 175 });
      } finally {
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('reads the newest durable Perps prefs after acquiring the shared storage turn', async () => {
    await jest.isolateModulesAsync(async () => {
      const key = PERPS_PREFS_STORAGE_KEY;
      let disk = { proMode: false, slippageBps: 100 };
      const storage = {
        get: jest.fn(async () => ({ [key]: disk })),
        set: jest.fn(async (items: Record<string, typeof disk>) => {
          disk = items[key]!;
        }),
        remove: jest.fn(async () => undefined)
      };
      let requestTurn!: () => void;
      const turnRequested = new Promise<void>(resolve => {
        requestTurn = resolve;
      });
      let finishPeerWrite!: () => void;
      const peerWrite = new Promise<void>(resolve => {
        finishPeerWrite = resolve;
      });
      const request = jest.fn(async (_name: string, work: () => Promise<void>) => {
        requestTurn();
        await peerWrite;
        await work();
      });
      const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
      Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));

      try {
        const { usePerpsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-perps-peer' } as never });
        await store.getState().hydratePrefs();
        expect(store.getState().slippageBps).toBe(100);

        store.getState().setProMode(true);
        await turnRequested;
        disk = { ...disk, slippageBps: 175 };
        finishPeerWrite();
        await store.getState().hydratePrefs();

        expect(disk).toMatchObject({ proMode: true, slippageBps: 175 });
        expect(store.getState().slippageBps).toBe(175);

        request.mockRejectedValueOnce(new Error('storage turn denied'));
        store.getState().setSlippageBps(450);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(store.getState().slippageBps).toBe(175);

        store.getState().resetPrefs();
        storage.get.mockRejectedValueOnce(new Error('preference store unavailable after reset'));
        store.getState().setSlippageBps(450);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(store.getState().slippageBps).toBe(PERPS_SLIPPAGE_DEFAULT_BPS);
        expect(disk.slippageBps).toBe(175);
      } finally {
        if (originalLocks) {
          Object.defineProperty(navigator, 'locks', originalLocks);
        } else {
          Reflect.deleteProperty(navigator, 'locks');
        }
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('drops a queued preference when the durable wallet is absent', async () => {
    await jest.isolateModulesAsync(async () => {
      const key = PERPS_PREFS_STORAGE_KEY;
      let disk: { proMode: boolean; slippageBps: number } | undefined = { proMode: false, slippageBps: 175 };
      const storage = {
        get: jest.fn(async () => ({ [key]: disk })),
        set: jest.fn(async (items: Record<string, typeof disk>) => {
          disk = items[key];
        }),
        remove: jest.fn(async () => undefined)
      };
      let signalQueued!: () => void;
      const queued = new Promise<void>(resolve => {
        signalQueued = resolve;
      });
      let releaseTurn!: () => void;
      const release = new Promise<void>(resolve => {
        releaseTurn = resolve;
      });
      const request = async (_name: string, work: () => Promise<void>) => {
        signalQueued();
        await release;
        await work();
      };
      const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
      Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));

      try {
        const { usePerpsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-perps-pending' } as never });
        await store.getState().hydratePrefs();
        expect(store.getState().slippageBps).toBe(175);
        store.getState().setSlippageBps(450);
        await queued;

        disk = undefined;
        mockDurableWalletPresent = false;
        releaseTurn();
        await store.getState().hydratePrefs();

        expect(storage.set).not.toHaveBeenCalled();
        expect(disk).toBeUndefined();
        expect(store.getState().slippageBps).toBe(PERPS_SLIPPAGE_DEFAULT_BPS);
      } finally {
        releaseTurn();
        if (originalLocks) {
          Object.defineProperty(navigator, 'locks', originalLocks);
        } else {
          Reflect.deleteProperty(navigator, 'locks');
        }
        mockDurableWalletPresent = true;
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it.each(['after hydration', 'before hydration'])(
    'does not carry a queued preference across a replacement wallet %s',
    async mode => {
      await jest.isolateModulesAsync(async () => {
        const prefsKey = PERPS_PREFS_STORAGE_KEY;
        const walletKey = createHash('sha256').update('vault_check').digest('hex');
        const disk: Record<string, unknown> = {
          [prefsKey]: { proMode: false, slippageBps: 175 },
          [walletKey]: 'synthetic-original-wallet'
        };
        const storage = {
          get: jest.fn(async (keys: string[]) => Object.fromEntries(keys.map(key => [key, disk[key]]))),
          set: jest.fn(async (items: Record<string, unknown>) => {
            Object.assign(disk, items);
          }),
          remove: jest.fn(async () => undefined)
        };
        let signalQueued!: () => void;
        const queued = new Promise<void>(resolve => {
          signalQueued = resolve;
        });
        let releaseTurn!: () => void;
        const held = new Promise<void>(resolve => {
          releaseTurn = resolve;
        });
        const request = async (_name: string, work: () => Promise<void>) => {
          signalQueued();
          await held;
          await work();
        };
        const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
        Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
        jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));
        const { readVaultMarkerFingerprint } = await import('lib/miden/back/safe-storage');
        const actualSafeStorage =
          jest.requireActual<typeof import('lib/miden/back/safe-storage')>('lib/miden/back/safe-storage');
        const mockReadWallet = jest.mocked(readVaultMarkerFingerprint);
        const defaultReadWallet = mockReadWallet.getMockImplementation()!;
        mockReadWallet.mockImplementation(actualSafeStorage.readVaultMarkerFingerprint);

        try {
          const { usePerpsStore: store } = await import('./store');
          const { useWalletStore: wallet } = await import('lib/store');
          const { storageCleared: announceStorageCleared } = await import('lib/storage-cleared');
          wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-original' } as never });
          expect(await actualSafeStorage.isStored('vault_check')).toBe(true);
          const hydratedBeforeWrite = mode === 'after hydration';
          if (hydratedBeforeWrite) await store.getState().hydratePrefs();
          expect(store.getState().slippageBps).toBe(hydratedBeforeWrite ? 175 : PERPS_SLIPPAGE_DEFAULT_BPS);
          store.getState().setSlippageBps(450);
          await queued;

          delete disk[prefsKey];
          disk[walletKey] = 'synthetic-replacement-wallet';
          expect(await actualSafeStorage.isStored('vault_check')).toBe(true);
          const staleHydration = store.getState().hydratePrefs();
          releaseTurn();
          await staleHydration;
          expect(storage.set).not.toHaveBeenCalled();

          announceStorageCleared();
          store.getState().setProMode(true);
          await store.getState().hydratePrefs();

          expect(storage.set).not.toHaveBeenCalled();
          expect(disk[prefsKey]).toBeUndefined();

          wallet.setState({ status: WalletStatus.Locked, currentAccount: null });
          wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-replacement' } as never });
          store.getState().setProMode(true);
          await store.getState().hydratePrefs();
          expect(disk[prefsKey]).toMatchObject({ proMode: true, slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS });
        } finally {
          releaseTurn();
          if (originalLocks) {
            Object.defineProperty(navigator, 'locks', originalLocks);
          } else {
            Reflect.deleteProperty(navigator, 'locks');
          }
          mockReadWallet.mockImplementation(defaultReadWallet);
          jest.dontMock('lib/platform/storage-adapter');
        }
      });
    }
  );

  it('keeps the hydrated vault identity when the first edit follows a wallet replacement', async () => {
    await jest.isolateModulesAsync(async () => {
      const prefsKey = PERPS_PREFS_STORAGE_KEY;
      let storedPrefs: unknown = { proMode: false, slippageBps: 175 };
      let fingerprint = 'synthetic-initial-vault-fingerprint';
      const storage = {
        get: jest.fn(async () => ({ [prefsKey]: storedPrefs })),
        set: jest.fn(async (items: Record<string, unknown>) => {
          storedPrefs = items[prefsKey];
        }),
        remove: jest.fn(async () => undefined)
      };
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));
      const { readVaultMarkerFingerprint } = await import('lib/miden/back/safe-storage');
      const readWallet = jest.mocked(readVaultMarkerFingerprint);
      const defaultRead = readWallet.getMockImplementation()!;
      readWallet.mockImplementation(async () => fingerprint);

      try {
        const { usePerpsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        const { storageCleared: announceStorageCleared } = await import('lib/storage-cleared');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-original' } as never });
        await expect(store.getState().hydratePrefs()).resolves.toBe(true);
        expect(store.getState().slippageBps).toBe(175);

        storedPrefs = undefined;
        fingerprint = 'synthetic-replacement-vault-fingerprint';
        announceStorageCleared();
        store.getState().setSlippageBps(450);
        await store.getState().hydratePrefs();

        expect(storage.set).not.toHaveBeenCalled();
        expect(store.getState().slippageBps).toBe(PERPS_SLIPPAGE_DEFAULT_BPS);
      } finally {
        readWallet.mockImplementation(defaultRead);
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('restores the confirmed preference when two optimistic edits both fail', async () => {
    await jest.isolateModulesAsync(async () => {
      const key = PERPS_PREFS_STORAGE_KEY;
      const disk = { proMode: false, slippageBps: 300 };
      const storage = {
        get: jest.fn(async () => ({ [key]: disk })),
        set: jest.fn(async (_items: Record<string, unknown>) => undefined),
        remove: jest.fn(async () => undefined)
      };
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));

      try {
        const { usePerpsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-perps-offline' } as never });
        await store.getState().hydratePrefs();
        expect(store.getState().slippageBps).toBe(300);

        storage.get.mockRejectedValue(new Error('storage temporarily unavailable'));
        storage.set.mockRejectedValue(new Error('storage temporarily unavailable'));
        store.getState().setSlippageBps(150);
        store.getState().setSlippageBps(425);
        expect(store.getState().slippageBps).toBe(425);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(store.getState().slippageBps).toBe(300);
      } finally {
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('restores a successful older write when the newer preference write fails', async () => {
    await jest.isolateModulesAsync(async () => {
      const key = PERPS_PREFS_STORAGE_KEY;
      let disk = { proMode: false, slippageBps: 100 };
      let releaseWrite!: () => void;
      let signalWriteStarted!: () => void;
      const writeStarted = new Promise<void>(resolve => {
        signalWriteStarted = resolve;
      });
      const storage = {
        get: jest.fn(async () => ({ [key]: disk })),
        set: jest
          .fn(async (_items: Record<string, typeof disk>): Promise<void> => {
            throw new Error('storage temporarily unavailable');
          })
          .mockImplementationOnce(
            items =>
              new Promise<void>(resolve => {
                releaseWrite = () => {
                  disk = items[key]!;
                  resolve();
                };
                signalWriteStarted();
              })
          ),
        remove: jest.fn(async () => undefined)
      };
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));

      try {
        const { usePerpsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-perps-confirmed' } as never });
        await store.getState().hydratePrefs();

        store.getState().setSlippageBps(150);
        await writeStarted;
        store.getState().setSlippageBps(425);
        expect(store.getState().slippageBps).toBe(425);
        storage.get.mockRejectedValue(new Error('storage temporarily unavailable'));

        releaseWrite();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(disk.slippageBps).toBe(150);
        expect(store.getState().slippageBps).toBe(150);
      } finally {
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('drains chained writes queued during writeChain drain before issuing hydratePrefs storage.get (F77)', async () => {
    await jest.isolateModulesAsync(async () => {
      let releaseW1Set!: () => void;
      let getCallCount = 0;
      const events: string[] = [];
      const disk: Record<string, unknown> = {
        [PERPS_PREFS_STORAGE_KEY]: { proMode: false, slippageBps: 100 }
      };
      const storageMock = {
        get: jest.fn(async (keys: string[]) => {
          getCallCount += 1;
          events.push(`get:${getCallCount}`);
          const out: Record<string, unknown> = {};
          for (const k of keys) if (k in disk) out[k] = disk[k];
          return out;
        }),
        set: jest.fn((items: Record<string, unknown>) => {
          const val = items[PERPS_PREFS_STORAGE_KEY] as { slippageBps?: number };
          Object.assign(disk, items);
          if (val?.slippageBps === 100 && !releaseW1Set) {
            events.push('set:w1-start');
            return new Promise<void>(resolve => {
              releaseW1Set = () => {
                events.push('set:w1-end');
                resolve();
              };
            });
          }
          events.push(`set:slippage=${val?.slippageBps}`);
          return Promise.resolve();
        }),
        remove: jest.fn(async () => undefined)
      };

      jest.doMock('lib/platform', () => ({
        ...jest.requireActual('lib/platform'),
        isExtension: () => false
      }));
      jest.doMock('lib/platform/storage-adapter', () => ({
        getStorageProvider: () => storageMock
      }));

      try {
        const { usePerpsStore: isoStore } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f77-perps' } as never });

        isoStore.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(releaseW1Set).toBeDefined();

        const getCallsBeforeHydrate = storageMock.get.mock.calls.length;
        const hydrateP = isoStore.getState().hydratePrefs();
        isoStore.getState().setSlippageBps(250);
        // Simulate stale pre-W2 disk until W2 commits
        disk[PERPS_PREFS_STORAGE_KEY] = { proMode: true, slippageBps: 100 };

        releaseW1Set();
        await hydrateP;

        expect(isoStore.getState().slippageBps).toBe(250);
        expect(events.indexOf('set:slippage=250')).toBeGreaterThan(-1);
        expect(storageMock.get.mock.calls.length).toBeGreaterThan(getCallsBeforeHydrate);
        expect(events.lastIndexOf(`get:${getCallCount}`)).toBeGreaterThan(events.indexOf('set:slippage=250'));
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('retains newer coalesced dirty mutations when earlier queued read or persist fails (F88)', async () => {
    await jest.isolateModulesAsync(async () => {
      const disk: Record<string, unknown> = {};
      const storageMock = {
        get: jest.fn(async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of keys) if (k in disk) out[k] = disk[k];
          return out;
        }),
        set: jest.fn(async (items: Record<string, unknown>) => {
          Object.assign(disk, items);
        }),
        remove: jest.fn(async () => undefined)
      };

      jest.doMock('lib/platform', () => ({
        ...jest.requireActual('lib/platform'),
        isExtension: () => false
      }));
      jest.doMock('lib/platform/storage-adapter', () => ({
        getStorageProvider: () => storageMock
      }));

      try {
        const { usePerpsStore: isoStore } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f88-perps' } as never });

        storageMock.get.mockRejectedValueOnce(new Error('transient M1 read failure'));
        isoStore.getState().setSlippageBps(100);
        isoStore.getState().setProMode(true);
        isoStore.getState().setSlippageBps(300);
        await isoStore.getState().hydratePrefs();

        expect(disk[PERPS_PREFS_STORAGE_KEY]).toMatchObject({
          proMode: true,
          slippageBps: 300
        });

        storageMock.set.mockRejectedValueOnce(new Error('transient M1 write failure'));
        isoStore.getState().setSlippageBps(150);
        isoStore.getState().setSlippageBps(425);
        await isoStore.getState().hydratePrefs();

        expect(disk[PERPS_PREFS_STORAGE_KEY]).toMatchObject({
          slippageBps: 425
        });
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('merges cross-tab onChanged during pre-hydration write and avoids prefsHydrated false dip on deletion (F89 / F91)', async () => {
    await jest.isolateModulesAsync(async () => {
      let extListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      const disk: Record<string, unknown> = {};
      let holdGet!: (val: Record<string, unknown>) => void;
      let holdNextGet = false;
      const storageMock = {
        local: {
          get: jest.fn(async (keys: string[]) => {
            if (holdNextGet) {
              holdNextGet = false;
              return new Promise<Record<string, unknown>>(resolve => {
                holdGet = resolve;
              });
            }
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in disk) out[k] = disk[k];
            return out;
          }),
          set: jest.fn(async (items: Record<string, unknown>) => {
            Object.assign(disk, items);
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

      jest.doMock('lib/platform', () => ({
        ...jest.requireActual('lib/platform'),
        isExtension: () => true
      }));
      jest.doMock('lib/platform/storage-adapter', () => ({
        getStorageProvider: () => storageMock.local
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: storageMock,
          runtime: { id: 'ext-perps-f89-f91', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePerpsStore: isoStore } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        isoWallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-f89-perps' } as never });

        storageMock.local.get.mockRejectedValueOnce(new Error('initial hydrate failed'));
        await isoStore.getState().hydratePrefs();
        expect(extListener).not.toBeNull();

        // F89: Suspended write get preserves concurrent cross-tab onChanged updates
        holdNextGet = true;
        isoStore.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(holdGet).toBeDefined();

        extListener!(
          {
            [PERPS_PREFS_STORAGE_KEY]: {
              newValue: { proMode: false, slippageBps: 333, acceptedTermsVersion: 'v-remote-perps' }
            }
          },
          'local'
        );
        holdGet({ [PERPS_PREFS_STORAGE_KEY]: { proMode: false, slippageBps: 50, acceptedTermsVersion: '' } });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(disk[PERPS_PREFS_STORAGE_KEY]).toMatchObject({
          proMode: true,
          slippageBps: 333,
          acceptedTermsVersion: 'v-remote-perps'
        });

        // F91: Suspended pre-deletion write + newValue: undefined never flashes prefsHydrated=false and never blocks hydratePrefs
        let releaseStalledGet!: (val: Record<string, unknown>) => void;
        isoStore.getState().resetPrefs();
        storageMock.local.get.mockRejectedValueOnce(new Error('leave prefsDiskHydrated false'));
        await isoStore.getState().hydratePrefs();

        const observedHydrated: boolean[] = [];
        const unsub = isoStore.subscribe(s => {
          observedHydrated.push(s.prefsHydrated);
        });

        storageMock.local.get.mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              releaseStalledGet = resolve;
            })
        );
        isoStore.getState().setSlippageBps(222);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(releaseStalledGet).toBeDefined();

        delete disk[PERPS_PREFS_STORAGE_KEY];
        extListener!({ [PERPS_PREFS_STORAGE_KEY]: { oldValue: { slippageBps: 333 }, newValue: undefined } }, 'local');
        unsub();
        expect(observedHydrated.some(v => v === false)).toBe(false);
        expect(isoStore.getState().prefsHydrated).toBe(true);
        expect(isoStore.getState().slippageBps).toBe(PERPS_SLIPPAGE_DEFAULT_BPS);

        // hydratePrefs resolves immediately even while releaseStalledGet has not settled yet
        await isoStore.getState().hydratePrefs();
        expect(isoStore.getState().prefsHydrated).toBe(true);

        // Enqueue post-deletion write W2 while superseded pre-deletion releaseStalledGet is still parked,
        // park W2 on storageMock.local.set, settle releaseStalledGet, and verify hydratePrefs still waits for W2.
        let releasePostDeleteSet!: () => void;
        storageMock.local.set.mockImplementationOnce(
          (items: Record<string, unknown>) =>
            new Promise<void>(resolve => {
              Object.assign(disk, items);
              releasePostDeleteSet = resolve;
            })
        );
        isoStore.getState().setSlippageBps(444);
        releaseStalledGet({});
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(releasePostDeleteSet).toBeDefined();

        let postDeleteHydrateFinished = false;
        const postDeleteHydrate = isoStore
          .getState()
          .hydratePrefs()
          .then(() => {
            postDeleteHydrateFinished = true;
          });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(postDeleteHydrateFinished).toBe(false);

        releasePostDeleteSet();
        await postDeleteHydrate;
        expect(postDeleteHydrateFinished).toBe(true);
        expect(isoStore.getState().slippageBps).toBe(444);
        expect(disk[PERPS_PREFS_STORAGE_KEY]).toMatchObject({ slippageBps: 444 });
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });
});
