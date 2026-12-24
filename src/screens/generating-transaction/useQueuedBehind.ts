import { useEffect, useState } from 'react';

import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';

export type QueuedBehindReason = 'claim' | 'transaction';

const ACTIVE_OR_QUEUED_STATUSES = [ITransactionStatus.GeneratingTransaction, ITransactionStatus.Queued];

const isEarlierInQueue = (candidate: ITransaction, row: ITransaction): boolean =>
  candidate.initiatedAt < row.initiatedAt || (candidate.initiatedAt === row.initiatedAt && candidate.id < row.id);

/**
 * Reports what is ahead of a Queued row on the same account so the progress screen can enter
 * the waiting state immediately instead of spinning step 1 and later stepping backwards when
 * the Guardian returns backpressure (#2509).
 *
 * Prioritises a currently-running row (`GeneratingTransaction`) over earlier `Queued` rows,
 * and returns `'claim'` when the head-of-line blocker is an incoming claim (`type === 'consume'`)
 * so the copy does not blame a user-initiated "previous transaction".
 */
export const classifyQueuedBehind = (
  row: ITransaction | undefined,
  candidates: readonly ITransaction[]
): QueuedBehindReason | undefined => {
  if (!row || row.status !== ITransactionStatus.Queued) return undefined;

  let runningBlocker: ITransaction | undefined;
  let earliestQueuedBlocker: ITransaction | undefined;

  for (const candidate of candidates) {
    if (candidate.id === row.id) continue;
    if (candidate.restoredFromBackup || candidate.recovered) continue;
    if (!sameWalletAccountId(candidate.accountId, row.accountId)) continue;

    if (candidate.status === ITransactionStatus.GeneratingTransaction) {
      if (candidate.type === 'consume') return 'claim';
      runningBlocker ??= candidate;
      continue;
    }

    if (candidate.status === ITransactionStatus.Queued && isEarlierInQueue(candidate, row)) {
      if (!earliestQueuedBlocker || isEarlierInQueue(candidate, earliestQueuedBlocker)) {
        earliestQueuedBlocker = candidate;
      }
    }
  }

  if (runningBlocker) return 'transaction';
  if (!earliestQueuedBlocker) return undefined;
  return earliestQueuedBlocker.type === 'consume' ? 'claim' : 'transaction';
};

/**
 * Watches only `GeneratingTransaction` and `Queued` rows (via the indexed `status` field)
 * while `enabled` and `row` is `Queued`, so non-Guardian and already-running/settled rows
 * incur zero extra Dexie queries.
 */
export const useQueuedBehind = (row: ITransaction | undefined, enabled: boolean): QueuedBehindReason | undefined => {
  const [reason, setReason] = useState<QueuedBehindReason | undefined>(undefined);
  const rowId = row?.id;
  const accountId = row?.accountId;
  const initiatedAt = row?.initiatedAt;
  const status = row?.status;
  const shouldWatch = enabled && status === ITransactionStatus.Queued && rowId !== undefined;

  useEffect(() => {
    if (!shouldWatch || !row) {
      setReason(undefined);
      return;
    }

    return subscribeToLiveQuery(() => Repo.transactions.where('status').anyOf(ACTIVE_OR_QUEUED_STATUSES).toArray(), {
      next: rows => setReason(classifyQueuedBehind(row, rows)),
      error: error => {
        console.error('[useQueuedBehind] Failed to read queued transactions:', error);
      }
    });
    // Depend on the identity/order fields of `row` so unrelated stage/timestamp updates do not resubscribe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldWatch, rowId, accountId, initiatedAt, status]);

  return shouldWatch ? reason : undefined;
};
