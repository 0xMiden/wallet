import type { Address } from 'viem';

import { derivePredictionsBurnerKey } from 'lib/miden/predictions-key/derive';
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

    const batch = await scanNextPredictionsBurnerBatch({
      accountPublicKey: ACC_PUB,
      startIndex: 12,
      batchSize: 5,
      deriveAddress: idx => derivePredictionsBurnerKey(ROOT_KEY, idx).address,
      venueClient,
      sleep: async () => {}
    });
    expect(batch.highestScannedIndex).toBe(16);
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
});
