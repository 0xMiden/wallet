import { act, renderHook } from '@testing-library/react';

import * as Repo from 'lib/miden/repo';
import { usePredictionsStore } from 'lib/predictions/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PredictionsFundingAdapter } from './funding/adapter';
import { fetchPredictionBurnerAccountSnapshot } from './use-predictions-exposure-bootstrap';
import {
  hasPendingPredictionsSnapshotRefresh,
  runSharedPredictionsTransferReconcile,
  usePredictionsTransferReconciler
} from './use-predictions-transfer-reconciler';

const mockReconcile = jest.fn();
jest.mock('./funding/reconciler', () => ({
  reconcilePredictionsTransfers: (...args: unknown[]) => mockReconcile(...args)
}));

let mockVenueClient: Record<string, unknown> = {
  fetchClearinghouseState: jest.fn(),
  dispose: jest.fn()
};
const mockListPredictionBurners = jest.fn();

jest.mock('./venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: () => mockVenueClient
}));

jest.mock('./funding/default-adapters', () => ({
  buildDefaultPredictionsFundingAdapters: () => [{ rail: 'near-intents' }]
}));

jest.mock('./signing', () => ({
  buildWalletPredictionsSigner: () => ({
    predictionsListBurners: (...args: unknown[]) => mockListPredictionBurners(...args)
  })
}));

let mockActiveRows: unknown[] = [];
jest.mock('lib/miden/repo', () => ({
  predictionsTransfers: {
    filter: jest.fn(() => ({ toArray: async () => mockActiveRows }))
  }
}));

jest.mock('./use-predictions-exposure-bootstrap', () => {
  const actual = jest.requireActual<typeof import('./use-predictions-exposure-bootstrap')>(
    './use-predictions-exposure-bootstrap'
  );
  return {
    ...actual,
    fetchPredictionBurnerAccountSnapshot: jest.fn()
  };
});

