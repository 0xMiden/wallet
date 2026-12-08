import type { Address } from 'viem';

import * as Repo from 'lib/miden/repo';
import { resetUserRoleRateLimiterForTests } from 'lib/perps/user-role-rate-limiter';
import { usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import type { PredictionVenueClient } from 'lib/predictions/venue';

import {
  fetchPredictionBurnerAccountSnapshot,
  syncActivePredictionsTransfers
} from './use-predictions-exposure-bootstrap';

jest.mock('lib/miden/repo', () => {
  const rows: Array<Record<string, unknown>> = [];
  return {
    __predRows: rows,
    predictionsTransfers: {
      filter: (fn: (row: Record<string, unknown>) => boolean) => ({
        toArray: async () => rows.filter(fn)
      })
    }
  };
});

const BURNER = { index: 0, address: '0x1111111111111111111111111111111111111111' as Address };

const MARKET_5: PredictionOutcomeMarket = {
  venue: 'hyperliquid-hip4',
  outcomeId: 5,
  title: 'Test Market',
  shortLabel: 'Test',
  description: 'Desc',
  category: 'crypto',
  sideSpecs: [
    { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 50, coin: '#50', balanceCoin: '+50', assetId: 100_000_050 },
    { side: 1, label: 'No', shortLabel: 'No', encoding: 51, coin: '#51', balanceCoin: '+51', assetId: 100_000_051 }
  ],
  yesPx: '0.6',
  noPx: '0.4',
  prevYesPx: '0.5',
  change24hPct: 20,
  dayNtlVlm: '100',
  midPx: '0.6',
  markPx: '0.6',
  settled: false
};

describe('Predictions exposure bootstrap snapshot fetcher', () => {
  beforeEach(() => {
    resetUserRoleRateLimiterForTests();
    (Repo as unknown as { __predRows: unknown[] }).__predRows.length = 0;
    usePredictionsStore.getState().resetOnLock();
  });

  it('syncs hasActiveTransfers from Repo.predictionsTransfers while ignoring restored backup rows', async () => {
    const rows = (Repo as unknown as { __predRows: Array<Record<string, unknown>> }).__predRows;
    rows.push({ id: 'restored', accountId: 'acc1', status: 'pending', restoredFromBackup: true });
    expect(await syncActivePredictionsTransfers('acc1')).toBe(false);
    expect(usePredictionsStore.getState().hasActiveTransfers).toBe(false);

    rows.push({ id: 'live', accountId: 'acc1', status: 'settling', restoredFromBackup: false });
    expect(await syncActivePredictionsTransfers('acc1')).toBe(true);
    expect(usePredictionsStore.getState().hasActiveTransfers).toBe(true);
  });

  it('queries settledOutcome strictly for non-zero +<enc> holdings and respects shared userRole rate limiter', async () => {
    const fetchSettledOutcomesForHoldings = jest.fn(async (ids: number[]) => ({
      5: {
        outcomeId: ids[0]!,
        settledPxBySide: ['1', '0'] as [string, string],
        settleFractionSide0: 1,
        winningSide: 0 as const
      }
    }));

    const venueClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({
        balances: [
          { coin: 'USDC', token: 0, total: '10', hold: '0' },
          { coin: '+50', token: 50, total: '20', hold: '0' },
          { coin: '+90', token: 90, total: '0', hold: '0' }
        ]
      })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'user' as const),
      fetchSettledOutcomesForHoldings
    } as unknown as PredictionVenueClient;

    const res = await fetchPredictionBurnerAccountSnapshot(venueClient, BURNER, [MARKET_5]);
    expect(res.ok).toBe(true);
    expect(fetchSettledOutcomesForHoldings).toHaveBeenCalledWith([5]);
    expect(res.snapshot?.holdings).toHaveLength(1);
    expect(res.snapshot?.holdings[0]).toMatchObject({
      outcomeId: 5,
      shares: '20',
      markPx: '1',
      marketValueUsd: '20.0000'
    });
    expect(venueClient.fetchUserRole).not.toHaveBeenCalled();

    // Unfunded burner uses throttled shared userRole slot (max 2 per 15s).
    const emptyClient = {
      ...venueClient,
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
      fetchSettledOutcomesForHoldings: jest.fn(async () => ({})),
      fetchUserRole: jest.fn(async () => 'missing' as const)
    } as unknown as PredictionVenueClient;

    await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, []);
    await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, []);
    const third = await fetchPredictionBurnerAccountSnapshot(emptyClient, BURNER, []);
    expect(emptyClient.fetchUserRole).toHaveBeenCalledTimes(2);
    expect(third.snapshot?.userRole).toBe('missing');
  });

  it('requires allOk on cold start while preserving prevSnapshot on warm partial failures', async () => {
    const partialFailClient = {
      fetchClearinghouseState: jest.fn(async () => {
        throw new Error('HTTP 500');
      }),
      fetchSpotClearinghouseState: jest.fn(async () => ({
        balances: [{ coin: 'USDC', token: 0, total: '5', hold: '0' }]
      })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'user' as const),
      fetchSettledOutcomesForHoldings: jest.fn(async () => ({}))
    } as unknown as PredictionVenueClient;

    const cold = await fetchPredictionBurnerAccountSnapshot(partialFailClient, BURNER, []);
    expect(cold.ok).toBe(false);
    expect(cold.snapshot).toBeNull();

    const prevSnap = {
      burnerIndex: 0,
      address: BURNER.address,
      userRole: 'user' as const,
      activated: true,
      spotUsdcUsd: '5',
      perpWithdrawableUsd: '12',
      perpAccountValueUsd: '12',
      outcomeSharesValueUsd: '0',
      clearinghouse: null,
      spotBalances: [],
      holdings: [],
      openOrders: [],
      updatedAt: 1
    };
    const warm = await fetchPredictionBurnerAccountSnapshot(partialFailClient, BURNER, [], prevSnap);
    expect(warm.ok).toBe(false);
    expect(warm.snapshot?.perpAccountValueUsd).toBe('12');
    expect(warm.snapshot?.spotUsdcUsd).toBe('5');
  });
});
