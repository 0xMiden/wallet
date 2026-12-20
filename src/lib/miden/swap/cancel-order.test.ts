import { ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { cancelSwapOrder } from './cancel-order';

jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: jest.fn()
  }
}));

const NOW = 1_700_000_000;

type Row = Partial<ITransaction> & Record<string, unknown>;

/** The row the lookup returns, and the row the modify callback is handed. */
let storedRow: Row | undefined;
const modify = jest.fn();

const swapRow = (overrides: Row = {}): Row => ({
  id: 'tx-1',
  type: 'swap',
  status: ITransactionStatus.Completed,
  extraInputs: { orderId: 42n, requestedFaucetId: 'req', requestedAmount: 1000n, expiresAt: NOW + 120 },
  ...overrides
});

beforeEach(() => {
  jest.clearAllMocks();
  storedRow = swapRow();
  // One `where({ id })` chain serving both the read and the write, as Dexie does.
  jest.mocked(Repo.transactions.where).mockReturnValue({
    first: async () => storedRow,
    modify: (recipe: (row: Row) => unknown) => {
      modify(recipe);
      return Promise.resolve(storedRow === undefined ? 0 : 1);
    }
  } as unknown as ReturnType<typeof Repo.transactions.where>);
});

/** Runs whatever recipe the last `modify` was given against a row. */
const applyModify = (row: Row): unknown => {
  const recipe = modify.mock.calls.at(-1)?.[0] as (r: Row) => unknown;
  return recipe(row);
};

describe('cancelSwapOrder', () => {
  it('brings a live order’s expiry forward to now and stamps the expiry intent with it', async () => {
    // There is no protocol cancel to call: the expiry is the wallet's own
    // bookkeeping, and moving it is what makes the next settlement tick reclaim
    // the tip through the path every order already takes when it times out. The
    // intent stamp is what the list and the receipt read as Returning funds.
    await cancelSwapOrder('tx-1', NOW);

    const row = swapRow();
    expect(applyModify(row)).toBeUndefined();
    expect(row.extraInputs).toEqual({
      orderId: 42n,
      requestedFaucetId: 'req',
      requestedAmount: 1000n,
      expiresAt: NOW,
      expiryTriggeredAt: NOW
    });
  });

  it('gives an order that never carried an expiry the one that ends its wait', async () => {
    // Nothing deems such a row expired, so without this write it waits forever.
    storedRow = swapRow({ extraInputs: { orderId: 42n } });
    await cancelSwapOrder('tx-1', NOW);

    const row = swapRow({ extraInputs: { orderId: 42n } });
    applyModify(row);
    expect(row.extraInputs).toEqual({ orderId: 42n, expiresAt: NOW, expiryTriggeredAt: NOW });
  });

  it('leaves an order whose expiry has already lapsed exactly as it found it', async () => {
    // A tick has already stamped `expiryTriggeredAt` and queued the consume;
    // rewriting the expiry there changes nothing on chain.
    await cancelSwapOrder('tx-1', NOW);

    const row = swapRow({ extraInputs: { orderId: 42n, expiresAt: NOW - 5, expiryTriggeredAt: NOW - 5 } });
    // `false` so Dexie skips the put rather than re-writing the unchanged clone.
    expect(applyModify(row)).toBe(false);
    expect(row.extraInputs).toEqual({ orderId: 42n, expiresAt: NOW - 5, expiryTriggeredAt: NOW - 5 });
  });

  it('refuses a row that is not a swap', async () => {
    storedRow = swapRow({ type: 'send' });
    await expect(cancelSwapOrder('tx-1', NOW)).rejects.toThrow('is not a swap');
    expect(modify).not.toHaveBeenCalled();
  });

  it('refuses a row restored from a backup, which settlement never looks at', async () => {
    // `localSwapOrders` excludes imported rows outright, so no tick would ever
    // act on the stamp - the write would be a button that could not work.
    storedRow = swapRow({ restoredFromBackup: true });
    await expect(cancelSwapOrder('tx-1', NOW)).rejects.toThrow('restored from a backup');
    expect(modify).not.toHaveBeenCalled();
  });

  it('refuses a swap whose place-order transaction has not completed', async () => {
    storedRow = swapRow({ status: ITransactionStatus.Queued, extraInputs: { requestedFaucetId: 'req' } });
    await expect(cancelSwapOrder('tx-1', NOW)).rejects.toThrow('no open order');
    expect(modify).not.toHaveBeenCalled();
  });

  it('cancels an order with Auto accept off as any other (#2635)', async () => {
    const extraInputs = { orderId: 42n, autoConsume: false, expiresAt: NOW + 120 };
    storedRow = swapRow({ extraInputs });
    await cancelSwapOrder('tx-1', NOW);

    const row = swapRow({ extraInputs });
    applyModify(row);
    expect(row.extraInputs).toEqual({ orderId: 42n, autoConsume: false, expiresAt: NOW, expiryTriggeredAt: NOW });
  });

  it('refuses a transaction that is not there', async () => {
    storedRow = undefined;
    await expect(cancelSwapOrder('tx-1', NOW)).rejects.toThrow('is not a swap');
    expect(modify).not.toHaveBeenCalled();
  });
});

describe('cancelSwapOrder on a Guardian-recovered order', () => {
  // Recovery records Auto accept off and no expiry; settlement returns such an order once its Cancel is stamped, from
  // the order note the node holds (#1487).
  const recoveredExtra = { orderId: '42', requestedFaucetId: 'req', requestedAmount: 1000n, autoConsume: false };
  const recoveredRow = (extra: Record<string, unknown> = {}, overrides: Row = {}): Row =>
    swapRow({
      restoredFromBackup: true,
      recovered: true,
      amount: 70n,
      outputNoteIds: ['order-note'],
      recovery: {
        version: 5,
        network: 'testnet',
        operators: [],
        nonce: 2,
        inputNotes: [],
        outputNotes: [
          {
            id: 'order-note',
            assets: [],
            visibility: 'public',
            swap: { orderId: '42', requestedAsset: { faucetId: 'req', amount: '1000' } }
          }
        ],
        completeness: 'decoded',
        reclaimed: false
      },
      extraInputs: { ...recoveredExtra, ...extra },
      ...overrides
    });

  it('stamps an open recovered order exactly as it stamps a live one', async () => {
    storedRow = recoveredRow();
    await cancelSwapOrder('tx-1', NOW);

    const row = recoveredRow();
    expect(applyModify(row)).toBeUndefined();
    expect(row.extraInputs).toEqual({ ...recoveredExtra, expiresAt: NOW, expiryTriggeredAt: NOW });
  });

  it.each([
    ['whose order note it cannot name', recoveredRow({}, { outputNoteIds: [] })],
    ['whose lineage closed it settled', recoveredRow({ settledAt: NOW - 10, lineageClosedAt: NOW - 10 })],
    ['whose order note the node showed spent', recoveredRow({ orderNoteSpentAt: NOW - 10 })]
  ])('refuses a recovered order %s', async (_label, row) => {
    storedRow = row;
    await expect(cancelSwapOrder('tx-1', NOW)).rejects.toThrow('restored from a backup');
    expect(modify).not.toHaveBeenCalled();
  });
});
