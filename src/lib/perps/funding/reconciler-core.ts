import type { Table } from 'dexie';

import { ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';

export const TERMINAL_TRANSFER_STATUSES = new Set(['completed', 'failed', 'refunded']);

export interface ReconcilableTransferRow {
  id: string;
  accountId: string;
  rail: string;
  direction: string;
  status: string;
  midenTxId?: string;
  txHash?: string;
  externalId?: string;
  errorMessage?: string;
  restoredFromBackup?: boolean;
  substage?: string;
  sweepPendingSince?: number;
  updatedAt?: number;
}

export interface TransferReconcileStore<TRow extends ReconcilableTransferRow> {
  listNonTerminal: (accountId?: string) => Promise<TRow[]>;
  getById?: (id: string) => Promise<TRow | undefined>;
  getTransactionStatus?: (id: string) => Promise<ITransactionStatus | undefined>;
  update: (id: string, patch: Partial<TRow>) => Promise<void>;
}

export interface TransferPollResult {
  status: string;
  txHash?: string;
  externalId?: string;
  errorMessage?: string;
  substage?: string;
  sweepPendingSince?: number;
  clearSubstage?: boolean;
}

export function buildDexieTransferReconcileStore<TRow extends ReconcilableTransferRow>(
  table: Table<TRow, string>
): TransferReconcileStore<TRow> {
  return {
    listNonTerminal(accountId) {
      return table
        .filter(row => !TERMINAL_TRANSFER_STATUSES.has(row.status) && (!accountId || row.accountId === accountId))
        .toArray();
    },
    getById(id) {
      return table.get(id);
    },
    async getTransactionStatus(id) {
      return (await Repo.transactions?.get(id))?.status;
    },
    async update(id, patch) {
      await table.update(id, patch as never);
    }
  };
}

/**
 * Shared per-row mutex transfer reconciliation loop supporting both Perps and Predictions stores.
 */
export async function reconcileTransfersCore<
  TRow extends ReconcilableTransferRow,
  TAdapter extends {
    rail: string;
    pollTransferStatus: (
      row: TRow,
      snapshot: BridgeConfigSnapshot,
      opts?: { closeOnly?: boolean; signal?: AbortSignal }
    ) => Promise<TransferPollResult>;
  }
>(opts: {
  mutexPrefix: string;
  accountId?: string;
  closeOnly: boolean;
  adapters: readonly TAdapter[];
  snapshot?: BridgeConfigSnapshot;
  store: TransferReconcileStore<TRow>;
  getNow?: () => number;
  clearSubstageOnMidenFailure?: boolean;
  applyPollResult: (ctx: {
    row: TRow;
    isRestored: boolean;
    poll: TransferPollResult;
    signal: AbortSignal;
    store: TransferReconcileStore<TRow>;
    now: number;
  }) => Promise<boolean>;
}): Promise<{ checked: number; updated: number }> {
  const snapshot = opts.snapshot ?? getBridgeConfigSnapshot();
  const getNow = opts.getNow ?? (() => Date.now());

  const rows = (await opts.store.listNonTerminal(opts.accountId)).filter(
    row => !opts.accountId || row.accountId === opts.accountId
  );
  let updated = 0;

  for (const staleRow of rows) {
    const adapter = opts.adapters.find(a => a.rail === staleRow.rail);
    if (!adapter) continue;
    try {
      const didUpdate = await withPerpsMutex(`${opts.mutexPrefix}:${staleRow.id}`, async signal => {
        const row = (await opts.store.getById?.(staleRow.id)) ?? staleRow;
        if (TERMINAL_TRANSFER_STATUSES.has(row.status)) return false;

        const isRestored = row.restoredFromBackup === true || row.status === 'restored';
        if (
          !isRestored &&
          row.direction === 'deposit' &&
          row.midenTxId &&
          (row.status === 'pending' || row.status === 'submitted') &&
          !row.txHash
        ) {
          const txStatus = await opts.store.getTransactionStatus?.(row.midenTxId);
          if (txStatus === ITransactionStatus.Failed) {
            throwIfAborted(signal);
            await opts.store.update(row.id, {
              status: 'failed',
              errorMessage: 'Miden funding transaction failed',
              ...(opts.clearSubstageOnMidenFailure ? { substage: undefined, sweepPendingSince: undefined } : {}),
              updatedAt: getNow()
            } as Partial<TRow>);
            return true;
          }
        }

        throwIfAborted(signal);
        const poll = await adapter.pollTransferStatus(row, snapshot, { closeOnly: opts.closeOnly, signal });
        return opts.applyPollResult({
          row,
          isRestored,
          poll,
          signal,
          store: opts.store,
          now: getNow()
        });
      });
      if (didUpdate) {
        updated += 1;
      }
    } catch {
      // Transient polling errors keep row non-terminal for next pass
    }
  }

  return { checked: rows.length, updated };
}
