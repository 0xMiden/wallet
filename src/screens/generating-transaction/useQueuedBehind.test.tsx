import React from 'react';

import { act, render, waitFor } from '@testing-library/react';

import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { classifyQueuedBehind, type QueuedBehindReason, useQueuedBehind } from './useQueuedBehind';

const makeTx = (overrides: Partial<ITransaction> = {}): ITransaction =>
  ({
    id: 'tx-send',
    type: 'send',
    accountId: 'acc-1',
    status: ITransactionStatus.Queued,
    initiatedAt: 200,
    displayIcon: 'SEND',
    ...overrides
  }) as ITransaction;

describe('classifyQueuedBehind', () => {
  it('returns undefined when row is missing or not Queued', () => {
    const claim = makeTx({ id: 'claim-1', type: 'consume', status: ITransactionStatus.GeneratingTransaction });
    expect(classifyQueuedBehind(undefined, [claim])).toBeUndefined();
    expect(classifyQueuedBehind(makeTx({ status: ITransactionStatus.GeneratingTransaction }), [claim])).toBeUndefined();
    expect(classifyQueuedBehind(makeTx({ status: ITransactionStatus.Completed }), [claim])).toBeUndefined();
  });

  it('returns "claim" when an incoming consume on the same account is GeneratingTransaction', () => {
    const row = makeTx({ id: 'send-1', initiatedAt: 200 });
    const claim = makeTx({
      id: 'claim-1',
      type: 'consume',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    expect(classifyQueuedBehind(row, [row, claim])).toBe('claim');
  });

  it('returns "claim" when an earlier Queued consume is ahead on the same account', () => {
    const row = makeTx({ id: 'send-1', initiatedAt: 200 });
    const earlierClaim = makeTx({
      id: 'claim-1',
      type: 'consume',
      status: ITransactionStatus.Queued,
      initiatedAt: 150
    });
    expect(classifyQueuedBehind(row, [row, earlierClaim])).toBe('claim');
  });

  it('returns "transaction" when an earlier non-consume transaction is ahead on the same account', () => {
    const row = makeTx({ id: 'send-2', initiatedAt: 200 });
    const priorSend = makeTx({
      id: 'send-1',
      type: 'send',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    expect(classifyQueuedBehind(row, [row, priorSend])).toBe('transaction');
  });

  it('prioritises a currently-running GeneratingTransaction over an earlier Queued row', () => {
    const row = makeTx({ id: 'send-2', initiatedAt: 300 });
    const runningClaim = makeTx({
      id: 'claim-1',
      type: 'consume',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 250
    });
    const earlierSend = makeTx({
      id: 'send-1',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: 100
    });
    expect(classifyQueuedBehind(row, [row, earlierSend, runningClaim])).toBe('claim');
  });

  it('ignores rows on other accounts, later queued rows, and restored/recovered history', () => {
    const row = makeTx({ id: 'send-1', accountId: 'acc-1', initiatedAt: 200 });
    const otherAccountClaim = makeTx({
      id: 'claim-other',
      accountId: 'acc-2',
      type: 'consume',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 50
    });
    const laterClaim = makeTx({
      id: 'claim-later',
      accountId: 'acc-1',
      type: 'consume',
      status: ITransactionStatus.Queued,
      initiatedAt: 300
    });
    const backupClaim = makeTx({
      id: 'claim-backup',
      accountId: 'acc-1',
      type: 'consume',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 50,
      restoredFromBackup: true
    });
    const recoveredClaim = makeTx({
      id: 'claim-recovered',
      accountId: 'acc-1',
      type: 'consume',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 50,
      recovered: true
    });
    expect(
      classifyQueuedBehind(row, [row, otherAccountClaim, laterClaim, backupClaim, recoveredClaim])
    ).toBeUndefined();
  });

  it('matches composite guardian account ids with their canonical bech32 counterpart', () => {
    const row = makeTx({ id: 'send-1', accountId: 'mtst1qp000000000000000000000000000000_0', initiatedAt: 200 });
    const claim = makeTx({
      id: 'claim-1',
      accountId: 'mtst1qp000000000000000000000000000000',
      type: 'consume',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    expect(classifyQueuedBehind(row, [row, claim])).toBe('claim');
  });
});

describe('useQueuedBehind', () => {
  const Harness: React.FC<{ row: ITransaction | undefined; enabled: boolean }> = ({ row, enabled }) => {
    const reason: QueuedBehindReason | undefined = useQueuedBehind(row, enabled);
    return <div data-testid="reason">{reason ?? 'none'}</div>;
  };

  afterEach(async () => {
    jest.restoreAllMocks();
    await Repo.transactions.clear();
  });

  it('does not query Repo.transactions when disabled or when row is not Queued', async () => {
    const whereSpy = jest.spyOn(Repo.transactions, 'where');
    const queuedRow = makeTx({ id: 'send-1', status: ITransactionStatus.Queued });
    const runningRow = makeTx({ id: 'send-2', status: ITransactionStatus.GeneratingTransaction });

    const view = render(<Harness row={queuedRow} enabled={false} />);
    expect(view.getByTestId('reason').textContent).toBe('none');
    view.rerender(<Harness row={runningRow} enabled={true} />);
    expect(view.getByTestId('reason').textContent).toBe('none');
    expect(whereSpy).not.toHaveBeenCalled();
  });

  it('detects an in-flight incoming claim and clears when the claim completes', async () => {
    const claim = makeTx({
      id: 'claim-live',
      accountId: 'acc-live',
      type: 'consume',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const send = makeTx({
      id: 'send-live',
      accountId: 'acc-live',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: 200
    });
    await Repo.transactions.bulkPut([claim, send]);

    const view = render(<Harness row={send} enabled={true} />);
    await waitFor(() => expect(view.getByTestId('reason').textContent).toBe('claim'));

    await act(async () => {
      await Repo.transactions.put({ ...claim, status: ITransactionStatus.Completed });
    });
    await waitFor(() => expect(view.getByTestId('reason').textContent).toBe('none'));
  });
});
