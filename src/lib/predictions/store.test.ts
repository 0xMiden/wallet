import { registerPredictionsWsResetHook, usePredictionsStore } from './store';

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
});
