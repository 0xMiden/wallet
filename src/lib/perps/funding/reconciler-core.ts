import type { Table } from 'dexie';

import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { readsAsNotConfirmed } from 'lib/miden/transaction/submission-feedback';
import { awaitingVerdict } from 'lib/miden/transaction/verdict-rules';
import { throwIfAborted, withPerpsMutex } from 'lib/perps/lock';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';

export const TERMINAL_TRANSFER_STATUSES = new Set(['completed', 'failed', 'refunded']);
export const DEFAULT_RECONCILE_MUTEX_TIMEOUT_MS = 65_000;
const HYPERCORE_SUBSTAGES = new Set(['awaiting-hypercore-credit', 'awaiting-hypercore-sweep']);

/** True only when a failed Miden tx cannot still commit on chain (excludes unconfirmed or verdict-pending rows). */
export function isDefinitiveMidenFailure(tx?: ITransaction): boolean {
  return Boolean(tx && tx.status === ITransactionStatus.Failed && !readsAsNotConfirmed(tx) && !awaitingVerdict(tx));
}

export async function readMidenTransactionStatus(id: string): Promise<ITransactionStatus | undefined> {
  const tx = await Repo.transactions?.get(id);
  if (!tx) return undefined;
  if (tx.status === ITransactionStatus.Failed && !isDefinitiveMidenFailure(tx)) {
    return ITransactionStatus.Unconfirmed;
  }
  return tx.status;
}

/** Heals a non-restored pre-txHash deposit whose paired Miden burn failed, returning true when updated. */
export async function healMidenFailedDepositRow<TRow extends ReconcilableTransferRow>(opts: {
  row: TRow;
  getTransactionStatus?: (id: string) => Promise<ITransactionStatus | undefined>;
  update: (id: string, patch: Partial<TRow>) => Promise<unknown>;
  now: number;
  clearSubstage?: boolean;
  signal?: AbortSignal;
}): Promise<boolean> {
  const isRestored = opts.row.restoredFromBackup === true || opts.row.status === 'restored';
  if (
    isRestored ||
    opts.row.direction !== 'deposit' ||
    !opts.row.midenTxId ||
    (opts.row.status !== 'pending' && opts.row.status !== 'submitted') ||
    opts.row.txHash
  ) {
    return false;
  }
  const txStatus = await opts.getTransactionStatus?.(opts.row.midenTxId);
  if (txStatus !== ITransactionStatus.Failed) {
    return false;
  }
  throwIfAborted(opts.signal);
  await opts.update(opts.row.id, {
    status: 'failed',
    errorMessage: 'Miden funding transaction failed',
    ...(opts.clearSubstage ? { substage: undefined, sweepPendingSince: undefined } : {}),
    updatedAt: opts.now
  } as Partial<TRow>);
  return true;
}

export function isHyperCoreSubstage(substage?: string): boolean {
  return substage !== undefined && HYPERCORE_SUBSTAGES.has(substage);
}

/** Resolves next `substage` / `sweepPendingSince`, preserving HyperCore substages on failure or refund for step attribution. */
export function resolveReconciledSubstageMeta<TSubstage extends string = string>(
  nextStatus: string,
  row: Pick<ReconcilableTransferRow, 'substage' | 'sweepPendingSince'>,
  poll: Pick<TransferPollResult, 'substage' | 'sweepPendingSince' | 'clearSubstage'>
): { nextSubstage: TSubstage | undefined; nextSweepPendingSince: number | undefined } {
  const clearMeta = poll.clearSubstage || TERMINAL_TRANSFER_STATUSES.has(nextStatus);
  const candidateSubstage = poll.substage ?? row.substage;
  const preserveHyperCoreSubstage =
    (nextStatus === 'failed' || nextStatus === 'refunded') && isHyperCoreSubstage(candidateSubstage);
  const nextSubstage = (
    poll.clearSubstage || (clearMeta && !preserveHyperCoreSubstage) ? undefined : candidateSubstage
  ) as TSubstage | undefined;
  const nextSweepPendingSince = clearMeta ? undefined : (poll.sweepPendingSince ?? row.sweepPendingSince);
  return { nextSubstage, nextSweepPendingSince };
}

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

export type TransferReconcileTable<TRow> = Pick<Table<TRow, string>, 'filter' | 'get'> & {
  update: (id: string, changes: NoInfer<Partial<TRow>>) => Promise<number>;
};

export interface ReconcileAdapter<TRow, TPoll extends TransferPollResult = TransferPollResult> {
  rail: string;
  pollTransferStatus: (
    row: TRow,
    snapshot: BridgeConfigSnapshot,
    opts?: { closeOnly?: boolean; signal?: AbortSignal }
  ) => Promise<TPoll>;
}

export function buildDexieTransferReconcileStore<TRow extends ReconcilableTransferRow>(
  table: TransferReconcileTable<TRow>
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
    getTransactionStatus: readMidenTransactionStatus,
    async update(id, patch) {
      await table.update(id, patch);
    }
  };
}

/**
 * Shared per-row mutex transfer reconciliation loop supporting both Perps and Predictions stores.
 */
export async function reconcileTransfersCore<
  TRow extends ReconcilableTransferRow,
  TPoll extends TransferPollResult = TransferPollResult
>(opts: {
  mutexPrefix: string;
  accountId?: string;
  closeOnly: boolean;
  adapters: readonly ReconcileAdapter<TRow, TPoll>[];
  snapshot?: BridgeConfigSnapshot;
  store: TransferReconcileStore<TRow>;
  mutexTimeoutMs?: number;
  getNow?: () => number;
  clearSubstageOnMidenFailure?: boolean;
  applyPollResult: (ctx: {
    row: TRow;
    isRestored: boolean;
    poll: TPoll;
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
      const didUpdate = await withPerpsMutex(
        `${opts.mutexPrefix}:${staleRow.id}`,
        async signal => {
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
        },
        opts.mutexTimeoutMs ?? DEFAULT_RECONCILE_MUTEX_TIMEOUT_MS
      );
      if (didUpdate) {
        updated += 1;
      }
    } catch (error) {
      // Transient polling errors keep row non-terminal for next pass
      console.warn(`[${opts.mutexPrefix}] transfer reconcile failed`, staleRow.id, staleRow.rail, error);
    }
  }

  return { checked: rows.length, updated };
}
