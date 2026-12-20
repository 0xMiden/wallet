import { act, renderHook, waitFor } from '@testing-library/react';

import { PERPS_PREFS_STORAGE_KEY } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import {
  hasPendingPerpsSnapshotRefresh,
  runSharedPerpsTransferReconcile,
  usePerpsTransferReconciler
} from './use-perps-transfer-reconciler';

let mockDexieRows: Array<Record<string, unknown>> = [];
let dexieDelay: (() => Promise<void>) | null = null;
const mockReconcilePerpsTransfers = jest.fn();
const mockStorageGet = jest.fn();

jest.mock('lib/miden/repo', () => ({
  perpsTransfers: {
    filter: (fn: (row: Record<string, unknown>) => boolean) => ({
      toArray: async () => {
        if (dexieDelay) {
          await dexieDelay();
        }
        return mockDexieRows.filter(fn);
      }
    })
  }
}));

jest.mock('lib/perps/funding/reconciler', () => ({
  reconcilePerpsTransfers: (...args: unknown[]) => mockReconcilePerpsTransfers(...args)
}));

jest.mock('lib/perps/funding/default-adapters', () => ({
  buildDefaultPerpsFundingAdapters: () => [{ rail: 'near-intents' }]
}));

let mockHookInfoClient: Record<string, unknown> = { mockInfo: true };

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: () => mockHookInfoClient
}));

jest.mock('lib/perps/exchange-client', () => ({
  buildPerpsExchangeClient: () => ({ mockExchange: true })
}));

const mockListBurners = jest.fn();

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: () => ({
    perpsListBurners: (...args: unknown[]) => mockListBurners(...args)
  })
}));

jest.mock('lib/miden/back/safe-storage', () => ({
  ...jest.requireActual<typeof import('lib/miden/back/safe-storage')>('lib/miden/back/safe-storage'),
  readVaultMarkerFingerprint: jest.fn().mockResolvedValue('synthetic-reconciler-vault-fingerprint')
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: (...args: unknown[]) => mockStorageGet(...args),
    set: jest.fn(),
    remove: jest.fn()
  })
}));

const readySnapshot = (isTestnet = false): BridgeConfigSnapshot => ({
  status: 'ready',
  network: 'mainnet',
  config: {
    perps: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet
    }
  } as BridgeConfigSnapshot['config'],
  derived: null,
  lastFetch: null
});

