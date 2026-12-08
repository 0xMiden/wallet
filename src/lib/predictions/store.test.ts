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
});
