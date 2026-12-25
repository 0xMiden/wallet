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
