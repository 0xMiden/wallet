/**
 * The failed claim of a note, as the claim cards and the Home surfaces show it. The pure rule is tested on fixture
 * rows. The Dexie read uses real Dexie over the global `fake-indexeddb` setup, because the read goes through the
 * `noteId` and `noteIds` indexes.
 */
import * as Repo from 'lib/miden/repo';

import { ConsumeTransaction, ITransaction, ITransactionStatus } from '../db/types';
import { ConsumableNote, NoteTypeEnum } from '../types';
import { MAX_RETRY_BACKOFF_SEC, RETRY_COOLDOWN_SEC } from './claim-backoff';
import { USER_CANCELLED_TRANSACTION_REASON } from './constants';
import { claimNoteIdsOf, failedNoteClaimFrom, readFailedNoteClaims } from './failed-claims';

const ACCOUNT = 'mtst1account';
const OTHER_ACCOUNT = 'mtst1other';
const NOW = 1_800_000_000;

const note = (id: string): ConsumableNote => ({
  id,
  faucetId: 'native-faucet',
  amount: '1000000',
  senderAddress: 'mtst1sender',
  isBeingClaimed: false,
  standardPayment: true,
  type: NoteTypeEnum.Public
});

/** A consume row of `noteIds`, Failed at `completedAt` unless `extra` says otherwise. */
const claimRow = (noteIds: string[], completedAt: number, extra: Partial<ITransaction> = {}): ITransaction => {
  const row: ITransaction = new ConsumeTransaction(ACCOUNT, noteIds.map(note), false);
  row.status = ITransactionStatus.Failed;
  row.initiatedAt = completedAt - 10;
  row.completedAt = completedAt;
  return Object.assign(row, extra);
};

/** A row that waits for the reconciler's verdict and so holds its notes (`holdsNotes`). */
const holdingRow = (noteIds: string[], completedAt: number): ITransaction =>
  claimRow(noteIds, completedAt, {
    submitEvidence: [
      {
        attemptId: 'attempt-1',
        capturedAt: completedAt,
        source: 'stage',
        transactionId: 'tx-1',
        initialCommitment: '0x1',
        finalCommitment: '0x2',
        initialNonce: '1',
        outputNoteIds: [],
        nullifiers: ['0xnullifier'],
        refBlock: 10,
        refBlockCommitment: '0xblock'
      }
    ]
  });

describe('claimNoteIdsOf', () => {
  it('reads the batch list of a batch row', () => {
    expect(claimNoteIdsOf({ noteId: 'a', noteIds: ['a', 'b'] })).toEqual(['a', 'b']);
  });

  it('reads the one note of a single-note row', () => {
    expect(claimNoteIdsOf({ noteId: 'a' })).toEqual(['a']);
  });

  it('reads nothing from a row with no note', () => {
    expect(claimNoteIdsOf({})).toEqual([]);
  });
});

