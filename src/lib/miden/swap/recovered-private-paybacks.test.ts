import {
  __resetRecoveredPaybacksForTests,
  allowImmediateRecoveredPaybackPass,
  clearRecoveredPaybackPriorityQueue,
  maySearch,
  nextRecoveredPaybacks,
  RECOVERED_PAYBACK_BACKOFF_BASE_MS,
  RECOVERED_PAYBACK_BACKOFF_MAX_MS,
  RECOVERED_PAYBACK_MAX_ATTEMPTS,
  RECOVERED_PAYBACK_ORDERS_PER_PASS,
  RECOVERED_PAYBACK_PASS_INTERVAL_MS,
  recoverablePrivateOrderOf,
  recoverPrivateSwapPaybacks,
  UNTRACKED_ORDER_GRACE_MS
} from './recovered-private-paybacks';
import { midenClientProxy } from '../back/miden-client-proxy';
import { OperationAbortedError } from '../back/offscreen-codec';
import { type ISwapRecoveredPaybacks, type ITransaction, ITransactionStatus } from '../db/types';
import {
  __resetSyncFuseStateForTests,
  grantManualSyncProbe,
  isSyncFused,
  noteProbeFailure,
  syncFuseUntilMs
} from '../front/sync-fuse';
import { readPrivateOrderPaybacks, type RebuiltPrivatePayback } from '../sdk/pswap-order-note';
import { WasmClientPoisonedError } from '../sdk/wasm-client-poison';
import { WalletStorageUnavailableError } from '../storage-health';
import { MAX_CONSECUTIVE_WATCHDOG_EVICTIONS } from '../sync-backoff';

let mockRpcUrl = 'https://rpc-a.example';
let mockCacheScope = 'scope-a';
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveRpcUrl: () => mockRpcUrl
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  cacheScope: () => mockCacheScope
}));

let mockFused = false;
jest.mock('../front/sync-fuse', () => {
  const actual = jest.requireActual('../front/sync-fuse');
  return {
    ...actual,
    isSyncFused: (key: string) => mockFused || actual.isSyncFused(key)
  };
});

jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: { importNoteBytes: jest.fn() }
}));

let beforeLockRun: (() => void) | undefined;
jest.mock('../sdk/miden-client', () => ({
  withWasmClientLock: <T>(fn: (hold: object) => Promise<T>) => {
    beforeLockRun?.();
    return fn({});
  },
  assertWasmHoldCurrent: () => undefined
}));

jest.mock('../sdk/pswap-order-note', () => ({ readPrivateOrderPaybacks: jest.fn() }));

// The rows the pass reads, and a record of what each pass wrote, keyed by row id.
let rows: ITransaction[] = [];
const written = new Map<string, ISwapRecoveredPaybacks | undefined>();
let lastIndexLimit: number | undefined = -1;
let indexError: Error | null = null;

jest.mock('lib/miden/db/index-query', () => ({
  statusTypeIndexSpecs: () => [],
  readTransactionIndexChunks: async (
    _table: object,
    _specs: object,
    matches: (tx: ITransaction) => boolean,
    options?: { limit?: number }
  ) => {
    if (indexError) throw indexError;
    lastIndexLimit = options?.limit;
    const out: ITransaction[] = [];
    for (const tx of rows) {
      if (matches(tx)) {
        out.push(tx);
        if (options?.limit !== undefined && out.length >= options.limit) break;
      }
    }
    return out;
  }
}));

