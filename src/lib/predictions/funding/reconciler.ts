import { ITransactionStatus, type IPredictionsTransfer } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import type { PredictionsFundingAdapter } from './adapter';

export interface PredictionsReconcileStore {
  listNonTerminal: (accountId?: string) => Promise<IPredictionsTransfer[]>;
  getById?: (id: string) => Promise<IPredictionsTransfer | undefined>;
  getTransactionStatus?: (id: string) => Promise<ITransactionStatus | undefined>;
  update: (id: string, patch: Partial<IPredictionsTransfer>) => Promise<void>;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'refunded']);

export function buildDexiePredictionsReconcileStore(): PredictionsReconcileStore {
  return {
    listNonTerminal(accountId) {
      return Repo.predictionsTransfers
        .filter(row => !TERMINAL_STATUSES.has(row.status) && (!accountId || row.accountId === accountId))
        .toArray();
    },
    getById(id) {
      return Repo.predictionsTransfers.get(id);
    },
    async getTransactionStatus(id) {
      return (await Repo.transactions?.get(id))?.status;
    },
    async update(id, patch) {
      await Repo.predictionsTransfers.update(id, patch);
    }
  };
}

export async function reconcilePredictionsTransfers(deps: {
  accountId?: string;
  closeOnly: boolean;
  adapters: readonly PredictionsFundingAdapter[];
  snapshot?: BridgeConfigSnapshot;
  store?: PredictionsReconcileStore;
  getNow?: () => number;
}): Promise<{ checked: number; updated: number }> {
  const store = deps.store ?? buildDexiePredictionsReconcileStore();
  const snapshot = deps.snapshot ?? getBridgeConfigSnapshot();
  const getNow = deps.getNow ?? (() => Date.now());

  const rows = (await store.listNonTerminal(deps.accountId)).filter(
    row => !deps.accountId || row.accountId === deps.accountId
  );
  let updated = 0;

  for (const staleRow of rows) {
    const adapter = deps.adapters.find(a => a.rail === staleRow.rail);
    if (!adapter) continue;
    try {
      const didUpdate = await withPerpsMutex(`predictions-reconcile:${staleRow.id}`, async signal => {
        const row = (await store.getById?.(staleRow.id)) ?? staleRow;
        if (TERMINAL_STATUSES.has(row.status)) return false;

        const isRestored = row.restoredFromBackup === true || row.status === 'restored';
        if (
          !isRestored &&
          row.direction === 'deposit' &&
          row.midenTxId &&
          (row.status === 'pending' || row.status === 'submitted') &&
          !row.txHash
        ) {
          const txStatus = await store.getTransactionStatus?.(row.midenTxId);
          if (txStatus === ITransactionStatus.Failed) {
            throwIfAborted(signal);
            await store.update(row.id, {
              status: 'failed',
              errorMessage: 'Miden funding transaction failed',
              substage: undefined,
              sweepPendingSince: undefined,
              updatedAt: getNow()
            });
            return true;
          }
        }

        throwIfAborted(signal);
        const poll = await adapter.pollTransferStatus(row, snapshot, { closeOnly: deps.closeOnly, signal });
        const nextSubstage =
          poll.clearSubstage || TERMINAL_STATUSES.has(poll.status) ? undefined : (poll.substage ?? row.substage);
        const nextSweepSince =
          poll.clearSubstage || TERMINAL_STATUSES.has(poll.status)
            ? undefined
            : (poll.sweepPendingSince ?? row.sweepPendingSince);

        const changed =
          poll.status !== row.status ||
          nextSubstage !== row.substage ||
          nextSweepSince !== row.sweepPendingSince ||
          poll.txHash !== row.txHash ||
          poll.errorMessage !== row.errorMessage ||
          (poll.externalId !== undefined && poll.externalId !== row.externalId);

        if (!changed) return false;

        throwIfAborted(signal);
        await store.update(row.id, {
          status: poll.status,
          substage: nextSubstage,
          sweepPendingSince: nextSweepSince,
          ...(poll.externalId !== undefined ? { externalId: poll.externalId } : {}),
          ...(poll.txHash !== undefined ? { txHash: poll.txHash } : {}),
          ...(poll.errorMessage !== undefined ? { errorMessage: poll.errorMessage } : {}),
          updatedAt: getNow()
        });
        return true;
      });
      if (didUpdate) {
        updated += 1;
      }
    } catch {
      // Transient polling errors keep non-terminal row for next pass
    }
  }

  return { checked: rows.length, updated };
}
