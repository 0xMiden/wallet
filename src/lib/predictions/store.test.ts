import { getStorageProvider } from 'lib/platform/storage-adapter';

import {
  buildPredictionsPrefsStorageKey,
  computePredictionBurnerEquityUsd,
  registerPredictionsWsResetHook,
  usePredictionsStore
} from './store';

describe('Predictions Zustand store', () => {
  beforeEach(() => {
    usePredictionsStore.getState().resetOnLock();
  });

  it('tracks non-zero share exposure, watchlist toggle, prefs, and invokes WS reset hooks on lock', () => {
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

    usePredictionsStore.getState().toggleWatchlist(5);
    expect(usePredictionsStore.getState().watchlist).toEqual([5]);
    usePredictionsStore.getState().toggleWatchlist(5);
    expect(usePredictionsStore.getState().watchlist).toEqual([]);

    usePredictionsStore.getState().resetOnLock();
    expect(wsResetSpy).toHaveBeenCalledTimes(1);
    expect(usePredictionsStore.getState().hasAnyExposure).toBe(false);
    expect(usePredictionsStore.getState().burners).toEqual([]);
    unsub();
  });

  it('re-marks existing holdings when applyMarkets updates quotes and clears markets on resetOnLock', () => {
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
      updatedAt: 100
    });

    usePredictionsStore.getState().applyMarkets([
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
    ]);

    const updatedSnap = usePredictionsStore.getState().burnerSnapshots[0]!;
    expect(updatedSnap.holdings[0]!.markPx).toBe('0.75');
    expect(updatedSnap.holdings[0]!.marketValueUsd).toBe('7.5000');
    expect(updatedSnap.outcomeSharesValueUsd).toBe('7.5000');
    expect(usePredictionsStore.getState().totalExposureUsd).toBe(17.5);

    usePredictionsStore.getState().resetOnLock();
    expect(usePredictionsStore.getState().markets).toEqual([]);
    expect(usePredictionsStore.getState().questionGroups).toEqual([]);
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

    // Scoped prefs isolation across accounts & networks + resetOnLock clearing
    expect(buildPredictionsPrefsStorageKey('AcctA', 'testnet')).toBe('predictions_prefs_v1:accta:testnet');
    expect(buildPredictionsPrefsStorageKey(null)).toBe('predictions_prefs_v1');

    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'AcctA', networkScope: 'testnet' });
    usePredictionsStore.getState().acceptTerms('v1');
    usePredictionsStore.getState().toggleWatchlist(5);
    usePredictionsStore.getState().setProMode(true);
    usePredictionsStore.getState().setSlippageBps(200);
    usePredictionsStore.getState().setBuilderFeeConsent(10, '0x1111111111111111111111111111111111111111');
    usePredictionsStore.getState().setHasRestoredBurners(true);
    usePredictionsStore.getState().setHasActiveTransfers(true);

    // Switching to Account B resets Account A prefs in memory
    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'AcctB', networkScope: 'testnet' });
    expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();
    expect(usePredictionsStore.getState().watchlist).toEqual([]);
    expect(usePredictionsStore.getState().proMode).toBe(false);

    // Switching back to Account A restores saved Account A prefs
    await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'AcctA', networkScope: 'testnet' });
    expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('v1');
    expect(usePredictionsStore.getState().watchlist).toEqual([5]);

    usePredictionsStore.getState().resetOnLock();
    expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();
    expect(usePredictionsStore.getState().watchlist).toEqual([]);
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
    usePredictionsStore.getState().applyMarkets([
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
    ]);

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
  });

  it('guards hydratePrefs against resetOnLock races, preserves concurrent mutations, and handles extension storage changes', async () => {
    const scopeKey = buildPredictionsPrefsStorageKey('AcctRace', 'testnet');
    let releaseRead!: (val: Record<string, unknown>) => void;
    let throwOnRead = false;
    const provider = getStorageProvider();
    const getSpy = jest.spyOn(provider, 'get').mockImplementation(() => {
      if (throwOnRead) return Promise.reject(new Error('storage offline'));
      return new Promise<Record<string, unknown>>(resolve => {
        releaseRead = resolve;
      });
    });

    try {
      // 1. resetOnLock during in-flight hydratePrefs discards the stale read
      const racePromise = usePredictionsStore
        .getState()
        .hydratePrefs({ accountPublicKey: 'AcctRace', networkScope: 'testnet' });
      await Promise.resolve();
      usePredictionsStore.getState().resetOnLock();
      releaseRead({ [scopeKey]: { acceptedTermsVersion: 'leaked', proMode: true } });
      await racePromise;
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBeUndefined();

      // 2. Concurrent mutation during in-flight hydratePrefs marks scope hydrated without clobbering mutated state
      const mutPromise = usePredictionsStore
        .getState()
        .hydratePrefs({ accountPublicKey: 'AcctRace', networkScope: 'testnet' });
      await Promise.resolve();
      usePredictionsStore.getState().acceptTerms('v-local');
      releaseRead({ [scopeKey]: { acceptedTermsVersion: 'v-disk', proMode: true } });
      await mutPromise;
      expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('v-local');
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(scopeKey);

      // 3. Storage read error still settles prefsHydratedScopeKey for the current scope
      usePredictionsStore.getState().resetOnLock();
      throwOnRead = true;
      await usePredictionsStore.getState().hydratePrefs({ accountPublicKey: 'AcctRace', networkScope: 'testnet' });
      expect(usePredictionsStore.getState().prefsHydratedScopeKey).toBe(scopeKey);
      throwOnRead = false;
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
        getStorageProvider: () => extStorage.local
      }));
      jest.doMock('webextension-polyfill', () => ({
        __esModule: true,
        default: {
          storage: extStorage,
          runtime: { id: 'ext-pred', onMessage: { addListener: jest.fn(), removeListener: jest.fn() } }
        }
      }));
      const { usePredictionsStore: isolated, buildPredictionsPrefsStorageKey: buildKey } = await import('./store');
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
              hasRestoredBurners: true,
              watchlist: [7, -1, 1.5]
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
        hasRestoredBurners: true,
        watchlist: [7]
      });
      listener!({ [k]: { newValue: undefined } }, 'local');
      expect(isolated.getState()).toMatchObject({
        prefsHydratedScopeKey: k,
        proMode: false,
        acceptedTermsVersion: undefined,
        watchlist: []
      });
    });
  });
});
