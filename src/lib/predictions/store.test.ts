import { BADGE_STORAGE_KEY } from 'lib/badges/types';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { VAULT_KEY_PASSWORD_STORAGE_KEY } from 'lib/platform-auth/types';
import { WalletStatus } from 'lib/shared/types';
import { storageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

import {
  buildPredictionsPrefsStorageKey,
  computePredictionBurnerEquityUsd,
  type PredictionsStoreState,
  registerPredictionsWsResetHook,
  usePredictionsStore
} from './store';

const fixtureProtector = { [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a' };

function withProtector<T extends { get: (keys: string[]) => Promise<Record<string, unknown>> }>(provider: T) {
  return {
    ...provider,
    async get(keys: string[]) {
      const record = await provider.get(keys);
      return keys.includes(VAULT_KEY_PASSWORD_STORAGE_KEY) ? { ...fixtureProtector, ...record } : record;
    }
  };
}

describe('Predictions Zustand store', () => {
  beforeEach(async () => {
    await getStorageProvider().set(fixtureProtector);
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-pred-default' } as never
    });
    usePredictionsStore.getState().resetOnLock();
  });

  it('does not keep unscoped preference changes when the first storage read fails', async () => {
    const read = jest.spyOn(getStorageProvider(), 'get').mockRejectedValueOnce(new Error('storage unavailable'));
    try {
      usePredictionsStore.getState().setProMode(true);
      usePredictionsStore.getState().acceptTerms('v-unscoped');
      await usePredictionsStore
        .getState()
        .hydratePrefs({ accountPublicKey: 'acct-pred-default', networkScope: 'mainnet' });

      expect(usePredictionsStore.getState()).toMatchObject({
        prefsHydratedScopeKey: null,
        acceptedTermsVersion: undefined,
        proMode: false
      });
      await usePredictionsStore
        .getState()
        .hydratePrefs({ accountPublicKey: 'acct-pred-default', networkScope: 'mainnet' });
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(
        'predictions_prefs_v1:acct-pred-default:mainnet'
      );
    } finally {
      read.mockRestore();
    }
  });

  it('does not write a preference into a scope selected by a synchronous setter subscriber', async () => {
    const accountPublicKey = 'acct-pred-default';
    const provider = getStorageProvider();
    const read = jest.spyOn(provider, 'get').mockResolvedValue({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a' });
    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey, networkScope: 'mainnet' });
    const write = jest.spyOn(provider, 'set').mockResolvedValue(undefined);
    let switched: Promise<void> | undefined;
    const unsubscribe = usePredictionsStore.subscribe(state => {
      if (state.acceptedTermsVersion === 'v-old-scope') {
        switched = state.hydratePrefs({ accountPublicKey, networkScope: 'testnet' });
      }
    });
    try {
      usePredictionsStore.getState().acceptTerms('v-old-scope');
      expect(switched).toBeDefined();
      await switched;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(usePredictionsStore.getState().prefsScopeKey).toBe(
        buildPredictionsPrefsStorageKey(accountPublicKey, 'testnet')
      );
      expect(write).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      write.mockRestore();
      read.mockRestore();
    }
  });

  it('keeps newer same-burner consent from a reentrant setter subscriber', async () => {
    const provider = getStorageProvider();
    const read = jest.spyOn(provider, 'get').mockResolvedValue({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a' });
    const write = jest.spyOn(provider, 'set').mockResolvedValue(undefined);
    const scope = { accountPublicKey: 'acct-pred-default', networkScope: 'mainnet' };
    const key = buildPredictionsPrefsStorageKey(scope.accountPublicKey, scope.networkScope);
    const address = '0xaaa';
    await usePredictionsStore.getState().hydratePrefs(scope);
    const unsubscribe = usePredictionsStore.subscribe(state => {
      if (state.builderFeeConsentedByAddress[address] !== 5) return;
      unsubscribe();
      state.setBuilderFeeConsent(10, address);
    });
    try {
      usePredictionsStore.getState().setBuilderFeeConsent(5, address);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(write).toHaveBeenLastCalledWith({
        [key]: expect.objectContaining({ builderFeeConsentedByAddress: { [address]: 10 } })
      });
      expect(usePredictionsStore.getState().builderFeeConsentedByAddress[address]).toBe(10);
    } finally {
      unsubscribe();
      write.mockRestore();
      read.mockRestore();
    }
  });

  it('abandons an outer hydration after a synchronous reset reopens the same scope', async () => {
    const scope = { accountPublicKey: 'acct-pred-default', networkScope: 'mainnet' };
    const key = buildPredictionsPrefsStorageKey(scope.accountPublicKey, scope.networkScope);
    const read = jest.spyOn(getStorageProvider(), 'get').mockResolvedValue({
      [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a',
      [key]: { acceptedTermsVersion: 'v-current' }
    });
    let reopened: Promise<void> | undefined;
    const unsubscribe = usePredictionsStore.subscribe(state => {
      if (state.prefsScopeKey !== key) return;
      unsubscribe();
      state.resetOnLock();
      reopened = state.hydratePrefs(scope);
    });
    try {
      await usePredictionsStore.getState().hydratePrefs(scope);
      expect(reopened).toBeDefined();
      await reopened;
      expect(read).toHaveBeenCalledTimes(1);
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('v-current');
    } finally {
      unsubscribe();
      read.mockRestore();
    }
  });

  it.each(['preference update', 'vault deletion', 'read failure'])(
    'rejects stale cold hydration after a %s',
    async event => {
      await jest.isolateModulesAsync(async () => {
        const accountPublicKey = 'acct-cold-prefs';
        const scope = { accountPublicKey, networkScope: 'mainnet' };
        const key = buildPredictionsPrefsStorageKey(scope.accountPublicKey, scope.networkScope);
        const disk: Record<string, unknown> = { ...fixtureProtector, [key]: { acceptedTermsVersion: 'v-stale' } };
        const read = async (keys: string[]) => Object.fromEntries(keys.map(name => [name, disk[name]]));
        let release!: () => void;
        let started!: () => void;
        const held = new Promise<void>(resolve => {
          release = resolve;
        });
        const reading = new Promise<void>(resolve => {
          started = resolve;
        });
        const readPrefs = jest.fn(read);
        if (event === 'read failure') {
          readPrefs.mockRejectedValueOnce(new Error('temporary cold preference read failure'));
        } else {
          readPrefs.mockImplementationOnce(async keys => {
            const captured = await read(keys);
            started();
            await held;
            return captured;
          });
        }
        const storage = {
          get: (keys: string[]) => (keys.includes(key) ? readPrefs(keys) : read(keys)),
          set: jest.fn()
        };
        const addListener = jest.fn<
          unknown,
          [(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void]
        >();
        const notify = (changedKey: string, change: { oldValue?: unknown; newValue?: unknown }) =>
          addListener.mock.calls.forEach(([listener]) => listener({ [changedKey]: change }, 'local'));
        jest.doMock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => true }));
        jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));
        jest.doMock('webextension-polyfill', () => ({
          __esModule: true,
          default: {
            storage: { onChanged: { addListener } },
            runtime: { id: 'ext-pred-cold', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
          }
        }));
        try {
          const { usePredictionsStore: store } = await import('./store');
          const { useWalletStore: wallet } = await import('lib/store');
          wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: accountPublicKey } as never });
          const observedTerms: Array<string | undefined> = [];
          const unsubscribe = store.subscribe(state => observedTerms.push(state.acceptedTermsVersion));
          const verified = event === 'preference update';
          try {
            if (event === 'read failure') {
              await store.getState().hydratePrefs(scope);
            } else {
              const hydration = store.getState().hydratePrefs(scope);
              await reading;
              if (event === 'vault deletion') {
                delete disk[VAULT_KEY_PASSWORD_STORAGE_KEY];
                delete disk[key];
                notify(VAULT_KEY_PASSWORD_STORAGE_KEY, {
                  oldValue: fixtureProtector[VAULT_KEY_PASSWORD_STORAGE_KEY]
                });
              } else {
                disk[key] = { acceptedTermsVersion: 'v-current' };
                notify(key, { newValue: disk[key] });
              }
              release();
              await hydration;
            }
            if (!verified) store.getState().acceptTerms('v-unverified');
            expect(store.getState().prefsHydratedScopeKey).toBe(verified ? key : null);
            expect(store.getState().acceptedTermsVersion).toBe(verified ? 'v-current' : undefined);
            expect(observedTerms).not.toContain('v-stale');
            expect(storage.set).not.toHaveBeenCalled();
          } finally {
            unsubscribe();
          }
          store.getState().resetOnLock();
        } finally {
          release();
          jest.dontMock('lib/platform');
          jest.dontMock('lib/platform/storage-adapter');
          jest.dontMock('webextension-polyfill');
        }
      });
    }
  );

  it('rejects an extension preference write during a wipe before any deletion notification', async () => {
    await jest.isolateModulesAsync(async () => {
      const disk: Record<string, unknown> = { [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'vault-a' };
      const storage = {
        get: async (keys: string[]) => Object.fromEntries(keys.map(key => [key, disk[key]])),
        set: jest.fn(async (items: Record<string, unknown>) => {
          Object.assign(disk, items);
        })
      };
      jest.doMock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => true }));
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => storage }));
      const addListener = jest.fn<
        unknown,
        [(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void]
      >();
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: { onChanged: { addListener } },
          runtime: { id: 'ext-pred-wipe', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));
      try {
        const { usePredictionsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        const { inStorageTurn: turn } = await import('lib/miden/front/storage');
        const accountPublicKey = 'acct-extension-wipe';
        const key = buildPredictionsPrefsStorageKey(accountPublicKey, 'mainnet');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: accountPublicKey } as never });
        await store.getState().hydratePrefs({ accountPublicKey, networkScope: 'mainnet' });
        const listenerCount = addListener.mock.calls.length;

        const showExposure = () => {
          store.getState().applyBurnerSnapshot({
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '0',
            perpWithdrawableUsd: '12',
            perpAccountValueUsd: '12',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [],
            updatedAt: 100
          });
          expect(store.getState().hasAnyExposure).toBe(true);
        };
        const expectExposureCleared = () => {
          expect(store.getState().burnerSnapshots).toEqual({});
          expect(store.getState().hasAnyExposure).toBe(false);
        };

        showExposure();
        await turn(BADGE_STORAGE_KEY, async () => {
          delete disk[VAULT_KEY_PASSWORD_STORAGE_KEY];
          store.getState().acceptTerms('v-before-wipe');
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(disk[key]).toBeUndefined();
        expect(storage.set).not.toHaveBeenCalled();
        expect(store.getState().acceptedTermsVersion).toBeUndefined();
        expectExposureCleared();

        disk[VAULT_KEY_PASSWORD_STORAGE_KEY] = 'vault-b';
        await store.getState().hydratePrefs({ accountPublicKey, networkScope: 'mainnet' });
        showExposure();
        delete disk[VAULT_KEY_PASSWORD_STORAGE_KEY];
        await store.getState().hydratePrefs({ accountPublicKey, networkScope: 'testnet' });
        expectExposureCleared();

        disk[VAULT_KEY_PASSWORD_STORAGE_KEY] = 'vault-c';
        disk[key] = { acceptedTermsVersion: 'v-current-wallet' };
        await store.getState().hydratePrefs({ accountPublicKey, networkScope: 'mainnet' });
        expect(store.getState().acceptedTermsVersion).toBe('v-current-wallet');
        expect(addListener).toHaveBeenCalledTimes(listenerCount);
        showExposure();
        delete disk[VAULT_KEY_PASSWORD_STORAGE_KEY];
        for (const [notify] of addListener.mock.calls) {
          notify({ [VAULT_KEY_PASSWORD_STORAGE_KEY]: { oldValue: 'vault-c' } }, 'local');
        }
        expect(store.getState().acceptedTermsVersion).toBeUndefined();
        expect(store.getState().prefsScopeKey).toBeNull();
        expectExposureCleared();
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
        jest.dontMock('webextension-polyfill');
      }
    });
  });

  it('tracks non-zero share exposure, prefs, and invokes WS reset hooks on lock', () => {
    const wsResetSpy = jest.fn();
    const unsub = registerPredictionsWsResetHook(wsResetSpy);

    usePredictionsStore.getState().hydrateBurners([
      {
        index: 0,
        address: '0x1111111111111111111111111111111111111111',
        alias: 'Predictions 1',
        createdAt: 1
      }
    ]);
    expect(usePredictionsStore.getState().hasAnyExposure).toBe(false);

    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: '0x1111111111111111111111111111111111111111',
      userRole: 'user',
      activated: true,
      spotUsdcUsd: '0',
      perpWithdrawableUsd: '0',
      perpAccountValueUsd: '0',
      outcomeSharesValueUsd: '0',
      clearinghouse: null,
      spotBalances: [{ coin: '+50', token: 50, total: '10', hold: '0' }],
      holdings: [
        {
          outcomeId: 5,
          side: 0,
          encoding: 50,
          balanceCoin: '+50',
          coin: '#50',
          assetId: 100_000_050,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '0.6',
          marketValueUsd: '6.0000'
        }
      ],
      openOrders: [],
      updatedAt: 100
    });

    expect(usePredictionsStore.getState().hasAnyExposure).toBe(true);

    usePredictionsStore.getState().resetOnLock();
    expect(wsResetSpy).toHaveBeenCalledTimes(1);
    expect(usePredictionsStore.getState().hasAnyExposure).toBe(false);
    expect(usePredictionsStore.getState().burners).toEqual([]);
    unsub();
  });

  it('clears the session and calls the remaining reset hooks when a socket teardown fails', () => {
    const unsubscribeFailed = registerPredictionsWsResetHook(() => {
      throw new Error('Socket already closed');
    });
    const nextHook = jest.fn();
    const unsubscribeNext = registerPredictionsWsResetHook(nextHook);
    const store = usePredictionsStore.getState();
    store.setHydratedAccountPublicKey('account', 'https://api.example');
    store.setHasActiveTransfers(true);

    try {
      store.resetOnLock();
      expect(nextHook).toHaveBeenCalledTimes(1);
      expect(usePredictionsStore.getState()).toMatchObject({
        hydratedAccountPublicKey: null,
        hydratedApiUrl: null,
        hasActiveTransfers: false,
        hasAnyExposure: false
      });
    } finally {
      unsubscribeNext();
      unsubscribeFailed();
    }
  });

  it('keeps available equity components when a balance source has no finite amount', () => {
    expect(
      computePredictionBurnerEquityUsd({
        spotUsdcUsd: 'NaN',
        perpAccountValueUsd: '-3',
        outcomeSharesValueUsd: '5'
      })
    ).toBe(2);
    expect(
      computePredictionBurnerEquityUsd({
        spotUsdcUsd: '10',
        perpAccountValueUsd: 'NaN',
        outcomeSharesValueUsd: 'NaN'
      })
    ).toBe(10);
  });

  it('times a cold market snapshot without refreshing the stale order book', () => {
    const store = usePredictionsStore.getState();
    store.setFeedStale(true);
    const startedAt = Date.now();

    store.applyMarkets([], undefined, 'https://api.example');

    expect(usePredictionsStore.getState().lastMarketSnapshotAt).toBeGreaterThanOrEqual(startedAt);
    expect(usePredictionsStore.getState()).toMatchObject({ feedStale: true, lastMidUpdateAt: null });
    store.resetOnLock();
    expect(usePredictionsStore.getState().lastMarketSnapshotAt).toBeNull();
  });

  it.each([
    ['Yes', 0, '0.75', '7.5000', 17.5],
    ['No', 1, '0.25', '2.5000', 12.5]
  ] as const)(
    're-marks the %s holding when quotes update and clears markets on lock',
    (_label, side, px, value, total) => {
      const encoding = 50 + side;
      usePredictionsStore.getState().hydrateBurners([
        {
          index: 0,
          address: '0x1111111111111111111111111111111111111111',
          alias: 'Predictions 1',
          createdAt: 1
        }
      ]);
      usePredictionsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: '0x1111111111111111111111111111111111111111',
        userRole: 'user',
        activated: true,
        spotUsdcUsd: '10',
        perpWithdrawableUsd: '0',
        perpAccountValueUsd: '0',
        outcomeSharesValueUsd: '5.0000',
        clearinghouse: null,
        spotBalances: [{ coin: `+${encoding}`, token: encoding, total: '10', hold: '0' }],
        holdings: [
          {
            outcomeId: 5,
            side,
            encoding,
            balanceCoin: `+${encoding}`,
            coin: `#${encoding}`,
            assetId: 100_000_000 + encoding,
            shares: '10',
            holdShares: '0',
            availableShares: '10',
            markPx: '0.5',
            marketValueUsd: '5.0000'
          }
        ],
        openOrders: [],
        updatedAt: 100
      });

      const snapshotStartedAt = Date.now();
      usePredictionsStore.getState().applyMarkets(
        [
          {
            venue: 'hyperliquid-hip4',
            outcomeId: 5,
            title: 'Test outcome',
            shortLabel: 'Test',
            description: '',
            category: 'crypto',
            sideSpecs: [
              {
                side: 0,
                label: 'Yes',
                shortLabel: 'Yes',
                encoding: 50,
                coin: '#50',
                balanceCoin: '+50',
                assetId: 100_000_050
              },
              {
                side: 1,
                label: 'No',
                shortLabel: 'No',
                encoding: 51,
                coin: '#51',
                balanceCoin: '+51',
                assetId: 100_000_051
              }
            ],
            yesPx: '0.75',
            noPx: '0.25',
            prevYesPx: '0.5',
            change24hPct: 50,
            dayNtlVlm: '1000',
            midPx: '0.75',
            markPx: '0.75',
            settled: false
          }
        ],
        undefined,
        'https://api.example'
      );

      expect(usePredictionsStore.getState().marketsApiUrl).toBe('https://api.example');
      expect(usePredictionsStore.getState().lastMarketSnapshotAt).toBeGreaterThanOrEqual(snapshotStartedAt);
      expect(usePredictionsStore.getState().lastMidUpdateAt).toBeNull();
      const updatedSnap = usePredictionsStore.getState().burnerSnapshots[0]!;
      expect(updatedSnap.holdings[0]!.markPx).toBe(px);
      expect(updatedSnap.holdings[0]!.marketValueUsd).toBe(value);
      expect(updatedSnap.outcomeSharesValueUsd).toBe(value);
      expect(usePredictionsStore.getState().totalExposureUsd).toBe(total);

      usePredictionsStore.getState().resetOnLock();
      expect(usePredictionsStore.getState().markets).toEqual([]);
      expect(usePredictionsStore.getState().marketsApiUrl).toBeNull();
      expect(usePredictionsStore.getState().questionGroups).toEqual([]);
    }
  );

  it('requires an API source when applying catalog data', () => {
    const assertRequiresApiUrl: (undefined | null) & Parameters<PredictionsStoreState['applyMarkets']>[2] extends never
      ? true
      : never = true;
    expect(assertRequiresApiUrl).toBe(true);
  });

  it('re-marks holdings on applySettledOutcomes, computes unified equity, and scopes prefs across accounts', async () => {
    const storeMap: Record<string, unknown> = {};
    const chromeMock = {
      storage: {
        local: {
          get: jest.fn(async (keys: string[]) =>
            Object.fromEntries(keys.filter(k => k in storeMap).map(k => [k, storeMap[k]]))
          ),
          set: jest.fn(async (items: Record<string, unknown>) => {
            Object.assign(storeMap, items);
          }),
          remove: jest.fn(async () => undefined)
        }
      }
    };
    (globalThis as unknown as { chrome?: unknown }).chrome = chromeMock;

    usePredictionsStore.getState().hydrateBurners([
      {
        index: 0,
        address: '0x1111111111111111111111111111111111111111',
        alias: 'Predictions 1',
        createdAt: 1
      }
    ]);
    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: '0x1111111111111111111111111111111111111111',
      userRole: 'user',
      activated: true,
      spotUsdcUsd: '10',
      perpWithdrawableUsd: '0',
      perpAccountValueUsd: '25',
      outcomeSharesValueUsd: '6.0000',
      clearinghouse: null,
      spotBalances: [{ coin: '+50', token: 50, total: '10', hold: '0' }],
      holdings: [
        {
          outcomeId: 5,
          side: 0,
          encoding: 50,
          balanceCoin: '+50',
          coin: '#50',
          assetId: 100_000_050,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '0.6',
          marketValueUsd: '6.0000'
        }
      ],
      openOrders: [],
      updatedAt: 100
    });

    expect(computePredictionBurnerEquityUsd(usePredictionsStore.getState().burnerSnapshots[0]!)).toBe(41);
    expect(usePredictionsStore.getState().totalExposureUsd).toBe(41);

    // Late settledOutcomes arrival re-marks shares and updates totalExposureUsd
    usePredictionsStore.getState().applySettledOutcomes({
      5: { outcomeId: 5, settledPxBySide: ['1', '0'], settleFractionSide0: 1, winningSide: 0 }
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]!.holdings[0]!.marketValueUsd).toBe('10.0000');
    expect(usePredictionsStore.getState().totalExposureUsd).toBe(45);

    const settled = { ...usePredictionsStore.getState().settledOutcomes[5]!, settledAt: 200 };
    usePredictionsStore.getState().applySettledOutcomes({ 5: settled });
    const remarked = usePredictionsStore.getState().burnerSnapshots[0]!;
    expect(remarked.holdings[0]!.settled).toEqual(settled);
    expect(usePredictionsStore.getState().totalExposureUsd).toBe(45);

    usePredictionsStore.getState().applySettledOutcomes({ 5: settled });
    expect(usePredictionsStore.getState().burnerSnapshots[0]).toBe(remarked);

    // Scoped prefs isolation across accounts & networks + resetOnLock clearing
    expect(buildPredictionsPrefsStorageKey('AcctA', 'testnet')).toBe('predictions_prefs_v1:accta:testnet');
    expect(buildPredictionsPrefsStorageKey(null)).toBe('predictions_prefs_v1');
    expect(buildPredictionsPrefsStorageKey(' AcctA ', ' ')).toBe('predictions_prefs_v1:accta:default');

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'AcctA' } as never });
    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'AcctA', networkScope: 'testnet' });
    usePredictionsStore.getState().acceptTerms('v1');
    usePredictionsStore.getState().setProMode(true);
    usePredictionsStore.getState().setSlippageBps(200);
    usePredictionsStore.getState().setBuilderFeeConsent(10, '0x1111111111111111111111111111111111111111');
    usePredictionsStore.getState().setHasRestoredBurners(true);
    usePredictionsStore.getState().setHasActiveTransfers(true);
    await new Promise(resolve => setTimeout(resolve, 0));

    // Switching to Account B resets Account A prefs in memory
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'AcctB' } as never });
    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'AcctB', networkScope: 'testnet' });
    expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();
    expect(usePredictionsStore.getState().proMode).toBe(false);

    // Switching back to Account A restores saved Account A prefs
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'AcctA' } as never });
    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'AcctA', networkScope: 'testnet' });
    expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('v1');

    usePredictionsStore.getState().resetOnLock();
    expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();
  });

  it('re-marks applyBurnerSnapshot holdings against already-loaded markets/settledOutcomes and bumps sessionEpoch', () => {
    const epoch0 = usePredictionsStore.getState().sessionEpoch;
    expect(typeof epoch0).toBe('number');

    usePredictionsStore.getState().setHydratedAccountPublicKey('acct-1', 'https://api.example');
    const epoch1 = usePredictionsStore.getState().sessionEpoch;
    usePredictionsStore.getState().setHydratedAccountPublicKey('acct-2', 'https://api.example');
    const epoch2 = usePredictionsStore.getState().sessionEpoch;
    expect(epoch2).toBeGreaterThan(epoch1);

    usePredictionsStore.getState().resetOnLock();
    const epoch3 = usePredictionsStore.getState().sessionEpoch;
    expect(epoch3).toBeGreaterThan(epoch2);

    usePredictionsStore.getState().hydrateBurners([
      {
        index: 0,
        address: '0x1111111111111111111111111111111111111111',
        alias: 'Predictions 1',
        createdAt: 1
      }
    ]);
    usePredictionsStore.getState().applyMarkets(
      [
        {
          venue: 'hyperliquid-hip4',
          outcomeId: 5,
          title: 'Loaded Market 5',
          shortLabel: 'M5',
          description: '',
          category: 'crypto',
          sideSpecs: [
            {
              side: 0,
              label: 'Yes',
              shortLabel: 'Yes',
              encoding: 50,
              coin: '#50',
              balanceCoin: '+50',
              assetId: 100_000_050
            },
            {
              side: 1,
              label: 'No',
              shortLabel: 'No',
              encoding: 51,
              coin: '#51',
              balanceCoin: '+51',
              assetId: 100_000_051
            }
          ],
          yesPx: '0.72',
          noPx: '0.28',
          prevYesPx: '0.5',
          change24hPct: 44,
          dayNtlVlm: '100',
          midPx: '0.72',
          markPx: '0.72',
          settled: false
        }
      ],
      undefined,
      'https://api.example'
    );
    expect(usePredictionsStore.getState().marketsApiUrl).toBe('https://api.example');

    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: '0x1111111111111111111111111111111111111111',
      userRole: 'user',
      activated: true,
      spotUsdcUsd: '0',
      perpWithdrawableUsd: '0',
      perpAccountValueUsd: '0',
      outcomeSharesValueUsd: '5.0000',
      clearinghouse: null,
      spotBalances: [{ coin: '+50', token: 50, total: '10', hold: '0' }],
      holdings: [
        {
          outcomeId: 5,
          side: 0,
          encoding: 50,
          balanceCoin: '+50',
          coin: '#50',
          assetId: 100_000_050,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '0.5',
          marketValueUsd: '5.0000'
        }
      ],
      openOrders: [],
      updatedAt: 200
    });

    const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
    expect(snap.holdings[0]!.markPx).toBe('0.72');
    expect(snap.holdings[0]!.marketValueUsd).toBe('7.2000');
    expect(snap.outcomeSharesValueUsd).toBe('7.2000');
    expect(usePredictionsStore.getState().totalExposureUsd).toBe(7.2);

    // Mismatched cached markets from API A must not re-mark incoming API B snapshots or settlements.
    usePredictionsStore.getState().setHydratedAccountPublicKey('acct-cross', 'https://api-b.example');
    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: '0x1111111111111111111111111111111111111111',
      userRole: 'user',
      activated: true,
      spotUsdcUsd: '0',
      perpWithdrawableUsd: '0',
      perpAccountValueUsd: '0',
      outcomeSharesValueUsd: '2.5000',
      clearinghouse: null,
      spotBalances: [{ coin: '+50', token: 50, total: '10', hold: '0' }],
      holdings: [
        {
          outcomeId: 5,
          side: 0,
          encoding: 50,
          balanceCoin: '+50',
          coin: '#50',
          assetId: 100_000_050,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '0.25',
          marketValueUsd: '2.5000'
        }
      ],
      openOrders: [],
      updatedAt: 201
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]!.holdings[0]!.markPx).toBe('0.25');
    usePredictionsStore.getState().applySettledOutcomes({
      99: {
        outcomeId: 99,
        settledPxBySide: ['1', '0'],
        settleFractionSide0: 1,
        winningSide: 0
      }
    });
    expect(usePredictionsStore.getState().burnerSnapshots[0]!.holdings[0]!.markPx).toBe('0.25');

    // applyMarkets for API B must not re-mark API A snapshots or leak API A questionGroups when groups are omitted.
    const apiAGroup = { groupKey: 'g-a', title: 'Group A', outcomes: [] } as never;
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acct-cross-2', 'https://api-a.example');
    usePredictionsStore.getState().applyMarkets([], [apiAGroup], 'https://api-a.example');
    usePredictionsStore.getState().applyMarkets([], undefined, 'https://api-a.example');
    expect(usePredictionsStore.getState().questionGroups).toEqual([apiAGroup]);
    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: '0x1111111111111111111111111111111111111111',
      userRole: 'user',
      activated: true,
      spotUsdcUsd: '0',
      perpWithdrawableUsd: '0',
      perpAccountValueUsd: '0',
      outcomeSharesValueUsd: '2.5000',
      clearinghouse: null,
      spotBalances: [{ coin: '+50', token: 50, total: '10', hold: '0' }],
      holdings: [
        {
          outcomeId: 5,
          side: 0,
          encoding: 50,
          balanceCoin: '+50',
          coin: '#50',
          assetId: 100_000_050,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '0.25',
          marketValueUsd: '2.5000'
        }
      ],
      openOrders: [],
      updatedAt: 202
    });
    usePredictionsStore.getState().applyMarkets(
      [
        {
          venue: 'hyperliquid-hip4',
          outcomeId: 5,
          title: 'API B Market 5',
          shortLabel: 'B5',
          description: '',
          category: 'crypto',
          sideSpecs: [
            {
              side: 0,
              label: 'Yes',
              shortLabel: 'Yes',
              encoding: 50,
              coin: '#50',
              balanceCoin: '+50',
              assetId: 100_000_050
            },
            {
              side: 1,
              label: 'No',
              shortLabel: 'No',
              encoding: 51,
              coin: '#51',
              balanceCoin: '+51',
              assetId: 100_000_051
            }
          ],
          yesPx: '0.75',
          noPx: '0.25',
          prevYesPx: '0.5',
          change24hPct: 50,
          dayNtlVlm: '100',
          midPx: '0.75',
          markPx: '0.75',
          settled: false
        }
      ],
      undefined,
      'https://api-b.example'
    );
    expect(usePredictionsStore.getState().marketsApiUrl).toBe('https://api-b.example');
    expect(usePredictionsStore.getState().questionGroups).toEqual([]);
    expect(usePredictionsStore.getState().burnerSnapshots[0]!.holdings[0]!.markPx).toBe('0.25');
    expect(usePredictionsStore.getState().totalExposureUsd).toBe(2.5);

    // Same-API switch from API A -> API B when holdings actually re-mark (hydratedApiUrl === null) must also clear omitted API A groups.
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().applyMarkets([], [apiAGroup], 'https://api-a.example');
    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: '0x1111111111111111111111111111111111111111',
      userRole: 'user',
      activated: true,
      spotUsdcUsd: '0',
      perpWithdrawableUsd: '0',
      perpAccountValueUsd: '0',
      outcomeSharesValueUsd: '2.5000',
      clearinghouse: null,
      spotBalances: [{ coin: '+50', token: 50, total: '10', hold: '0' }],
      holdings: [
        {
          outcomeId: 5,
          side: 0,
          encoding: 50,
          balanceCoin: '+50',
          coin: '#50',
          assetId: 100_000_050,
          shares: '10',
          holdShares: '0',
          availableShares: '10',
          markPx: '0.25',
          marketValueUsd: '2.5000'
        }
      ],
      openOrders: [],
      updatedAt: 203
    });
    usePredictionsStore.getState().applyMarkets(
      [
        {
          venue: 'hyperliquid-hip4',
          outcomeId: 5,
          title: 'API B Market 5',
          shortLabel: 'B5',
          description: '',
          category: 'crypto',
          sideSpecs: [
            {
              side: 0,
              label: 'Yes',
              shortLabel: 'Yes',
              encoding: 50,
              coin: '#50',
              balanceCoin: '+50',
              assetId: 100_000_050
            },
            {
              side: 1,
              label: 'No',
              shortLabel: 'No',
              encoding: 51,
              coin: '#51',
              balanceCoin: '+51',
              assetId: 100_000_051
            }
          ],
          yesPx: '0.75',
          noPx: '0.25',
          prevYesPx: '0.5',
          change24hPct: 50,
          dayNtlVlm: '100',
          midPx: '0.75',
          markPx: '0.75',
          settled: false
        }
      ],
      undefined,
      'https://api-b.example'
    );
    expect(usePredictionsStore.getState().questionGroups).toEqual([]);
    expect(usePredictionsStore.getState().burnerSnapshots[0]!.holdings[0]!.markPx).toBe('0.75');
  });

  it('guards hydratePrefs against resetOnLock races, preserves concurrent mutations, and handles extension storage changes', async () => {
    const scopeKey = buildPredictionsPrefsStorageKey('AcctRace', 'testnet');
    let releaseRead!: (val: Record<string, unknown>) => void;
    let throwOnRead = false;
    const provider = getStorageProvider();
    const getSpy = jest.spyOn(provider, 'get').mockImplementation(() => {
      if (throwOnRead) return Promise.reject(new Error('storage offline'));
      return new Promise<Record<string, unknown>>(resolve => {
        releaseRead = value => resolve({ ...fixtureProtector, ...value });
      });
    });

    try {
      // 1. resetOnLock during in-flight hydratePrefs discards the stale read
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'AcctRace' } as never });
      const racePromise = usePredictionsStore
        .getState()
        .hydratePrefs({ accountPublicKey: 'AcctRace', networkScope: 'testnet' });
      await new Promise(resolve => setTimeout(resolve, 0));
      usePredictionsStore.getState().resetOnLock();
      releaseRead({ [scopeKey]: { acceptedTermsVersion: 'leaked', proMode: true } });
      await racePromise;
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();

      // 2. Concurrent mutation during in-flight hydratePrefs marks scope hydrated without clobbering mutated state
      const mutPromise = usePredictionsStore
        .getState()
        .hydratePrefs({ accountPublicKey: 'AcctRace', networkScope: 'testnet' });
      await new Promise(resolve => setTimeout(resolve, 0));
      usePredictionsStore.getState().acceptTerms('v-local');
      releaseRead({ [scopeKey]: { acceptedTermsVersion: 'v-disk', proMode: true } });
      await mutPromise;
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('v-local');
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(scopeKey);

      // 3. Storage read error leaves the current scope unconfirmed
      usePredictionsStore.getState().resetOnLock();
      throwOnRead = true;
      await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'AcctRace', networkScope: 'testnet' });
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBeNull();
      throwOnRead = false;
      usePredictionsStore.getState().resetOnLock();
    } finally {
      getSpy.mockRestore();
    }

    // 4. Extension browser.storage.onChanged normalizes incoming prefs and clears on removal
    let listener:
      | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
      | null = null;
    const extStorage = {
      local: {
        get: jest.fn(async () => ({})),
        set: jest.fn(async () => undefined),
        remove: jest.fn(async () => undefined)
      },
      onChanged: {
        addListener: jest.fn(
          (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
            listener = fn;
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
        getStorageProvider: () => withProtector(extStorage.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: extStorage,
          runtime: { id: 'ext-pred', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));
      const { usePredictionsStore: isolated, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
      const { useWalletStore: isoWallet } = await import('lib/store');
      const { WalletStatus: WS } = await import('lib/shared/types');
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'AcctExt' } as never });
      const k = buildKey('AcctExt', 'mainnet');
      await isolated.getState().hydratePrefs({ accountPublicKey: 'AcctExt', networkScope: 'mainnet' });
      expect(listener).not.toBeNull();
      listener!(
        {
          [k]: {
            newValue: {
              proMode: true,
              slippageBps: 150,
              builderFeeConsentedBps: 5,
              builderFeeConsentedByAddress: { '0xabc': 5, bad: 'nope' },
              acceptedTermsVersion: 'v2',
              hasRestoredBurners: true
            }
          }
        },
        'local'
      );
      expect(isolated.getState()).toMatchObject({
        prefsHydratedScopeKey: k,
        proMode: true,
        slippageBps: 150,
        builderFeeConsentedByAddress: { '0xabc': 5 },
        acceptedTermsVersion: 'v2',
        hasRestoredBurners: true
      });
      listener!({ [k]: { newValue: undefined } }, 'local');
      expect(isolated.getState()).toMatchObject({
        prefsHydratedScopeKey: k,
        proMode: false,
        acceptedTermsVersion: undefined
      });
    });

    // 5. Cross-tab browser.storage.onChanged survives stale suspended hydratePrefs read
    //    AND serialized writes + dirtyScalarKeys prevent earlier write onChanged echoes from clobbering concurrent local prefs
    let isolatedListener:
      | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
      | null = null;
    let releaseStaleRead!: (val: Record<string, unknown>) => void;
    let heldInitialRead = true;
    const raceDisk: Record<string, Record<string, unknown>> = {};
    let releaseSetCalls: Array<() => void> = [];
    const setPayloads: Array<Record<string, unknown>> = [];
    const raceStorage = {
      local: {
        get: jest.fn((keys: string[]) => {
          if (!heldInitialRead) {
            heldInitialRead = true;
            return new Promise<Record<string, unknown>>(resolve => {
              releaseStaleRead = resolve;
            });
          }
          const out: Record<string, unknown> = {};
          for (const key of keys) {
            if (key in raceDisk) out[key] = raceDisk[key];
          }
          return Promise.resolve(out);
        }),
        set: jest.fn((payload: Record<string, Record<string, unknown>>) => {
          Object.assign(raceDisk, payload);
          setPayloads.push(payload);
          return new Promise<void>(resolve => {
            releaseSetCalls.push(resolve);
          });
        }),
        remove: jest.fn(async () => undefined)
      },
      onChanged: {
        addListener: jest.fn(
          (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
            isolatedListener = fn;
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
        getStorageProvider: () => withProtector(raceStorage.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: raceStorage,
          runtime: { id: 'ext-pred-race', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      const { usePredictionsStore: isolatedRace, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
      const { useWalletStore: isoWallet } = await import('lib/store');
      const { WalletStatus: WS } = await import('lib/shared/types');
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'AcctExtRace' } as never });
      const k = buildKey('AcctExtRace', 'testnet');
      await isolatedRace.getState().hydratePrefs({ accountPublicKey: 'AcctExtRace', networkScope: 'mainnet' });
      heldInitialRead = false;
      raceStorage.local.get.mockClear();
      const hydratePromise = isolatedRace
        .getState()
        .hydratePrefs({ accountPublicKey: 'AcctExtRace', networkScope: 'testnet' });
      for (let i = 0; i < 6 && (!isolatedListener || raceStorage.local.get.mock.calls.length === 0); i += 1) {
        await Promise.resolve();
      }
      expect(isolatedListener).not.toBeNull();

      const seedCrossTab = {
        proMode: true,
        slippageBps: 125,
        builderFeeConsentedBps: 0,
        builderFeeConsentedByAddress: {},
        acceptedTermsVersion: 'v-cross-tab',
        hasRestoredBurners: false
      };
      raceDisk[k] = seedCrossTab;
      isolatedListener!({ [k]: { newValue: seedCrossTab } }, 'local');
      releaseStaleRead({ [k]: { proMode: false, slippageBps: 100, acceptedTermsVersion: undefined } });
      await hydratePromise;

      expect(isolatedRace.getState()).toMatchObject({
        prefsHydratedScopeKey: k,
        proMode: true,
        slippageBps: 125,
        acceptedTermsVersion: 'v-cross-tab'
      });

      // Consecutive mutations while first storage.local.set is in flight
      isolatedRace.getState().setProMode(false);
      for (let i = 0; i < 12 && raceStorage.local.set.mock.calls.length === 0; i += 1) {
        await Promise.resolve();
      }
      expect(raceStorage.local.set).toHaveBeenCalledTimes(1);

      isolatedRace.getState().acceptTerms('v-local-2');
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      // Second mutation must wait in the sequential write chain rather than racing concurrently!
      expect(raceStorage.local.set).toHaveBeenCalledTimes(1);

      // Earlier write echo from storage.onChanged must NOT revert acceptedTermsVersion back to v-cross-tab
      isolatedListener!(
        {
          [k]: {
            newValue: {
              proMode: false,
              slippageBps: 125,
              builderFeeConsentedBps: 0,
              builderFeeConsentedByAddress: {},
              acceptedTermsVersion: 'v-cross-tab',
              hasRestoredBurners: false
            }
          }
        },
        'local'
      );
      expect(isolatedRace.getState().proMode).toBe(false);
      expect(isolatedRace.getState().acceptedTermsVersion).toBe('v-local-2');

      releaseSetCalls.shift()!();
      for (let i = 0; i < 12 && releaseSetCalls.length === 0; i += 1) {
        await Promise.resolve();
      }
      expect(raceStorage.local.set).toHaveBeenCalledTimes(2);
      releaseSetCalls.shift()!();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      const lastSaved = (setPayloads.at(-1) as Record<string, Record<string, unknown>>)[k]!;
      expect(lastSaved).toMatchObject({
        proMode: false,
        slippageBps: 125,
        acceptedTermsVersion: 'v-local-2'
      });
    });
  });

  it('preserves untouched persisted prefs on pre-hydration/concurrent writes, cancels queued writes on onChanged deletion, and recovers from failed writes', async () => {
    let listener:
      | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
      | null = null;
    const disk: Record<string, Record<string, unknown>> = {};
    let releaseHydrateGet: ((val: Record<string, unknown>) => void) | null = null;
    let blockNextGet = false;
    let failNextSet = false;
    let releaseQueuedSet: (() => void) | null = null;
    let holdNextSet = false;
    let commitBeforeHold = false;

    const extStorage = {
      local: {
        get: jest.fn((keys: string[]) => {
          if (blockNextGet) {
            blockNextGet = false;
            return new Promise<Record<string, unknown>>(resolve => {
              releaseHydrateGet = resolve;
            });
          }
          const out: Record<string, unknown> = {};
          for (const key of keys) {
            if (key in disk) out[key] = disk[key];
          }
          return Promise.resolve(out);
        }),
        set: jest.fn(async (items: Record<string, Record<string, unknown>>) => {
          if (holdNextSet) {
            holdNextSet = false;
            const committedFirst = commitBeforeHold;
            commitBeforeHold = false;
            if (committedFirst) {
              for (const [k, v] of Object.entries(items)) {
                disk[k] = v;
              }
            }
            await new Promise<void>(resolve => {
              releaseQueuedSet = resolve;
            });
            if (committedFirst) return;
          }
          if (failNextSet) {
            failNextSet = false;
            throw new Error('transient storage write failure');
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
            listener = fn;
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
        getStorageProvider: () => withProtector(extStorage.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: extStorage,
          runtime: { id: 'ext-pred-f33', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      const { usePredictionsStore: store, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
      const { useWalletStore: isoWallet } = await import('lib/store');
      const { WalletStatus: WS } = await import('lib/shared/types');
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'AcctParity' } as never });
      const k = buildKey('AcctParity', 'mainnet');
      await store.getState().hydratePrefs({ accountPublicKey: 'AcctParity', networkScope: 'testnet' });
      disk[k] = {
        proMode: false,
        slippageBps: 250,
        builderFeeConsentedBps: 7,
        builderFeeConsentedByAddress: { '0xabc': 7 },
        acceptedTermsVersion: 'v-disk',
        hasRestoredBurners: true
      };

      // 1. Pre-hydration mutation while hydratePrefs get() is suspended preserves all non-dirty persisted fields in both memory and disk.
      blockNextGet = true;
      const hydratePending = store.getState().hydratePrefs({ accountPublicKey: 'AcctParity', networkScope: 'mainnet' });
      await Promise.resolve();
      store.getState().setProMode(true);
      await Promise.resolve();
      releaseHydrateGet!(disk[k] ? { [k]: disk[k] } : {});
      await hydratePending;
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(store.getState()).toMatchObject({
        prefsHydratedScopeKey: k,
        proMode: true,
        slippageBps: 250,
        builderFeeConsentedBps: 7,
        builderFeeConsentedByAddress: { '0xabc': 7 },
        acceptedTermsVersion: 'v-disk',
        hasRestoredBurners: true
      });
      expect(disk[k]).toMatchObject({
        proMode: true,
        slippageBps: 250,
        builderFeeConsentedBps: 7,
        builderFeeConsentedByAddress: { '0xabc': 7 },
        acceptedTermsVersion: 'v-disk',
        hasRestoredBurners: true
      });

      // 2. Mutating with no hydrated scope must never persist to unscoped storage key.
      store.getState().resetOnLock();
      const setCountBeforeUnscoped = extStorage.local.set.mock.calls.length;
      store.getState().setProMode(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(extStorage.local.set.mock.calls.length).toBe(setCountBeforeUnscoped);

      // Re-hydrate for scope deletion & failure tests.
      await store.getState().hydratePrefs({ accountPublicKey: 'AcctParity', networkScope: 'mainnet' });
      expect(listener).not.toBeNull();

      // 3. Failed storage write must not leave dirty keys permanently blocking onChanged updates.
      failNextSet = true;
      store.getState().setSlippageBps(333);
      await new Promise(resolve => setTimeout(resolve, 0));
      listener!({ [k]: { newValue: { ...disk[k], slippageBps: 444 } } }, 'local');
      expect(store.getState().slippageBps).toBe(444);

      // 4. External key deletion (newValue === undefined) bumps writeEpoch/clears dirty keys and cancels queued pre-wipe writes.
      holdNextSet = true;
      commitBeforeHold = true;
      releaseQueuedSet = null;
      store.getState().setSlippageBps(555);
      for (let i = 0; i < 10 && !releaseQueuedSet; i += 1) {
        await Promise.resolve();
      }
      expect(releaseQueuedSet).not.toBeNull();
      const setCountBeforeQueue = extStorage.local.set.mock.calls.length;
      store.getState().acceptTerms('v-should-cancel-1');
      store.getState().setProMode(false);
      await Promise.resolve();
      delete disk[k];
      listener!({ [k]: { newValue: undefined } }, 'local');
      expect(store.getState().acceptedTermsVersion).toBeUndefined();
      expect(store.getState().proMode).toBe(false);
      releaseQueuedSet!();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(extStorage.local.set.mock.calls.length).toBe(setCountBeforeQueue);
      expect(disk[k]).toBeUndefined();
      expect(store.getState().acceptedTermsVersion).toBeUndefined();

      // 4b. External deletion during suspended pre-write storage.get() cancels write cleanly with zero set calls.
      blockNextGet = true;
      releaseHydrateGet = null;
      store.getState().acceptTerms('v-cancel-during-get');
      for (let i = 0; i < 10 && !releaseHydrateGet; i += 1) {
        await Promise.resolve();
      }
      expect(releaseHydrateGet).not.toBeNull();
      const setCountBeforeGetDelete = extStorage.local.set.mock.calls.length;
      delete disk[k];
      listener!({ [k]: { newValue: undefined } }, 'local');
      releaseHydrateGet!({ [k]: { proMode: true, acceptedTermsVersion: 'v-stale-before-wipe' } });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(extStorage.local.set.mock.calls.length).toBe(setCountBeforeGetDelete);
      expect(disk[k]).toBeUndefined();
      expect(store.getState().acceptedTermsVersion).toBeUndefined();

      // 5. Pre-hydration storage.get rejection inside mutateAndPersistPrefs aborts instead of overwriting disk with DEFAULT_PREFS.
      store.getState().resetOnLock();
      const setCallsBeforeReadFail = extStorage.local.set.mock.calls.length;
      extStorage.local.get.mockRejectedValueOnce(new Error('read offline'));
      store.setState({ prefsScopeKey: k, prefsHydratedScopeKey: null });
      store.getState().setProMode(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(extStorage.local.set.mock.calls.length).toBe(setCallsBeforeReadFail);

      // 6. Switching network scope A -> B -> A bumps activePrefsEpoch so slow stale scope-A read V1 cannot overwrite V2.
      store.getState().resetOnLock();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'AcctRoundTrip' } as never });
      const scopeA = buildKey('AcctRoundTrip', 'testnet');
      const scopeB = buildKey('AcctRoundTrip', 'mainnet');
      disk[scopeA] = { proMode: false, acceptedTermsVersion: 'v1-stale', slippageBps: 100 };
      disk[scopeB] = { proMode: true, acceptedTermsVersion: 'v2-b', slippageBps: 150 };
      let releaseStaleScopeA!: (val: Record<string, unknown>) => void;
      extStorage.local.get.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>(resolve => {
            releaseStaleScopeA = resolve;
          })
      );
      const staleHydrateA = store
        .getState()
        .hydratePrefs({ accountPublicKey: 'AcctRoundTrip', networkScope: 'testnet' });
      await Promise.resolve();
      await store.getState().hydratePrefs({ accountPublicKey: 'AcctRoundTrip', networkScope: 'mainnet' });
      disk[scopeA] = { proMode: true, acceptedTermsVersion: 'v2-fresh', slippageBps: 300 };
      await store.getState().hydratePrefs({ accountPublicKey: 'AcctRoundTrip', networkScope: 'testnet' });
      expect(store.getState().acceptedTermsVersion).toBe('v2-fresh');
      releaseStaleScopeA({ [scopeA]: { proMode: false, acceptedTermsVersion: 'v1-stale', slippageBps: 100 } });
      await staleHydrateA;
      expect(store.getState()).toMatchObject({
        prefsScopeKey: scopeA,
        acceptedTermsVersion: 'v2-fresh',
        proMode: true,
        slippageBps: 300
      });

      // 7. Failed hydration leaves readiness unset and still permits locked write recovery.
      store.getState().resetOnLock();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'AcctRetry' } as never });
      const retryScope = buildKey('AcctRetry', 'mainnet');
      const persistedRetryPrefs = {
        proMode: false,
        slippageBps: 275,
        builderFeeConsentedBps: 12,
        builderFeeConsentedByAddress: { '0xdef': 12 },
        acceptedTermsVersion: 'v-persist-keep',
        hasRestoredBurners: true
      };
      disk[retryScope] = persistedRetryPrefs;
      extStorage.local.get.mockRejectedValueOnce(new Error('hydrate read failed'));
      await store.getState().hydratePrefs({ accountPublicKey: 'AcctRetry', networkScope: 'mainnet' });
      expect(store.getState().prefsHydratedScopeKey).toBeNull();

      // Single-field mutation while storage still rejects must NOT overwrite disk with defaults.
      const setCountBeforeRetryFail = extStorage.local.set.mock.calls.length;
      extStorage.local.get.mockRejectedValueOnce(new Error('mutation read failed'));
      store.getState().setProMode(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(extStorage.local.set.mock.calls.length).toBe(setCountBeforeRetryFail);
      expect(disk[retryScope]).toMatchObject({ acceptedTermsVersion: 'v-persist-keep', hasRestoredBurners: true });

      // Single-field mutation once storage recovers merges disk instead of losing persisted fields, and retry hydratePrefs reloads disk.
      store.getState().setProMode(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(disk[retryScope]).toMatchObject({
        proMode: true,
        slippageBps: 275,
        builderFeeConsentedBps: 12,
        acceptedTermsVersion: 'v-persist-keep',
        hasRestoredBurners: true
      });

      store.getState().resetOnLock();
      extStorage.local.get.mockRejectedValueOnce(new Error('transient hydrate failure'));
      await store.getState().hydratePrefs({ accountPublicKey: 'AcctRetry', networkScope: 'mainnet' });
      await store.getState().hydratePrefs({ accountPublicKey: 'AcctRetry', networkScope: 'mainnet' });
      expect(store.getState()).toMatchObject({
        proMode: true,
        slippageBps: 275,
        acceptedTermsVersion: 'v-persist-keep',
        hasRestoredBurners: true
      });
    });

    // 8. hydratePrefs() awaits extension storage.onChanged listener attachment BEFORE calling storage.get() and retries after transient listener setup error.
    await jest.isolateModulesAsync(async () => {
      let isExt = false;
      let failStorageOnce = true;
      let holdSecondGet = false;
      const events: string[] = [];
      let attachedListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      let releaseSecondGet!: (val: Record<string, unknown>) => void;
      const deferredExtStorage = {
        local: {
          get: jest.fn(() => {
            events.push('get');
            if (holdSecondGet) {
              holdSecondGet = false;
              return new Promise<Record<string, unknown>>(resolve => {
                releaseSecondGet = resolve;
              });
            }
            return Promise.resolve({});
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
        getStorageProvider: () => withProtector(deferredExtStorage.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          get storage() {
            if (failStorageOnce) {
              failStorageOnce = false;
              throw new Error('transient storage attach error');
            }
            return deferredExtStorage;
          },
          runtime: { id: 'ext-deferred-pred', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      const { usePredictionsStore: deferredPred, buildPredictionsPrefsStorageKey: buildWaitKey } =
        await import('./store');
      const { useWalletStore: isoWallet } = await import('lib/store');
      const { WalletStatus: WS } = await import('lib/shared/types');
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'AcctExtFail' } as never });
      isExt = true;
      await deferredPred.getState().hydratePrefs({ accountPublicKey: 'AcctExtFail', networkScope: 'mainnet' });
      expect(events).toEqual(['get']);
      expect(attachedListener).toBeNull();

      events.length = 0;
      deferredPred.getState().resetOnLock();
      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'AcctExtWait' } as never });
      holdSecondGet = true;
      const scopeKey = buildWaitKey('AcctExtWait', 'mainnet');
      const hydratePending = deferredPred
        .getState()
        .hydratePrefs({ accountPublicKey: 'AcctExtWait', networkScope: 'mainnet' });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(events).toEqual(['addListener', 'get']);
      expect(attachedListener).not.toBeNull();

      attachedListener!({ [scopeKey]: { newValue: { proMode: true, acceptedTermsVersion: 'v-pred-cross' } } }, 'local');
      releaseSecondGet({ [scopeKey]: { proMode: false, acceptedTermsVersion: 'v-pred-stale' } });
      await hydratePending;
      expect(deferredPred.getState()).toMatchObject({
        prefsHydratedScopeKey: scopeKey,
        proMode: true,
        acceptedTermsVersion: 'v-pred-cross'
      });
      expect(deferredExtStorage.onChanged.addListener).toHaveBeenCalledTimes(1);
    });
  });

  it('rejects unscoped PREDICTIONS_PREFS_STORAGE_KEY hydration/onChanged and clears markets on endpoint switch', async () => {
    await jest.isolateModulesAsync(async () => {
      const endpointListenerRef: { current: (() => void) | null } = { current: null };
      const extListenerRef: {
        current:
          | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
          | null;
      } = { current: null };
      const disk: Record<string, unknown> = {
        predictions_prefs_v1: {
          proMode: true,
          slippageBps: 333,
          builderFeeConsentedBps: 11,
          acceptedTermsVersion: 'v-legacy-unscoped',
          hasRestoredBurners: true
        }
      };
      const extStorage = {
        local: {
          get: jest.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in disk) out[k] = disk[k];
            return out;
          }),
          set: jest.fn(async () => undefined),
          remove: jest.fn(async () => undefined)
        },
        onChanged: {
          addListener: jest.fn(
            (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
              extListenerRef.current = fn;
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
        getStorageProvider: () => withProtector(extStorage.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: extStorage,
          runtime: { id: 'ext-pred-f61', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));
      jest.doMock('lib/miden-chain/effective-endpoints', () => ({
        ...jest.requireActual('lib/miden-chain/effective-endpoints'),
        subscribeEffectiveEndpoints: jest.fn((fn: () => void) => {
          endpointListenerRef.current = fn;
          return () => {
            endpointListenerRef.current = null;
          };
        })
      }));

      const { usePredictionsStore: isoPred } = await import('./store');
      const { useWalletStore: isoPredWallet } = await import('lib/store');
      const { WalletStatus: PredWalletStatus } = await import('lib/shared/types');
      const { storageCleared: isoStorageCleared } = await import('lib/storage-cleared');

      // Verify Idle+null fails closed before testing Ready+account rejection of unscoped key.
      extStorage.local.get.mockClear();
      await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-idle-fail', networkScope: 'testnet' });
      isoPred.getState().setProMode(true);
      expect(extStorage.local.get).not.toHaveBeenCalled();
      expect(isoPred.getState().proMode).toBe(false);
      expect(isoPred.getState().prefsScopeKey).toBeNull();
      extListenerRef.current!(
        { 'predictions_prefs_v1:acct-idle-fail:testnet': { newValue: { proMode: true, acceptedTermsVersion: 'v1' } } },
        'local'
      );
      expect(isoPred.getState().proMode).toBe(false);

      isoPredWallet.setState({
        status: PredWalletStatus.Ready,
        currentAccount: { publicKey: 'acct-pred-unscoped-check' } as never
      });
      await isoPred.getState().hydratePrefs();
      await isoPred.getState().hydratePrefs({ accountPublicKey: null });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(extStorage.local.get).not.toHaveBeenCalled();
      expect(isoPred.getState().prefsScopeKey).toBeNull();
      expect(isoPred.getState().prefsHydratedScopeKey).toBeNull();
      expect(isoPred.getState().acceptedTermsVersion).toBeUndefined();

      expect(extListenerRef.current).not.toBeNull();
      extListenerRef.current!({ predictions_prefs_v1: { newValue: { acceptedTermsVersion: 'v-bad' } } }, 'local');
      isoPred.setState({ prefsScopeKey: 'predictions_prefs_v1' });
      extListenerRef.current!({ predictions_prefs_v1: { newValue: { acceptedTermsVersion: 'v-bad' } } }, 'local');
      expect(isoPred.getState().acceptedTermsVersion).toBeUndefined();

      isoPred.getState().applyMarkets([{ outcomeId: 101 } as never], [], 'https://pred-a.example');
      expect(isoPred.getState().marketsApiUrl).toBe('https://pred-a.example');
      expect(endpointListenerRef.current).not.toBeNull();
      const resetGenBeforeEndpoint = isoPred.getState().resetGeneration;
      endpointListenerRef.current!();
      expect(isoPred.getState().markets).toEqual([]);
      expect(isoPred.getState().marketsApiUrl).toBeNull();
      expect(isoPred.getState().resetGeneration).toBe(resetGenBeforeEndpoint + 1);

      isoStorageCleared();
      expect(isoPred.getState().resetGeneration).toBe(resetGenBeforeEndpoint + 2);
      const beforeStorageClear = usePredictionsStore.getState().resetGeneration;
      storageCleared();
      expect(usePredictionsStore.getState().resetGeneration).toBe(beforeStorageClear + 1);
    });
  });

  it('retries failed extension listener attach on same-scope hydratePrefs and rejects mismatched account scopes (F71 / F75)', async () => {
    await jest.isolateModulesAsync(async () => {
      let mode: 'throw' | 'no-onchanged' | 'ok' = 'throw';
      let capturedListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      const disk: Record<string, unknown> = {
        'predictions_prefs_v1:acct-f71:mainnet': { acceptedTermsVersion: 'v-init', proMode: false },
        'predictions_prefs_v1:acct-other:testnet': { acceptedTermsVersion: 'v-secret', proMode: true }
      };
      const storageMock = {
        local: {
          get: jest.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in disk) out[k] = disk[k];
            return out;
          }),
          set: jest.fn(async () => undefined),
          remove: jest.fn(async () => undefined)
        },
        onChanged: {
          addListener: jest.fn(
            (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
              capturedListener = fn;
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
        getStorageProvider: () => withProtector(storageMock.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          get storage() {
            if (mode === 'throw') throw new Error('polyfill transiently unavailable');
            if (mode === 'no-onchanged') return { local: storageMock.local };
            return storageMock;
          },
          runtime: { id: 'ext-pred-f71', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
      const { useWalletStore: isoWallet } = await import('lib/store');
      const { WalletStatus: WS } = await import('lib/shared/types');

      isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f71' } as never });
      await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f71', networkScope: 'mainnet' });
      expect(isoPred.getState().prefsHydratedScopeKey).toBe(buildKey('acct-f71', 'mainnet'));
      expect(storageMock.onChanged.addListener).not.toHaveBeenCalled();

      // Calling hydratePrefs again with browser.storage lacking onChanged keeps attached=false cleanly.
      mode = 'no-onchanged';
      await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f71', networkScope: 'mainnet' });
      expect(storageMock.onChanged.addListener).not.toHaveBeenCalled();

      // Once onChanged becomes available, calling hydratePrefs for the SAME scope attaches without resetOnLock.
      mode = 'ok';
      const scopeKey = buildKey('acct-f71', 'mainnet');
      disk[scopeKey] = { acceptedTermsVersion: 'v-new', proMode: false };
      storageMock.local.get.mockRejectedValueOnce(new Error('first read after listener attach failed'));
      await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f71', networkScope: 'mainnet' });
      expect(isoPred.getState().prefsHydratedScopeKey).toBeNull();
      await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f71', networkScope: 'mainnet' });
      expect(isoPred.getState().prefsHydratedScopeKey).toBe(scopeKey);
      expect(isoPred.getState().acceptedTermsVersion).toBe('v-new');
      expect(storageMock.onChanged.addListener).toHaveBeenCalledTimes(1);
      expect(capturedListener).not.toBeNull();
      capturedListener!(
        { [buildKey('acct-f71', 'mainnet')]: { newValue: { acceptedTermsVersion: 'v-cross', proMode: true } } },
        'local'
      );
      expect(isoPred.getState().proMode).toBe(true);
      expect(isoPred.getState().acceptedTermsVersion).toBe('v-cross');

      // Mismatched account scope (acct-other while wallet active account is acct-f71) is rejected cleanly.
      await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-other', networkScope: 'testnet' });
      expect(isoPred.getState().prefsScopeKey).toBe(buildKey('acct-f71', 'mainnet'));
      expect(isoPred.getState().acceptedTermsVersion).toBe('v-cross');

      // Non-hydrate boundaries (mutateAndPersistPrefs & onChanged) must also reject stale-account prefsScopeKey (F78).
      const keyF71 = buildKey('acct-f71', 'mainnet');
      storageMock.local.set.mockClear();
      isoPred.setState({ prefsScopeKey: keyF71, prefsHydratedScopeKey: keyF71, slippageBps: 100 });
      // Simulate stale prefsScopeKey left pointing to acct-f71 after wallet currentAccount became acct-other without store reset
      const walletSpy = jest.spyOn(isoWallet, 'getState').mockReturnValue({
        ...isoWallet.getState(),
        status: WS.Ready,
        currentAccount: { publicKey: 'acct-other' } as never
      });
      try {
        isoPred.getState().setSlippageBps(444);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(storageMock.local.set).not.toHaveBeenCalled();
        expect(isoPred.getState().slippageBps).toBe(100);
        capturedListener!({ [keyF71]: { newValue: { slippageBps: 999, acceptedTermsVersion: 'leaked' } } }, 'local');
        expect(isoPred.getState().slippageBps).toBe(100);
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-cross');

        // Also cover async writeChain mismatch guard (F87 / F78 / F90):
        // (1) Pre-storage.get abort (hydrated queue barrier -> switch wallet before second write starts)
        walletSpy.mockRestore();
        let releaseBarrier!: () => void;
        storageMock.local.set.mockImplementationOnce(
          () =>
            new Promise<undefined>(resolve => {
              releaseBarrier = () => resolve(undefined);
            })
        );
        isoPred.setState({ prefsScopeKey: keyF71, prefsHydratedScopeKey: keyF71, slippageBps: 100 });
        isoPred.getState().setProMode(false);
        isoPred.getState().setSlippageBps(222);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(releaseBarrier).toBeDefined();
        const preGetSwitchSpy = jest.spyOn(isoWallet, 'getState').mockReturnValue({
          ...isoWallet.getState(),
          status: WS.Ready,
          currentAccount: { publicKey: 'acct-other' } as never
        });
        try {
          releaseBarrier();
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(storageMock.local.set).toHaveBeenCalledTimes(1);
        } finally {
          preGetSwitchSpy.mockRestore();
        }
        // After restoring acct-f71, dirtyPrefKeys must have been cleared so onChanged updates slippageBps.
        capturedListener!({ [keyF71]: { newValue: { slippageBps: 555 } } }, 'local');
        expect(isoPred.getState().slippageBps).toBe(555);

        // (2) Post-storage.get abort: enqueue while active on acct-f71, switch before storage.set
        storageMock.local.set.mockClear();
        let holdAsyncWriteGet!: (val: Record<string, unknown>) => void;
        storageMock.local.get.mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              holdAsyncWriteGet = resolve;
            })
        );
        isoPred.setState({ prefsScopeKey: keyF71, prefsHydratedScopeKey: null, slippageBps: 100 });
        isoPred.getState().setSlippageBps(333);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(holdAsyncWriteGet).toBeDefined();
        const midWriteWalletSpy = jest.spyOn(isoWallet, 'getState').mockReturnValue({
          ...isoWallet.getState(),
          status: WS.Ready,
          currentAccount: { publicKey: 'acct-other' } as never
        });
        try {
          holdAsyncWriteGet({ [keyF71]: { slippageBps: 100 } });
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(storageMock.local.set).not.toHaveBeenCalled();
        } finally {
          midWriteWalletSpy.mockRestore();
        }
        // Restoring acct-f71 must allow subsequent onChanged events to update slippageBps (clearSettledDirtyPrefs).
        capturedListener!({ [keyF71]: { newValue: { slippageBps: 777 } } }, 'local');
        expect(isoPred.getState().slippageBps).toBe(777);
      } finally {
        walletSpy.mockRestore();
      }
    });
  });

  it('drains chained writes queued during writeChain drain before snapshotting keySeqSnapshot in hydratePrefs (F77)', async () => {
    await jest.isolateModulesAsync(async () => {
      let releaseW1!: () => void;
      let holdSecondGet = false;
      let releaseHydrateGet!: (val: Record<string, unknown>) => void;
      let getCount = 0;
      const events: string[] = [];
      const disk: Record<string, unknown> = {};
      const storageMock = {
        get: jest.fn((keys: string[]) => {
          getCount += 1;
          events.push(`get:${getCount}`);
          if (holdSecondGet) {
            holdSecondGet = false;
            return new Promise<Record<string, unknown>>(resolve => {
              releaseHydrateGet = resolve;
            });
          }
          const out: Record<string, unknown> = {};
          for (const k of keys) if (k in disk) out[k] = disk[k];
          return Promise.resolve(out);
        }),
        set: jest.fn((items: Record<string, unknown>) => {
          const vals = Object.values(items)[0] as { proMode?: boolean; slippageBps?: number };
          Object.assign(disk, items);
          if (vals?.proMode === true && vals?.slippageBps !== 250 && !releaseW1) {
            events.push('set:w1-start');
            return new Promise<void>(resolve => {
              releaseW1 = () => {
                events.push('set:w1-end');
                resolve();
              };
            });
          }
          events.push(`set:slippage=${vals?.slippageBps}`);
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
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const scopeKey = buildKey('acct-f77-pred', 'mainnet');
        disk[scopeKey] = { proMode: false, slippageBps: 500 };

        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f77-pred' } as never });
        // Pre-hydrate W1 suspends inside storage.set; hydratePrefs sees prefsScopeKey seeded with pending write
        isoPred.setState({ prefsScopeKey: scopeKey });
        isoPred.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(releaseW1).toBeDefined();

        holdSecondGet = true;
        const hydrateP = isoPred
          .getState()
          .hydratePrefs({ accountPublicKey: 'acct-f77-pred', networkScope: 'mainnet' });
        isoPred.getState().setSlippageBps(250);
        // If hydratePrefs issued get() before W2 completed (single-if drain), stale 500 would leak back
        disk[scopeKey] = { proMode: true, slippageBps: 500 };

        releaseW1();
        await new Promise(resolve => setTimeout(resolve, 0));
        if (releaseHydrateGet) {
          releaseHydrateGet({ [scopeKey]: { proMode: true, slippageBps: 500 } });
        }
        await hydrateP;

        expect(isoPred.getState().slippageBps).toBe(250);
        expect((disk[scopeKey] as { slippageBps?: number }).slippageBps).toBe(250);
        expect(events.indexOf('set:slippage=250')).toBeGreaterThan(-1);
        expect(events.lastIndexOf(`get:${getCount}`)).toBeGreaterThan(events.indexOf('set:slippage=250'));
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('settles hydratePrefs cleanly when extension storage key deletion overlaps an in-flight write (F84)', async () => {
    await jest.isolateModulesAsync(async () => {
      let extListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      let pendingRelease: (() => void) | null = null;
      const disk: Record<string, unknown> = {};
      const storageMock = {
        local: {
          get: jest.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in disk) out[k] = disk[k];
            return out;
          }),
          set: jest.fn((items: Record<string, unknown>) => {
            Object.assign(disk, items);
            if (pendingRelease === null) {
              return new Promise<void>(resolve => {
                pendingRelease = resolve;
              });
            }
            return Promise.resolve();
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
        getStorageProvider: () => withProtector(storageMock.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: storageMock,
          runtime: { id: 'ext-pred-f84', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const keyA = buildKey('acct-f84', 'testnet');
        const keyB = buildKey('acct-f84', 'mainnet');
        disk[keyA] = { proMode: false, slippageBps: 100 };

        // Phase 1 (activePrefsEpoch += 1): Ensure hydrateConcurrent bypasses fast-path return (prefsDiskHydratedScopeKey !== keyA)
        // and genuinely waits in while (sync.pendingWrites > 0), then verify extListener deletion aborts it without reading stale disk.
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f84' } as never });
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'mainnet' });
        storageMock.local.get.mockRejectedValueOnce(new Error('transient initial hydrate read failure'));
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'testnet' });
        expect(extListener).not.toBeNull();
        expect(isoPred.getState().prefsScopeKey).toBe(keyA);

        isoPred.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(pendingRelease).not.toBeNull();
        const releaseW1 = pendingRelease!;

        const readsBeforeHydration = storageMock.local.get.mock.calls.length;
        let hydrationFinished = false;
        const hydrateConcurrent = isoPred
          .getState()
          .hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'testnet' })
          .then(() => {
            hydrationFinished = true;
          });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(hydrationFinished).toBe(false);
        expect(storageMock.local.get).toHaveBeenCalledTimes(readsBeforeHydration);

        // Leave stale { proMode: true } on disk; if activePrefsEpoch did NOT increment on deletion,
        // hydrateConcurrent would resume after releaseW1 and clobber proMode back to true.
        disk[keyA] = { proMode: true, slippageBps: 500 };
        const getsBeforeRelease = storageMock.local.get.mock.calls.length;
        extListener!({ [keyA]: { oldValue: { proMode: false }, newValue: undefined } }, 'local');
        releaseW1();
        await hydrateConcurrent;

        expect(storageMock.local.get).toHaveBeenCalledTimes(getsBeforeRelease);
        expect(isoPred.getState().proMode).toBe(false);

        // Phase 2 (sync.pendingWrites = 0 + epoch-gated finally):
        // Park a second write W2 on set, delete via extListener while W2 is still suspended,
        // verify keyB -> keyA hydratePrefs resolves BEFORE W2 settles, AND verify W2's finally does not
        // decrement a concurrently queued post-deletion write W3 while W3 is still parked on set.
        pendingRelease = null;
        isoPred.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(pendingRelease).not.toBeNull();
        const releaseW2 = pendingRelease!;

        delete disk[keyA];
        extListener!({ [keyA]: { oldValue: { proMode: true }, newValue: undefined } }, 'local');
        expect(isoPred.getState().proMode).toBe(false);

        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'mainnet' });
        expect(isoPred.getState().prefsHydratedScopeKey).toBe(keyB);
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'testnet' });
        expect(isoPred.getState().prefsHydratedScopeKey).toBe(keyA);
        expect(isoPred.getState().proMode).toBe(false);

        // Enqueue W3 while W2 is still suspended, arm pendingRelease=null so W3 parks on set after W2 settles.
        pendingRelease = null;
        isoPred.getState().setSlippageBps(275);
        releaseW2();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(pendingRelease).not.toBeNull();
        const releaseW3 = pendingRelease!;

        // Switch to keyB and back to keyA while W3 is parked on set: hydratePrefs(keyA) MUST wait on W3.
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'mainnet' });
        let hydrateWaitedForW3 = false;
        const waitForW3 = isoPred
          .getState()
          .hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'testnet' })
          .then(() => {
            hydrateWaitedForW3 = true;
          });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(hydrateWaitedForW3).toBe(false);

        releaseW3();
        await waitForW3;
        expect(hydrateWaitedForW3).toBe(true);
        expect(isoPred.getState().slippageBps).toBe(275);
        expect(disk[keyA]).toMatchObject({ slippageBps: 275 });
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
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const scopeKey = buildKey('acct-f88-pred', 'mainnet');

        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f88-pred' } as never });
        isoPred.setState({ prefsScopeKey: scopeKey });

        storageMock.get.mockRejectedValueOnce(new Error('transient M1 read error'));
        isoPred.getState().setSlippageBps(100);
        isoPred.getState().setProMode(true);
        isoPred.getState().setSlippageBps(300);
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f88-pred', networkScope: 'mainnet' });

        expect(disk[scopeKey]).toMatchObject({ proMode: true, slippageBps: 300 });

        storageMock.set.mockRejectedValueOnce(new Error('transient M1 write error'));
        isoPred.setState({ prefsHydratedScopeKey: scopeKey });
        isoPred.getState().setSlippageBps(150);
        isoPred.getState().setSlippageBps(425);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(disk[scopeKey]).toMatchObject({ slippageBps: 425 });
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('merges onChanged updates arriving while mutateAndPersistPrefs storage.get is suspended (F89)', async () => {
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
        getStorageProvider: () => withProtector(storageMock.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: storageMock,
          runtime: { id: 'ext-pred-f89', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const scopeKey = buildKey('acct-f89-pred', 'mainnet');

        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f89-pred' } as never });
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f89-pred', networkScope: 'testnet' });
        storageMock.local.get.mockRejectedValueOnce(new Error('initial hydrate failed'));
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f89-pred', networkScope: 'mainnet' });
        expect(extListener).not.toBeNull();

        holdNextGet = true;
        isoPred.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(holdGet).toBeDefined();

        const remoteF89 = { proMode: false, slippageBps: 275, acceptedTermsVersion: 'v-remote' };
        disk[scopeKey] = remoteF89;
        extListener!(
          {
            [scopeKey]: {
              newValue: remoteF89
            }
          },
          'local'
        );
        holdGet({ [scopeKey]: { proMode: false, slippageBps: 100, acceptedTermsVersion: '' } });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(disk[scopeKey]).toMatchObject({
          proMode: true,
          slippageBps: 275,
          acceptedTermsVersion: 'v-remote'
        });

        // F94: Mid-read onChanged + same-account network switch (keyA -> keyB and keyA -> keyB -> keyA) must NOT leak keyB or DEFAULT_PREFS into keyA.
        const keyA = buildKey('acct-f94', 'testnet');
        const keyB = buildKey('acct-f94', 'mainnet');
        disk[keyA] = { proMode: false, slippageBps: 100, acceptedTermsVersion: '' };
        disk[keyB] = { proMode: true, slippageBps: 999, acceptedTermsVersion: 'v-mainnet', builderFeeConsentedBps: 99 };

        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f94' } as never });
        storageMock.local.get.mockRejectedValueOnce(new Error('leave keyA disk-unhydrated'));
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f94', networkScope: 'testnet' });

        holdNextGet = true;
        isoPred.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(holdGet).toBeDefined();

        const remoteF94 = {
          proMode: false,
          slippageBps: 250,
          acceptedTermsVersion: 'v1',
          builderFeeConsentedBps: 15,
          hasRestoredBurners: true
        };
        disk[keyA] = remoteF94;
        extListener!(
          {
            [keyA]: {
              newValue: remoteF94
            }
          },
          'local'
        );

        // Switch active Zustand state to keyB (different network on same account) BEFORE resolving keyA storage.get
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f94', networkScope: 'mainnet' });
        expect(isoPred.getState().prefsScopeKey).toBe(keyB);
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-mainnet');

        holdGet({ [keyA]: { proMode: false, slippageBps: 100, acceptedTermsVersion: '' } });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(disk[keyA]).toMatchObject({
          proMode: true,
          slippageBps: 250,
          acceptedTermsVersion: 'v1',
          builderFeeConsentedBps: 15,
          hasRestoredBurners: true
        });
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('serializes concurrent hydrated writes across isolated store surfaces via inStorageTurn (F1)', async () => {
    const originalLocks = (globalThis.navigator as { locks?: unknown }).locks;
    const lockTails = new Map<string, Promise<void>>();
    const mockLocks = {
      request: jest.fn(async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
        const prev = lockTails.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        lockTails.set(name, gate);
        await prev;
        try {
          return await callback();
        } finally {
          release();
        }
      })
    };
    Object.defineProperty(globalThis.navigator, 'locks', {
      value: mockLocks,
      configurable: true
    });

    try {
      const disk: Record<string, unknown> = {};
      let holdSurfaceASet = false;
      let releaseSurfaceASet: (() => void) | null = null;
      const surfaceBGetSpy = jest.fn();

      const makeStorage = (isSurfaceB: boolean) => ({
        local: {
          get: jest.fn(async (keys: string[]) => {
            if (isSurfaceB) surfaceBGetSpy(keys);
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in disk) out[k] = disk[k];
            return out;
          }),
          set: jest.fn(async (items: Record<string, unknown>) => {
            if (!isSurfaceB && holdSurfaceASet) {
              holdSurfaceASet = false;
              await new Promise<void>(resolve => {
                releaseSurfaceASet = resolve;
              });
            }
            Object.assign(disk, items);
          }),
          remove: jest.fn(async () => undefined)
        },
        onChanged: {
          addListener: jest.fn(),
          removeListener: jest.fn()
        }
      });

      const loadSurface = async (isSurfaceB: boolean) => {
        let store!: (typeof import('./store'))['usePredictionsStore'];
        let buildKey!: (typeof import('./store'))['buildPredictionsPrefsStorageKey'];
        let walletMod!: typeof import('lib/store');
        let sharedMod!: typeof import('lib/shared/types');
        const st = makeStorage(isSurfaceB);
        await jest.isolateModulesAsync(async () => {
          jest.doMock('lib/platform', () => ({
            ...jest.requireActual('lib/platform'),
            isExtension: () => true
          }));
          jest.doMock('lib/platform/storage-adapter', () => ({
            getStorageProvider: () => withProtector(st.local)
          }));
          jest.doMock('webextension-polyfill', () => ({
            __esModule: true,
            default: {
              storage: st,
              runtime: {
                id: isSurfaceB ? 'ext-surface-b' : 'ext-surface-a',
                onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
              }
            }
          }));
          const mod = await import('./store');
          store = mod.usePredictionsStore;
          buildKey = mod.buildPredictionsPrefsStorageKey;
          walletMod = await import('lib/store');
          sharedMod = await import('lib/shared/types');
        });
        return { store, buildKey, walletMod, sharedMod };
      };

      const a = await loadSurface(false);
      const b = await loadSurface(true);
      a.walletMod.useWalletStore.setState({
        status: a.sharedMod.WalletStatus.Ready,
        currentAccount: { publicKey: 'acct-f1-surfaces' } as never
      });
      b.walletMod.useWalletStore.setState({
        status: b.sharedMod.WalletStatus.Ready,
        currentAccount: { publicKey: 'acct-f1-surfaces' } as never
      });

      const key = a.buildKey('acct-f1-surfaces', 'mainnet');
      await a.store.getState().hydratePrefs({ accountPublicKey: 'acct-f1-surfaces', networkScope: 'mainnet' });
      await b.store.getState().hydratePrefs({ accountPublicKey: 'acct-f1-surfaces', networkScope: 'mainnet' });

      surfaceBGetSpy.mockClear();
      holdSurfaceASet = true;
      a.store.getState().setProMode(true);
      for (let i = 0; i < 16 && !releaseSurfaceASet; i += 1) await Promise.resolve();
      expect(releaseSurfaceASet).not.toBeNull();

      // Surface B cannot enter its read/write turn until Surface A releases the storage turn.
      b.store.getState().acceptTerms('v-surface-2');
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(surfaceBGetSpy).not.toHaveBeenCalled();

      releaseSurfaceASet!();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(surfaceBGetSpy).toHaveBeenCalled();
      expect(disk[key]).toMatchObject({
        proMode: true,
        acceptedTermsVersion: 'v-surface-2'
      });

      // Disjoint burner consents from two hydrated surfaces also preserve both entries.
      holdSurfaceASet = true;
      releaseSurfaceASet = null;
      a.store.getState().setBuilderFeeConsent(5, '0xAaA');
      for (let i = 0; i < 16 && !releaseSurfaceASet; i += 1) await Promise.resolve();
      expect(releaseSurfaceASet).not.toBeNull();
      b.store.getState().setBuilderFeeConsent(10, '0xBbB');
      releaseSurfaceASet!();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(
        (disk[key] as { builderFeeConsentedByAddress?: Record<string, number> }).builderFeeConsentedByAddress
      ).toEqual({
        '0xaaa': 5,
        '0xbbb': 10
      });
    } finally {
      if (originalLocks === undefined) {
        delete (globalThis.navigator as { locks?: unknown }).locks;
      } else {
        Object.defineProperty(globalThis.navigator, 'locks', {
          value: originalLocks,
          configurable: true
        });
      }
      jest.dontMock('lib/platform');
      jest.dontMock('lib/platform/storage-adapter');
      jest.dontMock('webextension-polyfill');
    }
  });

  it('merges builderFeeConsentedByAddress per burner across failed hydration, disk recovery, and onChanged (F2)', async () => {
    await jest.isolateModulesAsync(async () => {
      let extListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      const disk: Record<string, unknown> = {};
      let failNextGet = false;
      let failNextSet = false;
      let holdGet!: (val: Record<string, unknown>) => void;
      let holdNextGet = false;

      const storageMock = {
        local: {
          get: jest.fn(async (keys: string[]) => {
            if (failNextGet) {
              failNextGet = false;
              throw new Error('hydrate offline');
            }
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
            if (failNextSet) {
              failNextSet = false;
              throw new Error('set offline');
            }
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
        getStorageProvider: () => withProtector(storageMock.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: storageMock,
          runtime: { id: 'ext-pred-f2', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const k = buildKey('acct-f2-consent', 'mainnet');

        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f2-consent' } as never });
        disk[k] = {
          acceptedTermsVersion: 'v-disk',
          builderFeeConsentedByAddress: { ' 0xAaA ': 5, '0xccc': 8, '': 99 }
        };

        // 1. Failed hydratePrefs followed by failed set still recovers untouched disk terms & consents from write-turn read.
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f2-consent', networkScope: 'testnet' });
        failNextGet = true;
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f2-consent', networkScope: 'mainnet' });
        expect(isoPred.getState().acceptedTermsVersion).toBeUndefined();
        failNextSet = true;
        isoPred.getState().setBuilderFeeConsent(15, '0xDdD');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-disk');
        expect(isoPred.getState().builderFeeConsentedByAddress).toEqual({ '0xaaa': 5, '0xccc': 8 });

        // 2. Successful set after failed hydrate merges new burner consent onto disk and recovers untouched fields into Zustand.
        isoPred.getState().resetOnLock();
        failNextGet = true;
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f2-consent', networkScope: 'mainnet' });
        isoPred.getState().setBuilderFeeConsent(12, ' 0xBbB ');
        expect(isoPred.getState().builderFeeConsentedByAddress['0xbbb']).toBe(12);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(disk[k]).toMatchObject({
          acceptedTermsVersion: 'v-disk',
          builderFeeConsentedByAddress: { '0xaaa': 5, '0xccc': 8, '0xbbb': 12 }
        });
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-disk');
        expect(isoPred.getState().builderFeeConsentedByAddress).toEqual({ '0xaaa': 5, '0xccc': 8, '0xbbb': 12 });

        // 3. onChanged updating '0xaaa' and removing '0xccc' while '0xeee' write is suspended applies remote updates/removals + keeps dirty '0xeee'.
        const staleBeforeRemote = disk[k];
        holdNextGet = true;
        isoPred.getState().setBuilderFeeConsent(20, '0xEeE');
        await new Promise(resolve => setTimeout(resolve, 0));
        const remoteConsentUpdate = {
          acceptedTermsVersion: 'v-disk',
          builderFeeConsentedByAddress: { '0xaaa': 9, '0xddd': 4 }
        };
        disk[k] = remoteConsentUpdate;
        extListener!(
          {
            [k]: {
              newValue: remoteConsentUpdate
            }
          },
          'local'
        );
        expect(isoPred.getState().builderFeeConsentedByAddress).toEqual({ '0xaaa': 9, '0xddd': 4, '0xeee': 20 });
        holdGet({ [k]: staleBeforeRemote });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(disk[k]).toMatchObject({
          builderFeeConsentedByAddress: { '0xaaa': 9, '0xddd': 4, '0xeee': 20 }
        });
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
        jest.dontMock('webextension-polyfill');
      }
    });
  });

  it('rolls back failed un-superseded mutations to lastConfirmedPrefs and fences overlapping hydrate/acks (F3)', async () => {
    await jest.isolateModulesAsync(async () => {
      let extListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      const disk: Record<string, unknown> = {};
      const getResolvers: Array<(val: Record<string, unknown>) => void> = [];
      let queueGetResolvers = false;
      let failNextGet = false;
      let failNextSet = false;
      let holdNextSet = false;
      let releaseHeldSet: (() => void) | null = null;

      const storageMock = {
        local: {
          get: jest.fn((keys: string[]) => {
            if (failNextGet) {
              failNextGet = false;
              return Promise.reject(new Error('get error'));
            }
            if (queueGetResolvers) {
              return new Promise<Record<string, unknown>>(resolve => {
                getResolvers.push(resolve);
              });
            }
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in disk) out[k] = disk[k];
            return Promise.resolve(out);
          }),
          set: jest.fn(async (items: Record<string, unknown>) => {
            if (holdNextSet) {
              holdNextSet = false;
              for (const [k, v] of Object.entries(items)) disk[k] = v;
              await new Promise<void>(resolve => {
                releaseHeldSet = resolve;
              });
              return;
            }
            if (failNextSet) {
              failNextSet = false;
              throw new Error('set error');
            }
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
        getStorageProvider: () => withProtector(storageMock.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: storageMock,
          runtime: { id: 'ext-pred-f3', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const k = buildKey('acct-f3-rollback', 'mainnet');

        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f3-rollback' } as never });
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'testnet' });
        isoPred.setState({ prefsScopeKey: k });

        // 1. Failed get on unconfirmed scope rolls acceptedTermsVersion back to undefined.
        failNextGet = true;
        isoPred.getState().acceptTerms('v-fail-get');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBeUndefined();

        // 2. Confirm baseline v1 + 0xaaa=5, then fail set on terms & on one burner while coalescing newer edits.
        disk[k] = {
          acceptedTermsVersion: 'v1',
          builderFeeConsentedByAddress: { '0xaaa': 5 },
          builderFeeConsentedBps: 5
        };
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        expect(isoPred.getState().acceptedTermsVersion).toBe('v1');

        failNextSet = true;
        isoPred.getState().acceptTerms('v-fail-set');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBe('v1');

        failNextSet = true;
        isoPred.getState().setBuilderFeeConsent(15, '0xbbb');
        isoPred.getState().setBuilderFeeConsent(20, '0xccc');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().builderFeeConsentedByAddress).toEqual({ '0xaaa': 5, '0xccc': 20 });
        expect(
          (disk[k] as { builderFeeConsentedByAddress?: Record<string, number> }).builderFeeConsentedByAddress
        ).toEqual({
          '0xaaa': 5,
          '0xccc': 20
        });

        // 3. Overlapping same-scope hydratePrefs reads resolving newest-first cannot let older read clobber baseline.
        isoPred.getState().resetOnLock();
        queueGetResolvers = true;
        const hOld = isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        await Promise.resolve();
        isoPred.setState({ prefsHydratedScopeKey: null });
        const hNew = isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        await Promise.resolve();
        queueGetResolvers = false;
        expect(getResolvers.length).toBe(2);
        disk[k] = { acceptedTermsVersion: 'v2-newer' };
        getResolvers[1]!({ [k]: { acceptedTermsVersion: 'v2-newer' } });
        await hNew;
        getResolvers[0]!({ [k]: { acceptedTermsVersion: 'v1-older' } });
        await hOld;
        expect(isoPred.getState().acceptedTermsVersion).toBe('v2-newer');
        failNextSet = true;
        isoPred.getState().acceptTerms('v3-fail');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBe('v2-newer');

        // 3b. Overlapping same-scope hydratePrefs where newer read rejects must still reject stale older read.
        isoPred.getState().resetOnLock();
        getResolvers.length = 0;
        let failSecondHydrateGet = false;
        const origGet = storageMock.local.get;
        storageMock.local.get = jest.fn((keys: string[]) => {
          if (failSecondHydrateGet) {
            failSecondHydrateGet = false;
            return Promise.reject(new Error('newer hydrate failed'));
          }
          return origGet(keys);
        });
        queueGetResolvers = true;
        const staleFirst = isoPred
          .getState()
          .hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        await Promise.resolve();
        queueGetResolvers = false;
        isoPred.setState({ prefsHydratedScopeKey: null });
        failSecondHydrateGet = true;
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        getResolvers[0]!({ [k]: { acceptedTermsVersion: 'v1-stale-over-failed-new' } });
        await staleFirst;
        expect(isoPred.getState().acceptedTermsVersion).toBeUndefined();

        // 3c. Stale hydratePrefs rejecting after a newer hydratePrefs started must not mark UI settled prematurely.
        isoPred.getState().resetOnLock();
        let rejectFirstHydrate!: (err: Error) => void;
        let resolveSecondHydrate!: (val: Record<string, unknown>) => void;
        let hydrateCallNum = 0;
        storageMock.local.get = jest.fn((_keys: string[]) => {
          hydrateCallNum += 1;
          if (hydrateCallNum === 1) {
            return new Promise<Record<string, unknown>>((_resolve, reject) => {
              rejectFirstHydrate = reject;
            });
          }
          return new Promise<Record<string, unknown>>(resolve => {
            resolveSecondHydrate = resolve;
          });
        });
        const rejFirst = isoPred
          .getState()
          .hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        await Promise.resolve();
        isoPred.setState({ prefsHydratedScopeKey: null });
        const okSecond = isoPred
          .getState()
          .hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        await Promise.resolve();
        rejectFirstHydrate(new Error('stale hydrate error'));
        await rejFirst;
        expect(isoPred.getState().prefsHydratedScopeKey).toBeNull();
        resolveSecondHydrate({ [k]: { acceptedTermsVersion: 'v-second-ok' } });
        await okSecond;
        expect(isoPred.getState().prefsHydratedScopeKey).toBe(k);
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-second-ok');
        storageMock.local.get = origGet;

        // 4. Slow v1 hydratePrefs read completing after a confirmed v2 write cannot regress lastConfirmedPrefs to v1.
        isoPred.getState().resetOnLock();
        getResolvers.length = 0;
        queueGetResolvers = true;
        const slowHydrate = isoPred
          .getState()
          .hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        await Promise.resolve();
        queueGetResolvers = false;
        isoPred.getState().acceptTerms('v2-confirmed');
        await new Promise(resolve => setTimeout(resolve, 0));
        getResolvers[0]!({ [k]: { acceptedTermsVersion: 'v1-stale' } });
        await slowHydrate;
        failNextSet = true;
        isoPred.getState().acceptTerms('v3-after-slow');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBe('v2-confirmed');

        // 5. Late set ack after onChanged deletion cannot restore deleted value into rollback baseline.
        holdNextSet = true;
        isoPred.getState().acceptTerms('v-pre-delete');
        for (let i = 0; i < 12 && !releaseHeldSet; i += 1) await Promise.resolve();
        expect(releaseHeldSet).not.toBeNull();
        delete disk[k];
        extListener!({ [k]: { newValue: undefined } }, 'local');
        releaseHeldSet!();
        await new Promise(resolve => setTimeout(resolve, 0));
        failNextSet = true;
        isoPred.getState().acceptTerms('v-post-delete-fail');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBeUndefined();

        // 5b. Non-deletion onChanged during suspended set keeps both flushed value and concurrent remote value in rollback baseline.
        holdNextSet = true;
        releaseHeldSet = null;
        disk[k] = { acceptedTermsVersion: 'v1', slippageBps: 100 };
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        isoPred.getState().acceptTerms('v2-in-flight');
        for (let i = 0; i < 12 && !releaseHeldSet; i += 1) await Promise.resolve();
        expect(releaseHeldSet).not.toBeNull();
        extListener!({ [k]: { newValue: { acceptedTermsVersion: 'v1', slippageBps: 777 } } }, 'local');
        releaseHeldSet!();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().slippageBps).toBe(777);
        failNextGet = true;
        isoPred.getState().acceptTerms('v3-fail-after-mid-set');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBe('v2-in-flight');
        expect(isoPred.getState().slippageBps).toBe(777);

        // 6. Mid-write wallet mismatch (before get and after get) clears dirty state and rolls back optimistic UI.
        disk[k] = { acceptedTermsVersion: 'v-confirmed-wallet' };
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f3-rollback', networkScope: 'mainnet' });
        holdNextSet = true;
        releaseHeldSet = null;
        isoPred.getState().setProMode(true);
        for (let i = 0; i < 12 && !releaseHeldSet; i += 1) await Promise.resolve();
        isoPred.getState().acceptTerms('v-wallet-pre-get');
        let walletSpy = jest.spyOn(isoWallet, 'getState').mockReturnValue({
          ...isoWallet.getState(),
          status: WS.Ready,
          currentAccount: { publicKey: 'acct-other-wallet' } as never
        });
        releaseHeldSet!();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-confirmed-wallet');
        walletSpy.mockRestore();

        queueGetResolvers = true;
        getResolvers.length = 0;
        isoPred.getState().acceptTerms('v-wallet-post-get');
        for (let i = 0; i < 12 && getResolvers.length === 0; i += 1) await Promise.resolve();
        queueGetResolvers = false;
        expect(getResolvers.length).toBe(1);
        walletSpy = jest.spyOn(isoWallet, 'getState').mockReturnValue({
          ...isoWallet.getState(),
          status: WS.Ready,
          currentAccount: { publicKey: 'acct-other-wallet' } as never
        });
        getResolvers[0]!({ [k]: { acceptedTermsVersion: 'v-confirmed-wallet' } });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-confirmed-wallet');
        walletSpy.mockRestore();
        extListener!({ [k]: { newValue: { acceptedTermsVersion: 'v-after-wallet-abort' } } }, 'local');
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-after-wallet-abort');
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
        jest.dontMock('webextension-polyfill');
      }
    });
  });

  it('handles non-current same-account scope onChanged updates and deletions without leaking into active scope (F7)', async () => {
    await jest.isolateModulesAsync(async () => {
      let extListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      const disk: Record<string, unknown> = {};
      let holdNextGet = false;
      let releaseHeldGet: ((val: Record<string, unknown>) => void) | null = null;
      const setKeys: string[] = [];

      const storageMock = {
        local: {
          get: jest.fn((keys: string[]) => {
            if (holdNextGet) {
              holdNextGet = false;
              return new Promise<Record<string, unknown>>(resolve => {
                releaseHeldGet = resolve;
              });
            }
            const out: Record<string, unknown> = {};
            for (const k of keys) if (k in disk) out[k] = disk[k];
            return Promise.resolve(out);
          }),
          set: jest.fn(async (items: Record<string, unknown>) => {
            setKeys.push(...Object.keys(items));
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
        getStorageProvider: () => withProtector(storageMock.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: storageMock,
          runtime: { id: 'ext-pred-f7', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const keyA = buildKey('acct-f7-bg', 'testnet');
        const keyB = buildKey('acct-f7-bg', 'mainnet');

        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f7-bg' } as never });
        disk[keyA] = { proMode: false, slippageBps: 100 };
        disk[keyB] = { proMode: true, slippageBps: 888, acceptedTermsVersion: 'v-mainnet' };

        // Case 1: Switch keyA -> keyB BEFORE keyA update onChanged while keyA write is suspended in storage.get.
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f7-bg', networkScope: 'testnet' });
        holdNextGet = true;
        releaseHeldGet = null;
        isoPred.getState().setProMode(true);
        for (let i = 0; i < 12 && !releaseHeldGet; i += 1) await Promise.resolve();
        expect(releaseHeldGet).not.toBeNull();

        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f7-bg', networkScope: 'mainnet' });
        expect(isoPred.getState().prefsScopeKey).toBe(keyB);

        const remoteF7 = { proMode: false, slippageBps: 275, acceptedTermsVersion: 'v-remote' };
        disk[keyA] = remoteF7;
        extListener!(
          {
            [keyA]: {
              newValue: remoteF7
            }
          },
          'local'
        );
        expect(isoPred.getState().slippageBps).toBe(888);
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-mainnet');

        releaseHeldGet!({ [keyA]: { proMode: false, slippageBps: 100 } });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(disk[keyA]).toMatchObject({
          proMode: true,
          slippageBps: 275,
          acceptedTermsVersion: 'v-remote'
        });

        // Case 2: Scope switch projects known confirmed prefs immediately and cancels write on non-current deletion.
        holdNextGet = true;
        releaseHeldGet = null;
        const rehydrateA = isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f7-bg', networkScope: 'testnet' });
        expect(isoPred.getState().slippageBps).toBe(275);
        for (let i = 0; i < 12 && !releaseHeldGet; i += 1) await Promise.resolve();
        releaseHeldGet!({ [keyA]: disk[keyA] });
        await rehydrateA;
        holdNextGet = true;
        releaseHeldGet = null;
        isoPred.getState().acceptTerms('v-should-cancel');
        for (let i = 0; i < 12 && !releaseHeldGet; i += 1) await Promise.resolve();
        expect(releaseHeldGet).not.toBeNull();

        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f7-bg', networkScope: 'mainnet' });
        setKeys.length = 0;
        delete disk[keyA];
        extListener!({ [keyA]: { newValue: undefined } }, 'local');
        releaseHeldGet!({ [keyA]: { proMode: true, acceptedTermsVersion: 'v-stale' } });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(setKeys).not.toContain(keyA);
        expect(disk[keyA]).toBeUndefined();
        expect(isoPred.getState().prefsScopeKey).toBe(keyB);
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-mainnet');
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
        jest.dontMock('webextension-polyfill');
      }
    });
  });

  it('recovers from rejected inStorageTurn lock acquisition without poisoning writeChain or hydratePrefs (F9)', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks');
    let failFirstLock = true;
    const lockTails = new Map<string, Promise<void>>();
    const mockLocks = {
      request: jest.fn(async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
        if (failFirstLock) {
          failFirstLock = false;
          throw new Error('navigator lock request rejected');
        }
        const prev = lockTails.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        lockTails.set(name, gate);
        await prev;
        try {
          return await callback();
        } finally {
          release();
        }
      })
    };
    Object.defineProperty(globalThis.navigator, 'locks', {
      value: mockLocks,
      configurable: true
    });

    try {
      await jest.isolateModulesAsync(async () => {
        const disk: Record<string, unknown> = {};
        const storageMock = {
          local: {
            get: jest.fn(async (keys: string[]) => {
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
            addListener: jest.fn(),
            removeListener: jest.fn()
          }
        };

        jest.doMock('lib/platform', () => ({
          ...jest.requireActual('lib/platform'),
          isExtension: () => true
        }));
        jest.doMock('lib/platform/storage-adapter', () => ({
          getStorageProvider: () => withProtector(storageMock.local)
        }));
        jest.doMock('webextension-polyfill', () => ({
          __esModule: true,
          default: {
            storage: storageMock,
            runtime: { id: 'ext-pred-f9', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
          }
        }));

        try {
          const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
          const { useWalletStore: isoWallet } = await import('lib/store');
          const { WalletStatus: WS } = await import('lib/shared/types');
          const k = buildKey('acct-f9-lock', 'mainnet');

          disk[k] = { acceptedTermsVersion: 'v-confirmed' };
          isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f9-lock' } as never });
          await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f9-lock', networkScope: 'mainnet' });

          isoPred.getState().acceptTerms('v-fail-lock');
          await new Promise(resolve => setTimeout(resolve, 0));

          expect(isoPred.getState().acceptedTermsVersion).toBe('v-confirmed');
          expect(disk[k]).toEqual({ acceptedTermsVersion: 'v-confirmed' });

          isoPred.setState({ prefsHydratedScopeKey: null });
          await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f9-lock', networkScope: 'mainnet' });
          expect(isoPred.getState().acceptedTermsVersion).toBe('v-confirmed');

          isoPred.getState().acceptTerms('v-after-lock-reject');
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(disk[k]).toMatchObject({ acceptedTermsVersion: 'v-after-lock-reject' });
          expect(isoPred.getState().acceptedTermsVersion).toBe('v-after-lock-reject');

          let rejectLock!: (error: Error) => void;
          mockLocks.request.mockImplementationOnce(
            () =>
              new Promise((_, reject) => {
                rejectLock = reject;
              })
          );
          const unsubscribe = isoPred.subscribe((state, previous) => {
            if (
              previous.acceptedTermsVersion === 'v-fail-observer' &&
              state.acceptedTermsVersion === 'v-after-lock-reject'
            ) {
              throw new Error('preference observer failed during rollback');
            }
          });
          try {
            isoPred.getState().acceptTerms('v-fail-observer');
            isoPred.setState({ prefsHydratedScopeKey: null });
            const hydration = isoPred
              .getState()
              .hydratePrefs({ accountPublicKey: 'acct-f9-lock', networkScope: 'mainnet' });
            await Promise.resolve();
            rejectLock(new Error('navigator lock request rejected'));
            await hydration;
            expect(isoPred.getState().prefsHydratedScopeKey).toBe(k);
            expect(isoPred.getState().acceptedTermsVersion).toBe('v-after-lock-reject');
          } finally {
            unsubscribe();
          }
        } finally {
          jest.dontMock('lib/platform');
          jest.dontMock('lib/platform/storage-adapter');
          jest.dontMock('webextension-polyfill');
        }
      });
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis.navigator, 'locks', originalDescriptor);
      } else {
        Reflect.deleteProperty(globalThis.navigator, 'locks');
      }
    }
  });

  it('rereads locked disk on mid-read onChanged to defeat delayed echoes and aborts if key is deleted during reread (F10)', async () => {
    await jest.isolateModulesAsync(async () => {
      let extListener:
        | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
        | null = null;
      const disk: Record<string, unknown> = {};
      const queuedGetResolvers: Array<(val: Record<string, unknown>) => void> = [];
      let queueNextGetCount = 0;

      const storageMock = {
        local: {
          get: jest.fn((keys: string[]) => {
            if (queueNextGetCount > 0) {
              queueNextGetCount -= 1;
              return new Promise<Record<string, unknown>>(resolve => {
                queuedGetResolvers.push(resolve);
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
        getStorageProvider: () => withProtector(storageMock.local)
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: storageMock,
          runtime: { id: 'ext-pred-f10', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));

      try {
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const k = buildKey('acct-f10-echo', 'mainnet');

        // 1. Delayed older onChanged echo during suspended get cannot override newer committed disk data on reread.
        disk[k] = {
          acceptedTermsVersion: 'v-disk',
          slippageBps: 777,
          builderFeeConsentedByAddress: { '0xaaa': 9 }
        };
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f10-echo' } as never });
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f10-echo', networkScope: 'mainnet' });
        expect(extListener).not.toBeNull();

        queueNextGetCount = 1;
        isoPred.getState().setProMode(true);
        for (let i = 0; i < 12 && queuedGetResolvers.length === 0; i += 1) await Promise.resolve();
        expect(queuedGetResolvers.length).toBe(1);

        // Simulate late delivery of an older onChanged echo without mutating newer disk[k].
        extListener!(
          {
            [k]: {
              newValue: {
                acceptedTermsVersion: 'v-disk',
                slippageBps: 100,
                builderFeeConsentedByAddress: { '0xaaa': 1 }
              }
            }
          },
          'local'
        );
        queuedGetResolvers.shift()!({
          [k]: {
            acceptedTermsVersion: 'v-disk',
            slippageBps: 100,
            builderFeeConsentedByAddress: { '0xaaa': 1 }
          }
        });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(disk[k]).toMatchObject({
          proMode: true,
          slippageBps: 777,
          builderFeeConsentedByAddress: { '0xaaa': 9 }
        });
        expect(isoPred.getState().slippageBps).toBe(777);
        expect(isoPred.getState().builderFeeConsentedByAddress).toEqual({ '0xaaa': 9 });

        // 2. Deleting the key while the second storage reread is suspended cancels the write without calling set.
        queuedGetResolvers.length = 0;
        queueNextGetCount = 2;
        storageMock.local.set.mockClear();
        isoPred.getState().acceptTerms('v-cancel-during-reread');
        for (let i = 0; i < 12 && queuedGetResolvers.length === 0; i += 1) await Promise.resolve();
        expect(queuedGetResolvers.length).toBe(1);

        const remoteUpdate = { proMode: true, slippageBps: 333, acceptedTermsVersion: 'v-remote-before-del' };
        disk[k] = remoteUpdate;
        extListener!({ [k]: { newValue: remoteUpdate } }, 'local');
        queuedGetResolvers.shift()!({ [k]: { proMode: true, slippageBps: 777 } });
        for (let i = 0; i < 12 && queuedGetResolvers.length === 0; i += 1) await Promise.resolve();
        expect(queuedGetResolvers.length).toBe(1);

        delete disk[k];
        extListener!({ [k]: { newValue: undefined } }, 'local');
        queuedGetResolvers.shift()!({ [k]: remoteUpdate });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(storageMock.local.set).not.toHaveBeenCalled();
        expect(disk[k]).toBeUndefined();
        expect(isoPred.getState().acceptedTermsVersion).toBeUndefined();

        const otherScope = { accountPublicKey: 'acct-f10-echo', networkScope: 'testnet' };
        const otherKey = buildKey(otherScope.accountPublicKey, otherScope.networkScope);
        disk[otherKey] = { acceptedTermsVersion: 'v-b-before-notification' };
        await isoPred.getState().hydratePrefs(otherScope);
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f10-echo', networkScope: 'mainnet' });
        let switched: Promise<void> | undefined;
        const unsubscribe = isoPred.subscribe(state => {
          if (state.acceptedTermsVersion === 'v-a-switch') {
            switched = state.hydratePrefs(otherScope);
          }
        });
        queueNextGetCount = 1;
        try {
          extListener!(
            {
              [k]: { newValue: { acceptedTermsVersion: 'v-a-switch' } },
              [otherKey]: { newValue: { acceptedTermsVersion: 'v-b-after-notification' } }
            },
            'local'
          );
          expect(switched).toBeDefined();
          expect(queuedGetResolvers.length).toBe(1);
          queuedGetResolvers.shift()!({ [otherKey]: disk[otherKey] });
          await switched;
          expect(isoPred.getState()).toMatchObject({
            prefsHydratedScopeKey: otherKey,
            acceptedTermsVersion: 'v-b-after-notification'
          });
        } finally {
          unsubscribe();
        }

        isoPred.getState().resetOnLock();
        const confirmedPrefs = { acceptedTermsVersion: 'v-confirmed-before-hydration', slippageBps: 555 };
        extListener!({ [k]: { newValue: confirmedPrefs } }, 'local');
        storageMock.local.get.mockRejectedValueOnce(new Error('storage unavailable'));
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f10-echo', networkScope: 'mainnet' });
        expect(isoPred.getState()).toMatchObject({ ...confirmedPrefs, prefsHydratedScopeKey: k });

        disk[k] = { acceptedTermsVersion: 'v-remote', slippageBps: 100, watchlist: [40] };
        extListener!({ [k]: { newValue: disk[k] } }, 'local');
        queueNextGetCount = 3;
        isoPred.getState().acceptTerms('v-uncommitted');
        for (const slippageBps of [200, 300, 400]) {
          for (let i = 0; i < 12 && queuedGetResolvers.length === 0; i += 1) await Promise.resolve();
          expect(queuedGetResolvers.length).toBe(1);
          const previous = disk[k];
          disk[k] = { acceptedTermsVersion: 'v-remote', slippageBps, watchlist: [slippageBps] };
          extListener!({ [k]: { newValue: disk[k] } }, 'local');
          queuedGetResolvers.shift()!({ [k]: previous });
        }
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(disk[k]).toMatchObject({ acceptedTermsVersion: 'v-remote', slippageBps: 400, watchlist: [400] });
        expect(storageMock.local.set).not.toHaveBeenCalled();
        expect(isoPred.getState().acceptedTermsVersion).toBe('v-remote');
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
        jest.dontMock('webextension-polyfill');
      }
    });
  });

  it('keeps Predictions preferences cleared when a wallet wipe overlaps an active write', async () => {
    await jest.isolateModulesAsync(async () => {
      const accountPublicKey = 'acct-native-wipe';
      const scope = { accountPublicKey, networkScope: 'mainnet' };
      const key = buildPredictionsPrefsStorageKey(scope.accountPublicKey, scope.networkScope);
      const disk: Record<string, unknown> = { [key]: { acceptedTermsVersion: 'v-before-wipe' } };
      const read = async (keys: string[]) => Object.fromEntries(keys.map(name => [name, disk[name]]));
      const provider = {
        get: jest.fn(read),
        set: jest.fn(async items => {
          Object.assign(disk, items);
        })
      };
      jest.doMock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => false }));
      jest.doMock('lib/platform/storage-adapter', () => ({ getStorageProvider: () => provider }));
      try {
        const { usePredictionsStore: store } = await import('./store');
        const { useWalletStore: wallet } = await import('lib/store');
        const { inStorageTurn: turn } = await import('lib/miden/front/storage');
        const { storageCleared: clear } = await import('lib/storage-cleared');
        wallet.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: accountPublicKey } as never });
        await store.getState().hydratePrefs(scope);
        expect(store.getState().acceptedTermsVersion).toBe('v-before-wipe');
        provider.get.mockClear();
        let releaseRead!: () => void;
        let releaseWipe!: () => void;
        const readBarrier = new Promise<void>(resolve => {
          releaseRead = resolve;
        });
        const wipeBarrier = new Promise<void>(resolve => {
          releaseWipe = resolve;
        });
        provider.get.mockImplementationOnce(async keys => {
          const captured = await read(keys);
          await readBarrier;
          return captured;
        });
        try {
          store.getState().setProMode(true);
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(provider.get).toHaveBeenCalledWith([key]);
          const wipe = turn(BADGE_STORAGE_KEY, async () => {
            delete disk[key];
            await wipeBarrier;
            clear();
          });
          await new Promise(resolve => setTimeout(resolve, 0));
          releaseRead();
          await new Promise(resolve => setTimeout(resolve, 0));
          releaseWipe();
          await wipe;
          expect(provider.set).toHaveBeenCalledTimes(1);
          expect(disk[key]).toBeUndefined();
          expect(store.getState().acceptedTermsVersion).toBeUndefined();
        } finally {
          releaseRead();
          releaseWipe();
        }
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });

  it('preserves unrecognized legacy watchlist array on disk across preference writes (F11)', async () => {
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
        const { usePredictionsStore: isoPred, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
        const { useWalletStore: isoWallet } = await import('lib/store');
        const { WalletStatus: WS } = await import('lib/shared/types');
        const k = buildKey('acct-f11-watchlist', 'mainnet');

        disk[k] = { proMode: false, slippageBps: 100, watchlist: [42, 99] };
        isoWallet.setState({ status: WS.Ready, currentAccount: { publicKey: 'acct-f11-watchlist' } as never });
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f11-watchlist', networkScope: 'mainnet' });

        isoPred.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(disk[k]).toMatchObject({ proMode: true, slippageBps: 100, watchlist: [42, 99] });

        isoPred.getState().acceptTerms('v-with-watchlist');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(disk[k]).toMatchObject({
          proMode: true,
          slippageBps: 100,
          acceptedTermsVersion: 'v-with-watchlist',
          watchlist: [42, 99]
        });
      } finally {
        jest.dontMock('lib/platform');
        jest.dontMock('lib/platform/storage-adapter');
      }
    });
  });
});
