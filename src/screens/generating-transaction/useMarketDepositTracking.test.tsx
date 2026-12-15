import { act, renderHook } from '@testing-library/react';
import type { Address } from 'viem';

import {
  ITransactionStatus,
  type IPerpsTransfer,
  type IPredictionsTransfer,
  type ITransaction
} from 'lib/miden/db/types';
import { getPerpsLockEpoch, usePerpsStore } from 'lib/perps/store';
import { usePredictionsStore } from 'lib/predictions/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { useMarketDepositTracking } from './useMarketDepositTracking';

const mockMdtObservers: Array<{ next: (v: unknown) => void; error: (e: unknown) => void }> = [];
const mockMdtUnsubscribes: jest.Mock[] = [];
const mockMdtQueryFns: Array<() => Promise<unknown>> = [];

const mockRunSharedPerpsTransferReconcile = jest.fn(async (..._args: unknown[]) => ({ checked: 1, updated: 0 }));
const mockRunSharedPredictionsTransferReconcile = jest.fn(async (..._args: unknown[]) => ({ checked: 1, updated: 0 }));
const mockHasPendingPerpsSnapshotRefresh = jest.fn((..._args: unknown[]) => false);
const mockHasPendingPredictionsSnapshotRefresh = jest.fn((..._args: unknown[]) => false);
const mockPerpsDispose = jest.fn();
const mockVenueClientDispose = jest.fn();
const mockGetPerpsTransfer = jest.fn(async (..._args: unknown[]) => undefined);
const mockGetPredictionsTransfer = jest.fn(async (..._args: unknown[]) => undefined);
const mockListPerpsBurners = jest.fn<Promise<unknown[]>, unknown[]>(async () => []);
const mockListPredictionsBurners = jest.fn<Promise<unknown[]>, unknown[]>(async () => []);
const mockFetchPerpsBurnerSnapshot = jest.fn();
const mockFetchPredictionsBurnerSnapshot = jest.fn();
const mockSyncActivePerpsTransfers = jest.fn(async (..._args: unknown[]) => undefined);
const mockSyncActivePredictionsTransfers = jest.fn(async (..._args: unknown[]) => undefined);
let mockPerpsAccountScopeActive = true;

const BURNER: Address = '0x1111111111111111111111111111111111111111';

const READY_SNAPSHOT = {
  status: 'ready',
  network: 'mainnet',
  geo: { state: 'ready', allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true } },
  config: {
    features: { perps: true, predictions: true },
    perps: { apiUrl: 'https://api.hyperliquid.xyz', isTestnet: false, platforms: { extension: true } },
    predictions: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      venue: 'hyperliquid-hip4',
      isTestnet: false,
      platforms: { extension: true }
    }
  }
} as unknown as BridgeConfigSnapshot;

let mockBridgeSnapshot: BridgeConfigSnapshot = READY_SNAPSHOT;

jest.mock('lib/dexie-live-query', () => ({
  subscribeToLiveQuery: jest.fn(
    (queryFn: () => Promise<unknown>, observer: { next: (v: unknown) => void; error: (e: unknown) => void }) => {
      mockMdtQueryFns.push(queryFn);
      mockMdtObservers.push(observer);
      const unsubscribe = jest.fn();
      mockMdtUnsubscribes.push(unsubscribe);
      return unsubscribe;
    }
  )
}));

jest.mock('lib/miden/repo', () => ({
  perpsTransfers: { get: (...args: unknown[]) => mockGetPerpsTransfer(...args) },
  predictionsTransfers: { get: (...args: unknown[]) => mockGetPredictionsTransfer(...args) }
}));

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => mockBridgeSnapshot
}));

jest.mock('lib/perps/info-client', () => ({
  buildPerpsInfoClient: jest.fn(() => ({ fetchClearinghouseState: jest.fn(), dispose: mockPerpsDispose }))
}));

jest.mock('lib/perps/exchange-client', () => ({
  buildPerpsExchangeClient: jest.fn(() => ({ mockExchange: true }))
}));

jest.mock('lib/perps/signing', () => ({
  buildWalletPerpsSigner: jest.fn(() => ({ perpsListBurners: (...args: unknown[]) => mockListPerpsBurners(...args) }))
}));

jest.mock('lib/perps/funding/default-adapters', () => ({
  buildDefaultPerpsFundingAdapters: jest.fn(() => [])
}));

jest.mock('lib/perps/use-perps-exposure-bootstrap', () => {
  const actual = jest.requireActual<typeof import('lib/perps/use-perps-exposure-bootstrap')>(
    'lib/perps/use-perps-exposure-bootstrap'
  );
  return {
    ...actual,
    isPerpsAccountScopeActive: (...args: Parameters<typeof actual.isPerpsAccountScopeActive>) =>
      mockPerpsAccountScopeActive && actual.isPerpsAccountScopeActive(...args),
    fetchBurnerAccountSnapshot: (...args: unknown[]) => mockFetchPerpsBurnerSnapshot(...args),
    syncActivePerpsTransfers: (...args: unknown[]) => mockSyncActivePerpsTransfers(...args)
  };
});

