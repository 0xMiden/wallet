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
});
