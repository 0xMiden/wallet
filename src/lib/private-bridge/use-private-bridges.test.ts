import { act, renderHook, waitFor } from '@testing-library/react';

import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { type PrivateBridgeStatus, serializePrivateBridgeRecord } from './record';
import { writePrivateBridgeChange } from './row';
import { RECORD } from './testing/fixtures';
import { useOpenPrivateBridges, usePrivateBridge } from './use-private-bridges';

const row = (id: string, status: PrivateBridgeStatus, over: Partial<ITransaction> = {}): ITransaction => ({
  id,
  type: 'bridged-send',
  accountId: 'acc',
  status: ITransactionStatus.Completed,
  initiatedAt: 1,
  displayIcon: 'SEND',
  extraInputs: {
    provider: 'private-usdcx',
    privateBridge: serializePrivateBridgeRecord({
      ...RECORD,
      status,
      body: { ...RECORD.body, releaseAt: Date.now() + 3_600_000 }
    })
  },
  ...over
});

beforeEach(() => Repo.transactions.clear());

it('gives the live state of one row, with no secret of the record', async () => {
  await Repo.transactions.put(row('one', 'scheduled'));
  const { result } = renderHook(() => usePrivateBridge('one'));
  await waitFor(() => expect(result.current?.state.kind).toBe('waiting'));
  expect(result.current).toMatchObject({ amount: 5_000_000n, total: 5_011_000n, canTakeBack: true });
  const shown = JSON.stringify(result.current, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
  expect(shown).not.toContain(RECORD.releaseId);
  await act(async () => {
    await writePrivateBridgeChange('one', { status: 'cancelled' });
  });
  await waitFor(() => expect(result.current?.state.kind).toBe('needs_take_back'));
});

it('lists the open bridges of one account, the newest first', async () => {
  await Repo.transactions.bulkPut([
    row('old', 'scheduled'),
    row('new', 'cancelled', { initiatedAt: 2 }),
    row('done', 'taken_back'),
    row('other', 'scheduled', { accountId: 'other' }),
    row('burn', 'scheduled', { extraInputs: { provider: 'usdcx' } })
  ]);
  const { result } = renderHook(() => useOpenPrivateBridges('acc'));
  await waitFor(() => expect(result.current?.map(({ txId }) => txId)).toEqual(['new', 'old']));
});
