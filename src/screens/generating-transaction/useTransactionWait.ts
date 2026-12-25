import { useEffect, useState } from 'react';

import Dexie from 'dexie';

import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import {
  isBeforeApproval,
  REFUSED_SETTLING_WINDOW_SEC,
  type TransactionWait,
  transactionWaitOf
} from './transaction-ahead';

/** The unfinished rows, and the rows completed at or after `sinceSec`. Both reads use an index, so history is not read. */
const readRowsAhead = async (sinceSec: number): Promise<ITransaction[]> => {
  const [unfinished, completed] = await Promise.all([
    Repo.transactions
      .where('status')
      .anyOf([ITransactionStatus.Queued, ITransactionStatus.GeneratingTransaction])
      .toArray(),
    Repo.transactions
      .where('[status+completedAt]')
      .between([ITransactionStatus.Completed, sinceSec], [ITransactionStatus.Completed, Dexie.maxKey])
      .toArray()
  ]);
  return [...unfinished, ...completed];
};

/**
 * The wait of the tracked row behind another transaction of its account, live (#2509). It reads only for a Guardian
 * account, and stops as soon as the Guardian has taken the row's proposal.
 */
export const useTransactionWait = (row: ITransaction | undefined, isGuardian: boolean): TransactionWait | undefined => {
  const [others, setOthers] = useState<readonly ITransaction[]>([]);
  const watched = isGuardian && row !== undefined && isBeforeApproval(row) ? row : undefined;
  const sinceSec = watched === undefined ? undefined : watched.initiatedAt - REFUSED_SETTLING_WINDOW_SEC;

  useEffect(() => {
    if (sinceSec === undefined) return;
    return subscribeToLiveQuery(() => readRowsAhead(sinceSec), {
      next: setOthers,
      error: error => console.error('[useTransactionWait] Failed to read the transactions ahead:', error)
    });
  }, [sinceSec]);

  return watched === undefined ? undefined : transactionWaitOf(watched, others, Math.floor(Date.now() / 1000));
};