jest.mock('lib/perps/use-perps-transfer-reconciler', () => {
  const actual = jest.requireActual<typeof import('lib/perps/use-perps-transfer-reconciler')>(
    'lib/perps/use-perps-transfer-reconciler'
  );
  return {
    ...actual,
    runSharedPerpsTransferReconcile: (...args: unknown[]) => mockRunSharedPerpsTransferReconcile(...args),
    hasPendingPerpsSnapshotRefresh: (...args: unknown[]) =>
      mockHasPendingPerpsSnapshotRefresh(...args) ||
      Boolean(
        (actual as { hasPendingPerpsSnapshotRefresh?: (...a: unknown[]) => boolean }).hasPendingPerpsSnapshotRefresh?.(
          ...args
        )
      )
  };
});

jest.mock('lib/predictions/venues/hyperliquid-hip4/venue-client', () => ({
  createPredictionVenueClient: jest.fn(() => ({ fetchClearinghouseState: jest.fn(), dispose: mockVenueClientDispose }))
}));

jest.mock('lib/predictions/signing', () => ({
  buildWalletPredictionsSigner: jest.fn(() => ({
    predictionsListBurners: (...args: unknown[]) => mockListPredictionsBurners(...args)
  }))
}));

jest.mock('lib/predictions/funding/default-adapters', () => ({
  buildDefaultPredictionsFundingAdapters: jest.fn(() => [])
}));

jest.mock('lib/predictions/use-predictions-exposure-bootstrap', () => {
  const actual = jest.requireActual<typeof import('lib/predictions/use-predictions-exposure-bootstrap')>(
    'lib/predictions/use-predictions-exposure-bootstrap'
  );
  return {
    ...actual,
    fetchPredictionBurnerAccountSnapshot: (...args: unknown[]) => mockFetchPredictionsBurnerSnapshot(...args),
    syncActivePredictionsTransfers: (...args: unknown[]) => mockSyncActivePredictionsTransfers(...args)
  };
});

jest.mock('lib/predictions/use-predictions-transfer-reconciler', () => {
  const actual = jest.requireActual<typeof import('lib/predictions/use-predictions-transfer-reconciler')>(
    'lib/predictions/use-predictions-transfer-reconciler'
  );
  return {
    ...actual,
    runSharedPredictionsTransferReconcile: (...args: unknown[]) => mockRunSharedPredictionsTransferReconcile(...args),
    hasPendingPredictionsSnapshotRefresh: (...args: unknown[]) =>
      mockHasPendingPredictionsSnapshotRefresh(...args) ||
      Boolean(
        (
          actual as { hasPendingPredictionsSnapshotRefresh?: (...a: unknown[]) => boolean }
        ).hasPendingPredictionsSnapshotRefresh?.(...args)
      )
  };
});

jest.mock('lib/one-click/tracking', () => ({
  reconcileOneClickSwaps: jest.fn(async () => undefined)
}));

function makeMarketDepositTx(
  venue: 'perps' | 'predictions',
  status: ITransactionStatus,
  rail: 'usdcx-cctp' | 'near-intents' = 'usdcx-cctp',
  extra: Partial<ITransaction> = {}
): ITransaction {
  return {
    id: `miden-${venue}-1`,
    type: 'bridged-send',
    accountId: 'acc-1',
    status,
    initiatedAt: 1,
    displayIcon: 'SEND',
    extraInputs: {
      marketDeposit: {
        venue,
        rail,
        transferId: `transfer-${venue}-1`,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25'
      }
    },
    ...extra
  };
}

