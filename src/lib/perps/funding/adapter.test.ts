import type { IPerpsTransfer } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { buildDexiePerpsTransferStore } from './adapter';

jest.mock('lib/miden/repo', () => {
  const rows: IPerpsTransfer[] = [];
  return {
    __rows: rows,
    perpsTransfers: {
      put: jest.fn(async (row: IPerpsTransfer) => {
        rows.push(row);
      }),
      update: jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
        const idx = rows.findIndex(r => r.id === id);
        if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
      }),
      filter: (fn: (row: IPerpsTransfer) => boolean) => ({
        toArray: async () => rows.filter(fn)
      })
    }
  };
});

describe('buildDexiePerpsTransferStore', () => {
  const mockRows = (Repo as unknown as { __rows: IPerpsTransfer[] }).__rows;

  beforeEach(() => {
    mockRows.length = 0;
    jest.clearAllMocks();
  });

  const makeRow = (id: string, overrides: Partial<IPerpsTransfer> = {}): IPerpsTransfer => ({
    id,
    accountId: 'acc-1',
    burnerIndex: 0,
    burnerAddress: '0xAaBbCcDdEeFf0011223344556677889900112233',
    direction: 'deposit',
    rail: 'usdcx-cctp',
    status: 'submitted',
    amountUsd: '10',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  });

  it('filters listNonTerminalByBurner to active non-restored usdcx-cctp rows on the matching account and burner', async () => {
    const store = buildDexiePerpsTransferStore();
    await store.add(makeRow('active-exact'));
    await store.add(makeRow('active-lower', { burnerAddress: '0xaabbccddeeff0011223344556677889900112233' }));
    await store.add(makeRow('other-acc', { accountId: 'acc-2' }));
    await store.add(makeRow('other-burner', { burnerAddress: '0x9999999999999999999999999999999999999999' }));
    await store.add(makeRow('near-rail', { rail: 'near-intents' }));
    await store.add(makeRow('done', { status: 'completed' }));
    await store.add(makeRow('failed', { status: 'failed' }));
    await store.add(makeRow('refunded', { status: 'refunded' }));
    await store.add(makeRow('restored-status', { status: 'restored' }));
    await store.add(makeRow('restored-flag', { restoredFromBackup: true }));

    const listed = await store.listNonTerminalByBurner!('acc-1', '0xAABBCCDDEEFF0011223344556677889900112233');
    expect(listed.map(r => r.id)).toEqual(['active-exact', 'active-lower']);

    await store.update('active-lower', { status: 'completed' });
    const afterUpdate = await store.listNonTerminalByBurner!('acc-1', '0xaabbccddeeff0011223344556677889900112233');
    expect(afterUpdate.map(r => r.id)).toEqual(['active-exact']);
  });
});
