import type { Address } from 'viem';

import { derivePerpsBurnerKey } from 'lib/miden/perps-key/derive';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import type { PerpsSignerPort } from 'lib/perps/signing';

import { scanNextPerpsBurnerBatch, scanPerpsBurners } from './scanner';

const ROOT_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const ACC_PUB = 'mm1account';

describe('perps gap-limit recovery scanner', () => {
  it('scans deterministically up to GAP_LIMIT=5 empty addresses, checks Weight-4 before throttled userRole (<=2/15s), and restores discovered burners', async () => {
    const addr0 = derivePerpsBurnerKey(ROOT_KEY, 0).address.toLowerCase();
    const addr3 = derivePerpsBurnerKey(ROOT_KEY, 3).address.toLowerCase();
    const addr7 = derivePerpsBurnerKey(ROOT_KEY, 7).address.toLowerCase();

    const callOrder: string[] = [];
    let currentTimeMs = 1_000_000;
    const sleepCalls: number[] = [];

    const infoClient = {
      fetchClearinghouseState: jest.fn(async (user: Address) => {
        const u = user.toLowerCase();
        callOrder.push(`ch:${u}`);
        if (u === addr3) {
          return {
            marginSummary: { accountValue: '25.5', totalNtlPos: '0', totalRawUsd: '25.5', totalMarginUsed: '0' },
            crossMarginSummary: { accountValue: '25.5', totalNtlPos: '0', totalRawUsd: '25.5', totalMarginUsed: '0' },
            crossMaintenanceMarginUsed: '0',
            withdrawable: '25.5',
            assetPositions: [],
            time: 1
          };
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
      fetchSpotClearinghouseState: jest.fn(async (user: Address) => {
        const u = user.toLowerCase();
        callOrder.push(`spot:${u}`);
        if (u === addr0) {
          return { balances: [{ coin: 'USDC', token: 0, total: '12', hold: '0' }] };
        }
        return { balances: [] };
      }),
      fetchFrontendOpenOrders: jest.fn(async () => []),
      fetchUserRole: jest.fn(async (user: Address) => {
        const u = user.toLowerCase();
        callOrder.push(`role:${u}`);
        // Index 7 was activated with $1 before withdrawing to $0 -> role='user'!
        return u === addr7 ? 'user' : 'missing';
      })
    } as unknown as PerpsInfoClient;

    const perpsRestoreBurners = jest.fn(async () => []);
    const res = await scanPerpsBurners({
      accountPublicKey: ACC_PUB,
      deriveAddress: idx => derivePerpsBurnerKey(ROOT_KEY, idx).address,
      infoClient,
      signer: { perpsRestoreBurners } as unknown as PerpsSignerPort,
      now: () => currentTimeMs,
      sleep: async ms => {
        sleepCalls.push(ms);
        currentTimeMs += ms;
      }
    });

    // Indices discovered: 0 (spot), 3 (clearinghouse), 7 (activated userRole) -> consecutive misses after 7 are 8,9,10,11,12 -> stops after 12!
    expect(res.discovered.map(d => d.index)).toEqual([0, 3, 7]);
    expect(res.highestScannedIndex).toBe(12);
    expect(perpsRestoreBurners).toHaveBeenCalledWith(ACC_PUB, [
      { index: 0, activatedOnHyperCore: true },
      { index: 3, activatedOnHyperCore: true },
      { index: 7, activatedOnHyperCore: true }
    ]);

    // Weight-4 clearinghouse ran for addr0, and userRole was skipped for funded addr0 & addr3
    expect(callOrder.filter(c => c.startsWith('role:'))).not.toContain(`role:${addr0}`);
    expect(callOrder.filter(c => c.startsWith('role:'))).not.toContain(`role:${addr3}`);
    // More than 2 userRole checks occurred -> throttle slept to stay <= 2 per 15s
    expect(sleepCalls.length).toBeGreaterThan(0);
    expect(sleepCalls.some(ms => ms >= 10_000)).toBe(true);
  });

  it('scanNextPerpsBurnerBatch scans an explicit 10-address window starting from startIndex', async () => {
    const infoClient = {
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
    } as unknown as PerpsInfoClient;

    const batch = await scanNextPerpsBurnerBatch({
      accountPublicKey: ACC_PUB,
      startIndex: 13,
      batchSize: 10,
      deriveAddress: idx => derivePerpsBurnerKey(ROOT_KEY, idx).address,
      infoClient,
      sleep: async () => {}
    });

    expect(batch.highestScannedIndex).toBe(22);
    expect(infoClient.fetchClearinghouseState).toHaveBeenCalledTimes(10);
  });
});
