import type { Address } from 'viem';

import { type WalletAccount, WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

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

  it('prunes stale burnerSnapshots on hydrateBurners and resets store when unlocked currentAccount changes', () => {
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-a' } as unknown as WalletAccount
    });

    usePerpsStore.getState().hydrateBurners([
      { index: 0, address: B0, alias: 'Main', createdAt: 1 },
      { index: 1, address: B1, alias: 'Desk', createdAt: 2 }
    ]);
    usePerpsStore.getState().applyBurnerSnapshot(makeSnapshot(0, B0, '10'));
    usePerpsStore.getState().applyBurnerSnapshot(makeSnapshot(1, B1, '25.5', true));
    expect(usePerpsStore.getState().totalExposureUsd).toBeCloseTo(35.5);

    // Dropping burner 1 must prune burnerSnapshots[1] and recompute exposure.
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    expect(usePerpsStore.getState().burnerSnapshots[1]).toBeUndefined();
    expect(usePerpsStore.getState().totalExposureUsd).toBeCloseTo(10);

    // Replacing burner 0's address at the same index must also prune the stale snapshot.
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: B1, alias: 'Replaced', createdAt: 2 }]);
    expect(usePerpsStore.getState().burnerSnapshots[0]).toBeUndefined();
    expect(usePerpsStore.getState().totalExposureUsd).toBe(0);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    usePerpsStore.getState().setHydratedAccountPublicKey('acct-a');
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe('acct-a');

    // Switching unlocked account publicKey resets Perps state.
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-b' } as unknown as WalletAccount
    });
    expect(usePerpsStore.getState().loaded).toBe(false);
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBeNull();
    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);
  });

  it('tracks exposureHydrated and hydratedApiUrl independently from loaded and resets both on resetOnLock', async () => {
    jest.isolateModules(() => {
      const { usePerpsStore: freshStore } = require('./store') as typeof import('./store');
      expect(freshStore.getState().exposureHydrated).toBe(false);
      expect(freshStore.getState().hydratedApiUrl).toBeNull();
      expect(freshStore.getState().exposureChecking).toBe(true);
      expect(freshStore.getState().hasActiveTransfers).toBe(false);
    });

    const store = usePerpsStore.getState();
    expect(store.exposureHydrated).toBe(false);
    expect(store.hydratedApiUrl).toBeNull();
    expect(store.exposureChecking).toBe(true);
    expect(store.hasActiveTransfers).toBe(false);

    // First burner snapshot sets loaded=true without falsely marking exposureHydrated=true.
    store.hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    store.applyBurnerSnapshot(makeSnapshot(0, B0, '0'));
    expect(usePerpsStore.getState().loaded).toBe(true);
    expect(usePerpsStore.getState().exposureHydrated).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    // Active non-terminal funding transfers maintain hasAnyExposure even with $0 HyperCore balance.
    store.setHasActiveTransfers(true);
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    store.hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    store.applyBurnerSnapshot(makeSnapshot(0, B0, '0'));
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    store.setHasActiveTransfers(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    store.setHydratedAccountPublicKey('acct-a', 'https://api.hyperliquid-testnet.xyz');
    store.setExposureHydrated(true);
    store.setExposureChecking(false);
    expect(usePerpsStore.getState()).toMatchObject({
      exposureHydrated: true,
      exposureChecking: false,
      hydratedAccountPublicKey: 'acct-a',
      hydratedApiUrl: 'https://api.hyperliquid-testnet.xyz'
    });

    // Updating account without explicit apiUrl preserves hydratedApiUrl; passing null clears both.
    store.setHydratedAccountPublicKey('acct-b');
    expect(usePerpsStore.getState().hydratedApiUrl).toBe('https://api.hyperliquid-testnet.xyz');
    store.setHydratedAccountPublicKey(null);
    expect(usePerpsStore.getState().hydratedApiUrl).toBeNull();

    store.setHydratedAccountPublicKey('acct-a', 'https://api.hyperliquid-testnet.xyz');
    store.setExposureHydrated(true);
    store.setHasActiveTransfers(true);
    store.setBurnerLoadError('no-evm-key');
    expect(usePerpsStore.getState().burnerLoadError).toBe('no-evm-key');

    // Hydrating burners clears any prior burnerLoadError cleanly.
    store.hydrateBurners([{ index: 0, address: B0, alias: 'Main', createdAt: 1 }]);
    expect(usePerpsStore.getState().burnerLoadError).toBeNull();

    store.setBurnerLoadError('load-failed');
    store.setHasRestoredBurners(true);
    expect(usePerpsStore.getState().hasRestoredBurners).toBe(true);
    // Sibling preference setters must preserve hasRestoredBurners in persisted storage (run setProMode last so it cannot mask bugs).
    store.setSlippageBps(75);
    store.setBuilderFeeConsent(5);
    store.acceptTerms('v2');
    store.setProMode(true);

    usePerpsStore.getState().resetOnLock();
    expect(usePerpsStore.getState()).toMatchObject({
      loaded: false,
      exposureHydrated: false,
      exposureChecking: true,
      hasActiveTransfers: false,
      hasAnyExposure: false,
      hydratedAccountPublicKey: null,
      hydratedApiUrl: null,
      burnerLoadError: null,
      hasRestoredBurners: true
    });

    // Clear in-memory state and re-hydrate persisted preferences from storage.
    usePerpsStore.setState({ proMode: false, hasRestoredBurners: false });
    await usePerpsStore.getState().hydratePrefs();
    expect(usePerpsStore.getState().proMode).toBe(true);
    expect(usePerpsStore.getState().hasRestoredBurners).toBe(true);
  });
});
