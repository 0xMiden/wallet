import {
  __resetRecoveredPaybacksForTests,
  maySearch,
  nextRecoveredPaybacks,
  RECOVERED_PAYBACK_BACKOFF_BASE_MS,
  RECOVERED_PAYBACK_BACKOFF_MAX_MS,
  RECOVERED_PAYBACK_MAX_ATTEMPTS,
  RECOVERED_PAYBACK_ORDERS_PER_PASS,
  RECOVERED_PAYBACK_PASS_INTERVAL_MS,
  recoverablePrivateOrderOf,
  recoverPrivateSwapPaybacks
} from './recovered-private-paybacks';
import { midenClientProxy } from '../back/miden-client-proxy';
import { type ISwapRecoveredPaybacks, type ITransaction, ITransactionStatus } from '../db/types';
import { __resetSyncFuseStateForTests } from '../front/sync-fuse';
import { readPrivateOrderPaybacks, type RebuiltPrivatePayback } from '../sdk/pswap-order-note';

jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: { importNoteBytes: jest.fn() }
}));

jest.mock('../sdk/miden-client', () => ({
  withWasmClientLock: <T>(fn: (hold: object) => Promise<T>) => fn({}),
  assertWasmHoldCurrent: () => undefined
}));

jest.mock('../sdk/pswap-order-note', () => ({ readPrivateOrderPaybacks: jest.fn() }));

// The rows the pass reads, and a record of what each pass wrote, keyed by row id.
let rows: ITransaction[] = [];
const written = new Map<string, ISwapRecoveredPaybacks | undefined>();

jest.mock('lib/miden/db/index-query', () => ({
  statusTypeIndexSpecs: () => [],
  readTransactionIndexChunks: async (_table: object, _specs: object, matches: (tx: ITransaction) => boolean) =>
    rows.filter(matches)
}));

jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: ({ id }: { id: string }) => ({
      modify: async (fn: (tx: ITransaction) => unknown) => {
        const tx = rows.find(row => row.id === id);
        if (!tx) return;
        fn(tx);
        written.set(id, tx.extraInputs?.recoveredPaybacks);
      }
    })
  }
}));

const ACCOUNT = 'mtst1account';
const importNoteBytes = jest.mocked(midenClientProxy.importNoteBytes);
const readPaybacks = jest.mocked(readPrivateOrderPaybacks);

function swapRow(
  id: string,
  overrides: Omit<Partial<ITransaction>, 'displayIcon'> = {},
  state?: ISwapRecoveredPaybacks
): ITransaction {
  return {
    id,
    type: 'swap',
    displayIcon: 'SWAP',
    accountId: ACCOUNT,
    status: ITransactionStatus.Completed,
    initiatedAt: 1,
    restoredFromBackup: true,
    extraInputs: {
      orderId: 7n,
      requestedAmount: 500n,
      requestedFaucetId: 'faucet',
      orderNoteBytes: new Uint8Array([1, 2, 3]),
      ...(state ? { recoveredPaybacks: state } : {})
    },
    ...overrides
  };
}

const payback = (noteId: string, fill: bigint, depth: number): RebuiltPrivatePayback => ({
  noteId,
  fill,
  depth,
  noteFileBytes: new Uint8Array([depth])
});

beforeEach(() => {
  rows = [];
  written.clear();
  importNoteBytes.mockReset();
  importNoteBytes.mockImplementation(async () => 'imported');
  readPaybacks.mockReset();
  __resetRecoveredPaybacksForTests();
  __resetSyncFuseStateForTests();
});

describe('recoverablePrivateOrderOf', () => {
  it('accepts a completed swap row from the backup that keeps its order note bytes', () => {
    expect(recoverablePrivateOrderOf(swapRow('a'), ACCOUNT)).toEqual({
      id: 'a',
      orderNoteBytes: new Uint8Array([1, 2, 3]),
      state: undefined
    });
  });

  it.each<[string, Partial<ITransaction>]>([
    ['a row this install made', { restoredFromBackup: false }],
    ['a Guardian-recovered row, which is in localSwapOrders', { restoredFromBackup: false, recovered: true }],
    ['a row that is not completed', { status: ITransactionStatus.Failed }],
    ['a row of another account', { accountId: 'mtst1other' }],
    ['a row that is not a swap', { type: 'send' }],
    ['a public order, which keeps no order note bytes', { extraInputs: { orderId: 7n } }]
  ])('refuses %s', (_name, overrides) => {
    expect(recoverablePrivateOrderOf(swapRow('a', overrides), ACCOUNT)).toBeUndefined();
  });
});

