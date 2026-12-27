import { act, renderHook, waitFor } from '@testing-library/react';

import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { transactions } from 'lib/miden/repo';

import { useTransactionWait } from './useTransactionWait';

jest.mock('lib/miden/sdk/helpers', () => ({ sameWalletAccountId: (a: string, b: string) => a === b }));

const nowSec = Math.floor(Date.now() / 1000);

const row = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'send',
  type: 'send',
  accountId: 'account-a',
  status: ITransactionStatus.Queued,
  initiatedAt: nowSec,
  displayIcon: 'SEND',
  ...overrides
});

const claim = row({
  id: 'claim',
  type: 'consume',
  status: ITransactionStatus.GeneratingTransaction,
  initiatedAt: nowSec - 5,
  processingStartedAt: nowSec - 4
});

afterEach(async () => {
  jest.restoreAllMocks();
  await transactions.clear();
});

it('follows the transaction ahead from its run to its settlement, and ends when the Guardian takes the proposal', async () => {
  await transactions.bulkPut([claim, row()]);
  const { result, rerender } = renderHook(({ tx }) => useTransactionWait(tx, true), { initialProps: { tx: row() } });
  await waitFor(() => expect(result.current?.ahead?.status).toBe(ITransactionStatus.GeneratingTransaction));

  await act(async () => {
    await transactions.put({ ...claim, status: ITransactionStatus.Completed, completedAt: nowSec });
  });
  await waitFor(() => expect(result.current?.ahead?.status).toBe(ITransactionStatus.Completed));

  rerender({ tx: row({ status: ITransactionStatus.GeneratingTransaction, stage: 'signing-proposal' }) });
  expect(result.current).toBeUndefined();
});

it('reads nothing for an account with no Guardian, or once the proposal is accepted', async () => {
  const where = jest.spyOn(transactions, 'where');
  const { result } = renderHook(() => useTransactionWait(row(), false));
  renderHook(() =>
    useTransactionWait(row({ status: ITransactionStatus.GeneratingTransaction, stage: 'proving' }), true)
  );
  renderHook(() => useTransactionWait(undefined, true));
  await act(async () => {
    await Promise.resolve();
  });
  expect(result.current).toBeUndefined();
  expect(where).not.toHaveBeenCalled();
});

it('drops stale rows across a post-approval gap and requeue before the next liveQuery emits', async () => {
  await transactions.bulkPut([claim, row()]);
  const { result, rerender } = renderHook(({ tx }) => useTransactionWait(tx, true), { initialProps: { tx: row() } });
  await waitFor(() => expect(result.current?.ahead?.id).toBe('claim'));

  // Leave the wait at signing-proposal and remove the ahead row while unsubscribed.
  rerender({ tx: row({ status: ITransactionStatus.GeneratingTransaction, stage: 'signing-proposal' }) });
  expect(result.current).toBeUndefined();
  await act(async () => {
    await transactions.delete('claim');
  });

  // Re-enter Queued: stale claim must not flash before Dexie emits the empty query result.
  rerender({ tx: row({ status: ITransactionStatus.Queued, stage: 'creating-proposal' }) });
  expect(result.current).toBeUndefined();
});

it('drops stale rows immediately when switching to a different txId on another account', async () => {
  await transactions.bulkPut([claim, row({ id: 'tx-a', accountId: 'account-a' })]);
  const { result, rerender } = renderHook(({ tx }) => useTransactionWait(tx, true), {
    initialProps: { tx: row({ id: 'tx-a', accountId: 'account-a' }) }
  });
  await waitFor(() => expect(result.current?.ahead?.id).toBe('claim'));

  rerender({ tx: row({ id: 'tx-b', accountId: 'account-b' }) });
  expect(result.current).toBeUndefined();
});

it('clears previously loaded rows when liveQuery errors', async () => {
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  await transactions.bulkPut([claim, row()]);
  const { result } = renderHook(({ tx }) => useTransactionWait(tx, true), { initialProps: { tx: row() } });
  await waitFor(() => expect(result.current?.ahead?.id).toBe('claim'));

  const whereSpy = jest.spyOn(transactions, 'where').mockImplementationOnce(() => {
    throw new Error('db read failed');
  });
  await act(async () => {
    await transactions.put({ ...claim, stage: 'proving' });
  });
  await waitFor(() => expect(result.current).toBeUndefined());
  whereSpy.mockRestore();
  errorLog.mockRestore();
});

