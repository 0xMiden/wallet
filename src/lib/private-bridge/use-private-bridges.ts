import { useEffect, useState } from 'react';

import { liveQuery } from 'dexie';

import type { ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { privateBridgeTotal } from './record';
import {
  canTakeBack,
  isPrivateBridgeRow,
  isPrivateBridgeSettled,
  privateBridgeOf,
  type PrivateBridgeState,
  privateBridgeStateOf,
  RELEASE_STALLED_MS,
  takeBackRowsOf
} from './row';

/** What the screens of a private bridge show. It holds nothing of the note body and nothing of the release ID. */
export interface PrivateBridgeView {
  txId: string;
  accountId: string;
  state: PrivateBridgeState;
  /** True while `cancelAndTakeBack(txId)` can do something. */
  canTakeBack: boolean;
  /** What the burn has, in USDCx base units. Undefined for a record that this build cannot read. */
  amount?: bigint;
  /** What a take-back returns, in USDCx base units: the amount, the passthrough fee and the sponsorship. */
  total?: bigint;
  destinationAddress?: string;
  destinationChainId?: number;
  /** In ms. `releaseAt` has the random part of the wait. */
  createdAt: number;
  releaseAt?: number;
}

async function readView(row: ITransaction): Promise<PrivateBridgeView | undefined> {
  const record = privateBridgeOf(row);
  const state = privateBridgeStateOf(row, record ? await takeBackRowsOf(record) : []);
  if (state === undefined) return undefined;
  return {
    txId: row.id,
    accountId: row.accountId,
    state,
    canTakeBack: canTakeBack(state),
    createdAt: row.initiatedAt * 1000,
    ...(record && {
      amount: BigInt(record.amount),
      total: privateBridgeTotal(record),
      destinationAddress: record.destinationAddress,
      destinationChainId: record.destinationChainId,
      releaseAt: record.body.releaseAt
    })
  };
}

/** The next moment when the clock changes a state: the release time, then the end of the wait for a result. */
export function nextStateChange(views: readonly PrivateBridgeView[], now: number): number | undefined {
  const times = views.flatMap(({ releaseAt }) =>
    releaseAt === undefined ? [] : [releaseAt, releaseAt + RELEASE_STALLED_MS].filter(time => time > now)
  );
  return times.length === 0 ? undefined : Math.min(...times);
}

/** A timer cannot hold more than 24.8 days, and a time that was wrong must not stop the page. */
const LONGEST_TIMER_MS = 24 * 60 * 60 * 1000;

/** Reads the views again on each change of the table, and at the times when only the clock changes a state. */
function useViews(
  key: string | undefined,
  read: (key: string) => Promise<ITransaction[]>
): PrivateBridgeView[] | undefined {
  const [result, setResult] = useState<{ key: string; views: PrivateBridgeView[] }>();
  const [clock, setClock] = useState(0);
  const views = result !== undefined && result.key === key ? result.views : undefined;

  useEffect(() => {
    if (key === undefined) return undefined;
    const subscription = liveQuery(async () => {
      const found = await Promise.all((await read(key)).map(readView));
      return found.filter(view => view !== undefined);
    }).subscribe({
      next: next => setResult({ key, views: next }),
      error: () => console.warn('[private-bridge] the rows could not be read')
    });
    return () => subscription.unsubscribe();
  }, [key, read, clock]);

  useEffect(() => {
    const now = Date.now();
    const next = views && nextStateChange(views, now);
    if (next === undefined) return undefined;
    const timer = setTimeout(() => setClock(now), Math.min(next - now, LONGEST_TIMER_MS) + 1);
    return () => clearTimeout(timer);
  }, [views]);

  return views;
}

const readRow = async (txId: string) => {
  const row = await Repo.transactions.where({ id: txId }).first();
  return row ? [row] : [];
};

const readAccountRows = (accountId: string) =>
  Repo.transactions
    .where('type')
    .equals('bridged-send')
    .filter(row => row.accountId === accountId && isPrivateBridgeRow(row))
    .toArray();

/** The live state of one row. Undefined while it loads, null when the row is not a private bridge. */
export function usePrivateBridge(txId: string | undefined): PrivateBridgeView | null | undefined {
  const views = useViews(txId, readRow);
  return views && (views[0] ?? null);
}

/** The private bridges of an account that are not finished, the newest first. Undefined while they load. */
export function useOpenPrivateBridges(accountId: string | undefined): PrivateBridgeView[] | undefined {
  const views = useViews(accountId, readAccountRows);
  return views?.filter(view => !isPrivateBridgeSettled(view.state)).sort((a, b) => b.createdAt - a.createdAt);
}