describe('nextRecoveredPaybacks', () => {
  it('finishes when the paybacks pay the requested amount and the listing is complete', () => {
    expect(
      nextRecoveredPaybacks(
        undefined,
        { kind: 'paybacks', importedNoteIds: ['0xa'], paid: 500n, requestedAmount: 500n, listingComplete: true },
        1_000
      )
    ).toEqual({ importedNoteIds: ['0xa'], attempts: 0, nextAttemptAtMs: 1_000, finishedAtMs: 1_000 });
  });

  it('finishes when the bytes are not a private order note on the node', () => {
    expect(nextRecoveredPaybacks(undefined, { kind: 'absent' }, 1_000).finishedAtMs).toBe(1_000);
  });

  it('keeps searching an order that is only partly paid, and keeps the imported ids', () => {
    expect(
      nextRecoveredPaybacks(
        { importedNoteIds: ['0xa'], attempts: 1, nextAttemptAtMs: 0 },
        { kind: 'paybacks', importedNoteIds: ['0xb'], paid: 200n, requestedAmount: 500n, listingComplete: true },
        1_000
      )
    ).toEqual({
      importedNoteIds: ['0xa', '0xb'],
      attempts: 2,
      nextAttemptAtMs: 1_000 + 2 * RECOVERED_PAYBACK_BACKOFF_BASE_MS
    });
  });

  it('keeps searching when the listing was cut, even when the amount is paid', () => {
    const next = nextRecoveredPaybacks(
      undefined,
      { kind: 'paybacks', importedNoteIds: [], paid: 500n, requestedAmount: 500n, listingComplete: false },
      0
    );
    expect(next.finishedAtMs).toBeUndefined();
    expect(next.attempts).toBe(1);
  });

  it('records the error of a failed search and caps the backoff', () => {
    const next = nextRecoveredPaybacks(
      { importedNoteIds: [], attempts: 15, nextAttemptAtMs: 0 },
      { kind: 'failed', error: 'node down' },
      0
    );
    expect(next).toMatchObject({
      attempts: 16,
      nextAttemptAtMs: RECOVERED_PAYBACK_BACKOFF_MAX_MS,
      lastError: 'node down'
    });
  });

  it('stops the automatic search at the limit', () => {
    const next = nextRecoveredPaybacks(
      { importedNoteIds: [], attempts: RECOVERED_PAYBACK_MAX_ATTEMPTS - 1, nextAttemptAtMs: 0 },
      { kind: 'open' },
      5
    );
    expect(next.exhaustedAtMs).toBe(5);
    expect(maySearch(next, Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});

describe('recoverPrivateSwapPaybacks', () => {
  it('imports the rebuilt paybacks and finishes an order they pay in full', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 200n, 1), payback('0x2', 300n, 2)],
      requestedAmount: 500n,
      listingComplete: true
    });

    await recoverPrivateSwapPaybacks(ACCOUNT, 10_000);

    expect(readPaybacks).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), ACCOUNT);
    expect(importNoteBytes.mock.calls.map(([bytes]) => bytes)).toEqual([new Uint8Array([1]), new Uint8Array([2])]);
    expect(written.get('a')).toEqual({
      importedNoteIds: ['0x1', '0x2'],
      attempts: 0,
      nextAttemptAtMs: 10_000,
      finishedAtMs: 10_000
    });
  });

  it('does not import a payback it imported before', async () => {
    rows = [swapRow('a', {}, { importedNoteIds: ['0x1'], attempts: 1, nextAttemptAtMs: 0 })];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 200n, 1), payback('0x2', 100n, 2)],
      requestedAmount: 500n,
      listingComplete: true
    });

    await recoverPrivateSwapPaybacks(ACCOUNT, 10_000);

    expect(importNoteBytes).toHaveBeenCalledTimes(1);
    expect(written.get('a')).toMatchObject({ importedNoteIds: ['0x1', '0x2'], attempts: 2 });
  });

  it('records a failed import on the row and does not reject', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 500n, 1)],
      requestedAmount: 500n,
      listingComplete: true
    });
    importNoteBytes.mockRejectedValue(new Error('header unavailable'));

    await expect(recoverPrivateSwapPaybacks(ACCOUNT, 0)).resolves.toBeUndefined();

    expect(written.get('a')).toMatchObject({ importedNoteIds: [], attempts: 1, lastError: 'header unavailable' });
  });

  it('waits for an open order', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockResolvedValue({ kind: 'open' });

    await recoverPrivateSwapPaybacks(ACCOUNT, 0);

    expect(importNoteBytes).not.toHaveBeenCalled();
    expect(written.get('a')).toMatchObject({ attempts: 1, nextAttemptAtMs: RECOVERED_PAYBACK_BACKOFF_BASE_MS });
  });

  it('skips orders that wait for their backoff, finished and stopped orders, and caps the orders per pass', async () => {
    rows = [
      swapRow('waiting', {}, { importedNoteIds: [], attempts: 1, nextAttemptAtMs: 50_000 }),
      swapRow('finished', {}, { importedNoteIds: [], attempts: 0, nextAttemptAtMs: 0, finishedAtMs: 1 }),
      swapRow('stopped', {}, { importedNoteIds: [], attempts: 20, nextAttemptAtMs: 0, exhaustedAtMs: 1 }),
      ...Array.from({ length: RECOVERED_PAYBACK_ORDERS_PER_PASS + 1 }, (_, index) => swapRow(`due-${index}`))
    ];
    readPaybacks.mockResolvedValue({ kind: 'open' });

    await recoverPrivateSwapPaybacks(ACCOUNT, 10_000);

    expect(readPaybacks).toHaveBeenCalledTimes(RECOVERED_PAYBACK_ORDERS_PER_PASS);
    expect([...written.keys()]).toEqual(['due-0', 'due-1']);
  });

  it('runs at most one pass per interval', async () => {
    rows = [swapRow('a'), swapRow('b'), swapRow('c')];
    readPaybacks.mockResolvedValue({ kind: 'open' });

    await recoverPrivateSwapPaybacks(ACCOUNT, 0);
    await recoverPrivateSwapPaybacks(ACCOUNT, RECOVERED_PAYBACK_PASS_INTERVAL_MS - 1);
    expect(readPaybacks).toHaveBeenCalledTimes(RECOVERED_PAYBACK_ORDERS_PER_PASS);

    await recoverPrivateSwapPaybacks(ACCOUNT, RECOVERED_PAYBACK_PASS_INTERVAL_MS);
    expect(readPaybacks).toHaveBeenCalledTimes(RECOVERED_PAYBACK_ORDERS_PER_PASS + 1);
  });
});
