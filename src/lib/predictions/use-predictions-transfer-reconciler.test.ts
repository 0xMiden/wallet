import * as Repo from 'lib/miden/repo';
import { usePredictionsStore } from 'lib/predictions/store';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PredictionsFundingAdapter } from './funding/adapter';
import { runSharedPredictionsTransferReconcile } from './use-predictions-transfer-reconciler';

const mockReconcile = jest.fn();
jest.mock('./funding/reconciler', () => ({
  reconcilePredictionsTransfers: (...args: unknown[]) => mockReconcile(...args)
}));

jest.mock('lib/miden/repo', () => ({
  predictionsTransfers: {
    filter: jest.fn(() => ({ toArray: async () => [] }))
  }
}));

describe('shared Predictions transfer reconciler coordination', () => {
  beforeEach(() => {
    jest.clearAllMocks();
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
});
