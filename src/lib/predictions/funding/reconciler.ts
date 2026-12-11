import type { IPredictionsTransfer } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import {
  buildDexieTransferReconcileStore,
  reconcileTransfersCore,
  TERMINAL_TRANSFER_STATUSES,
  type TransferReconcileStore
} from 'lib/perps/funding/reconciler-core';
import { throwIfAborted } from 'lib/perps/lock';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PredictionsFundingAdapter } from './adapter';

export type PredictionsReconcileStore = TransferReconcileStore<IPredictionsTransfer>;

export function buildDexiePredictionsReconcileStore(): PredictionsReconcileStore {
  return buildDexieTransferReconcileStore(Repo.predictionsTransfers);
}

export function reconcilePredictionsTransfers(deps: {
  accountId?: string;
  closeOnly: boolean;
  adapters: readonly PredictionsFundingAdapter[];
  snapshot?: BridgeConfigSnapshot;
  store?: PredictionsReconcileStore;
  getNow?: () => number;
}): Promise<{ checked: number; updated: number }> {
  return reconcileTransfersCore({
    mutexPrefix: 'predictions-reconcile',
    accountId: deps.accountId,
    closeOnly: deps.closeOnly,
    adapters: deps.adapters,
    snapshot: deps.snapshot,
    store: deps.store ?? buildDexiePredictionsReconcileStore(),
    getNow: deps.getNow,
    clearSubstageOnMidenFailure: true,
    applyPollResult: async ({ row, poll, signal, store, now }) => {
      const nextSubstage = (
        poll.clearSubstage || TERMINAL_TRANSFER_STATUSES.has(poll.status) ? undefined : (poll.substage ?? row.substage)
      ) as IPredictionsTransfer['substage'];
      const nextSweepSince =
        poll.clearSubstage || TERMINAL_TRANSFER_STATUSES.has(poll.status)
          ? undefined
          : (poll.sweepPendingSince ?? row.sweepPendingSince);

      const nextExternalId = poll.externalId || undefined;
      const nextTxHash = poll.txHash || undefined;
      const nextErrorMessage = poll.errorMessage || undefined;
      const clearErrorMessageOnTerminal = TERMINAL_TRANSFER_STATUSES.has(poll.status) && nextErrorMessage === undefined;

      const changed =
        poll.status !== row.status ||
        nextSubstage !== row.substage ||
        nextSweepSince !== row.sweepPendingSince ||
        (nextTxHash !== undefined && nextTxHash !== row.txHash) ||
        (nextErrorMessage !== undefined && nextErrorMessage !== row.errorMessage) ||
        (clearErrorMessageOnTerminal && row.errorMessage !== undefined) ||
        (nextExternalId !== undefined && nextExternalId !== row.externalId);

      if (!changed) return false;

      throwIfAborted(signal);
      await store.update(row.id, {
        status: poll.status as IPredictionsTransfer['status'],
        substage: nextSubstage,
        sweepPendingSince: nextSweepSince,
        ...(nextExternalId ? { externalId: nextExternalId } : {}),
        ...(nextTxHash ? { txHash: nextTxHash } : {}),
        ...(nextErrorMessage ? { errorMessage: nextErrorMessage } : {}),
        ...(clearErrorMessageOnTerminal ? { errorMessage: undefined } : {}),
        updatedAt: now
      });
      return true;
    }
  });
}