function makePerpsRow(status: IPerpsTransfer['status'], overrides: Partial<IPerpsTransfer> = {}): IPerpsTransfer {
  return {
    id: 'transfer-perps-1',
    accountId: 'acc-1',
    burnerIndex: 0,
    burnerAddress: BURNER,
    direction: 'deposit',
    rail: 'usdcx-cctp',
    status,
    amountUsd: '25',
    midenTxId: 'miden-perps-1',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

function makePredictionsRow(
  status: IPredictionsTransfer['status'],
  overrides: Partial<IPredictionsTransfer> = {}
): IPredictionsTransfer {
  return {
    id: 'transfer-predictions-1',
    accountId: 'acc-1',
    burnerIndex: 0,
    burnerAddress: BURNER,
    direction: 'deposit',
    rail: 'usdcx-cctp',
    status,
    amountUsd: '25',
    midenTxId: 'miden-predictions-1',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

describe('useMarketDepositTracking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMdtObservers.length = 0;
    mockMdtUnsubscribes.length = 0;
    mockMdtQueryFns.length = 0;
    mockBridgeSnapshot = READY_SNAPSHOT;
    mockPerpsAccountScopeActive = true;
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acc-1' } as never
    });
    usePerpsStore.getState().resetOnLock();
    usePredictionsStore.getState().resetOnLock();
  });

  it('stays inert for non-market or restored txs, queries Dexie by venue, warns on query error, and cleans up subscriptions', async () => {
    const plainTx: ITransaction = {
      id: 'tx-plain',
      type: 'send',
      accountId: 'acc-1',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: 'SEND'
    };
    const { result: plainRes } = renderHook(() => useMarketDepositTracking(plainTx));
    expect(plainRes.current).toEqual({
      marketDeposit: undefined,
      transfer: undefined,
      transferLoaded: false,
      balanceSynced: false
    });
    expect(mockMdtObservers).toHaveLength(0);

    const restoredTx = makeMarketDepositTx('perps', ITransactionStatus.Completed, 'usdcx-cctp', {
      restoredFromBackup: true
    });
    renderHook(() => useMarketDepositTracking(restoredTx));
    expect(mockMdtObservers).toHaveLength(0);

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { result, unmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
      );
      await mockMdtQueryFns[0]!();
      expect(mockGetPerpsTransfer).toHaveBeenCalledWith('transfer-perps-1');

      act(() => {
        mockMdtObservers[0]!.error(new Error('db failed'));
      });
      expect(warnSpy).toHaveBeenCalledWith(
        '[useMarketDepositTracking] Failed to read transfer row:',
        expect.any(Error)
      );

      // Missing transfer row completes balanceSynced immediately.
      act(() => {
        mockMdtObservers[0]!.next(undefined);
      });
      expect(result.current.transferLoaded).toBe(true);
      expect(result.current.transfer).toBeUndefined();
      expect(result.current.balanceSynced).toBe(true);
      expect(mockFetchPerpsBurnerSnapshot).not.toHaveBeenCalled();

      unmount();
      expect(mockMdtUnsubscribes[0]).toHaveBeenCalledTimes(1);

      renderHook(() => useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed)));
      await mockMdtQueryFns[1]!();
      expect(mockGetPredictionsTransfer).toHaveBeenCalledWith('transfer-predictions-1');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('runs an immediate reconcile pass when txStatus becomes Failed while a Perps or Predictions transfer row is still non-terminal', async () => {
    jest.useFakeTimers();
    try {
      const perpsTx = makeMarketDepositTx('perps', ITransactionStatus.Failed);
      renderHook(() => useMarketDepositTracking(perpsTx));

      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockRunSharedPerpsTransferReconcile).toHaveBeenCalledTimes(1);

      // One-shot on Failed Miden tx: advancing interval does not keep polling repeatedly.
      await act(async () => {
        jest.advanceTimersByTime(6_000);
        await Promise.resolve();
      });
      expect(mockRunSharedPerpsTransferReconcile).toHaveBeenCalledTimes(1);

      const predTx = makeMarketDepositTx('predictions', ITransactionStatus.Failed, 'near-intents');
      renderHook(() => useMarketDepositTracking(predTx));

      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('submitted', { rail: 'near-intents' }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockRunSharedPredictionsTransferReconcile).toHaveBeenCalledTimes(1);
      const { reconcileOneClickSwaps } = jest.requireMock('lib/one-click/tracking') as {
        reconcileOneClickSwaps: jest.Mock;
      };
      expect(reconcileOneClickSwaps).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('treats restored transfer rows as terminal complete without polling or fetching snapshots', async () => {
    const { result } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[0]!.next(makePredictionsRow('restored'));
      await Promise.resolve();
    });
    expect(result.current.transferLoaded).toBe(true);
    expect(result.current.balanceSynced).toBe(true);
    expect(mockRunSharedPredictionsTransferReconcile).not.toHaveBeenCalled();
    expect(mockFetchPredictionsBurnerSnapshot).not.toHaveBeenCalled();
  });

  it('defers venueClient.dispose() on completion cleanup until an in-flight runSharedPredictionsTransferReconcile settles', async () => {
    let releaseReconcile!: (value: { checked: number; updated: number }) => void;
    mockRunSharedPredictionsTransferReconcile.mockImplementationOnce(
      () =>
        new Promise<{ checked: number; updated: number }>(resolve => {
          releaseReconcile = resolve;
        })
    );
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: BURNER,
      userRole: 'user',
      activated: true,
      spotUsdcUsd: '25',
      perpWithdrawableUsd: '0',
      perpAccountValueUsd: '0',
      outcomeSharesValueUsd: '0',
      clearinghouse: null,
      spotBalances: [],
      holdings: [],
      openOrders: [],
      updatedAt: 5
    });

    const { unmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[0]!.next(makePredictionsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(typeof releaseReconcile).toBe('function');

    // Transition transfer to terminal 'completed' while reconcile pass is still running -> cleanup runs.
    await act(async () => {
      mockMdtObservers[0]!.next(makePredictionsRow('completed'));
      await Promise.resolve();
    });
    expect(mockVenueClientDispose).not.toHaveBeenCalled();

    await act(async () => {
      releaseReconcile({ checked: 1, updated: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockVenueClientDispose).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('reuses a clean completed reconciler pass without redundant snapshot fetches, and never sets balanceSynced on scope bail-out or fetch failure', async () => {
    jest.useFakeTimers();
    try {
      // 1. Clean reconciler pass already hydrated burner snapshot -> no duplicate Perps snapshot fetch.
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      let releasePerpsReconcile!: (v: { checked: number; updated: number }) => void;
      mockRunSharedPerpsTransferReconcile.mockImplementationOnce(
        () =>
          new Promise<{ checked: number; updated: number }>(resolve => {
            releasePerpsReconcile = resolve;
          })
      );
      const { result: cleanRes, unmount: cleanUnmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
      );
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
        await Promise.resolve();
      });
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '25',
        withdrawableUsd: '25',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 5
      });
      await act(async () => {
        releasePerpsReconcile({ checked: 1, updated: 1 });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(cleanRes.current.balanceSynced).toBe(true);
      expect(mockFetchPerpsBurnerSnapshot).not.toHaveBeenCalled();
      cleanUnmount();

      // 2. Scope / lock epoch bail-out during fallback sync NEVER marks balanceSynced = true.
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      let releaseLockedFetch!: (v: unknown) => void;
      mockFetchPerpsBurnerSnapshot.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseLockedFetch = resolve;
          })
      );
      const { result: bailRes, unmount: bailUnmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
      );
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(typeof releaseLockedFetch).toBe('function');
      await act(async () => {
        usePerpsStore.getState().resetOnLock();
        releaseLockedFetch({
          ok: true,
          snapshot: {
            burnerIndex: 0,
            address: BURNER,
            userRole: 'user',
            activated: true,
            accountValueUsd: '999',
            withdrawableUsd: '999',
            spotUsdcUsd: '0',
            clearinghouse: null,
            openOrders: [],
            updatedAt: 99
          }
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getPerpsLockEpoch()).toBeGreaterThan(0);
      expect(bailRes.current.balanceSynced).toBe(false);
      expect(usePerpsStore.getState().burnerSnapshots[0]).toBeUndefined();
      bailUnmount();

      // Predictions lock epoch bail-out mid-fetch also rejects stale snapshot writes and keeps balanceSynced = false.
      usePredictionsStore.getState().resetOnLock();
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      let releasePredLockedFetch!: (v: unknown) => void;
      mockFetchPredictionsBurnerSnapshot.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releasePredLockedFetch = resolve;
          })
      );
      const { result: predBailRes, unmount: predBailUnmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
      );
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(typeof releasePredLockedFetch).toBe('function');
      await act(async () => {
        usePredictionsStore.getState().resetOnLock();
        releasePredLockedFetch({
          ok: true,
          snapshot: {
            burnerIndex: 0,
            address: BURNER,
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '999',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [],
            updatedAt: 99
          },
          settledOutcomes: { 'stale-market': { outcome: 'YES', settledAt: 99 } }
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(predBailRes.current.balanceSynced).toBe(false);
      expect(usePredictionsStore.getState().burnerSnapshots[0]).toBeUndefined();
      predBailUnmount();

      // 3. Failed fallback snapshot fetch stays balanceSynced = false (with empty burner list hydrated on the fly),
      // while aborting during retry delay exits cleanly and a retry that succeeds marks balanceSynced = true.
      usePredictionsStore.getState().resetOnLock();
      mockFetchPredictionsBurnerSnapshot.mockClear();
      mockListPredictionsBurners.mockClear();
      mockListPredictionsBurners.mockResolvedValueOnce([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      mockFetchPredictionsBurnerSnapshot
        .mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} })
        .mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });
      const { result: failRes, unmount: failUnmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
      );
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        jest.advanceTimersByTime(750);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockListPredictionsBurners).toHaveBeenCalledTimes(1);
      expect(usePredictionsStore.getState().hydratedAccountPublicKey).toBe('acc-1');
      expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(2);
      expect(failRes.current.balanceSynced).toBe(false);
      failUnmount();

      // Aborting during retry backoff stops without issuing a second snapshot fetch.
      usePredictionsStore.getState().resetOnLock();
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      mockFetchPredictionsBurnerSnapshot.mockClear();
      mockFetchPredictionsBurnerSnapshot.mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} });
      const { result: abortRetryRes, unmount: abortRetryUnmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
      );
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
        await Promise.resolve();
        await Promise.resolve();
      });
      abortRetryUnmount();
      await act(async () => {
        jest.advanceTimersByTime(750);
        await Promise.resolve();
      });
      expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(1);
      expect(abortRetryRes.current.balanceSynced).toBe(false);

      // Reconcile returning updated: 0 (no refresh performed) or dropping exposureHydrated falls back to snapshot sync.
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().setExposureHydrated(true);
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      mockRunSharedPerpsTransferReconcile.mockImplementationOnce(async () => {
        usePerpsStore.getState().setExposureHydrated(false);
        return { checked: 1, updated: 1 };
      });
      mockFetchPerpsBurnerSnapshot.mockClear();
      mockFetchPerpsBurnerSnapshot.mockResolvedValueOnce({
        ok: true,
        snapshot: {
          burnerIndex: 0,
          address: BURNER,
          userRole: 'user',
          activated: true,
          accountValueUsd: '30',
          withdrawableUsd: '30',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 8
        }
      });
      const { result: fallbackRes, unmount: fallbackUnmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
      );
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
      expect(fallbackRes.current.balanceSynced).toBe(true);
      fallbackUnmount();

      usePredictionsStore.getState().resetOnLock();
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      mockFetchPredictionsBurnerSnapshot.mockClear();
      mockFetchPredictionsBurnerSnapshot
        .mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} })
        .mockResolvedValueOnce({
          ok: true,
          snapshot: {
            burnerIndex: 0,
            address: BURNER,
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '25',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [],
            updatedAt: 9
          },
          settledOutcomes: { 'm-1': { outcome: 'YES', settledAt: 9 } }
        });
      const { result: retryOkRes, unmount: retryOkUnmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
      );
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        jest.advanceTimersByTime(750);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(2);
      expect(retryOkRes.current.balanceSynced).toBe(true);
      retryOkUnmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('continues retrying completed snapshot sync every 3_000ms after initial 750ms retry fails', async () => {
    jest.useFakeTimers();
    try {
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      mockFetchPredictionsBurnerSnapshot
        .mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} })
        .mockResolvedValueOnce({ ok: false, snapshot: null, settledOutcomes: {} })
        .mockResolvedValueOnce({
          ok: true,
          snapshot: {
            burnerIndex: 0,
            address: BURNER,
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '25',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [],
            updatedAt: 10
          },
          settledOutcomes: {}
        });
      const { result: continueRes, unmount: continueUnmount } = renderHook(() =>
        useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
      );
      await act(async () => {
        mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        jest.advanceTimersByTime(750);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(2);
      expect(continueRes.current.balanceSynced).toBe(false);
      await act(async () => {
        jest.advanceTimersByTime(3_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(3);
      expect(continueRes.current.balanceSynced).toBe(true);
      continueUnmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects a pre-completion reconcile pass when transfer completes afterward', async () => {
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(async () => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '10',
        withdrawableUsd: '10',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 11
      });
      return { checked: 1, updated: 1 };
    });
    mockFetchPerpsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '35',
        withdrawableUsd: '35',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 12
      }
    });
    const { result: stalePassRes, unmount: stalePassUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(stalePassRes.current.balanceSynced).toBe(true);
    stalePassUnmount();
  });

  it('does not let a cached pre-deposit snapshot with exposureHydrated = false mask a failed Predictions refresh', async () => {
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: BURNER,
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
      updatedAt: 1
    });
    let releasePredStale!: (v: { checked: number; updated: number }) => void;
    mockRunSharedPredictionsTransferReconcile.mockImplementationOnce(
      () =>
        new Promise<{ checked: number; updated: number }>(resolve => {
          releasePredStale = resolve;
        })
    );
    mockFetchPredictionsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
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
        updatedAt: 13
      },
      settledOutcomes: {}
    });
    const { result: unhydratedStaleRes, unmount: unhydratedStaleUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
      await Promise.resolve();
    });
    await act(async () => {
      releasePredStale({ checked: 1, updated: 1 });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(unhydratedStaleRes.current.balanceSynced).toBe(true);
    unhydratedStaleUnmount();
  });

  it('falls back when snapshot reference changes on a partial/pending refresh while exposureHydrated is false', async () => {
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    usePerpsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: BURNER,
      userRole: 'user',
      activated: true,
      accountValueUsd: '10',
      withdrawableUsd: '10',
      spotUsdcUsd: '0',
      clearinghouse: null,
      openOrders: [],
      updatedAt: 1
    });
    let releasePartialPerps!: (v: { checked: number; updated: number }) => void;
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(
      () =>
        new Promise<{ checked: number; updated: number }>(resolve => {
          releasePartialPerps = resolve;
        })
    );
    mockHasPendingPerpsSnapshotRefresh.mockReturnValueOnce(true);
    mockFetchPerpsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '35',
        withdrawableUsd: '35',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 20
      }
    });
    const { result: partialRes, unmount: partialUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      await Promise.resolve();
    });
    // Simulate partial-failure snapshot write updating object identity while pending refresh remains armed.
    usePerpsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: BURNER,
      userRole: 'user',
      activated: true,
      accountValueUsd: '10',
      withdrawableUsd: '10',
      spotUsdcUsd: '0',
      clearinghouse: null,
      openOrders: [],
      updatedAt: 15
    });
    await act(async () => {
      releasePartialPerps({ checked: 1, updated: 1 });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(partialRes.current.balanceSynced).toBe(true);
    partialUnmount();

    // Same guard protects Predictions when hasPendingPredictionsSnapshotRefresh stays armed, and
    // isMarketDepositRowCompleted also honors a completed Dexie row before liveQuery ticks.
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    usePredictionsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: BURNER,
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
      updatedAt: 1
    });
    mockRunSharedPredictionsTransferReconcile.mockImplementationOnce(async () => {
      usePredictionsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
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
        updatedAt: 21
      });
      return { checked: 1, updated: 1 };
    });
    mockHasPendingPredictionsSnapshotRefresh.mockReturnValueOnce(true);
    mockFetchPredictionsBurnerSnapshot.mockClear();
    mockFetchPredictionsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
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
        updatedAt: 22
      },
      settledOutcomes: {}
    });
    const { result: predPartialRes, unmount: predPartialUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(predPartialRes.current.balanceSynced).toBe(true);
    predPartialUnmount();

    // Dexie Repo.get fallback lets a pass resolving right before liveQuery delivers 'completed' skip duplicate fetch,
    // while terminal non-completed status or transferId switch clears any cached pass ref cleanly.
    usePerpsStore.getState().resetOnLock();
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    mockGetPerpsTransfer.mockResolvedValueOnce(makePerpsRow('completed') as never);
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(async () => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '40',
        withdrawableUsd: '40',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 23
      });
      return { checked: 1, updated: 1 };
    });
    mockFetchPerpsBurnerSnapshot.mockClear();
    const { result: dexieRaceRes, unmount: dexieRaceUnmount } = renderHook(
      ({ tx }: { tx: ITransaction }) => useMarketDepositTracking(tx),
      { initialProps: { tx: makeMarketDepositTx('perps', ITransactionStatus.Completed) } }
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).not.toHaveBeenCalled();
    expect(dexieRaceRes.current.balanceSynced).toBe(true);
    dexieRaceUnmount();

    // Non-Completed txStatus invalidates an active completed pass ref before a subsequent Completed render.
    usePerpsStore.getState().resetOnLock();
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    mockGetPerpsTransfer.mockResolvedValueOnce(makePerpsRow('completed') as never);
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(async () => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '45',
        withdrawableUsd: '45',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 24
      });
      return { checked: 1, updated: 1 };
    });
    mockFetchPerpsBurnerSnapshot.mockClear();
    mockFetchPerpsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '46',
        withdrawableUsd: '46',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 25
      }
    });
    const {
      result: resetPassRes,
      rerender: resetPassRerender,
      unmount: resetPassUnmount
    } = renderHook(({ tx }: { tx: ITransaction }) => useMarketDepositTracking(tx), {
      initialProps: { tx: makeMarketDepositTx('perps', ITransactionStatus.Completed) }
    });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    resetPassRerender({ tx: makeMarketDepositTx('perps', ITransactionStatus.Queued) });
    resetPassRerender({ tx: makeMarketDepositTx('perps', ITransactionStatus.Completed) });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(resetPassRes.current.balanceSynced).toBe(true);
    resetPassUnmount();
  });

  it('skips Miden-failed reconciliation for ambiguous Failed rows with mayHaveSubmitted or awaitingVerdict', async () => {
    const ambiguousSubmittedTx = makeMarketDepositTx('perps', ITransactionStatus.Failed, 'usdcx-cctp', {
      mayHaveSubmitted: true
    });
    renderHook(() => useMarketDepositTracking(ambiguousSubmittedTx));

    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRunSharedPerpsTransferReconcile).not.toHaveBeenCalled();

    const verdictPendingTx = makeMarketDepositTx('predictions', ITransactionStatus.Failed, 'near-intents', {
      extraInputs: {
        provider: 'near-intents',
        marketDeposit: {
          venue: 'predictions',
          rail: 'near-intents',
          transferId: 'transfer-predictions-1',
          burnerIndex: 0,
          burnerAddress: BURNER,
          amountUsd: '25'
        }
      } as ITransaction['extraInputs'],
      submitEvidence: [
        {
          attemptId: 'att-verdict',
          capturedAt: 1,
          source: 'end',
          transactionId: '0xtx',
          initialCommitment: '0x1',
          finalCommitment: '0x2',
          initialNonce: '1',
          outputNoteIds: ['0xn'],
          nullifiers: ['0xnu'],
          refBlock: 1,
          refBlockCommitment: '0xrb'
        }
      ]
    });
    renderHook(() => useMarketDepositTracking(verdictPendingTx));

    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('submitted', { rail: 'near-intents' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRunSharedPredictionsTransferReconcile).not.toHaveBeenCalled();
  });

  it('reactivates completed snapshot sync and polling when returning from another account or unlock epoch', async () => {
    // 1. Account switches away to acc-2 while submitted polling is idle, then returns to acc-1 -> triggers reconcile and later completed sync.
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acc-2' } as never
    });
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-2', 'https://api.hyperliquid.xyz');
    mockFetchPerpsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '50',
        withdrawableUsd: '50',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 30
      }
    });
    const { result: perpsSwitchRes, unmount: perpsSwitchUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).not.toHaveBeenCalled();
    expect(perpsSwitchRes.current.balanceSynced).toBe(false);

    await act(async () => {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'acc-1' } as never
      });
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(perpsSwitchRes.current.balanceSynced).toBe(true);
    perpsSwitchUnmount();

    // 2. Effect 1 polling re-fires immediately upon returning from acc-2 to acc-1 for a non-terminal transfer.
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acc-2' } as never
    });
    mockRunSharedPerpsTransferReconcile.mockClear();
    const { unmount: pollSwitchUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRunSharedPerpsTransferReconcile).not.toHaveBeenCalled();

    await act(async () => {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'acc-1' } as never
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRunSharedPerpsTransferReconcile).toHaveBeenCalledTimes(1);
    pollSwitchUnmount();

    // 3. Store resetOnLock() during completed Predictions sync followed by re-hydration re-runs Effect 2.
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acc-1' } as never
    });
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-other', 'https://api.hyperliquid.xyz');
    mockFetchPredictionsBurnerSnapshot.mockClear();
    mockFetchPredictionsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        spotUsdcUsd: '55',
        perpWithdrawableUsd: '0',
        perpAccountValueUsd: '0',
        outcomeSharesValueUsd: '0',
        clearinghouse: null,
        spotBalances: [],
        holdings: [],
        openOrders: [],
        updatedAt: 31
      },
      settledOutcomes: {}
    });
    const { result: predRehydrateRes, unmount: predRehydrateUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPredictionsBurnerSnapshot).not.toHaveBeenCalled();
    expect(predRehydrateRes.current.balanceSynced).toBe(false);

    await act(async () => {
      usePredictionsStore.getState().resetOnLock();
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(predRehydrateRes.current.balanceSynced).toBe(true);
    predRehydrateUnmount();

    // 4. Wallet Locked -> Ready with same currentAccount ('acc-1') and clean store reactivates completed sync.
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    useWalletStore.setState({
      status: WalletStatus.Locked,
      currentAccount: { publicKey: 'acc-1' } as never
    });
    mockFetchPredictionsBurnerSnapshot.mockClear();
    mockFetchPredictionsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        spotUsdcUsd: '60',
        perpWithdrawableUsd: '0',
        perpAccountValueUsd: '0',
        outcomeSharesValueUsd: '0',
        clearinghouse: null,
        spotBalances: [],
        holdings: [],
        openOrders: [],
        updatedAt: 32
      },
      settledOutcomes: {}
    });
    const { result: unlockRes, unmount: unlockUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPredictionsBurnerSnapshot).not.toHaveBeenCalled();
    expect(unlockRes.current.balanceSynced).toBe(false);

    await act(async () => {
      useWalletStore.setState({
        status: WalletStatus.Ready,
        currentAccount: { publicKey: 'acc-1' } as never
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(unlockRes.current.balanceSynced).toBe(true);
    unlockUnmount();
  });

  it('invalidates cached latestReconcilePassRef across wallet lock, resetOnLock, and account switches and re-checks scope after Repo awaits', async () => {
    // 1. Perps: pre-lock pass resolved true during 'submitted' must NOT bypass post-lock snapshot hydration once 'completed' arrives.
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(async () => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '35',
        withdrawableUsd: '35',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 41
      });
      return { checked: 1, updated: 1 };
    });
    let perpsGetCalled!: () => void;
    const perpsGetDone = new Promise<void>(resolve => {
      perpsGetCalled = resolve;
    });
    mockGetPerpsTransfer.mockImplementationOnce((async () => {
      perpsGetCalled();
      return makePerpsRow('completed');
    }) as never);

    const { result: perpsRes, unmount: perpsUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
    });
    await act(async () => {
      await perpsGetDone;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: { publicKey: 'acc-1' } as never });
      usePerpsStore.getState().resetOnLock();
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      await Promise.resolve();
    });

    let resolvePerpsFetch!: (v: unknown) => void;
    mockFetchPerpsBurnerSnapshot.mockClear();
    mockFetchPerpsBurnerSnapshot.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePerpsFetch = resolve;
        })
    );
    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-1' } as never });
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(perpsRes.current.balanceSynced).toBe(false);

    await act(async () => {
      resolvePerpsFetch({
        ok: true,
        snapshot: {
          burnerIndex: 0,
          address: BURNER,
          userRole: 'user',
          activated: true,
          accountValueUsd: '35',
          withdrawableUsd: '35',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 42
        }
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(perpsRes.current.balanceSynced).toBe(true);
    perpsUnmount();

    // 2. Perps: resetOnLock while didReconcilePassHydrateCompletedTarget awaits Repo.perpsTransfers.get prevents false pass completion.
    usePerpsStore.getState().resetOnLock();
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    let resolvePerpsGet!: (v: unknown) => void;
    let perpsGetStarted!: () => void;
    const waitPerpsGetStarted = new Promise<void>(resolve => {
      perpsGetStarted = resolve;
    });
    mockGetPerpsTransfer.mockImplementationOnce(
      (() =>
        new Promise(resolve => {
          resolvePerpsGet = resolve;
          perpsGetStarted();
        })) as never
    );
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(async () => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '45',
        withdrawableUsd: '45',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 43
      });
      return { checked: 1, updated: 1 };
    });

    const { result: awaitRaceRes, unmount: awaitRaceUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
    });
    await act(async () => {
      await waitPerpsGetStarted;
    });
    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Locked, currentAccount: { publicKey: 'acc-1' } as never });
      usePerpsStore.getState().resetOnLock();
      resolvePerpsGet(makePerpsRow('completed'));
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    let resolvePerpsRaceFetch!: (v: unknown) => void;
    mockFetchPerpsBurnerSnapshot.mockClear();
    mockFetchPerpsBurnerSnapshot.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePerpsRaceFetch = resolve;
        })
    );
    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-1' } as never });
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(awaitRaceRes.current.balanceSynced).toBe(false);
    await act(async () => {
      resolvePerpsRaceFetch({
        ok: true,
        snapshot: {
          burnerIndex: 0,
          address: BURNER,
          userRole: 'user',
          activated: true,
          accountValueUsd: '45',
          withdrawableUsd: '45',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 44
        }
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(awaitRaceRes.current.balanceSynced).toBe(true);
    awaitRaceUnmount();

    // 3. Predictions: pre-lock/switch pass cached in latestReconcilePassRef is invalidated when switching acc-1 -> acc-2 -> acc-1.
    usePredictionsStore.getState().resetOnLock();
    usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    mockRunSharedPredictionsTransferReconcile.mockImplementationOnce(async () => {
      usePredictionsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        spotUsdcUsd: '50',
        perpWithdrawableUsd: '0',
        perpAccountValueUsd: '0',
        outcomeSharesValueUsd: '0',
        clearinghouse: null,
        spotBalances: [],
        holdings: [],
        openOrders: [],
        updatedAt: 45
      });
      return { checked: 1, updated: 1 };
    });
    let predGetCalled!: () => void;
    const predGetDone = new Promise<void>(resolve => {
      predGetCalled = resolve;
    });
    mockGetPredictionsTransfer.mockImplementationOnce((async () => {
      predGetCalled();
      return makePredictionsRow('completed');
    }) as never);

    const { result: predSwitchRes, unmount: predSwitchUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('predictions', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('submitted'));
      await Promise.resolve();
    });
    await act(async () => {
      await predGetDone;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-2' } as never });
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePredictionsRow('completed'));
      await Promise.resolve();
    });

    let resolvePredFetch!: (v: unknown) => void;
    mockFetchPredictionsBurnerSnapshot.mockClear();
    mockFetchPredictionsBurnerSnapshot.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePredFetch = resolve;
        })
    );
    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-1' } as never });
      usePredictionsStore.getState().resetOnLock();
      usePredictionsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePredictionsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(mockFetchPredictionsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(predSwitchRes.current.balanceSynced).toBe(false);
    await act(async () => {
      resolvePredFetch({
        ok: true,
        snapshot: {
          burnerIndex: 0,
          address: BURNER,
          userRole: 'user',
          activated: true,
          spotUsdcUsd: '50',
          perpWithdrawableUsd: '0',
          perpAccountValueUsd: '0',
          outcomeSharesValueUsd: '0',
          clearinghouse: null,
          spotBalances: [],
          holdings: [],
          openOrders: [],
          updatedAt: 46
        },
        settledOutcomes: {}
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(predSwitchRes.current.balanceSynced).toBe(true);
    predSwitchUnmount();

    // 4. Perps account switch acc-1 -> acc-2 -> acc-1 WITHOUT resetOnLock clears latestReconcilePassRef via !walletScopeActive.
    usePerpsStore.getState().resetOnLock();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-1' } as never });
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(async () => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '52',
        withdrawableUsd: '52',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 50
      });
      return { checked: 1, updated: 1 };
    });
    let switchGetCalled!: () => void;
    const switchGetDone = new Promise<void>(resolve => {
      switchGetCalled = resolve;
    });
    mockGetPerpsTransfer.mockImplementationOnce((async () => {
      switchGetCalled();
      return makePerpsRow('completed');
    }) as never);

    const { result: switchOnlyRes, unmount: switchOnlyUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
    });
    await act(async () => {
      await switchGetDone;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-2' } as never });
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      await Promise.resolve();
    });
    let resolveSwitchFetch!: (v: unknown) => void;
    mockFetchPerpsBurnerSnapshot.mockClear();
    mockFetchPerpsBurnerSnapshot.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSwitchFetch = resolve;
        })
    );
    await act(async () => {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-1' } as never });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(switchOnlyRes.current.balanceSynced).toBe(false);
    await act(async () => {
      resolveSwitchFetch({
        ok: true,
        snapshot: {
          burnerIndex: 0,
          address: BURNER,
          userRole: 'user',
          activated: true,
          accountValueUsd: '52',
          withdrawableUsd: '52',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 51
        }
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(switchOnlyRes.current.balanceSynced).toBe(true);
    switchOnlyUnmount();

    // 5. ResetOnLock synchronously in the microtask between activePass.promise resolving true and Effect 2 continuing
    // rejects cleanPass via activePass.isResultStillValid() instead of calling setSyncedTransferId.
    usePerpsStore.getState().resetOnLock();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-1' } as never });
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    let releaseRaceReconcile!: (v: { checked: number; updated: number }) => void;
    let raceReconcileStarted!: () => void;
    const waitRaceReconcile = new Promise<void>(resolve => {
      raceReconcileStarted = resolve;
    });
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseRaceReconcile = resolve;
          raceReconcileStarted();
        })
    );
    let resolveRaceFetch!: (v: unknown) => void;
    mockFetchPerpsBurnerSnapshot.mockClear();
    mockFetchPerpsBurnerSnapshot.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRaceFetch = resolve;
        })
    );
    const { result: microRaceRes, unmount: microRaceUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
    });
    await act(async () => {
      await waitRaceReconcile;
    });
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      await Promise.resolve();
    });
    usePerpsStore.getState().applyBurnerSnapshot({
      burnerIndex: 0,
      address: BURNER,
      userRole: 'user',
      activated: true,
      accountValueUsd: '60',
      withdrawableUsd: '60',
      spotUsdcUsd: '0',
      clearinghouse: null,
      openOrders: [],
      updatedAt: 52
    });
    await act(async () => {
      releaseRaceReconcile({ checked: 1, updated: 1 });
      await Promise.resolve();
      await Promise.resolve();
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(microRaceRes.current.balanceSynced).toBe(false);
    await act(async () => {
      resolveRaceFetch({
        ok: true,
        snapshot: {
          burnerIndex: 0,
          address: BURNER,
          userRole: 'user',
          activated: true,
          accountValueUsd: '60',
          withdrawableUsd: '60',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 53
        }
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(microRaceRes.current.balanceSynced).toBe(true);
    microRaceUnmount();

    // 6. Pending pre-reset pass is invalidated immediately by scopeVersion change so Effect 2 does not hang awaiting it.
    usePerpsStore.getState().resetOnLock();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acc-1' } as never });
    usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
    usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
    let pendingReconcileStarted!: () => void;
    const waitPendingReconcile = new Promise<void>(resolve => {
      pendingReconcileStarted = resolve;
    });
    mockRunSharedPerpsTransferReconcile.mockImplementationOnce(
      () =>
        new Promise(() => {
          pendingReconcileStarted();
        })
    );
    mockFetchPerpsBurnerSnapshot.mockClear();
    mockFetchPerpsBurnerSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        burnerIndex: 0,
        address: BURNER,
        userRole: 'user',
        activated: true,
        accountValueUsd: '70',
        withdrawableUsd: '70',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 54
      }
    });
    const { result: hungPassRes, unmount: hungPassUnmount } = renderHook(() =>
      useMarketDepositTracking(makeMarketDepositTx('perps', ITransactionStatus.Completed))
    );
    await act(async () => {
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('submitted'));
      await Promise.resolve();
    });
    await act(async () => {
      await waitPendingReconcile;
    });
    await act(async () => {
      usePerpsStore.getState().resetOnLock();
      usePerpsStore.getState().setHydratedAccountPublicKey('acc-1', 'https://api.hyperliquid.xyz');
      usePerpsStore.getState().hydrateBurners([{ index: 0, address: BURNER, alias: 'Main', createdAt: 1 }]);
      mockMdtObservers[mockMdtObservers.length - 1]!.next(makePerpsRow('completed'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(mockFetchPerpsBurnerSnapshot).toHaveBeenCalledTimes(1);
    expect(hungPassRes.current.balanceSynced).toBe(true);
    hungPassUnmount();
  });
});
