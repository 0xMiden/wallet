import type { Address } from 'viem';

import { derivePredictionsBurnerKey, MAX_PREDICTIONS_BURNER_INDEX } from 'lib/miden/predictions-key/derive';
import type { PredictionsSignerPort } from 'lib/predictions/signing';
import type { PredictionVenueClient } from 'lib/predictions/venue';

import { scanNextPredictionsBurnerBatch, scanPredictionsBurners } from './scanner';

const ROOT_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const ACC_PUB = 'mm1account';

describe('Predictions gap-limit recovery scanner', () => {
  it('detects +<enc> outcome shares, Spot USDC, Clearinghouse activity, and throttled userRole up to gap limit 5', async () => {
    const addr0 = derivePredictionsBurnerKey(ROOT_KEY, 0).address.toLowerCase();
    const addr2 = derivePredictionsBurnerKey(ROOT_KEY, 2).address.toLowerCase();
    const addr6 = derivePredictionsBurnerKey(ROOT_KEY, 6).address.toLowerCase();

    const roleCalls: string[] = [];
    let currentTimeMs = 1_000_000;
    const sleepCalls: number[] = [];

    const venueClient = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async (user: Address) => {
        const u = user.toLowerCase();
        if (u === addr0) {
          return { balances: [{ coin: '+50', token: 50, total: '12', hold: '0' }] };
        }
        if (u === addr2) {
          return { balances: [{ coin: 'USDC', token: 0, total: '15', hold: '0' }] };
        }
        return { balances: [] };
      }),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async (user: Address) => {
        const u = user.toLowerCase();
        roleCalls.push(u);
        return u === addr6 ? 'user' : 'missing';
      })
    } as unknown as PredictionVenueClient;

    const discoveredStream: number[] = [];
    const predictionsRestoreBurners = jest.fn(async () => []);
    const res = await scanPredictionsBurners({
      accountPublicKey: ACC_PUB,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient,
      signer: { predictionsRestoreBurners } as unknown as PredictionsSignerPort,
      onDiscovered: detail => {
        discoveredStream.push(detail.index);
      },
      now: () => currentTimeMs,
      sleep: async ms => {
        sleepCalls.push(ms);
        currentTimeMs += ms;
      }
    });

    expect(discoveredStream).toEqual([0, 2, 6]);
    expect(res.discovered.map(d => d.index)).toEqual([0, 2, 6]);
    expect(res.highestScannedIndex).toBe(11);
    expect(roleCalls).not.toContain(addr0);
    expect(roleCalls).not.toContain(addr2);
    expect(sleepCalls.length).toBeGreaterThan(0);
    expect(predictionsRestoreBurners).toHaveBeenCalledWith(ACC_PUB, [
      { index: 0, activatedOnHyperCore: true },
      { index: 2, activatedOnHyperCore: true },
      { index: 6, activatedOnHyperCore: true }
    ]);

    const batchRestore = jest.fn(async () => []);
    const batch = await scanNextPredictionsBurnerBatch({
      accountPublicKey: ACC_PUB,
      startIndex: 6,
      batchSize: 5,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient,
      signer: { predictionsRestoreBurners: batchRestore } as unknown as PredictionsSignerPort,
      sleep: async () => {}
    });
    expect(batch.highestScannedIndex).toBe(10);
    expect(batchRestore).toHaveBeenCalledWith(ACC_PUB, [{ index: 6, activatedOnHyperCore: true }]);
  });

  it('discovers margin-only burners and bounds the default batch to the final index', async () => {
    const startIndex = MAX_PREDICTIONS_BURNER_INDEX - 1;
    const firstAddress: Address = '0x1111111111111111111111111111111111111111';
    const finalAddress: Address = '0x2222222222222222222222222222222222222222';
    const deriveAddress = jest.fn((index: number) => (index === startIndex ? firstAddress : finalAddress));
    const onDiscovered = jest.fn();
    const venueClient = {
      fetchClearinghouseState: jest
        .fn()
        .mockResolvedValueOnce({ marginSummary: { accountValue: '0' }, withdrawable: '4', assetPositions: [] })
        .mockResolvedValueOnce({
          marginSummary: { accountValue: '0' },
          withdrawable: '0',
          assetPositions: [{ position: { szi: '-0.01' } }]
        }),
      fetchSpotClearinghouseState: jest.fn().mockResolvedValue({}),
      fetchFrontendOpenOrders: jest.fn().mockResolvedValue([]),
      fetchUserRole: jest.fn()
    };

    const result = await scanNextPredictionsBurnerBatch({
      accountPublicKey: ACC_PUB,
      startIndex,
      deriveAddress,
      venueClient,
      onDiscovered
    });

    expect(deriveAddress.mock.calls).toEqual([[startIndex], [MAX_PREDICTIONS_BURNER_INDEX]]);
    expect(result.discovered).toMatchObject([
      { address: firstAddress, activatedOnHyperCore: true, perpWithdrawableUsd: '4', hasOpenOrdersOrPositions: false },
      { address: finalAddress, activatedOnHyperCore: true, perpWithdrawableUsd: '0', hasOpenOrdersOrPositions: true }
    ]);
    expect(result.highestScannedIndex).toBe(MAX_PREDICTIONS_BURNER_INDEX);
    expect(onDiscovered.mock.calls).toEqual(result.discovered.map(detail => [detail]));
    expect(venueClient.fetchUserRole).not.toHaveBeenCalled();
  });

  it('respects AbortSignal mid-scan, stops cleanly on empty range, and handles RPC rejections', async () => {
    const controller = new AbortController();
    controller.abort();
    const emptyVenue = {
      fetchClearinghouseState: jest.fn(async () => {
        throw new Error('ch error');
      }),
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'missing' as const)
    } as unknown as PredictionVenueClient;

    const aborted = await scanPredictionsBurners({
      accountPublicKey: ACC_PUB,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient: emptyVenue,
      signal: controller.signal,
      sleep: async () => {}
    });
    expect(aborted.discovered).toEqual([]);
    expect(aborted.highestScannedIndex).toBe(-1);

    const nextCtrl = new AbortController();
    await expect(
      scanNextPredictionsBurnerBatch({
        accountPublicKey: ACC_PUB,
        startIndex: 0,
        batchSize: 3,
        deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
        venueClient: emptyVenue,
        signal: nextCtrl.signal,
        sleep: async () => {}
      })
    ).rejects.toThrow('ch error');

    const idleVenue = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'missing' as const)
    } as unknown as PredictionVenueClient;
    const res = await scanNextPredictionsBurnerBatch({
      accountPublicKey: ACC_PUB,
      startIndex: 0,
      batchSize: 3,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient: idleVenue,
      signal: nextCtrl.signal,
      sleep: async () => {}
    });
    expect(res.discovered).toEqual([]);
    expect(res.highestScannedIndex).toBe(2);
  });

  it('aborts cleanly mid-RPC across scanPredictionsBurners and scanNextPredictionsBurnerBatch', async () => {
    const addr0 = derivePredictionsBurnerKey(ROOT_KEY, 0).address.toLowerCase();
    const rpcCtrl = new AbortController();
    const chSignals: Array<AbortSignal | undefined> = [];
    const openOrderSignals: Array<AbortSignal | undefined> = [];
    const discoveredMidRpc: number[] = [];
    const restoreMidRpc = jest.fn(async () => []);

    const midRpcVenue = {
      fetchClearinghouseState: jest.fn(async (user: Address, signal?: AbortSignal) => {
        chSignals.push(signal);
        if (user.toLowerCase() !== addr0) {
          rpcCtrl.abort();
        }
        return {
          marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          crossMaintenanceMarginUsed: '0',
          withdrawable: '0',
          assetPositions: [],
          time: 1
        };
      }),
      fetchSpotClearinghouseState: jest.fn(async (user: Address) => ({
        balances: user.toLowerCase() === addr0 ? [{ coin: 'USDC', token: 0, total: '5', hold: '0' }] : []
      })),
      fetchFrontendOpenOrders: jest.fn(async (_user: Address, signal?: AbortSignal) => {
        openOrderSignals.push(signal);
        return [];
      }),
      fetchUserRole: jest.fn(async () => 'missing' as const)
    } as unknown as PredictionVenueClient;

    const midRpcRes = await scanPredictionsBurners({
      accountPublicKey: ACC_PUB,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient: midRpcVenue,
      signer: { predictionsRestoreBurners: restoreMidRpc } as unknown as PredictionsSignerPort,
      onDiscovered: detail => {
        discoveredMidRpc.push(detail.index);
      },
      signal: rpcCtrl.signal,
      sleep: async () => {}
    });

    expect(chSignals[0]).toBe(rpcCtrl.signal);
    expect(openOrderSignals[0]).toBe(rpcCtrl.signal);
    expect(midRpcVenue.fetchUserRole).not.toHaveBeenCalled();
    expect(restoreMidRpc).not.toHaveBeenCalled();
    expect(discoveredMidRpc).toEqual([0]);
    expect(midRpcRes.highestScannedIndex).toBe(0);

    const restoreMidSleep = jest.fn(async () => []);
    const sleepVenue = {
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      })),
      fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async () => 'missing' as const)
    } as unknown as PredictionVenueClient;

    const batchCtrl = new AbortController();
    const midBatchRes = await scanNextPredictionsBurnerBatch({
      accountPublicKey: ACC_PUB,
      startIndex: 0,
      batchSize: 3,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient: {
        ...sleepVenue,
        fetchSpotClearinghouseState: jest.fn(async (user: Address, signal?: AbortSignal) => {
          expect(signal).toBe(batchCtrl.signal);
          if (user.toLowerCase() === addr0) {
            return { balances: [{ coin: 'USDC', token: 0, total: '5', hold: '0' }] };
          }
          batchCtrl.abort();
          return { balances: [] };
        })
      } as unknown as PredictionVenueClient,
      signer: { predictionsRestoreBurners: restoreMidSleep } as unknown as PredictionsSignerPort,
      signal: batchCtrl.signal,
      sleep: async () => {}
    });
    expect(midBatchRes.highestScannedIndex).toBe(0);
    expect(restoreMidSleep).not.toHaveBeenCalled();

    // Abort mid-fetchUserRole and abort-triggered RPC rejection both stop cleanly without throwing or persisting.
    const roleAbortCtrl = new AbortController();
    const roleAbortRes = await scanPredictionsBurners({
      accountPublicKey: ACC_PUB,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient: {
        ...sleepVenue,
        fetchUserRole: jest.fn(async (_user: Address, signal?: AbortSignal) => {
          expect(signal).toBe(roleAbortCtrl.signal);
          roleAbortCtrl.abort();
          return 'user' as const;
        })
      } as unknown as PredictionVenueClient,
      signer: { predictionsRestoreBurners: restoreMidSleep } as unknown as PredictionsSignerPort,
      signal: roleAbortCtrl.signal,
      sleep: async () => {}
    });
    expect(roleAbortRes.discovered).toEqual([]);
    expect(roleAbortRes.highestScannedIndex).toBe(-1);
    expect(restoreMidSleep).not.toHaveBeenCalled();

    const rejectAbortCtrl = new AbortController();
    const rejectAbortRes = await scanNextPredictionsBurnerBatch({
      accountPublicKey: ACC_PUB,
      startIndex: 0,
      batchSize: 2,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient: {
        ...sleepVenue,
        fetchClearinghouseState: jest.fn(async (_user: Address, signal?: AbortSignal) => {
          expect(signal).toBe(rejectAbortCtrl.signal);
          rejectAbortCtrl.abort();
          throw new Error('Request aborted');
        })
      } as unknown as PredictionVenueClient,
      signal: rejectAbortCtrl.signal,
      sleep: async () => {}
    });
    expect(rejectAbortRes.highestScannedIndex).toBe(-1);
  });
});
