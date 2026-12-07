import type { Address } from 'viem';

import { usePerpsStore } from './store';
import type { PerpsBurnerAccountSnapshot } from './types';

const B0: Address = '0x1111111111111111111111111111111111111111';
const B1: Address = '0x2222222222222222222222222222222222222222';

function makeSnapshot(
  burnerIndex: number,
  address: Address,
  accountValueUsd: string,
  hasPos = false
): PerpsBurnerAccountSnapshot {
  return {
    burnerIndex,
    address,
    userRole: Number(accountValueUsd) > 0 ? 'user' : 'missing',
    activated: Number(accountValueUsd) > 0,
    accountValueUsd,
    withdrawableUsd: accountValueUsd,
    spotUsdcUsd: '0',
    clearinghouse: hasPos
      ? {
          marginSummary: {
            accountValue: accountValueUsd,
            totalNtlPos: '100',
            totalRawUsd: accountValueUsd,
            totalMarginUsed: '10'
          },
          crossMarginSummary: {
            accountValue: accountValueUsd,
            totalNtlPos: '100',
            totalRawUsd: accountValueUsd,
            totalMarginUsed: '10'
          },
          crossMaintenanceMarginUsed: '5',
          withdrawable: '0',
          assetPositions: [
            {
              type: 'oneWay',
              position: {
                coin: 'BTC',
                szi: '0.01',
                leverage: { type: 'cross', value: 10 },
                entryPx: '95000',
                positionValue: '950',
                unrealizedPnl: '12',
                returnOnEquity: '0.12',
                liquidationPx: '86000',
                marginUsed: '95',
                maxLeverage: 50
              }
            }
          ],
          time: 100
        }
      : null,
    openOrders: [],
    updatedAt: 100
  };
}

describe('usePerpsStore', () => {
  beforeEach(() => {
    usePerpsStore.getState().resetOnLock();
  });

  it('distinguishes loaded=false initial sentinel from $0 hydrated state and aggregates multi-burner exposure', () => {
    expect(usePerpsStore.getState().loaded).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    usePerpsStore.getState().hydrateBurners([
      { index: 0, address: B0, alias: 'Main', createdAt: 1 },
      { index: 1, address: B1, alias: 'Desk', createdAt: 2 }
    ]);
    usePerpsStore.getState().applyBurnerSnapshot(makeSnapshot(0, B0, '0'));
    expect(usePerpsStore.getState().loaded).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    usePerpsStore.getState().applyBurnerSnapshot(makeSnapshot(1, B1, '25.5', true));
    expect(usePerpsStore.getState().totalExposureUsd).toBeCloseTo(25.5);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);

    usePerpsStore.getState().resetOnLock();
    expect(usePerpsStore.getState().loaded).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
  });
});
