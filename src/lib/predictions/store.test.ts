import { getStorageProvider } from 'lib/platform/storage-adapter';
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

describe('Predictions Zustand store', () => {
  beforeEach(() => {
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-pred-default' } as never
    });
    usePredictionsStore.getState().resetOnLock();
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

    const updatedSnap = usePredictionsStore.getState().burnerSnapshots[0]!;
    expect(usePredictionsStore.getState().marketsApiUrl).toBe('https://api.example');
    expect(updatedSnap.holdings[0]!.markPx).toBe('0.75');
    expect(updatedSnap.holdings[0]!.marketValueUsd).toBe('7.5000');
    expect(updatedSnap.outcomeSharesValueUsd).toBe('7.5000');
    expect(usePredictionsStore.getState().totalExposureUsd).toBe(17.5);

    usePredictionsStore.getState().resetOnLock();
    expect(usePredictionsStore.getState().markets).toEqual([]);
    expect(usePredictionsStore.getState().marketsApiUrl).toBeNull();
    expect(usePredictionsStore.getState().questionGroups).toEqual([]);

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

    // Scoped prefs isolation across accounts & networks + resetOnLock clearing
    expect(buildPredictionsPrefsStorageKey('AcctA', 'testnet')).toBe('predictions_prefs_v1:accta:testnet');
    expect(buildPredictionsPrefsStorageKey(null)).toBe('predictions_prefs_v1');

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
    //    AND serialized writes + dirtyPrefKeys prevent earlier write onChanged echoes from clobbering concurrent local prefs
    let isolatedListener:
      | ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void)
      | null = null;
    let releaseStaleRead!: (val: Record<string, unknown>) => void;
    let releaseSetCalls: Array<() => void> = [];
    const setPayloads: Array<Record<string, unknown>> = [];
    const raceStorage = {
      local: {
        get: jest.fn(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              releaseStaleRead = resolve;
            })
        ),
        set: jest.fn((payload: Record<string, unknown>) => {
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
        getStorageProvider: () => raceStorage.local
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
      const hydratePromise = isolatedRace
        .getState()
        .hydratePrefs({ accountPublicKey: 'AcctExtRace', networkScope: 'testnet' });
      for (let i = 0; i < 6 && (!isolatedListener || raceStorage.local.get.mock.calls.length === 0); i += 1) {
        await Promise.resolve();
      }
      expect(isolatedListener).not.toBeNull();

      isolatedListener!(
        {
          [k]: {
            newValue: {
              proMode: true,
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
      await Promise.resolve();
      expect(raceStorage.local.set).toHaveBeenCalledTimes(1);

      isolatedRace.getState().acceptTerms('v-local-2');
      await Promise.resolve();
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
      for (let i = 0; i < 6 && releaseSetCalls.length === 0; i += 1) {
        await Promise.resolve();
      }
      expect(raceStorage.local.set).toHaveBeenCalledTimes(2);
      releaseSetCalls.shift()!();
      for (let i = 0; i < 4; i += 1) {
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
            await new Promise<void>(resolve => {
              releaseQueuedSet = resolve;
            });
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
        getStorageProvider: () => extStorage.local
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
      store.getState().setSlippageBps(555);
      await Promise.resolve();
      const setCountBeforeQueue = extStorage.local.set.mock.calls.length;
      store.getState().acceptTerms('v-should-cancel-1');
      store.getState().setProMode(false);
      await Promise.resolve();
      listener!({ [k]: { newValue: undefined } }, 'local');
      expect(store.getState().acceptedTermsVersion).toBeUndefined();
      expect(store.getState().proMode).toBe(false);
      releaseQueuedSet!();
      await new Promise(resolve => setTimeout(resolve, 0));
      delete disk[k];
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(extStorage.local.set.mock.calls.length).toBe(setCountBeforeQueue);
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

      // 7. Failed hydratePrefs() settles UI prefsHydratedScopeKey without trusting defaults or blocking retries.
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
      expect(store.getState().prefsHydratedScopeKey).toBe(retryScope);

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
        getStorageProvider: () => deferredExtStorage.local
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
        getStorageProvider: () => extStorage.local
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
      storageCleared();
      expect(usePredictionsStore.getState().resetGeneration).toBeGreaterThan(0);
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
        getStorageProvider: () => storageMock.local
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
      await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f71', networkScope: 'mainnet' });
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
        getStorageProvider: () => storageMock.local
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
        storageMock.local.get.mockRejectedValueOnce(new Error('transient initial hydrate read failure'));
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'testnet' });
        expect(extListener).not.toBeNull();
        expect(isoPred.getState().prefsScopeKey).toBe(keyA);

        isoPred.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(pendingRelease).not.toBeNull();
        const releaseW1 = pendingRelease!;

        const hydrateConcurrent = isoPred
          .getState()
          .hydratePrefs({ accountPublicKey: 'acct-f84', networkScope: 'testnet' });
        await new Promise(resolve => setTimeout(resolve, 0));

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
        getStorageProvider: () => storageMock.local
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
        storageMock.local.get.mockRejectedValueOnce(new Error('initial hydrate failed'));
        await isoPred.getState().hydratePrefs({ accountPublicKey: 'acct-f89-pred', networkScope: 'mainnet' });
        expect(extListener).not.toBeNull();

        holdNextGet = true;
        isoPred.getState().setProMode(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(holdGet).toBeDefined();

        extListener!(
          {
            [scopeKey]: {
              newValue: { proMode: false, slippageBps: 275, acceptedTermsVersion: 'v-remote' }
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

        extListener!(
          {
            [keyA]: {
              newValue: {
                proMode: false,
                slippageBps: 250,
                acceptedTermsVersion: 'v1',
                builderFeeConsentedBps: 15,
                hasRestoredBurners: true
              }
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
});