describe('failedNoteClaimFrom', () => {
  it('gives no entry for a note with no claim', () => {
    expect(failedNoteClaimFrom('a', [], ACCOUNT, NOW)).toBeUndefined();
  });

  it('gives the failure of a batch row for each of its notes', () => {
    const row = claimRow(['a', 'b'], NOW - 60, { error: 'Note is not consumable', rawError: 'raw: not consumable' });

    for (const noteId of ['a', 'b']) {
      expect(failedNoteClaimFrom(noteId, [row], ACCOUNT, NOW)).toEqual({
        noteId,
        claimId: row.id,
        error: 'Note is not consumable',
        rawError: 'raw: not consumable',
        failedAt: NOW - 60,
        failureCount: 1,
        nextAttemptAt: NOW - 60 + RETRY_COOLDOWN_SEC
      });
    }
    expect(failedNoteClaimFrom('c', [row], ACCOUNT, NOW)).toBeUndefined();
  });

  it('gives the failure of a single-note row that has no batch list', () => {
    const row = claimRow(['a'], NOW - 60, { noteIds: undefined });

    expect(failedNoteClaimFrom('a', [row], ACCOUNT, NOW)?.claimId).toBe(row.id);
  });

  it('leaves out optional fields that the row does not keep', () => {
    const claim = failedNoteClaimFrom('a', [claimRow(['a'], NOW - 60)], ACCOUNT, NOW);

    expect(claim).toBeDefined();
    expect(Object.keys(claim ?? {}).sort()).toEqual(
      ['claimId', 'failedAt', 'failureCount', 'nextAttemptAt', 'noteId'].sort()
    );
  });

  it('keeps the entry point of the failed claim', () => {
    const row = claimRow(['a'], NOW - 60, { consumeEntryPoint: 'auto_consume' });

    expect(failedNoteClaimFrom('a', [row], ACCOUNT, NOW)?.entryPoint).toBe('auto_consume');
  });

  it('uses the time the row was queued when it has no completion time', () => {
    const row = claimRow(['a'], NOW - 60, { completedAt: undefined });

    expect(failedNoteClaimFrom('a', [row], ACCOUNT, NOW)?.failedAt).toBe(NOW - 70);
  });

  describe('coverage', () => {
    it.each([
      ['queued', ITransactionStatus.Queued],
      ['generating', ITransactionStatus.GeneratingTransaction],
      ['completed', ITransactionStatus.Completed]
    ])('gives no entry while a %s claim covers the note', (_label, status) => {
      const failed = claimRow(['a'], NOW - 600, { error: 'boom' });
      const covering = claimRow(['a', 'b'], NOW - 60, { status });

      expect(failedNoteClaimFrom('a', [failed, covering], ACCOUNT, NOW)).toBeUndefined();
    });

    it('gives no entry while a claim holds the note for the reconciler', () => {
      const holding = holdingRow(['a'], NOW - 60);

      expect(failedNoteClaimFrom('a', [holding], ACCOUNT, NOW)).toBeUndefined();
    });

    it('gives the failure again once the holding claim has no checkable evidence', () => {
      const judged = holdingRow(['a'], NOW - 60);
      judged.neverCommittedAt = NOW - 30;

      expect(failedNoteClaimFrom('a', [judged], ACCOUNT, NOW)?.claimId).toBe(judged.id);
    });
  });

  it('gives no entry when the user cancelled the latest failed claim', () => {
    const older = claimRow(['a'], NOW - 600, { error: 'boom' });
    const cancelled = claimRow(['a'], NOW - 60, { error: USER_CANCELLED_TRANSACTION_REASON });

    expect(failedNoteClaimFrom('a', [older, cancelled], ACCOUNT, NOW)).toBeUndefined();
  });

  it('shows a failure that came after a cancelled claim, and counts the cancelled one', () => {
    const cancelled = claimRow(['a'], NOW - 600, { error: USER_CANCELLED_TRANSACTION_REASON });
    const latest = claimRow(['a'], NOW - 60, { error: 'boom' });

    const claim = failedNoteClaimFrom('a', [cancelled, latest], ACCOUNT, NOW);
    expect(claim?.claimId).toBe(latest.id);
    expect(claim?.failureCount).toBe(2);
  });

  it('ignores a row restored from a backup', () => {
    const restored = claimRow(['a'], NOW - 60, { restoredFromBackup: true, error: 'from the backup' });
    // A restored live row does not cover the note either.
    const restoredLive = claimRow(['a'], NOW - 30, { restoredFromBackup: true, status: ITransactionStatus.Queued });
    const own = claimRow(['a'], NOW - 600, { error: 'own' });

    expect(failedNoteClaimFrom('a', [restored], ACCOUNT, NOW)).toBeUndefined();
    const claim = failedNoteClaimFrom('a', [restored, restoredLive, own], ACCOUNT, NOW);
    expect(claim?.claimId).toBe(own.id);
    expect(claim?.failureCount).toBe(1);
  });

  it("ignores another account's rows", () => {
    const other = claimRow(['a'], NOW - 60, { accountId: OTHER_ACCOUNT });
    const otherLive = claimRow(['a'], NOW - 30, { accountId: OTHER_ACCOUNT, status: ITransactionStatus.Queued });
    const own = claimRow(['a'], NOW - 600);

    expect(failedNoteClaimFrom('a', [other], ACCOUNT, NOW)).toBeUndefined();
    expect(failedNoteClaimFrom('a', [other, otherLive, own], ACCOUNT, NOW)?.claimId).toBe(own.id);
  });

  it('ignores a row that is not a consume', () => {
    const execute = claimRow(['a'], NOW - 60, { type: 'execute' });

    expect(failedNoteClaimFrom('a', [execute], ACCOUNT, NOW)).toBeUndefined();
  });

  describe('backoff', () => {
    const failures = (count: number): ITransaction[] =>
      Array.from({ length: count }, (_, index) => claimRow(['a'], NOW - 1000 * (count - index)));

    it.each([
      [1, 15 * 60],
      [2, 30 * 60],
      [3, 60 * 60],
      [4, 2 * 60 * 60],
      [7, 16 * 60 * 60],
      [8, MAX_RETRY_BACKOFF_SEC],
      [12, MAX_RETRY_BACKOFF_SEC]
    ])('after %i failures waits %i seconds from the latest one', (count, waitSec) => {
      const rows = failures(count);
      const claim = failedNoteClaimFrom('a', rows, ACCOUNT, NOW);

      expect(claim?.failureCount).toBe(count);
      expect(claim?.failedAt).toBe(NOW - 1000);
      expect(claim?.nextAttemptAt).toBe(NOW - 1000 + waitSec);
    });

    it('shows the latest failure whatever the order of the rows', () => {
      const latest = claimRow(['a'], NOW - 60, { error: 'latest' });
      const older = claimRow(['a'], NOW - 600, { error: 'older' });

      expect(failedNoteClaimFrom('a', [latest, older], ACCOUNT, NOW)?.error).toBe('latest');
      expect(failedNoteClaimFrom('a', [older, latest], ACCOUNT, NOW)?.error).toBe('latest');
    });

    it('counts the failures of batch rows and single rows together', () => {
      const batch = claimRow(['a', 'b'], NOW - 600);
      const single = claimRow(['a'], NOW - 60, { noteIds: undefined });

      const claim = failedNoteClaimFrom('a', [batch, single], ACCOUNT, NOW);
      expect(claim?.failureCount).toBe(2);
      expect(claim?.claimId).toBe(single.id);
      expect(failedNoteClaimFrom('b', [batch, single], ACCOUNT, NOW)?.failureCount).toBe(1);
    });
  });
});

