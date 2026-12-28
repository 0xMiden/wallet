import { useEffect, useState } from 'react';

import Dexie from 'dexie';

import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';

import {
  isBeforeApproval,
  nextTransactionWaitBoundarySec,
  REFUSED_SETTLING_WINDOW_SEC,
  type TransactionWait,
  transactionWaitOf
} from './transaction-ahead';

interface RowsAheadQuery {
  rowId: string;
  accountId: string;
  initiatedAt: number;
  skipCompleted: boolean;
}

/**
 * The unfinished rows, and the single newest eligible completed row for the watched account (unless skipped).
 * Both reads use an index, and stopping at `.first()` avoids deserializing unrelated `resultBytes` blobs.
 */
const readRowsAhead = async ({
  rowId,
  accountId,
  initiatedAt,
  skipCompleted
}: RowsAheadQuery): Promise<ITransaction[]> => {
  const unfinishedPromise = Repo.transactions
    .where('status')
    .anyOf([ITransactionStatus.Queued, ITransactionStatus.GeneratingTransaction])
    .toArray();
  if (skipCompleted) return unfinishedPromise;

  const sinceSec = Math.max(
    initiatedAt - REFUSED_SETTLING_WINDOW_SEC,
    Math.floor(Date.now() / 1000) - REFUSED_SETTLING_WINDOW_SEC
  );
  const completedPromise = Repo.transactions
    .where('[status+completedAt]')
    .between([ITransactionStatus.Completed, sinceSec], [ITransactionStatus.Completed, Dexie.maxKey])
    .reverse()
    .filter(
      other =>
        other.id !== rowId &&
        !other.restoredFromBackup &&
        !other.recovered &&
        other.processingStartedAt !== undefined &&
        sameWalletAccountId(other.accountId, accountId)
    )
    .first();

  const [unfinished, completed] = await Promise.all([unfinishedPromise, completedPromise]);
  return completed ? [...unfinished, completed] : unfinished;
};

/**
 * The wait of the tracked row behind another transaction of its account, live (#2509). It reads only for a Guardian
 * account, skips queued rows waiting for a recovery phrase, and stops as soon as the Guardian takes the proposal.
 */
export const useTransactionWait = (
  row: ITransaction | undefined,
  isGuardian: boolean,
  canFinalizeSignatureSwitch?: boolean
): TransactionWait | undefined => {
  const [snapshot, setSnapshot] = useState<{ scope: string; rows: readonly ITransaction[] } | null>(null);
  const [tick, setTick] = useState(0);
  const watched =
    isGuardian &&
    row !== undefined &&
    isBeforeApproval(row) &&
    !(row.awaitingRecoverySeed && row.status === ITransactionStatus.Queued)
      ? row
      : undefined;
  const skipCompleted = watched?.backpressureReason === 'claim_history_pending';
  const rowId = watched?.id;
  const accountId = watched?.accountId;
  const initiatedAt = watched?.initiatedAt;
  const scope = watched === undefined ? undefined : `${rowId}:${accountId}:${initiatedAt}:${skipCompleted ? '1' : '0'}`;

  useEffect(() => {
    if (scope === undefined || rowId === undefined || accountId === undefined || initiatedAt === undefined) {
      setSnapshot(null);
      return;
    }
    const unsubscribe = subscribeToLiveQuery(() => readRowsAhead({ rowId, accountId, initiatedAt, skipCompleted }), {
      next: rows => setSnapshot({ scope, rows }),
      error: error => {
        console.error('[useTransactionWait] Failed to read the transactions ahead:', error);
        setSnapshot(null);
      }
    });
    return () => {
      unsubscribe();
      setSnapshot(null);
    };
  }, [scope, rowId, accountId, initiatedAt, skipCompleted]);

  const others = snapshot !== null && snapshot.scope === scope ? snapshot.rows : [];
  const nowSec = Math.floor(Date.now() / 1000);
  const nextBoundarySec =
    watched === undefined
      ? undefined
      : nextTransactionWaitBoundarySec(watched, others, nowSec, canFinalizeSignatureSwitch);

  useEffect(() => {
    if (nextBoundarySec === undefined) return;
    // Clamp below to 1ms to avoid spinning on backward clock jumps, and include `tick` so early wakes or 32-bit timer caps re-arm.
    const delayMs = Math.min(Math.max(1, nextBoundarySec * 1000 - Date.now()), 0x7fffffff);
    const timer = setTimeout(() => setTick(prev => prev + 1), delayMs);
    return () => clearTimeout(timer);
  }, [nextBoundarySec, tick]);

  return watched === undefined ? undefined : transactionWaitOf(watched, others, nowSec, canFinalizeSignatureSwitch);
};
