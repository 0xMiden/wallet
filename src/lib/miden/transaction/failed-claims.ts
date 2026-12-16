import { compareAccountIds } from 'lib/miden/activity/utils';
import { isLiveTransaction, type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { unattendedClaimBackoffSec } from './claim-backoff';
import { isUserCancelledTransaction } from './constants';
import { holdsNotes, nowSeconds } from './verdict-rules';

/**
 * A note whose last claim failed and that no other claim covers. The claim cards, the Home surfaces and the deposit
 * and swap views show it: the wallet claims some notes without the user (auto-consume, swap settlement), and a claim
 * that fails there must be as visible as a failed transaction.
 */
export interface FailedNoteClaim {
  noteId: string;
  /** The most recent failed claim of the note. */
  claimId: string;
  /** The reason that claim's row keeps (`ITransaction.error`). */
  error?: string;
  /** The error as it was thrown (`ITransaction.rawError`), when the row keeps one. */
  rawError?: string;
  /** When that claim failed, in seconds. */
  failedAt: number;
  /** Every failed claim of the note by this account. The wait between unattended claims doubles with each one. */
  failureCount: number;
  /** The earliest time of the next unattended claim, in seconds. A Retry from the user does not wait for it. */
  nextAttemptAt: number;
  /** What queued that claim (`ITransaction.consumeEntryPoint`), when the row keeps it. */
  entryPoint?: ITransaction['consumeEntryPoint'];
}

const failedAtOf = (row: ITransaction): number => row.completedAt ?? row.initiatedAt;

/** The row's note ids: the batch list, else the one note of a single-note row. */
export const claimNoteIdsOf = (row: Pick<ITransaction, 'noteId' | 'noteIds'>): string[] =>
  row.noteIds ?? (row.noteId ? [row.noteId] : []);

/**
 * One note's failed claim, from the rows that name the note. It follows the claim queue's own rule
 * (`noteClaimCoverage` in `initiate.ts`), so the display and the queue agree:
 *
 * - Only a consume of `accountId` counts, and a row restored from a backup counts for nothing.
 * - A claim that is live, completed, or that holds its notes for the reconciler covers the note: no failure shows.
 * - The failure shown is the most recent Failed row. When the user cancelled that claim, no failure shows.
 * - `failureCount` and `nextAttemptAt` use every Failed row, cancelled ones included, because the queue's backoff does.
 */
export function failedNoteClaimFrom(
  noteId: string,
  rows: readonly ITransaction[],
  accountId: string,
  nowSec: number = nowSeconds()
): FailedNoteClaim | undefined {
  const claims = rows.filter(
    row =>
      row.type === 'consume' &&
      !row.restoredFromBackup &&
      compareAccountIds(row.accountId, accountId) &&
      claimNoteIdsOf(row).includes(noteId)
  );
  const covered = claims.some(
    row => isLiveTransaction(row) || row.status === ITransactionStatus.Completed || holdsNotes(row, nowSec)
  );
  if (covered) return undefined;
  const failures = claims
    .filter(row => row.status === ITransactionStatus.Failed)
    .sort((left, right) => failedAtOf(right) - failedAtOf(left));
  const latest = failures[0];
  if (latest === undefined || isUserCancelledTransaction(latest.error)) return undefined;
  const failedAt = failedAtOf(latest);
  return {
    noteId,
    claimId: latest.id,
    ...(latest.error === undefined ? {} : { error: latest.error }),
    ...(latest.rawError === undefined ? {} : { rawError: latest.rawError }),
    failedAt,
    failureCount: failures.length,
    nextAttemptAt: failedAt + unattendedClaimBackoffSec(failures.length),
    ...(latest.consumeEntryPoint === undefined ? {} : { entryPoint: latest.consumeEntryPoint })
  };
}

/**
 * The failed claims of `noteIds`, one entry for each note that has one. It reads only the rows that name those notes
 * (the scalar `noteId` index and the multi-entry `noteIds` index), so its cost follows the size of the list, not the
 * age of the wallet.
 */
export async function readFailedNoteClaims(
  accountId: string,
  noteIds: readonly string[],
  nowSec: number = nowSeconds()
): Promise<Map<string, FailedNoteClaim>> {
  const failed = new Map<string, FailedNoteClaim>();
  const ids = [...new Set(noteIds)];
  if (ids.length === 0) return failed;
  const [byScalar, byBatch] = await Promise.all([
    Repo.transactions.where('noteId').anyOf(ids).toArray(),
    Repo.transactions.where('noteIds').anyOf(ids).toArray()
  ]);
  const rows = [...new Map([...byScalar, ...byBatch].map(row => [row.id, row])).values()];
  for (const noteId of ids) {
    const claim = failedNoteClaimFrom(noteId, rows, accountId, nowSec);
    if (claim !== undefined) failed.set(noteId, claim);
  }
  return failed;
}