describe('readFailedNoteClaims', () => {
  beforeEach(async () => {
    await Repo.transactions.clear();
  });

  it('reads nothing for no notes', async () => {
    expect((await readFailedNoteClaims(ACCOUNT, [], NOW)).size).toBe(0);
  });

  it('finds the failures of batch rows and single rows through the indexes', async () => {
    const batch = claimRow(['a', 'b'], NOW - 600, { error: 'batch' });
    const single = claimRow(['c'], NOW - 60, { noteIds: undefined, error: 'single' });
    const unrelated = claimRow(['z'], NOW - 60);
    await Repo.transactions.bulkAdd([batch, single, unrelated]);

    const claims = await readFailedNoteClaims(ACCOUNT, ['a', 'b', 'c', 'd', 'a'], NOW);

    expect([...claims.keys()].sort()).toEqual(['a', 'b', 'c']);
    expect(claims.get('a')).toMatchObject({ claimId: batch.id, error: 'batch', failureCount: 1 });
    expect(claims.get('c')).toMatchObject({ claimId: single.id, error: 'single', failureCount: 1 });
  });

  it('reads a row that matches both indexes once', async () => {
    // A batch row keeps its first note in `noteId` too, so both reads return it.
    await Repo.transactions.add(claimRow(['a', 'b'], NOW - 60));

    expect((await readFailedNoteClaims(ACCOUNT, ['a'], NOW)).get('a')?.failureCount).toBe(1);
  });

  it('gives no entry for a covered note, and no entry for another account', async () => {
    await Repo.transactions.bulkAdd([
      claimRow(['a'], NOW - 600),
      claimRow(['a'], NOW - 60, { status: ITransactionStatus.Completed }),
      claimRow(['b'], NOW - 60, { accountId: OTHER_ACCOUNT })
    ]);

    expect((await readFailedNoteClaims(ACCOUNT, ['a', 'b'], NOW)).size).toBe(0);
  });
});