it('does not query Dexie while a queued row awaits its recovery phrase', async () => {
  const where = jest.spyOn(transactions, 'where');
  const { result } = renderHook(() => useTransactionWait(row({ awaitingRecoverySeed: true }), true));
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  expect(result.current).toBeUndefined();
  expect(where).not.toHaveBeenCalled();
});

it('skips the completed index scan during claim_history_pending', async () => {
  const where = jest.spyOn(transactions, 'where');
  const { result } = renderHook(() =>
    useTransactionWait(
      row({
        type: 'consume',
        guardianBusy: true,
        lastDeferral: 'guardian_backpressure',
        backpressureReason: 'claim_history_pending'
      }),
      true
    )
  );
  await waitFor(() => expect(where).toHaveBeenCalledWith('status'));
  expect(result.current).toEqual({});
  expect(where).not.toHaveBeenCalledWith('[status+completedAt]');
});

it('reads only the newest matching same-account completed row', async () => {
  const older = row({
    id: 'older-claim',
    type: 'consume',
    status: ITransactionStatus.Completed,
    completedAt: nowSec - 10,
    processingStartedAt: nowSec - 12
  });
  const newer = row({
    id: 'newer-claim',
    type: 'consume',
    status: ITransactionStatus.Completed,
    completedAt: nowSec - 2,
    processingStartedAt: nowSec - 4
  });
  const otherAccount = row({
    id: 'other-account-claim',
    type: 'consume',
    accountId: 'account-b',
    status: ITransactionStatus.Completed,
    completedAt: nowSec - 1,
    processingStartedAt: nowSec - 3
  });
  await transactions.bulkPut([older, newer, otherAccount, row()]);

  const origWhere = transactions.where.bind(transactions);
  const checkedIds: string[] = [];
  let completedLimit: number | undefined;
  let completedReversed = false;
  jest.spyOn(transactions, 'where').mockImplementation(((index: string) => {
    const res = origWhere(index as never);
    if (index === '[status+completedAt]') {
      const origBetween = res.between.bind(res);
      res.between = ((...args: Parameters<typeof origBetween>) => {
        const col = origBetween(...args);
        const origReverse = col.reverse.bind(col);
        col.reverse = () => {
          completedReversed = true;
          return origReverse();
        };
        const origFilter = col.filter.bind(col);
        col.filter = (predicate: (value: ITransaction) => boolean) =>
          origFilter(value => {
            checkedIds.push(value.id);
            return predicate(value);
          });
        const origLimit = col.limit.bind(col);
        col.limit = (count: number) => {
          completedLimit = count;
          return origLimit(count);
        };
        return col;
      }) as typeof res.between;
    }
    return res;
  }) as typeof transactions.where);

  const { result } = renderHook(({ tx }) => useTransactionWait(tx, true), { initialProps: { tx: row() } });
  await waitFor(() => expect(result.current?.ahead?.id).toBe('newer-claim'));
  expect(completedReversed).toBe(true);
  expect(completedLimit).toBe(1);
  expect(checkedIds).toContain('newer-claim');
  expect(checkedIds).not.toContain('older-claim');
});

