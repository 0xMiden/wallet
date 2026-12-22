/**
 * The live map of failed claims. Real Dexie over the global `fake-indexeddb` setup: the hook depends on the live
 * query waking on a write to the transactions table, and a stub would not show that.
 */
import { act, renderHook, waitFor } from '@testing-library/react';

import { ConsumeTransaction, ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';
import { ConsumableNote, NoteTypeEnum } from 'lib/miden/types';

import { mergeFailedNoteClaims, useFailedNoteClaims } from './useFailedNoteClaims';

const ACCOUNT = 'mtst1account';
const OTHER_ACCOUNT = 'mtst1other';

const note = (id: string): ConsumableNote => ({
  id,
  faucetId: 'native-faucet',
  amount: '1000000',
  senderAddress: 'mtst1sender',
  isBeingClaimed: false,
  standardPayment: true,
  type: NoteTypeEnum.Public
});

const failedRow = (noteIds: string[], error: string, accountId = ACCOUNT): ITransaction => {
  const row: ITransaction = new ConsumeTransaction(accountId, noteIds.map(note), false);
  row.status = ITransactionStatus.Failed;
  row.completedAt = row.initiatedAt;
  row.error = error;
  return row;
};

const claim = (noteId: string, extra: Partial<FailedNoteClaim> = {}): FailedNoteClaim => ({
  noteId,
  claimId: `claim-${noteId}`,
  failedAt: 100,
  failureCount: 1,
  nextAttemptAt: 1000,
  ...extra
});

beforeEach(async () => {
  await Repo.transactions.clear();
});

describe('mergeFailedNoteClaims', () => {
  it('keeps the old map when the content is equal', () => {
    const previous = new Map([['a', claim('a')]]);

    expect(mergeFailedNoteClaims(previous, new Map([['a', claim('a')]]))).toBe(previous);
  });

  it('keeps the old entry objects that did not change', () => {
    const previous = new Map([
      ['a', claim('a')],
      ['b', claim('b')]
    ]);
    const merged = mergeFailedNoteClaims(
      previous,
      new Map([
        ['a', claim('a')],
        ['b', claim('b', { failureCount: 2 })]
      ])
    );

    expect(merged).not.toBe(previous);
    expect(merged.get('a')).toBe(previous.get('a'));
    expect(merged.get('b')?.failureCount).toBe(2);
  });

  it('gives a new map when an entry is gone', () => {
    const previous = new Map([
      ['a', claim('a')],
      ['b', claim('b')]
    ]);
    const merged = mergeFailedNoteClaims(previous, new Map([['a', claim('a')]]));

    expect([...merged.keys()]).toEqual(['a']);
    expect(merged.get('a')).toBe(previous.get('a'));
  });

  it('gives one shared empty map', () => {
    const empty = mergeFailedNoteClaims(new Map([['a', claim('a')]]), new Map());

    expect(empty.size).toBe(0);
    expect(mergeFailedNoteClaims(empty, new Map())).toBe(empty);
  });
});

describe('useFailedNoteClaims', () => {
  it('reads the failed claims of the listed notes', async () => {
    const row = failedRow(['a', 'b'], 'boom');
    await Repo.transactions.add(row);

    const { result } = renderHook(() => useFailedNoteClaims(ACCOUNT, ['a', 'c']));

    await waitFor(() => expect(result.current.get('a')?.claimId).toBe(row.id));
    expect(result.current.has('b')).toBe(false);
    expect(result.current.has('c')).toBe(false);
  });

  it('updates when a claim fails later, and when a new claim covers the note', async () => {
    const { result } = renderHook(() => useFailedNoteClaims(ACCOUNT, ['a']));
    expect(result.current.size).toBe(0);

    const failed = failedRow(['a'], 'boom');
    await act(async () => {
      await Repo.transactions.add(failed);
    });
    await waitFor(() => expect(result.current.get('a')?.error).toBe('boom'));

    const retry = new ConsumeTransaction(ACCOUNT, [note('a')], false);
    await act(async () => {
      await Repo.transactions.add(retry);
    });
    await waitFor(() => expect(result.current.size).toBe(0));
  });

  it('keeps its identity when a write does not change the content', async () => {
    await Repo.transactions.add(failedRow(['a'], 'boom'));
    const { result } = renderHook(() => useFailedNoteClaims(ACCOUNT, ['a']));
    await waitFor(() => expect(result.current.size).toBe(1));
    const first = result.current;

    // A write to an unrelated row wakes the query with the same result.
    await act(async () => {
      await Repo.transactions.add(failedRow(['z'], 'other'));
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(result.current).toBe(first);
  });

  it('keeps its identity when the caller passes a new array with the same notes', async () => {
    await Repo.transactions.add(failedRow(['a'], 'boom'));
    const { result, rerender } = renderHook(({ ids }) => useFailedNoteClaims(ACCOUNT, ids), {
      initialProps: { ids: ['a', 'b'] }
    });
    await waitFor(() => expect(result.current.size).toBe(1));
    const first = result.current;

    rerender({ ids: ['b', 'a'] });

    expect(result.current).toBe(first);
  });

  it('never shows the claims of the previous account', async () => {
    await Repo.transactions.add(failedRow(['a'], 'boom'));
    await Repo.transactions.add(failedRow(['a'], 'other account', OTHER_ACCOUNT));
    const { result, rerender } = renderHook(({ account }) => useFailedNoteClaims(account, ['a']), {
      initialProps: { account: ACCOUNT }
    });
    await waitFor(() => expect(result.current.get('a')?.error).toBe('boom'));

    rerender({ account: OTHER_ACCOUNT });

    expect(result.current.get('a')?.error).not.toBe('boom');
    await waitFor(() => expect(result.current.get('a')?.error).toBe('other account'));
  });

  it('reads nothing without an account or without notes', () => {
    const { result: noAccount } = renderHook(() => useFailedNoteClaims(undefined, ['a']));
    const { result: noNotes } = renderHook(() => useFailedNoteClaims(ACCOUNT, []));

    expect(noAccount.current.size).toBe(0);
    expect(noNotes.current.size).toBe(0);
  });
});