jest.mock('lib/miden/repo', () => ({
  transactions: {
    where: ({ id }: { id: string }) => ({
      modify: async (fn: (tx: ITransaction) => unknown) => {
        const tx = rows.find(row => row.id === id);
        if (!tx) return 0;
        const result = fn(tx);
        if (result === false) return 0;
        written.set(id, tx.extraInputs?.recoveredPaybacks);
        return 1;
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
      ...(state ? { recoveredPaybacks: JSON.parse(JSON.stringify(state)) as ISwapRecoveredPaybacks } : {})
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
  indexError = null;
  importNoteBytes.mockReset();
  importNoteBytes.mockImplementation(async () => 'imported');
  readPaybacks.mockReset();
  mockRpcUrl = 'https://rpc-a.example';
  mockCacheScope = 'scope-a';
  mockFused = false;
  beforeLockRun = undefined;
  __resetRecoveredPaybacksForTests();
  __resetSyncFuseStateForTests();
});

// The expiry of the rows below, in seconds, and the first time an own row with it counts as untracked.
const EXPIRES_AT = 1_000;
const UNTRACKED_AT_MS = EXPIRES_AT * 1000 + UNTRACKED_ORDER_GRACE_MS;

/** A row this install made, with its order note bytes and expiry, and the stamps in `extra`. */
const ownRow = (id: string, extra: Record<string, unknown> = {}): ITransaction =>
  swapRow(id, {
    restoredFromBackup: false,
    extraInputs: {
      orderId: 7n,
      requestedAmount: 500n,
      requestedFaucetId: 'faucet',
      orderNoteBytes: new Uint8Array([1, 2, 3]),
      expiresAt: EXPIRES_AT,
      ...extra
    }
  });

describe('recoverablePrivateOrderOf', () => {
  it('accepts a completed swap row from the backup that keeps its order note bytes, at any time', () => {
    expect(recoverablePrivateOrderOf(swapRow('a'), ACCOUNT, 0)).toEqual({
      id: 'a',
      source: 'restored',
      orderNoteBytes: new Uint8Array([1, 2, 3]),
      state: undefined
    });
  });

  it('accepts an own order that settlement never stamped, once its expiry and the grace passed', () => {
    expect(recoverablePrivateOrderOf(ownRow('a'), ACCOUNT, UNTRACKED_AT_MS)).toMatchObject({
      id: 'a',
      source: 'untracked'
    });
    expect(recoverablePrivateOrderOf(ownRow('a'), ACCOUNT, UNTRACKED_AT_MS - 1)).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ['settled', { settledAt: 900 }],
    ['reclaimed', { reclaimedAt: 900 }],
    ['expired by settlement', { expiryTriggeredAt: 900 }],
    ['without an expiry', { expiresAt: undefined }]
  ])('refuses an own order that is %s', (_name, extra) => {
    expect(recoverablePrivateOrderOf(ownRow('a', extra), ACCOUNT, UNTRACKED_AT_MS)).toBeUndefined();
  });

  it.each<[string, Omit<Partial<ITransaction>, 'displayIcon'>]>([
    ['a Guardian-recovered row, which is in localSwapOrders', { restoredFromBackup: true, recovered: true }],
    ['a row that is not completed', { status: ITransactionStatus.Failed }],
    ['a row of another account', { accountId: 'mtst1other' }],
    ['a row that is not a swap', { type: 'send' }],
    ['a public order, which keeps no order note bytes', { extraInputs: { orderId: 7n } }]
  ])('refuses %s', (_name, overrides) => {
    expect(recoverablePrivateOrderOf(swapRow('a', overrides), ACCOUNT, UNTRACKED_AT_MS)).toBeUndefined();
  });
});

describe('nextRecoveredPaybacks', () => {
  it('finishes when the paybacks pay the requested amount and the listing is complete', () => {
    expect(
      nextRecoveredPaybacks(
        undefined,
        {
          kind: 'paybacks',
          importedAmounts: { '0xa': '500' },
          paid: 500n,
          requestedAmount: 500n,
          listingComplete: true
        },
        1_000
      )
    ).toEqual({
      importedAmounts: { '0xa': '500' },
      filled: true,
      attempts: 0,
      nextAttemptAtMs: 1_000,
      finishedAtMs: 1_000
    });
  });

  it('records that the order is filled once a search saw the order note spent, and keeps it', () => {
    const open = nextRecoveredPaybacks(undefined, { kind: 'open' }, 0);
    expect(open.filled).toBeUndefined();
    const spent = nextRecoveredPaybacks(
      open,
      { kind: 'paybacks', importedAmounts: {}, paid: 0n, requestedAmount: 500n, listingComplete: true },
      0
    );
    expect(spent.filled).toBe(true);
    expect(nextRecoveredPaybacks(spent, { kind: 'failed', error: 'node down' }, 0).filled).toBe(true);
  });

  it('finishes when the bytes are not a private order note on the node', () => {
    expect(nextRecoveredPaybacks(undefined, { kind: 'absent' }, 1_000).finishedAtMs).toBe(1_000);
  });

  it('counts clearing a resumed intra-block cursor as progress and never rewinds a completed block cursor', () => {
    const finishedSlice = nextRecoveredPaybacks(
      {
        importedAmounts: {},
        scannedThroughBlock: 130,
        scannedCursorNoteId: 'n199',
        lastOutcome: 'partial',
        attempts: RECOVERED_PAYBACK_MAX_ATTEMPTS - 1,
        nextAttemptAtMs: 0
      },
      {
        kind: 'paybacks',
        importedAmounts: {},
        paid: 0n,
        requestedAmount: 500n,
        listingComplete: false,
        truncated: true,
        scannedThroughBlock: 130
      },
      5_000
    );
    expect(finishedSlice.scannedThroughBlock).toBe(130);
    expect(finishedSlice.scannedCursorNoteId).toBeUndefined();
    expect(finishedSlice.attempts).toBe(RECOVERED_PAYBACK_MAX_ATTEMPTS - 1);
    expect(finishedSlice.exhaustedAtMs).toBeUndefined();
    expect(finishedSlice.nextAttemptAtMs).toBe(5_000 + RECOVERED_PAYBACK_PASS_INTERVAL_MS);

    const outOfOrder = nextRecoveredPaybacks(
      {
        importedAmounts: {},
        scannedThroughBlock: 130,
        lastOutcome: 'no-paybacks',
        attempts: 1,
        nextAttemptAtMs: 0
      },
      {
        kind: 'paybacks',
        importedAmounts: {},
        paid: 0n,
        requestedAmount: 500n,
        listingComplete: false,
        truncated: true,
        scannedThroughBlock: 130,
        scannedCursorNoteId: 'n050'
      },
      6_000
    );
    expect(outOfOrder.scannedCursorNoteId).toBeUndefined();
    expect(outOfOrder.lastOutcome).toBe('failed');
    expect(outOfOrder.attempts).toBe(1);

    // Idle order at max attempts seeing a truncated partial fill resets attempts to 0 so the next pass starts at 1.
    const idleToPartial = nextRecoveredPaybacks(
      {
        importedAmounts: {},
        lastOutcome: 'no-paybacks',
        attempts: RECOVERED_PAYBACK_MAX_ATTEMPTS,
        scannedThroughBlock: 130,
        nextAttemptAtMs: 0
      },
      {
        kind: 'paybacks',
        importedAmounts: { '0x1': '100' },
        paid: 100n,
        requestedAmount: 500n,
        listingComplete: false,
        truncated: true,
        scannedThroughBlock: 131
      },
      7_000
    );
    expect(idleToPartial.lastOutcome).toBe('partial');
    expect(idleToPartial.attempts).toBe(0);
    expect(idleToPartial.exhaustedAtMs).toBeUndefined();
    const afterPartial = nextRecoveredPaybacks(
      idleToPartial,
      {
        kind: 'paybacks',
        importedAmounts: { '0x1': '100' },
        paid: 100n,
        requestedAmount: 500n,
        listingComplete: true,
        scannedThroughBlock: 132
      },
      8_000
    );
    expect(afterPartial.attempts).toBe(1);
    expect(afterPartial.exhaustedAtMs).toBeUndefined();

    // Failed order seeing a truncated 0-paid page keeps 'failed' so the active searching notice stays visible.
    const failedTruncated = nextRecoveredPaybacks(
      {
        importedAmounts: {},
        lastOutcome: 'failed',
        attempts: 3,
        scannedThroughBlock: 130,
        nextAttemptAtMs: 0
      },
      {
        kind: 'paybacks',
        importedAmounts: {},
        paid: 0n,
        requestedAmount: 500n,
        listingComplete: false,
        truncated: true,
        scannedThroughBlock: 131
      },
      9_000
    );
    expect(failedTruncated.lastOutcome).toBe('failed');
    expect(failedTruncated.attempts).toBe(3);
  });

  it('keeps searching an order that is only partly paid, and keeps the imported amounts', () => {
    expect(
      nextRecoveredPaybacks(
        { importedAmounts: { '0xa': '100' }, attempts: 1, nextAttemptAtMs: 0 },
        {
          kind: 'paybacks',
          importedAmounts: { '0xb': '200' },
          paid: 300n,
          requestedAmount: 500n,
          listingComplete: true
        },
        1_000
      )
    ).toEqual({
      importedAmounts: { '0xa': '100', '0xb': '200' },
      filled: true,
      lastOutcome: 'partial',
      attempts: 2,
      nextAttemptAtMs: 1_000 + 2 * RECOVERED_PAYBACK_BACKOFF_BASE_MS
    });
  });

  it('keeps searching when the listing was cut, even when the amount is paid', () => {
    const next = nextRecoveredPaybacks(
      undefined,
      { kind: 'paybacks', importedAmounts: {}, paid: 500n, requestedAmount: 500n, listingComplete: false },
      0
    );
    expect(next.finishedAtMs).toBeUndefined();
    expect(next.attempts).toBe(1);
    expect(next.lastOutcome).toBe('partial');
  });

  it('records open and clean no-paybacks outcomes separately, and classifies incomplete 0-paid scans as failed', () => {
    expect(nextRecoveredPaybacks(undefined, { kind: 'open' }, 10).lastOutcome).toBe('open');
    expect(
      nextRecoveredPaybacks(
        undefined,
        { kind: 'paybacks', importedAmounts: {}, paid: 0n, requestedAmount: 500n, listingComplete: true },
        10
      ).lastOutcome
    ).toBe('no-paybacks');
    expect(
      nextRecoveredPaybacks(
        undefined,
        {
          kind: 'paybacks',
          importedAmounts: {},
          paid: 0n,
          requestedAmount: 500n,
          listingComplete: false,
          listingError: 'tip failed'
        },
        10
      )
    ).toMatchObject({ lastOutcome: 'failed', lastError: 'tip failed' });
  });

  it('treats a node lookup miss (not-found) as retryable instead of permanently finishing', () => {
    const next = nextRecoveredPaybacks(undefined, { kind: 'not-found' }, 10);
    expect(next.finishedAtMs).toBeUndefined();
    expect(next.lastOutcome).toBe('failed');
    expect(next.attempts).toBe(1);
    expect(maySearch(next, next.nextAttemptAtMs)).toBe(true);
  });

  it('records the error of a failed search and caps the backoff', () => {
    const next = nextRecoveredPaybacks(
      { importedAmounts: {}, attempts: 15, nextAttemptAtMs: 0 },
      { kind: 'failed', error: 'node down' },
      0
    );
    expect(next).toMatchObject({
      attempts: 16,
      lastOutcome: 'failed',
      nextAttemptAtMs: RECOVERED_PAYBACK_BACKOFF_MAX_MS,
      lastError: 'node down'
    });
  });

  it('decouples idle open/no-paybacks polling from the partial/failed retry budget', () => {
    const exhausted = nextRecoveredPaybacks(
      { importedAmounts: {}, attempts: RECOVERED_PAYBACK_MAX_ATTEMPTS - 1, nextAttemptAtMs: 0, lastOutcome: 'failed' },
      { kind: 'failed', error: 'node down' },
      5
    );
    expect(exhausted.exhaustedAtMs).toBe(5);
    expect(maySearch(exhausted, Number.MAX_SAFE_INTEGER)).toBe(false);

    const open = nextRecoveredPaybacks(
      { importedAmounts: {}, attempts: RECOVERED_PAYBACK_MAX_ATTEMPTS - 1, nextAttemptAtMs: 0, lastOutcome: 'open' },
      { kind: 'open' },
      5
    );
    expect(open.exhaustedAtMs).toBeUndefined();
    expect(open.nextAttemptAtMs).toBe(5 + RECOVERED_PAYBACK_BACKOFF_MAX_MS);
    expect(maySearch(open, open.nextAttemptAtMs)).toBe(true);

    // Transitioning from idle open/no-paybacks into partial or failed resets attempts to 1 instead of exhausting immediately.
    const afterOpenFill = nextRecoveredPaybacks(
      { importedAmounts: {}, attempts: RECOVERED_PAYBACK_MAX_ATTEMPTS, nextAttemptAtMs: 0, lastOutcome: 'open' },
      { kind: 'paybacks', importedAmounts: { '0x1': '100' }, paid: 100n, requestedAmount: 500n, listingComplete: true },
      10
    );
    expect(afterOpenFill.exhaustedAtMs).toBeUndefined();
    expect(afterOpenFill.attempts).toBe(1);
    expect(afterOpenFill.nextAttemptAtMs).toBe(10 + RECOVERED_PAYBACK_BACKOFF_BASE_MS);

    const afterEmptyError = nextRecoveredPaybacks(
      { importedAmounts: {}, attempts: RECOVERED_PAYBACK_MAX_ATTEMPTS, nextAttemptAtMs: 0, lastOutcome: 'no-paybacks' },
      { kind: 'failed', error: 'transient' },
      10
    );
    expect(afterEmptyError.exhaustedAtMs).toBeUndefined();
    expect(afterEmptyError.attempts).toBe(1);
  });

  it('advances cleanly on truncated pagination caps without incrementing attempts or exhausting', () => {
    const page1 = nextRecoveredPaybacks(
      { importedAmounts: {}, attempts: 19, nextAttemptAtMs: 0, lastOutcome: 'no-paybacks' },
      {
        kind: 'paybacks',
        importedAmounts: {},
        paid: 0n,
        requestedAmount: 500n,
        listingComplete: false,
        truncated: true,
        scannedThroughBlock: 130,
        scannedCursorNoteId: 'n199'
      },
      1_000
    );
    expect(page1).toEqual({
      importedAmounts: {},
      filled: true,
      scannedThroughBlock: 130,
      scannedCursorNoteId: 'n199',
      lastOutcome: 'no-paybacks',
      attempts: 19,
      nextAttemptAtMs: 1_000 + RECOVERED_PAYBACK_PASS_INTERVAL_MS
    });
    expect(page1.exhaustedAtMs).toBeUndefined();
  });

  it('advances and clears the intra-block cursor when resuming', () => {
    const midBlock = nextRecoveredPaybacks(
      undefined,
      {
        kind: 'paybacks',
        importedAmounts: {},
        paid: 0n,
        requestedAmount: 500n,
        listingComplete: false,
        scannedThroughBlock: 130,
        scannedCursorNoteId: 'n199'
      },
      10
    );
    expect(midBlock).toMatchObject({ scannedThroughBlock: 130, scannedCursorNoteId: 'n199' });

    const doneBlock = nextRecoveredPaybacks(
      midBlock,
      {
        kind: 'paybacks',
        importedAmounts: { '0x1': '500' },
        paid: 500n,
        requestedAmount: 500n,
        listingComplete: true,
        scannedThroughBlock: 130
      },
      20
    );
    expect(doneBlock.scannedThroughBlock).toBe(130);
    expect(doneBlock.scannedCursorNoteId).toBeUndefined();
    expect(doneBlock.finishedAtMs).toBe(20);
  });
});

describe('recoverPrivateSwapPaybacks', () => {
  it('imports the rebuilt paybacks and finishes an order they pay in full', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 200n, 1), payback('0x2', 300n, 2)],
      requestedAmount: 500n,
      listingComplete: true,
      scannedThroughBlock: 125
    });

    await recoverPrivateSwapPaybacks(ACCOUNT, 10_000);

    expect(readPaybacks).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), ACCOUNT);
    expect(importNoteBytes.mock.calls.map(([bytes]) => bytes)).toEqual([new Uint8Array([1]), new Uint8Array([2])]);
    expect(written.get('a')).toEqual({
      importedAmounts: { '0x1': '200', '0x2': '300' },
      filled: true,
      scannedThroughBlock: 125,
      attempts: 0,
      nextAttemptAtMs: 10_000,
      finishedAtMs: 10_000
    });
  });

  it('searches an own order the SDK does not track, and leaves an own order settlement stamped alone', async () => {
    rows = [ownRow('untracked'), ownRow('settled', { settledAt: 900 })];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 500n, 1)],
      requestedAmount: 500n,
      listingComplete: true
    });

    await recoverPrivateSwapPaybacks(ACCOUNT, UNTRACKED_AT_MS);

    expect(readPaybacks).toHaveBeenCalledTimes(1);
    expect(importNoteBytes).toHaveBeenCalledTimes(1);
    expect([...written.keys()]).toEqual(['untracked']);
    expect(written.get('untracked')).toMatchObject({
      importedAmounts: { '0x1': '500' },
      filled: true,
      finishedAtMs: UNTRACKED_AT_MS
    });
  });

  it('does not import a payback it imported before', async () => {
    rows = [swapRow('a', {}, { importedAmounts: { '0x1': '200' }, attempts: 1, nextAttemptAtMs: 0 })];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 200n, 1), payback('0x2', 100n, 2)],
      requestedAmount: 500n,
      listingComplete: true
    });

    await recoverPrivateSwapPaybacks(ACCOUNT, 10_000);

    expect(importNoteBytes).toHaveBeenCalledTimes(1);
    expect(written.get('a')).toMatchObject({
      importedAmounts: { '0x1': '200', '0x2': '100' },
      attempts: 2
    });
  });

  it('treats already-consumed payback imports as completed and continues the batch', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 200n, 1), payback('0x2', 300n, 2)],
      requestedAmount: 500n,
      listingComplete: true
    });
    importNoteBytes
      .mockRejectedValueOnce(new Error('Note has already been consumed'))
      .mockResolvedValueOnce('imported');

    await recoverPrivateSwapPaybacks(ACCOUNT, 10_000);

    expect(importNoteBytes).toHaveBeenCalledTimes(2);
    expect(written.get('a')).toMatchObject({
      importedAmounts: { '0x1': '200', '0x2': '300' },
      finishedAtMs: 10_000
    });
  });

  it('skips without burning attempts or re-arming a granted fuse when locked or storage-unavailable', async () => {
    rows = [swapRow('a')];
    await recoverPrivateSwapPaybacks(ACCOUNT, 0, () => false);
    expect(readPaybacks).not.toHaveBeenCalled();
    expect(written.size).toBe(0);

    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) {
      noteProbeFailure('swap-payback-recover', new WasmClientPoisonedError('watchdog', new Error('evicted')));
    }
    grantManualSyncProbe('swap-payback-recover');
    const deadlineBefore = syncFuseUntilMs('swap-payback-recover');
    expect(deadlineBefore).not.toBeNull();

    readPaybacks.mockResolvedValueOnce({
      kind: 'paybacks',
      paybacks: [payback('0x1', 500n, 1)],
      requestedAmount: 500n,
      listingComplete: true
    });
    importNoteBytes.mockRejectedValueOnce(new WalletStorageUnavailableError());
    await recoverPrivateSwapPaybacks(ACCOUNT, 0, () => true);
    expect(written.size).toBe(0);
    expect(isSyncFused('swap-payback-recover')).toBe(false);
    expect(syncFuseUntilMs('swap-payback-recover')).toBe(deadlineBefore);
  });

  it('skips attempt writes and re-arms a granted fuse on deadline-no-kill', async () => {
    rows = [swapRow('a')];
    for (let i = 0; i < MAX_CONSECUTIVE_WATCHDOG_EVICTIONS; i++) {
      noteProbeFailure('swap-payback-recover', new WasmClientPoisonedError('watchdog', new Error('evicted')));
    }
    grantManualSyncProbe('swap-payback-recover');
    const deadlineBefore = syncFuseUntilMs('swap-payback-recover');
    expect(deadlineBefore).not.toBeNull();

    readPaybacks.mockResolvedValueOnce({
      kind: 'paybacks',
      paybacks: [payback('0x1', 500n, 1)],
      requestedAmount: 500n,
      listingComplete: true
    });
    importNoteBytes.mockRejectedValueOnce(new OperationAbortedError('importNoteBytes', 'deadline-no-kill'));
    await recoverPrivateSwapPaybacks(ACCOUNT, RECOVERED_PAYBACK_PASS_INTERVAL_MS, () => true);
    expect(written.size).toBe(0);
    expect(isSyncFused('swap-payback-recover')).toBe(true);
    expect(syncFuseUntilMs('swap-payback-recover')!).toBeGreaterThanOrEqual(deadlineBefore!);
  });

  it('preserves partial import progress when a later import fails', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 200n, 1), payback('0x2', 300n, 2)],
      requestedAmount: 500n,
      listingComplete: true
    });
    importNoteBytes.mockResolvedValueOnce('imported').mockRejectedValueOnce(new Error('header unavailable'));

    await expect(recoverPrivateSwapPaybacks(ACCOUNT, 0)).resolves.toBeUndefined();

    expect(written.get('a')).toMatchObject({
      importedAmounts: { '0x1': '200' },
      attempts: 1,
      lastOutcome: 'failed',
      lastError: 'header unavailable'
    });
  });

  it('skips without RPC reads or attempt writes when the fuse is lit before the pass', async () => {
    mockFused = true;
    rows = [swapRow('a')];
    expect(isSyncFused('swap-payback-recover')).toBe(true);

    await recoverPrivateSwapPaybacks(ACCOUNT, 0);

    expect(readPaybacks).not.toHaveBeenCalled();
    expect(importNoteBytes).not.toHaveBeenCalled();
    expect(written.size).toBe(0);
  });

  it('skips without counting a failure when the fuse lights while waiting for the lock', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x1', 500n, 1)],
      requestedAmount: 500n,
      listingComplete: true
    });
    beforeLockRun = () => {
      mockFused = true;
    };

    await recoverPrivateSwapPaybacks(ACCOUNT, 0);

    expect(importNoteBytes).not.toHaveBeenCalled();
    expect(written.size).toBe(0);
  });

  it('skips import and write when the endpoint changes mid-search', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockImplementationOnce(async () => {
      mockRpcUrl = 'https://rpc-b.example';
      return { kind: 'absent' };
    });

    await recoverPrivateSwapPaybacks(ACCOUNT, 0);

    expect(importNoteBytes).not.toHaveBeenCalled();
    expect(written.size).toBe(0);
  });

  it('waits for an open order', async () => {
    rows = [swapRow('a')];
    readPaybacks.mockResolvedValue({ kind: 'open' });

    await recoverPrivateSwapPaybacks(ACCOUNT, 0);

    expect(importNoteBytes).not.toHaveBeenCalled();
    expect(written.get('a')).toMatchObject({
      attempts: 1,
      lastOutcome: 'open',
      nextAttemptAtMs: RECOVERED_PAYBACK_BACKOFF_BASE_MS
    });
  });

  it('skips orders that wait for their backoff, finished and stopped orders, and caps the orders per pass', async () => {
    rows = [
      swapRow('waiting', {}, { importedAmounts: {}, attempts: 1, nextAttemptAtMs: 50_000 }),
      swapRow('finished', {}, { importedAmounts: {}, attempts: 0, nextAttemptAtMs: 0, finishedAtMs: 1 }),
      swapRow('stopped', {}, { importedAmounts: {}, attempts: 20, nextAttemptAtMs: 0, exhaustedAtMs: 1 }),
      ...Array.from({ length: RECOVERED_PAYBACK_ORDERS_PER_PASS + 1 }, (_, index) => swapRow(`due-${index}`))
    ];
    readPaybacks.mockResolvedValue({ kind: 'open' });

    await recoverPrivateSwapPaybacks(ACCOUNT, 10_000);

    expect(readPaybacks).toHaveBeenCalledTimes(RECOVERED_PAYBACK_ORDERS_PER_PASS);
    expect([...written.keys()]).toEqual(['due-0', 'due-1']);
  });

  it('forwards scannedThroughBlock and scannedCursorNoteId and sums amounts across resumed passes', async () => {
    rows = [
      swapRow(
        'a',
        {},
        {
          importedAmounts: { '0x1': '200' },
          scannedThroughBlock: 130,
          scannedCursorNoteId: 'n199',
          attempts: 1,
          nextAttemptAtMs: 0
        }
      )
    ];
    readPaybacks.mockResolvedValue({
      kind: 'paybacks',
      paybacks: [payback('0x2', 300n, 2)],
      requestedAmount: 500n,
      listingComplete: true,
      scannedThroughBlock: 131
    });

    await recoverPrivateSwapPaybacks(ACCOUNT, 10_000);

    expect(readPaybacks).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), ACCOUNT, {
      fromBlock: 130,
      afterNoteId: 'n199'
    });
    expect(written.get('a')).toEqual({
      importedAmounts: { '0x1': '200', '0x2': '300' },
      filled: true,
      scannedThroughBlock: 131,
      attempts: 1,
      nextAttemptAtMs: 10_000,
      finishedAtMs: 10_000
    });
  });

  it('runs at most one pass per interval unless manual retry bypasses it once', async () => {
    rows = [swapRow('a'), swapRow('b'), swapRow('c')];
    readPaybacks.mockResolvedValue({ kind: 'open' });

    await recoverPrivateSwapPaybacks(ACCOUNT, 0);
    await recoverPrivateSwapPaybacks(ACCOUNT, RECOVERED_PAYBACK_PASS_INTERVAL_MS - 1);
    expect(readPaybacks).toHaveBeenCalledTimes(RECOVERED_PAYBACK_ORDERS_PER_PASS);

    written.clear();
    allowImmediateRecoveredPaybackPass('c', ACCOUNT);
    await recoverPrivateSwapPaybacks(ACCOUNT, RECOVERED_PAYBACK_PASS_INTERVAL_MS - 1);
    expect([...written.keys()]).toEqual(['c']);

    await recoverPrivateSwapPaybacks(ACCOUNT, RECOVERED_PAYBACK_PASS_INTERVAL_MS);
    expect(readPaybacks).toHaveBeenCalledTimes(RECOVERED_PAYBACK_ORDERS_PER_PASS + 1);
  });

  it('matches priority entries via compareAccountIds, prunes missing IDs, keeps skipped/overlapping retries, and clears on reset', async () => {
    rows = [swapRow('a'), swapRow('b'), swapRow('c')];
    readPaybacks.mockResolvedValue({ kind: 'open' });

    // Alternate spelling (tagged composite) still matches ACCOUNT.
    allowImmediateRecoveredPaybackPass('c', `${ACCOUNT}_tag`);
    await recoverPrivateSwapPaybacks(ACCOUNT, 0);
    expect([...written.keys()]).toEqual(['c', 'a']);

    // Unmatched missing ID is pruned after clean unbounded scan so the next tick is throttled with limit set.
    readPaybacks.mockClear();
    lastIndexLimit = -1;
    allowImmediateRecoveredPaybackPass('missing', ACCOUNT);
    await recoverPrivateSwapPaybacks(ACCOUNT, 1_000);
    expect(lastIndexLimit).toBeUndefined();

    lastIndexLimit = -1;
    readPaybacks.mockClear();
    await recoverPrivateSwapPaybacks(ACCOUNT, 2_000);
    expect(readPaybacks).not.toHaveBeenCalled();
    await recoverPrivateSwapPaybacks(ACCOUNT, 2_000 + RECOVERED_PAYBACK_PASS_INTERVAL_MS);
    expect(lastIndexLimit).toBe(RECOVERED_PAYBACK_ORDERS_PER_PASS);

    // Skipped search (wallet locked once importPaybacks starts) retains the queued priority entry.
    rows = [swapRow('c')];
    readPaybacks.mockClear();
    allowImmediateRecoveredPaybackPass('c', ACCOUNT);
    readPaybacks.mockResolvedValueOnce({
      kind: 'paybacks',
      paybacks: [payback('0x1', 100n, 1)],
      requestedAmount: 500n,
      listingComplete: true
    });
    let checks = 0;
    await recoverPrivateSwapPaybacks(ACCOUNT, 2_000 + RECOVERED_PAYBACK_PASS_INTERVAL_MS + 1, () => {
      checks += 1;
      return checks <= 2;
    });
    readPaybacks.mockResolvedValueOnce({ kind: 'open' });
    await recoverPrivateSwapPaybacks(ACCOUNT, 2_000 + RECOVERED_PAYBACK_PASS_INTERVAL_MS + 2);
    expect(readPaybacks).toHaveBeenCalledTimes(2);

    // Overlapping retry queued while searchOrder runs survives completion, and reset clears it.
    rows = [swapRow('c')];
    allowImmediateRecoveredPaybackPass('c', ACCOUNT);
    readPaybacks.mockImplementationOnce(async () => {
      allowImmediateRecoveredPaybackPass('c', ACCOUNT);
      return { kind: 'open' };
    });
    await recoverPrivateSwapPaybacks(ACCOUNT, 2_000 + RECOVERED_PAYBACK_PASS_INTERVAL_MS + 3);
    rows = [swapRow('c')];
    readPaybacks.mockClear();
    readPaybacks.mockResolvedValueOnce({ kind: 'open' });
    await recoverPrivateSwapPaybacks(ACCOUNT, 2_000 + RECOVERED_PAYBACK_PASS_INTERVAL_MS + 4);
    expect(readPaybacks).toHaveBeenCalledTimes(1);

    rows = [swapRow('c')];
    allowImmediateRecoveredPaybackPass('c', ACCOUNT);
    clearRecoveredPaybackPriorityQueue();
    readPaybacks.mockClear();
    await recoverPrivateSwapPaybacks(ACCOUNT, 2_000 + RECOVERED_PAYBACK_PASS_INTERVAL_MS + 5);
    expect(readPaybacks).not.toHaveBeenCalled();

    // Failing readTransactionIndexChunks leaves lastPassAtMs unstamped so a non-priority pass runs immediately.
    __resetRecoveredPaybacksForTests();
    rows = [swapRow('a')];
    readPaybacks.mockClear();
    readPaybacks.mockResolvedValue({ kind: 'open' });
    await recoverPrivateSwapPaybacks(ACCOUNT, 0);
    expect(readPaybacks).toHaveBeenCalledTimes(1);

    rows = [swapRow('a')];
    indexError = new Error('index read failed');
    await recoverPrivateSwapPaybacks(ACCOUNT, RECOVERED_PAYBACK_PASS_INTERVAL_MS);
    indexError = null;
    await recoverPrivateSwapPaybacks(ACCOUNT, RECOVERED_PAYBACK_PASS_INTERVAL_MS + 1_000);
    expect(readPaybacks).toHaveBeenCalledTimes(2);
  });

  it('prioritizes the retried tx ahead of unrelated due orders and isolates across accounts', async () => {
    rows = [swapRow('a'), swapRow('b'), swapRow('c'), swapRow('other-b', { accountId: 'mtst1other' })];
    readPaybacks.mockResolvedValue({ kind: 'open' });
    allowImmediateRecoveredPaybackPass('other-b', 'mtst1other');
    allowImmediateRecoveredPaybackPass('c', ACCOUNT);

    await recoverPrivateSwapPaybacks(ACCOUNT, 0);
    expect([...written.keys()]).toEqual(['c', 'a']);

    written.clear();
    await recoverPrivateSwapPaybacks('mtst1other', 1_000);
    expect([...written.keys()]).toEqual(['other-b']);
  });
});