describe('elapsed-time reevaluation', () => {
  const realSetTimeout = globalThis.setTimeout;

  afterEach(() => {
    jest.useRealTimers();
  });

  // `fake-indexeddb` resolves IDB requests on real event-loop turns, so yield with a captured real timer.
  const waitForQuery = async (check: () => void) => {
    for (let i = 0; i < 40; i++) {
      try {
        check();
        return;
      } catch {
        await act(async () => {
          await new Promise<void>(resolve => realSetTimeout(resolve, 5));
        });
      }
    }
    check();
  };

  it('clears a settled blocker when the 30s and 120s windows expire without a database write', async () => {
    const baseMs = nowSec * 1000;
    const settledClaim = row({
      id: 'settled-claim',
      type: 'consume',
      status: ITransactionStatus.Completed,
      completedAt: nowSec,
      processingStartedAt: nowSec - 2
    });
    await transactions.bulkPut([settledClaim, row()]);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(baseMs);

    const { result, rerender } = renderHook(({ tx }) => useTransactionWait(tx, true), {
      initialProps: { tx: row() }
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20);
    });
    await waitForQuery(() => expect(result.current?.ahead?.id).toBe('settled-claim'));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(31_000);
    });
    expect(result.current).toBeUndefined();

    rerender({ tx: row({ guardianBusy: true, lastDeferral: 'guardian_backpressure' }) });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20);
    });
    await waitForQuery(() => expect(result.current?.ahead?.id).toBe('settled-claim'));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(90_000);
    });
    expect(result.current).toEqual({});
  });

  it('shows an earlier queued row once its cooldown ends without a database write', async () => {
    const baseMs = nowSec * 1000;
    const coolingEarlier = row({
      id: 'earlier-cooling',
      type: 'consume',
      initiatedAt: nowSec - 5,
      nextEligibleAt: nowSec + 10
    });
    await transactions.bulkPut([coolingEarlier, row()]);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(baseMs);

    const { result } = renderHook(({ tx }) => useTransactionWait(tx, true), {
      initialProps: { tx: row() }
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20);
    });
    expect(result.current).toBeUndefined();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    await waitForQuery(() => expect(result.current?.ahead?.id).toBe('earlier-cooling'));
  });

  it('re-arms the timer when a wake fires 1ms before the boundary', async () => {
    const baseMs = nowSec * 1000;
    const settledClaim = row({
      id: 'settled-early',
      type: 'consume',
      status: ITransactionStatus.Completed,
      completedAt: nowSec,
      processingStartedAt: nowSec - 2
    });
    await transactions.bulkPut([settledClaim, row()]);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(baseMs);

    const origSetTimeout = globalThis.setTimeout;
    let shiftedOnce = false;
    const timeoutSpy = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (!shiftedOnce && typeof ms === 'number' && ms >= 30_000) {
        shiftedOnce = true;
        return origSetTimeout(fn, ms - 1, ...args);
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof globalThis.setTimeout);

    const { result } = renderHook(({ tx }) => useTransactionWait(tx, true), {
      initialProps: { tx: row() }
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20);
    });
    await waitForQuery(() => expect(result.current?.ahead?.id).toBe('settled-early'));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_979);
    });
    expect(result.current?.ahead?.id).toBe('settled-early');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(result.current).toBeUndefined();
    timeoutSpy.mockRestore();
  });

  it('re-arms when a cooldown exceeds the 32-bit setTimeout cap', async () => {
    const baseMs = nowSec * 1000;
    const farCooldownSec = 2_200_000; // ~25.5 days (> 0x7fffffff ms)
    const farEarlier = row({
      id: 'far-earlier',
      type: 'consume',
      initiatedAt: nowSec - 5,
      nextEligibleAt: nowSec + farCooldownSec
    });
    await transactions.bulkPut([farEarlier, row()]);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(baseMs);

    const { result } = renderHook(({ tx }) => useTransactionWait(tx, true), {
      initialProps: { tx: row() }
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20);
    });
    expect(result.current).toBeUndefined();

    // First clamped wake fires after 0x7fffffff ms (~24.85 days) while still before farCooldownSec.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0x7fffffff);
    });
    expect(result.current).toBeUndefined();

    // Remaining delay fires cleanly and exposes the newly eligible row.
    const remainingMs = farCooldownSec * 1000 - (20 + 0x7fffffff);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(remainingMs);
    });
    await waitForQuery(() => expect(result.current?.ahead?.id).toBe('far-earlier'));
  });

  it('shows a running claim when a rate-limited row finishes its cooldown without a database write', async () => {
    const baseMs = nowSec * 1000;
    const rateLimited = row({
      lastDeferral: 'guardian_rate_limited',
      nextEligibleAt: nowSec + 10
    });
    await transactions.bulkPut([claim, rateLimited]);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(baseMs);

    const { result } = renderHook(({ tx }) => useTransactionWait(tx, true), {
      initialProps: { tx: rateLimited }
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20);
    });
    expect(result.current).toBeUndefined();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    await waitForQuery(() => expect(result.current?.ahead?.id).toBe('claim'));
  });
});
