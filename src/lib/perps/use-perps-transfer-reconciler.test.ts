import { act, renderHook, waitFor } from '@testing-library/react';

import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { usePerpsStore } from 'lib/perps/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { runSharedPerpsTransferReconcile, usePerpsTransferReconciler } from './use-perps-transfer-reconciler';

let mockDexieRows: Array<Record<string, unknown>> = [];
const mockReconcilePerpsTransfers = jest.fn();
const mockStorageGet = jest.fn();

jest.mock('lib/miden/repo', () => ({
  perpsTransfers: {
    filter: (fn: (row: Record<string, unknown>) => boolean) => ({
      toArray: async () => mockDexieRows.filter(fn)
    })
  }
}));

jest.mock('lib/perps/funding/reconciler', () => ({
  reconcilePerpsTransfers: (...args: unknown[]) => mockReconcilePerpsTransfers(...args)
}));

jest.mock('lib/perps/funding/default-adapters', () => ({
  buildDefaultPerpsFundingAdapters: () => [{ rail: 'near-intents' }]
}));

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: () => ({ mockInfo: true })
}));

jest.mock('lib/perps/exchange-client', () => ({
  buildPerpsExchangeClient: () => ({ mockExchange: true })
}));

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: () => ({})
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: (...args: unknown[]) => mockStorageGet(...args),
    set: jest.fn(),
    remove: jest.fn()
  })
}));

const readySnapshot = (): BridgeConfigSnapshot => ({
  status: 'ready',
  network: 'mainnet',
  config: {
    perps: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: false
    }
  } as BridgeConfigSnapshot['config'],
  derived: null,
  lastFetch: null
});

describe('usePerpsTransferReconciler', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDexieRows = [];
    mockStorageGet.mockResolvedValue({});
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
        allowed: { wallet: true, earn: true, swap: true, perps: false }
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
        allowed: { wallet: true, earn: true, swap: true, perps: true }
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
});
