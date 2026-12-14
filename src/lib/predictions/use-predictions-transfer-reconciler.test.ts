import { act, renderHook } from '@testing-library/react';

import * as Repo from 'lib/miden/repo';
import { usePredictionsStore } from 'lib/predictions/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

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
    useWalletStore.setState({ status: WalletStatus.Idle, currentAccount: null });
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

  it('isolates in-flight deduplication by entry sessionEpoch and prevents post-lock store rehydration or wallet-locked runs', async () => {
    const fetchMock = jest.mocked(fetchPredictionBurnerAccountSnapshot);
    const burner = {
      index: 0,
      address: '0x1111111111111111111111111111111111111111' as const,
      alias: 'Main',
      createdAt: 1
    };
    const snapshot = {
      status: 'ready',
      network: 'mainnet',
      geo: { state: 'ready', allowed: { predictions: true } },
      config: {
        features: { predictions: true },
        predictions: {
          apiUrl: 'https://hl.example',
          isTestnet: false,
          venue: 'hyperliquid-hip4',
          platforms: { extension: true }
        }
      }
    } as unknown as BridgeConfigSnapshot;

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-epoch' } as never });
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-epoch', 'https://hl.example');
    usePredictionsStore.getState().setHasActiveTransfers(true);

    let resolvePreLock!: (value: { checked: number; updated: number }) => void;
    let resolveNewEpoch!: (value: { checked: number; updated: number }) => void;
    mockReconcile
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolvePreLock = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveNewEpoch = resolve;
          })
      );

    const preLockClient = { fetchClearinghouseState: jest.fn(), dispose: jest.fn() };
    const newEpochClient = { fetchClearinghouseState: jest.fn(), dispose: jest.fn() };
    const preLockRun = runSharedPredictionsTransferReconcile({
      accountId: 'acc-epoch',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient: preLockClient as never
    });

    // Lock / reset increments sessionEpoch while preLockRun is still awaiting reconcilePredictionsTransfers.
    usePredictionsStore.getState().resetOnLock();

    const newEpochRun = runSharedPredictionsTransferReconcile({
      accountId: 'acc-epoch',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient: newEpochClient as never
    });
    expect(newEpochRun).not.toBe(preLockRun);
    expect(mockReconcile).toHaveBeenCalledTimes(2);

    mockListPredictionBurners.mockResolvedValue([burner]);
    fetchMock.mockResolvedValue({ ok: false, snapshot: null, settledOutcomes: {} });
    resolvePreLock({ checked: 1, updated: 1 });
    await preLockRun;

    expect(mockListPredictionBurners).not.toHaveBeenCalled();
    expect(usePredictionsStore.getState().hydratedAccountPublicKey).toBeNull();
    expect(usePredictionsStore.getState().burners).toEqual([]);
    expect(hasPendingPredictionsSnapshotRefresh('acc-epoch')).toBe(false);

    resolveNewEpoch({ checked: 0, updated: 0 });
    await newEpochRun;

    // Even if re-hydrated into the same accountId after resetOnLock, a stale pre-lock pass must neither hydrate nor arm pending refresh or overwrite new-epoch hasActiveTransfers.
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-same', 'https://hl.example');
    usePredictionsStore.getState().setHasActiveTransfers(true);

    let resolveSameAcctPreLock!: (value: { checked: number; updated: number }) => void;
    mockReconcile.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSameAcctPreLock = resolve;
        })
    );
    mockListPredictionBurners.mockClear();
    fetchMock.mockClear();

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-same' } as never });
    const sameAcctPreLock = runSharedPredictionsTransferReconcile({
      accountId: 'acc-same',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient: preLockClient as never
    });

    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-same', 'https://hl.example');
    usePredictionsStore.getState().setHasActiveTransfers(true);

    mockListPredictionBurners.mockResolvedValue([burner]);
    fetchMock.mockResolvedValue({ ok: false, snapshot: null, settledOutcomes: {} });
    resolveSameAcctPreLock({ checked: 1, updated: 1 });
    await sameAcctPreLock;

    expect(mockListPredictionBurners).not.toHaveBeenCalled();
    expect(usePredictionsStore.getState().burners).toEqual([]);
    expect(hasPendingPredictionsSnapshotRefresh('acc-same')).toBe(false);
    expect(usePredictionsStore.getState().hasActiveTransfers).toBe(true);

    // Rejects starting or finalizing runs while WalletStatus.Locked.
    mockReconcile.mockClear();
    useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: { publicKey: 'acc-same' } as never });
    const lockedRes = await runSharedPredictionsTransferReconcile({
      accountId: 'acc-same',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient: preLockClient as never
    });
    expect(lockedRes).toEqual({ checked: 0, updated: 0 });
    expect(mockReconcile).not.toHaveBeenCalled();

    // Waiting behind opposite-mode pass in same epoch aborts before reconcile if resetOnLock occurs while waiting.
    mockReconcile.mockClear();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-opp' } as never });
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-opp', 'https://hl.example');
    let resolveOpen!: (v: { checked: number; updated: number }) => void;
    mockReconcile.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveOpen = resolve;
        })
    );
    const openPass = runSharedPredictionsTransferReconcile({
      accountId: 'acc-opp',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient: preLockClient as never
    });
    const closeOnlyPass = runSharedPredictionsTransferReconcile({
      accountId: 'acc-opp',
      closeOnly: true,
      adapters: [],
      snapshot,
      venueClient: preLockClient as never
    });
    usePredictionsStore.getState().resetOnLock();
    resolveOpen({ checked: 0, updated: 0 });
    expect(await closeOnlyPass).toEqual({ checked: 0, updated: 0 });
    await openPass;
    expect(mockReconcile).toHaveBeenCalledTimes(1);

    // WalletStatus.Locked mid-listBurners aborts burner hydration.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-lock-mid' } as never });
    usePredictionsStore.getState().resetOnLock();
    mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
    let releaseBurners!: (v: (typeof burner)[]) => void;
    let signalBurnersStarted!: () => void;
    const burnersStarted = new Promise<void>(resolve => {
      signalBurnersStarted = resolve;
    });
    mockListPredictionBurners.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseBurners = resolve;
          signalBurnersStarted();
        })
    );
    const midBurnersRun = runSharedPredictionsTransferReconcile({
      accountId: 'acc-lock-mid',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient: preLockClient as never
    });
    await burnersStarted;
    // Switching hydratedApiUrl mid-listBurners (without bumping sessionEpoch from null) still rejects stale burner hydration,
    // and WalletStatus.Locked mid-fetch (without waiting for subscriber reset) rejects stale snapshot apply.
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-lock-mid', 'https://other.example');
    releaseBurners([burner]);
    await midBurnersRun;
    expect(usePredictionsStore.getState().burners).toEqual([]);

    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-fetch-lock' } as never });
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-fetch-lock', 'https://hl.example');
    usePredictionsStore.getState().hydrateBurners([burner]);
    mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
    let releaseLockedFetch!: (v: Awaited<ReturnType<typeof fetchPredictionBurnerAccountSnapshot>>) => void;
    let signalFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => {
      signalFetchStarted = resolve;
    });
    fetchMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseLockedFetch = resolve;
          signalFetchStarted();
        })
    );
    const midFetchRun = runSharedPredictionsTransferReconcile({
      accountId: 'acc-fetch-lock',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient: preLockClient as never
    });
    await fetchStarted;
    const getWalletStateSpy = jest.spyOn(useWalletStore, 'getState').mockReturnValue({
      status: WalletStatus.Locked,
      currentAccount: { publicKey: 'acc-fetch-lock' }
    } as never);
    try {
      releaseLockedFetch({
        ok: true,
        snapshot: {
          burnerIndex: 0,
          address: burner.address,
          userRole: 'user',
          activated: true,
          spotUsdcUsd: '88',
          perpWithdrawableUsd: '0',
          perpAccountValueUsd: '0',
          outcomeSharesValueUsd: '0',
          clearinghouse: null,
          spotBalances: [],
          holdings: [],
          openOrders: [],
          updatedAt: 99
        },
        settledOutcomes: {}
      });
      await midFetchRun;
    } finally {
      getWalletStateSpy.mockRestore();
    }
    expect(usePredictionsStore.getState().burnerSnapshots[0]).toBeUndefined();

    // Reactive useWalletStore lock pauses pending-refresh polling in usePredictionsTransferReconciler.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-hook-lock' } as never });
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-hook-lock', 'https://hl.example');
    usePredictionsStore.getState().hydrateBurners([burner]);
    mockReconcile.mockResolvedValueOnce({ checked: 1, updated: 1 });
    fetchMock.mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });
    await runSharedPredictionsTransferReconcile({
      accountId: 'acc-hook-lock',
      closeOnly: false,
      adapters: [],
      snapshot,
      venueClient: preLockClient as never
    });
    expect(hasPendingPredictionsSnapshotRefresh('acc-hook-lock')).toBe(true);
    mockReconcile.mockClear();
    useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: { publicKey: 'acc-hook-lock' } as never });
    const lockedHook = renderHook(() => usePredictionsTransferReconciler(true, 'acc-hook-lock', snapshot, false));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockReconcile).not.toHaveBeenCalled();
    lockedHook.unmount();
  });
});
