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

    store.applyMarkets([]);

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

      expect(usePredictionsStore.getState().lastMarketSnapshotAt).toBeGreaterThanOrEqual(snapshotStartedAt);
      expect(usePredictionsStore.getState().lastMidUpdateAt).toBeNull();
      const updatedSnap = usePredictionsStore.getState().burnerSnapshots[0]!;
      expect(updatedSnap.holdings[0]!.markPx).toBe(px);
      expect(updatedSnap.holdings[0]!.marketValueUsd).toBe(value);
      expect(updatedSnap.outcomeSharesValueUsd).toBe(value);
      expect(usePredictionsStore.getState().totalExposureUsd).toBe(total);

      usePredictionsStore.getState().resetOnLock();
      expect(usePredictionsStore.getState().markets).toEqual([]);
      expect(usePredictionsStore.getState().questionGroups).toEqual([]);
    }
  );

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
});