describe('shared Predictions transfer reconciler coordination', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockActiveRows = [];
    usePredictionsStore.getState().resetOnLock();
  });

  it('deduplicates concurrent reconciles and syncs active transfers from Dexie afterwards', async () => {
    let resolvePass!: () => void;
    mockReconcile.mockImplementation(
      () =>
        new Promise(resolve => {
          resolvePass = () => resolve({ checked: 1, updated: 1 });
        })
    );

    const adapters = [] as PredictionsFundingAdapter[];
    const snapshot = { status: 'ready', network: 'mainnet' } as unknown as BridgeConfigSnapshot;

    const p1 = runSharedPredictionsTransferReconcile({
      accountId: 'acc1',
      closeOnly: false,
      adapters,
      snapshot
    });
    const p2 = runSharedPredictionsTransferReconcile({
      accountId: 'acc1',
      closeOnly: false,
      adapters,
      snapshot
    });
    expect(p1).toBe(p2);

    resolvePass();
    expect(await p1).toEqual({ checked: 1, updated: 1 });
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    expect(Repo.predictionsTransfers.filter).toHaveBeenCalled();
  });

  it('refreshes burner snapshots only when transfers updated, clearedActive, or a prior refresh failed', async () => {
    const fetchMock = jest.mocked(fetchPredictionBurnerAccountSnapshot);
    const venueClient = {
      fetchClearinghouseState: jest.fn(),
      dispose: jest.fn()
    } as never;
    const burner = {
      index: 0,
      address: '0x1111111111111111111111111111111111111111' as const,
      alias: 'Main',
      createdAt: 1
    };
    const snapshot = {
      status: 'ready',
      network: 'mainnet',
      config: { predictions: { apiUrl: 'https://hl.example', isTestnet: false } }
    } as unknown as BridgeConfigSnapshot;

    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-refresh', 'https://hl.example');
    usePredictionsStore.getState().hydrateBurners([burner]);
    usePredictionsStore.getState().setHasActiveTransfers(false);

    // 1. Idle poll (updated=0, hadActive=false): does NOT fetch snapshot
    mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
    await runSharedPredictionsTransferReconcile({
      accountId: 'acc-refresh',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. updated > 0 triggers snapshot fetch; if it fails (ok: false), a pending retry stays armed
    fetchMock.mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });
    mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
    await runSharedPredictionsTransferReconcile({
      accountId: 'acc-refresh',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Subsequent updated=0 retries while pending flag is set, then clears on ok: true
    const refreshedSnap = {
      burnerIndex: 0,
      address: burner.address,
      userRole: 'user' as const,
      activated: true,
      spotUsdcUsd: '25',
      perpWithdrawableUsd: '0',
      perpAccountValueUsd: '0',
      outcomeSharesValueUsd: '0',
      clearinghouse: null,
      spotBalances: [],
      holdings: [],
      openOrders: [],
      updatedAt: 2
    };
    fetchMock.mockResolvedValueOnce({ ok: true, snapshot: refreshedSnap, settledOutcomes: {} });
    mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 0 });
    await runSharedPredictionsTransferReconcile({
      accountId: 'acc-refresh',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('25');

    // 4. clearedActive (hadActive=true -> Dexie has 0 active rows) triggers snapshot refresh even when updated=0
    usePredictionsStore.getState().setHasActiveTransfers(true);
    mockActiveRows = [];
    fetchMock.mockResolvedValueOnce({ ok: true, snapshot: refreshedSnap, settledOutcomes: {} });
    mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
    await runSharedPredictionsTransferReconcile({
      accountId: 'acc-refresh',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps usePredictionsTransferReconciler polling while a snapshot refresh retry is pending after hasActiveTransfers flips false, and cleans up stale retries on bail-out or lock change', async () => {
    jest.useFakeTimers();
    try {
      const fetchMock = jest.mocked(fetchPredictionBurnerAccountSnapshot);
      const burner = {
        index: 0,
        address: '0x2222222222222222222222222222222222222222' as const,
        alias: 'Main',
        createdAt: 1
      };
      const snapshot = {
        status: 'ready',
        network: 'mainnet',
        config: { predictions: { apiUrl: 'https://hl.example', isTestnet: false } }
      } as unknown as BridgeConfigSnapshot;
      const refreshedSnap = {
        burnerIndex: 0,
        address: burner.address,
        userRole: 'user' as const,
        activated: true,
        spotUsdcUsd: '42',
        perpWithdrawableUsd: '0',
        perpAccountValueUsd: '0',
        outcomeSharesValueUsd: '0',
        clearinghouse: null,
        spotBalances: [],
        holdings: [],
        openOrders: [],
        updatedAt: 5
      };

      mockVenueClient = { fetchClearinghouseState: jest.fn(), dispose: jest.fn() };
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-hook-retry', 'https://hl.example');
      usePredictionsStore.getState().setExposureHydrated(true);
      usePredictionsStore.getState().hydrateBurners([burner]);
      usePredictionsStore.getState().setHasActiveTransfers(true);
      mockActiveRows = [];

      mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
      fetchMock.mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });

      const hook = renderHook(() => usePredictionsTransferReconciler(true, 'acc-hook-retry', snapshot, false));

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(usePredictionsStore.getState().hasActiveTransfers).toBe(false);
      expect(usePredictionsStore.getState().exposureHydrated).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      fetchMock.mockResolvedValueOnce({ ok: true, snapshot: refreshedSnap, settledOutcomes: {} });
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(usePredictionsStore.getState().burnerSnapshots[0]?.spotUsdcUsd).toBe('42');

      // Once retry succeeds and clears the pending mark, polling stops immediately.
      mockReconcile.mockClear();
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await Promise.resolve();
      });
      expect(mockReconcile).not.toHaveBeenCalled();
      hook.unmount();

      // Mounting usePredictionsTransferReconciler when hasActiveTransfers is already false still retries a pending snapshot refresh.
      usePredictionsStore.getState().resetOnLock();
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-remount-retry', 'https://hl.example');
      usePredictionsStore.getState().hydrateBurners([burner]);
      fetchMock.mockClear();
      mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
      fetchMock.mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-remount-retry',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(usePredictionsStore.getState().hasActiveTransfers).toBe(false);

      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      fetchMock.mockResolvedValueOnce({ ok: true, snapshot: refreshedSnap, settledOutcomes: {} });
      const remountedHook = renderHook(() =>
        usePredictionsTransferReconciler(true, 'acc-remount-retry', snapshot, false)
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      remountedHook.unmount();

      // Already-pending retry clears on capability loss (!fetchClearinghouseState) or scope mismatch (hydratedApiUrl !== apiUrl).
      usePredictionsStore.getState().resetOnLock();
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-bail', 'https://hl.example');
      usePredictionsStore.getState().hydrateBurners([burner]);
      fetchMock.mockClear();
      mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
      fetchMock.mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { dispose: jest.fn() } as never
      });

      fetchMock.mockClear();
      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Already-pending retry also clears if burners become empty on refresh.
      mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
      fetchMock.mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      usePredictionsStore.getState().hydrateBurners([]);
      mockListPredictionBurners.mockResolvedValueOnce([]);
      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      usePredictionsStore.getState().hydrateBurners([burner]);
      fetchMock.mockClear();
      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Re-arm pending retry, verify mismatched API scope pauses hook polling and reconcile clears pending retry.
      mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
      fetchMock.mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      const testnetSnapshot = {
        ...snapshot,
        config: { predictions: { apiUrl: 'https://hl-testnet.example', isTestnet: true } }
      } as unknown as BridgeConfigSnapshot;
      mockReconcile.mockClear();
      const mismatchedHook = renderHook(() =>
        usePredictionsTransferReconciler(true, 'acc-bail', testnetSnapshot, false)
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockReconcile).not.toHaveBeenCalled();
      mismatchedHook.unmount();

      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot: testnetSnapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      fetchMock.mockClear();
      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Epoch change mid-refresh also deletes stale pending entry.
      let releaseFetch!: (v: Awaited<ReturnType<typeof fetchPredictionBurnerAccountSnapshot>>) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseFetch = resolve;
          })
      );
      mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
      const pendingRun = runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      usePredictionsStore.getState().resetOnLock();
      releaseFetch({ ok: false, snapshot: null, settledOutcomes: {} });
      await pendingRun;

      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-bail', 'https://hl.example');
      usePredictionsStore.getState().hydrateBurners([burner]);
      fetchMock.mockClear();
      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-bail',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Partial-failure refresh (ok: false) + concurrent applyMarkets keeps hasPendingPredictionsSnapshotRefresh armed.
      usePredictionsStore.getState().resetOnLock();
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-pending-flag', 'https://hl.example');
      usePredictionsStore.getState().hydrateBurners([burner]);
      fetchMock.mockResolvedValueOnce({
        ok: false,
        snapshot: {
          burnerIndex: 0,
          address: burner.address,
          userRole: 'user',
          activated: true,
          spotUsdcUsd: '10',
          perpWithdrawableUsd: '0',
          perpAccountValueUsd: '0',
          outcomeSharesValueUsd: '0',
          clearinghouse: null,
          spotBalances: [],
          holdings: [],
          openOrders: [],
          updatedAt: 50
        },
        settledOutcomes: {}
      });
      mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-pending-flag',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      expect(hasPendingPredictionsSnapshotRefresh('acc-pending-flag')).toBe(true);

      fetchMock.mockResolvedValueOnce({
        ok: true,
        snapshot: {
          burnerIndex: 0,
          address: burner.address,
          userRole: 'user',
          activated: true,
          spotUsdcUsd: '35',
          perpWithdrawableUsd: '0',
          perpAccountValueUsd: '0',
          outcomeSharesValueUsd: '0',
          clearinghouse: null,
          spotBalances: [],
          holdings: [],
          openOrders: [],
          updatedAt: 51
        },
        settledOutcomes: {}
      });
      mockReconcile.mockResolvedValueOnce({ checked: 0, updated: 0 });
      await runSharedPredictionsTransferReconcile({
        accountId: 'acc-pending-flag',
        closeOnly: false,
        adapters: [],
        snapshot,
        venueClient: { fetchClearinghouseState: jest.fn(), dispose: jest.fn() } as never
      });
      expect(hasPendingPredictionsSnapshotRefresh('acc-pending-flag')).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});