describe('usePerpsTransferReconciler', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDexieRows = [];
    dexieDelay = null;
    mockStorageGet.mockResolvedValue({});
    mockHookInfoClient = { mockInfo: true };
    useWalletStore.setState({ status: WalletStatus.Idle, currentAccount: null });
    usePerpsStore.getState().resetOnLock();
  });

  it('deduplicates concurrent per-account reconciles and refreshes hasActiveTransfers after settlement', async () => {
    let release!: () => void;
    mockDexieRows = [{ id: 'tx-1', accountId: 'acc-1', status: 'settling', restoredFromBackup: false }];
    usePerpsStore.getState().setHasActiveTransfers(true);

    mockReconcilePerpsTransfers.mockImplementationOnce(
      () =>
        new Promise<{ checked: number; updated: number }>(resolve => {
          release = () => {
            mockDexieRows = [{ id: 'tx-1', accountId: 'acc-1', status: 'completed', restoredFromBackup: false }];
            resolve({ checked: 1, updated: 1 });
          };
        })
    );
    mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 0, updated: 0 });

    const p1 = runSharedPerpsTransferReconcile({
      accountId: 'acc-1',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient
    });
    const p2 = runSharedPerpsTransferReconcile({
      accountId: 'acc-1',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient
    });
    const pOther = runSharedPerpsTransferReconcile({
      accountId: 'acc-2',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient
    });

    expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(2);
    release();
    const [r1, r2, rOther] = await Promise.all([p1, p2, pOther]);
    expect(r1).toEqual({ checked: 1, updated: 1 });
    expect(r2).toEqual({ checked: 1, updated: 1 });
    expect(rOther).toEqual({ checked: 0, updated: 0 });
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
  });

  it('reconciles testnet transfers using the Perps configuration', async () => {
    const accountId = 'acc-testnet';
    mockDexieRows = [{ id: 'tx-testnet', accountId, status: 'settling', restoredFromBackup: false }];
    mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 0 });
    const { unmount } = renderHook(() => usePerpsTransferReconciler(true, accountId, readySnapshot(true), false));

    await waitFor(() =>
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledWith(
        expect.objectContaining({ accountId, network: 'testnet' })
      )
    );
    unmount();
  });

  it('skips exposure reads when a cold account has no burners and no config snapshot', async () => {
    const accountId = 'acc-empty-burners';
    const fetchClearinghouseState = jest.fn();
    mockListBurners.mockResolvedValueOnce([]);
    mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 1 });

    await runSharedPerpsTransferReconcile({
      accountId,
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: { fetchClearinghouseState } as unknown as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient
    });

    expect(mockListBurners).toHaveBeenCalledWith(accountId);
    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBe(accountId);
    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(fetchClearinghouseState).not.toHaveBeenCalled();
  });

  it('marks settled exposure unhydrated if the signer cannot list burners', async () => {
    const accountId = 'acc-unavailable-burners';
    const fetchClearinghouseState = jest.fn();
    usePerpsStore.getState().setExposureHydrated(true);
    mockListBurners.mockRejectedValueOnce(new Error('Signer unavailable'));
    mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 1 });

    await runSharedPerpsTransferReconcile({
      accountId,
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: { fetchClearinghouseState } as unknown as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });

    expect(mockListBurners).toHaveBeenCalledWith(accountId);
    expect(usePerpsStore.getState().exposureHydrated).toBe(false);
    expect(fetchClearinghouseState).not.toHaveBeenCalled();
  });

  it.each(['before', 'during'])('ignores exposure work when the API changes %s signer hydration', async when => {
    const accountId = `acc-endpoint-${when}`;
    const fetchClearinghouseState = jest.fn();
    const nextApiUrl = 'https://other.example.com';
    if (when === 'before') {
      usePerpsStore.getState().setHydratedAccountPublicKey(accountId, nextApiUrl);
    } else {
      mockListBurners.mockImplementationOnce(async () => {
        usePerpsStore.getState().setHydratedAccountPublicKey(accountId, nextApiUrl);
        return [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }];
      });
    }
    mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 1 });

    await runSharedPerpsTransferReconcile({
      accountId,
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: { fetchClearinghouseState } as unknown as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });

    expect(mockListBurners).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(usePerpsStore.getState().hydratedApiUrl).toBe(nextApiUrl);
    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(fetchClearinghouseState).not.toHaveBeenCalled();
  });

  it('polls on mount and 15s interval at root when opted in or active transfers exist, and skips when disabled or idle', async () => {
    jest.useFakeTimers();
    try {
      mockReconcilePerpsTransfers.mockResolvedValue({ checked: 0, updated: 0 });

      // Neither acceptedTermsVersion nor active transfers -> skips reconciliation.
      const { rerender, unmount } = renderHook(
        ({ enabled, closeOnly }) => usePerpsTransferReconciler(enabled, 'acc-root', readySnapshot(), closeOnly),
        { initialProps: { enabled: true, closeOnly: false } }
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();

      // Active transfer exists even without acceptedTermsVersion -> reconciles immediately and every 15s.
      mockDexieRows = [{ id: 'tx-root', accountId: 'acc-root', status: 'submitted', restoredFromBackup: false }];
      rerender({ enabled: true, closeOnly: true });
      await waitFor(() => {
        expect(mockReconcilePerpsTransfers).toHaveBeenCalledWith(
          expect.objectContaining({ accountId: 'acc-root', closeOnly: true })
        );
      });

      const callsAfterMount = mockReconcilePerpsTransfers.mock.calls.length;
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockReconcilePerpsTransfers.mock.calls.length).toBeGreaterThan(callsAfterMount);

      // Disabling (wallet locked) stops polling cleanly.
      rerender({ enabled: false, closeOnly: true });
      const callsWhenDisabled = mockReconcilePerpsTransfers.mock.calls.length;
      await act(async () => {
        jest.advanceTimersByTime(30_000);
        await Promise.resolve();
      });
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(callsWhenDisabled);
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('enforces Close-Only when complete snapshot denies trade availability and chains closeOnly escalations instead of sharing closeOnly=false promises', async () => {
    const geoBlockedSnapshot: BridgeConfigSnapshot = {
      status: 'ready',
      network: 'mainnet',
      config: {
        features: { perps: true },
        perps: {
          apiUrl: 'https://api.hyperliquid.xyz',
          wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 0,
          maxLeverage: 40,
          termsVersion: 'v1'
        }
      } as unknown as BridgeConfigSnapshot['config'],
      geo: {
        state: 'ready',
        allowed: { wallet: true, earn: true, swap: true, perps: false, predictions: false }
      } as unknown as BridgeConfigSnapshot['geo'],
      derived: null,
      lastFetch: null
    };

    const featureOffSnapshot: BridgeConfigSnapshot = {
      ...geoBlockedSnapshot,
      config: {
        ...(geoBlockedSnapshot.config as unknown as Record<string, unknown>),
        features: { perps: false }
      } as unknown as BridgeConfigSnapshot['config'],
      geo: {
        state: 'ready',
        allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: false }
      } as unknown as BridgeConfigSnapshot['geo']
    };

    mockReconcilePerpsTransfers.mockResolvedValue({ checked: 0, updated: 0 });
    // Minimal snapshots lacking features/geo/platforms fall back to caller closeOnly safely without crashing.
    await runSharedPerpsTransferReconcile({
      accountId: 'acc-incomplete',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    expect(mockReconcilePerpsTransfers).toHaveBeenLastCalledWith(expect.objectContaining({ closeOnly: false }));

    await runSharedPerpsTransferReconcile({
      accountId: 'acc-geo',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: geoBlockedSnapshot
    });
    expect(mockReconcilePerpsTransfers).toHaveBeenLastCalledWith(expect.objectContaining({ closeOnly: true }));

    mockReconcilePerpsTransfers.mockClear();
    mockDexieRows = [{ id: 'tx-kill', accountId: 'acc-kill', status: 'submitted', restoredFromBackup: false }];
    const { unmount } = renderHook(() => usePerpsTransferReconciler(true, 'acc-kill', featureOffSnapshot, false));
    await waitFor(() => {
      expect(mockReconcilePerpsTransfers).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: 'acc-kill', closeOnly: true })
      );
    });
    expect(
      mockReconcilePerpsTransfers.mock.calls.some(args => (args[0] as { closeOnly?: boolean }).closeOnly === false)
    ).toBe(false);
    unmount();

    // If a closeOnly=false pass is already running, a closeOnly=true call waits for it to finish and then runs closeOnly=true sequentially.
    mockReconcilePerpsTransfers.mockReset();
    let releaseOpen!: () => void;
    const events: string[] = [];
    mockReconcilePerpsTransfers
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            events.push('open-start');
            releaseOpen = () => {
              events.push('open-end');
              resolve({ checked: 1, updated: 0 });
            };
          })
      )
      .mockImplementationOnce(async (opts: { closeOnly: boolean }) => {
        events.push(`second-start:${String(opts.closeOnly)}`);
        return { checked: 1, updated: 1 };
      });

    const pOpen = runSharedPerpsTransferReconcile({
      accountId: 'acc-escalate',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient
    });
    const pEscalate = runSharedPerpsTransferReconcile({
      accountId: 'acc-escalate',
      network: 'mainnet',
      closeOnly: true,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['open-start']);

    releaseOpen();
    const [openRes, escRes] = await Promise.all([pOpen, pEscalate]);
    expect(openRes).toEqual({ checked: 1, updated: 0 });
    expect(escRes).toEqual({ checked: 1, updated: 1 });
    expect(events).toEqual(['open-start', 'open-end', 'second-start:true']);
  });

  it('does not escalate to closeOnly:true while startup geo is loading unless features or platform are explicitly disabled', async () => {
    const loadingGeoSnapshot: BridgeConfigSnapshot = {
      status: 'ready',
      network: 'mainnet',
      config: {
        features: { perps: true },
        perps: {
          apiUrl: 'https://api.hyperliquid.xyz',
          wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 0,
          maxLeverage: 40,
          termsVersion: 'v1'
        }
      } as unknown as BridgeConfigSnapshot['config'],
      geo: { state: 'loading' } as BridgeConfigSnapshot['geo'],
      derived: null,
      lastFetch: null
    };

    mockReconcilePerpsTransfers.mockResolvedValue({ checked: 1, updated: 0 });
    await runSharedPerpsTransferReconcile({
      accountId: 'acc-loading-geo',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: loadingGeoSnapshot
    });
    expect(mockReconcilePerpsTransfers).toHaveBeenLastCalledWith(
      expect.objectContaining({ accountId: 'acc-loading-geo', closeOnly: false })
    );

    const loadingGeoKillSwitchSnapshot: BridgeConfigSnapshot = {
      ...loadingGeoSnapshot,
      config: {
        ...(loadingGeoSnapshot.config as unknown as Record<string, unknown>),
        features: { perps: false }
      } as unknown as BridgeConfigSnapshot['config']
    };
    await runSharedPerpsTransferReconcile({
      accountId: 'acc-loading-kill',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient: {} as PerpsInfoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: loadingGeoKillSwitchSnapshot
    });
    expect(mockReconcilePerpsTransfers).toHaveBeenLastCalledWith(
      expect.objectContaining({ accountId: 'acc-loading-kill', closeOnly: true })
    );
  });

  it('refreshes burnerSnapshots before clearing hasActiveTransfers on settlement and retries /info refresh failures', async () => {
    const burner = {
      index: 0,
      address: '0x1111111111111111111111111111111111111111' as `0x${string}`,
      alias: 'Main',
      createdAt: 100
    };
    const zeroSnap: PerpsBurnerAccountSnapshot = {
      burnerIndex: 0,
      address: burner.address,
      userRole: 'missing',
      activated: false,
      accountValueUsd: '0',
      withdrawableUsd: '0',
      spotUsdcUsd: '0',
      clearinghouse: null,
      openOrders: [],
      updatedAt: 100
    };
    const emptyCh = {
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      withdrawable: '0',
      assetPositions: []
    };

    usePerpsStore.getState().setHydratedAccountPublicKey('acc-settle', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([burner]);
    usePerpsStore.getState().applyBurnerSnapshot(zeroSnap);
    usePerpsStore.getState().setExposureHydrated(true);
    usePerpsStore.getState().setHasActiveTransfers(true);

    const observedExposure: boolean[] = [];
    const unsubscribe = usePerpsStore.subscribe(
      state => state.hasAnyExposure,
      value => observedExposure.push(value)
    );

    try {
      mockDexieRows = [{ id: 'tx-spot', accountId: 'acc-settle', status: 'settling', restoredFromBackup: false }];
      mockReconcilePerpsTransfers.mockImplementationOnce(async () => {
        mockDexieRows = [{ id: 'tx-spot', accountId: 'acc-settle', status: 'completed', restoredFromBackup: false }];
        return { checked: 1, updated: 1 };
      });

      const infoClient = {
        fetchClearinghouseState: jest.fn().mockResolvedValue(emptyCh),
        fetchSpotClearinghouseState: jest
          .fn()
          .mockResolvedValue({ balances: [{ coin: 'USDC', total: '50', hold: '0' }] }),
        fetchFrontendOpenOrders: jest.fn().mockResolvedValue([])
      } as unknown as PerpsInfoClient;

      await runSharedPerpsTransferReconcile({
        accountId: 'acc-settle',
        network: 'mainnet',
        closeOnly: true,
        adapters: [],
        infoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });

      expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
      expect(usePerpsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('50');
      expect(usePerpsStore.getState().totalExposureUsd).toBe(50);
      expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
      expect(observedExposure).not.toContain(false);

      // When clearing hasActiveTransfers transitions active -> false even without updated > 0, refresh still updates snapshots first.
      usePerpsStore.getState().applyBurnerSnapshot(zeroSnap);
      usePerpsStore.getState().setHasActiveTransfers(true);
      mockDexieRows = [];
      mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPerpsTransferReconcile({
        accountId: 'acc-settle',
        network: 'mainnet',
        closeOnly: true,
        adapters: [],
        infoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });
      expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
      expect(usePerpsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('50');
      expect(usePerpsStore.getState().hasAnyExposure).toBe(true);

      // If /info fails right when settlement finishes, exposureHydrated clears to false and the next pass retries the snapshot refresh.
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-retry', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([burner]);
      usePerpsStore.getState().applyBurnerSnapshot(zeroSnap);
      usePerpsStore.getState().setExposureHydrated(true);
      usePerpsStore.getState().setHasActiveTransfers(true);
      mockDexieRows = [{ id: 'tx-retry', accountId: 'acc-retry', status: 'settling', restoredFromBackup: false }];
      mockReconcilePerpsTransfers.mockImplementationOnce(async () => {
        mockDexieRows = [{ id: 'tx-retry', accountId: 'acc-retry', status: 'completed', restoredFromBackup: false }];
        return { checked: 1, updated: 1 };
      });
      const flakyInfoClient = {
        fetchClearinghouseState: jest.fn().mockRejectedValueOnce(new Error('rpc down')).mockResolvedValue(emptyCh),
        fetchSpotClearinghouseState: jest
          .fn()
          .mockRejectedValueOnce(new Error('rpc down'))
          .mockResolvedValue({ balances: [{ coin: 'USDC', total: '25', hold: '0' }] }),
        fetchFrontendOpenOrders: jest.fn().mockRejectedValueOnce(new Error('rpc down')).mockResolvedValue([])
      } as unknown as PerpsInfoClient;

      await runSharedPerpsTransferReconcile({
        accountId: 'acc-retry',
        network: 'mainnet',
        closeOnly: true,
        adapters: [],
        infoClient: flakyInfoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });
      expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
      expect(usePerpsStore.getState().exposureHydrated).toBe(false);

      mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPerpsTransferReconcile({
        accountId: 'acc-retry',
        network: 'mainnet',
        closeOnly: true,
        adapters: [],
        infoClient: flakyInfoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });
      expect(usePerpsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('25');
      expect(usePerpsStore.getState().hasAnyExposure).toBe(true);

      // Cold state with empty burners hydrates burners via signer.perpsListBurners before refreshing snapshots.
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHasActiveTransfers(true);
      mockListBurners.mockResolvedValueOnce([burner]);
      mockDexieRows = [{ id: 'tx-cold', accountId: 'acc-cold', status: 'settling', restoredFromBackup: false }];
      mockReconcilePerpsTransfers.mockImplementationOnce(async () => {
        mockDexieRows = [{ id: 'tx-cold', accountId: 'acc-cold', status: 'completed', restoredFromBackup: false }];
        return { checked: 1, updated: 1 };
      });
      await runSharedPerpsTransferReconcile({
        accountId: 'acc-cold',
        network: 'mainnet',
        closeOnly: true,
        adapters: [],
        infoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });
      expect(mockListBurners).toHaveBeenCalledWith('acc-cold');
      expect(usePerpsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('50');
      expect(usePerpsStore.getState().hasAnyExposure).toBe(true);

      // When one transfer settles (updated > 0) while a sibling transfer stays active (nextActive=true), snapshots still refresh immediately.
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-partial', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([burner]);
      usePerpsStore.getState().applyBurnerSnapshot(zeroSnap);
      usePerpsStore.getState().setHasActiveTransfers(true);
      mockDexieRows = [
        { id: 'tx-p1', accountId: 'acc-partial', status: 'settling', restoredFromBackup: false },
        { id: 'tx-p2', accountId: 'acc-partial', status: 'pending', restoredFromBackup: false }
      ];
      mockReconcilePerpsTransfers.mockImplementationOnce(async () => {
        mockDexieRows = [
          { id: 'tx-p1', accountId: 'acc-partial', status: 'completed', restoredFromBackup: false },
          { id: 'tx-p2', accountId: 'acc-partial', status: 'pending', restoredFromBackup: false }
        ];
        return { checked: 2, updated: 1 };
      });
      await runSharedPerpsTransferReconcile({
        accountId: 'acc-partial',
        network: 'mainnet',
        closeOnly: false,
        adapters: [],
        infoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });
      expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
      expect(usePerpsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('50');
      expect(usePerpsStore.getState().totalExposureUsd).toBe(50);

      // Hook tick with hadActiveTransfers=true and an empty Dexie queue refreshes snapshots instead of early-returning.
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-hook-cleared', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([burner]);
      usePerpsStore.getState().applyBurnerSnapshot(zeroSnap);
      usePerpsStore.getState().setHasActiveTransfers(true);
      mockDexieRows = [];
      mockReconcilePerpsTransfers.mockClear();
      mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 0, updated: 0 });
      mockHookInfoClient = infoClient as unknown as Record<string, unknown>;
      const { unmount } = renderHook(() => usePerpsTransferReconciler(true, 'acc-hook-cleared', readySnapshot(), true));
      await waitFor(() => {
        expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
      });
      expect(usePerpsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('50');
      expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
      unmount();
    } finally {
      unsubscribe();
    }
  });

  it('drops stale reconciler and snapshot writes when the wallet locks or switches accounts mid-flight (C-68)', async () => {
    const burner = { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 };
    const infoClient = {
      fetchClearinghouseState: jest.fn().mockResolvedValue({
        marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '0',
        assetPositions: [],
        time: 1
      }),
      fetchSpotClearinghouseState: jest.fn().mockResolvedValue({
        balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0', entryNtl: '0' }]
      }),
      fetchFrontendOpenOrders: jest.fn().mockResolvedValue([]),
      fetchUserRole: jest.fn().mockResolvedValue('missing')
    } as unknown as PerpsInfoClient;

    // Case 1: Wallet locks while reconcilePerpsTransfers is in flight for acc-a.
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acc-a' } as never
    });
    mockStorageGet.mockResolvedValue({ perps_prefs_v1: { acceptedTermsVersion: '1' } });
    mockDexieRows = [{ id: 'tx-lock', accountId: 'acc-a', status: 'pending', restoredFromBackup: false }];
    mockListBurners.mockResolvedValue([burner]);

    let releaseReconcile!: () => void;
    mockReconcilePerpsTransfers.mockImplementationOnce(
      () =>
        new Promise<{ checked: number; updated: number }>(resolve => {
          releaseReconcile = () => resolve({ checked: 1, updated: 1 });
        })
    );

    const lockedRun = runSharedPerpsTransferReconcile({
      accountId: 'acc-a',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    await waitFor(() => {
      expect(typeof releaseReconcile).toBe('function');
    });

    useWalletStore.setState({ status: WalletStatus.Locked });
    releaseReconcile();
    await lockedRun;

    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBeNull();
    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);

    // Case 2: Wallet switches from acc-a to acc-b BEFORE acc-b hydrates while acc-a's perpsListBurners is in flight.
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acc-a' } as never
    });
    usePerpsStore.getState().resetOnLock();
    mockDexieRows = [{ id: 'tx-switch', accountId: 'acc-a', status: 'pending', restoredFromBackup: false }];
    mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 1 });
    let releaseBurners!: (list: Array<typeof burner>) => void;
    mockListBurners.mockImplementationOnce(
      () =>
        new Promise<Array<typeof burner>>(resolve => {
          releaseBurners = resolve;
        })
    );

    const switchRun = runSharedPerpsTransferReconcile({
      accountId: 'acc-a',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    await waitFor(() => {
      expect(typeof releaseBurners).toBe('function');
    });

    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acc-b' } as never
    });
    releaseBurners([burner]);
    await switchRun;

    expect(usePerpsStore.getState().hydratedAccountPublicKey).toBeNull();
    expect(usePerpsStore.getState().burners).toEqual([]);
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(false);
  });

  it('aborts pre-locked, oppositeInFlight-locked, same-account lock->unlock epochs, and usePerpsTransferReconciler ticks (C-68)', async () => {
    const burner = {
      index: 0,
      address: '0x1111111111111111111111111111111111111111' as const,
      alias: 'Main',
      createdAt: 1
    };
    const chZero = {
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: [],
      time: 1
    };
    const infoClient = {
      fetchClearinghouseState: jest.fn().mockResolvedValue(chZero),
      fetchSpotClearinghouseState: jest.fn().mockResolvedValue({
        balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0', entryNtl: '0' }]
      }),
      fetchFrontendOpenOrders: jest.fn().mockResolvedValue([]),
      fetchUserRole: jest.fn().mockResolvedValue('missing')
    } as unknown as PerpsInfoClient;

    // 1) Pre-locked caller exits immediately without touching reconcilePerpsTransfers or store.
    useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: { publicKey: 'acc-prelock' } as never });
    const prelocked = await runSharedPerpsTransferReconcile({
      accountId: 'acc-prelock',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    expect(prelocked).toEqual({ checked: 0, updated: 0 });
    expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();

    // 2) oppositeInFlight awaits closeOnly -> wallet locks -> second call must NOT invoke reconcilePerpsTransfers.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-opp' } as never });
    let releaseCloseOnly!: () => void;
    mockReconcilePerpsTransfers.mockImplementationOnce(
      () =>
        new Promise<{ checked: number; updated: number }>(r => {
          releaseCloseOnly = () => r({ checked: 0, updated: 0 });
        })
    );
    const closeOnlyPromise = runSharedPerpsTransferReconcile({
      accountId: 'acc-opp',
      network: 'mainnet',
      closeOnly: true,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    const openPromise = runSharedPerpsTransferReconcile({
      accountId: 'acc-opp',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    await waitFor(() => expect(typeof releaseCloseOnly).toBe('function'));
    useWalletStore.setState({ status: WalletStatus.Locked });
    releaseCloseOnly();
    expect(await openPromise).toEqual({ checked: 0, updated: 0 });
    await closeOnlyPromise;
    expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(1);

    // 3) Lock -> unlock SAME account 'acc-same' increments lockEpoch so epoch 1 runs fresh & drops epoch 0 writes.
    mockReconcilePerpsTransfers.mockClear();
    mockListBurners.mockResolvedValue([burner]);
    mockStorageGet.mockResolvedValue({ perps_prefs_v1: { acceptedTermsVersion: '1' } });
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-same' } as never });
    usePerpsStore.getState().resetOnLock();

    let releaseEpoch0!: () => void;
    mockReconcilePerpsTransfers.mockImplementationOnce(
      () =>
        new Promise<{ checked: number; updated: number }>(r => {
          releaseEpoch0 = () => r({ checked: 1, updated: 1 });
        })
    );
    const epoch0Run = runSharedPerpsTransferReconcile({
      accountId: 'acc-same',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    await waitFor(() => expect(typeof releaseEpoch0).toBe('function'));

    // Lock wallet then unlock back to the exact same account 'acc-same' -> epoch 1.
    useWalletStore.setState({ status: WalletStatus.Locked });
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-same' } as never });

    mockDexieRows = [{ id: 'tx-e1', accountId: 'acc-same', status: 'pending', restoredFromBackup: false }];
    mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 0 });
    await runSharedPerpsTransferReconcile({
      accountId: 'acc-same',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    expect(mockReconcilePerpsTransfers).toHaveBeenCalledTimes(2);
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);

    // Epoch 0 finishes late while Ready on 'acc-same'; lockEpoch guard drops its writes & snapshot refresh.
    mockListBurners.mockClear();
    mockDexieRows = [];
    releaseEpoch0();
    await epoch0Run;
    expect(mockListBurners).not.toHaveBeenCalled();
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);

    // 4) Reconcile with reconciledUpdated=0 and !hadActiveTransfers skips else-branch sync after resetOnLock().
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-else' } as never });
    usePerpsStore.getState().resetOnLock();
    mockDexieRows = [{ id: 'tx-else', accountId: 'acc-else', status: 'pending', restoredFromBackup: false }];
    let releaseElseReconcile!: () => void;
    mockReconcilePerpsTransfers.mockImplementationOnce(
      () =>
        new Promise<{ checked: number; updated: number }>(r => {
          releaseElseReconcile = () => r({ checked: 0, updated: 0 });
        })
    );
    const elseRun = runSharedPerpsTransferReconcile({
      accountId: 'acc-else',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    await waitFor(() => expect(typeof releaseElseReconcile).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    releaseElseReconcile();
    await elseRun;
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(false);

    // 5) Mid-fetchClearinghouseState resetOnLock() drops snapshot writes & skips setExposureHydrated(false).
    usePerpsStore.getState().resetOnLock();
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-snap', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([burner]);
    usePerpsStore.getState().setExposureHydrated(true);
    mockDexieRows = [{ id: 'tx-s1', accountId: 'acc-snap', status: 'completed', restoredFromBackup: false }];
    mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 1 });
    let releaseCh!: (v: unknown) => void;
    (infoClient.fetchClearinghouseState as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(r => {
          releaseCh = r;
        })
    );
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-snap' } as never });
    const snapRun = runSharedPerpsTransferReconcile({
      accountId: 'acc-snap',
      network: 'mainnet',
      closeOnly: false,
      adapters: [],
      infoClient,
      exchangeClient: {} as PerpsExchangeClient,
      snapshot: readySnapshot()
    });
    await waitFor(() => expect(typeof releaseCh).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    usePerpsStore.getState().setExposureHydrated(true);
    releaseCh(chZero);
    await snapRun;
    expect(usePerpsStore.getState().burnerSnapshots).toEqual({});
    expect(usePerpsStore.getState().exposureHydrated).toBe(true);

    // 6) usePerpsTransferReconciler: mid-hydratePrefs lock, mid-Dexie lock, skipped-terms unmount, & interval tick lock.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-hook' } as never });
    usePerpsStore.getState().resetOnLock();
    mockReconcilePerpsTransfers.mockClear();
    let releaseHookPrefs!: (v: unknown) => void;
    mockStorageGet.mockImplementationOnce(
      () =>
        new Promise(r => {
          releaseHookPrefs = r;
        })
    );
    const hook1 = renderHook(
      ({ acc, snap }: { acc: string; snap: BridgeConfigSnapshot }) =>
        usePerpsTransferReconciler(true, acc, snap, false),
      { initialProps: { acc: 'acc-hook', snap: readySnapshot() } }
    );
    await waitFor(() => expect(typeof releaseHookPrefs).toBe('function'));
    expect(mockStorageGet).toHaveBeenLastCalledWith([PERPS_PREFS_STORAGE_KEY]);
    let dexieQueriedAfterPrefs = false;
    dexieDelay = async () => {
      dexieQueriedAfterPrefs = true;
    };
    usePerpsStore.getState().resetOnLock();
    releaseHookPrefs({ perps_prefs_v1: { acceptedTermsVersion: '1' } });
    await act(async () => {
      await new Promise(r => setTimeout(r, 0));
    });
    dexieDelay = null;
    expect(dexieQueriedAfterPrefs).toBe(false);
    expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();

    // Mid-Dexie queryActivePerpsTransfers lock abort inside runPass.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-hook-2' } as never });
    mockStorageGet.mockResolvedValue({ perps_prefs_v1: { acceptedTermsVersion: '1' } });
    let releaseHookDexie!: () => void;
    dexieDelay = () =>
      new Promise<void>(r => {
        releaseHookDexie = r;
      });
    hook1.rerender({ acc: 'acc-hook-2', snap: readySnapshot() });
    await waitFor(() => expect(typeof releaseHookDexie).toBe('function'));
    usePerpsStore.getState().resetOnLock();
    releaseHookDexie();
    await act(async () => {
      await Promise.resolve();
    });
    dexieDelay = null;
    expect(mockReconcilePerpsTransfers).not.toHaveBeenCalled();

    // Skipped-terms fast-path inside runPass (syncActivePerpsTransfers with isCancelled) aborted on unmount.
    usePerpsStore.setState({ acceptedTermsVersion: undefined });
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-hook-3' } as never });
    mockStorageGet.mockResolvedValue({});
    mockDexieRows = [];
    let passCount = 0;
    let releaseFinalSync!: () => void;
    dexieDelay = () => {
      passCount += 1;
      if (passCount === 2) {
        return new Promise<void>(r => {
          releaseFinalSync = r;
        });
      }
      return Promise.resolve();
    };
    hook1.rerender({ acc: 'acc-hook-3', snap: readySnapshot() });
    await waitFor(() => expect(typeof releaseFinalSync).toBe('function'));
    usePerpsStore.getState().setHasActiveTransfers(true);
    hook1.unmount();
    releaseFinalSync();
    await act(async () => {
      await Promise.resolve();
    });
    dexieDelay = null;
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);

    // Interval tick aborts immediately after resetOnLock() while hook remains mounted.
    jest.useFakeTimers();
    try {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-timer' } as never });
      mockStorageGet.mockClear();
      usePerpsStore.getState().resetOnLock();
      const hookTimer = renderHook(() => usePerpsTransferReconciler(true, 'acc-timer', readySnapshot(), false));
      await waitFor(() => expect(mockStorageGet).toHaveBeenCalledTimes(1));
      mockStorageGet.mockClear();
      usePerpsStore.getState().resetOnLock();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockStorageGet).not.toHaveBeenCalled();
      hookTimer.unmount();

      // Lock epoch switch mid-refresh deletes stale pendingSnapshotRefreshAccounts entry.
      jest.useRealTimers();
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-stale-perps', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([burner]);
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'acc-stale-perps' } as never
      });
      mockDexieRows = [];
      let releaseEpochFetch!: (v: unknown) => void;
      (infoClient.fetchClearinghouseState as jest.Mock).mockImplementationOnce(
        () =>
          new Promise(r => {
            releaseEpochFetch = r;
          })
      );
      mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 1 });
      const firstRun = runSharedPerpsTransferReconcile({
        accountId: 'acc-stale-perps',
        network: 'mainnet',
        closeOnly: false,
        adapters: [],
        infoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });
      await waitFor(() => expect(typeof releaseEpochFetch).toBe('function'));
      usePerpsStore.getState().resetOnLock();
      releaseEpochFetch(chZero);
      await firstRun;

      // Mounting usePerpsTransferReconciler without acceptedTermsVersion still runs when pendingSnapshotRefreshAccounts is armed.
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-unaccepted-retry', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([burner]);
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'acc-unaccepted-retry' } as never
      });
      mockDexieRows = [];
      mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 1, updated: 1 });
      (infoClient.fetchClearinghouseState as jest.Mock).mockRejectedValueOnce(new Error('temporary hl outage'));
      await runSharedPerpsTransferReconcile({
        accountId: 'acc-unaccepted-retry',
        network: 'mainnet',
        closeOnly: false,
        adapters: [],
        infoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });
      expect(hasPendingPerpsSnapshotRefresh('acc-unaccepted-retry')).toBe(true);

      (infoClient.fetchClearinghouseState as jest.Mock).mockClear();
      (infoClient.fetchClearinghouseState as jest.Mock).mockResolvedValueOnce(chZero);
      mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 0, updated: 0 });
      const prevHookInfoClient = mockHookInfoClient;
      mockHookInfoClient = infoClient as unknown as Record<string, unknown>;
      const unacceptedHook = renderHook(() =>
        usePerpsTransferReconciler(true, 'acc-unaccepted-retry', readySnapshot(), false)
      );
      try {
        await waitFor(() => expect(infoClient.fetchClearinghouseState).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(hasPendingPerpsSnapshotRefresh('acc-unaccepted-retry')).toBe(false));
      } finally {
        unacceptedHook.unmount();
        mockHookInfoClient = prevHookInfoClient;
      }

      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'acc-stale-perps' } as never
      });
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-stale-perps', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([burner]);
      (infoClient.fetchClearinghouseState as jest.Mock).mockClear();
      mockReconcilePerpsTransfers.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPerpsTransferReconcile({
        accountId: 'acc-stale-perps',
        network: 'mainnet',
        closeOnly: false,
        adapters: [],
        infoClient,
        exchangeClient: {} as PerpsExchangeClient,
        snapshot: readySnapshot()
      });
      expect(infoClient.fetchClearinghouseState).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
