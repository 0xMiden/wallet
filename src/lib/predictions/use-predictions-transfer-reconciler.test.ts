import * as Repo from 'lib/miden/repo';
import { usePredictionsStore } from 'lib/predictions/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PredictionsFundingAdapter } from './funding/adapter';
import { fetchPredictionBurnerAccountSnapshot } from './use-predictions-exposure-bootstrap';
import { runSharedPredictionsTransferReconcile } from './use-predictions-transfer-reconciler';

const mockReconcile = jest.fn();
jest.mock('./funding/reconciler', () => ({
  reconcilePredictionsTransfers: (...args: unknown[]) => mockReconcile(...args)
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
});
