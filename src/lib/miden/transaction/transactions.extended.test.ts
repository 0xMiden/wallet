/**
 * Extended coverage for `lib/miden/transaction`.
 *
 * The existing `transactions.test.ts` covers the bulk of the read/state
 * helpers. This file fills the gaps:
 *   - requestCustomTransaction
 *   - waitForConsumeTx (success + abort + not-found)
 *   - completeConsumeTransaction
 *   - forceCaneclAllInProgressTransactions
 *   - verifyStuckTransactionsFromNode
 *   - safeGenerateTransactionsLoop
 *   - startBackgroundTransactionProcessing
 *   - waitForTransactionCompletion
 */

import { NoteScript, TransactionRequest } from '@miden-sdk/miden-sdk/lazy';

import { bindMidenNameClaimRegistration } from 'lib/miden/name/registrations';
import * as Repo from 'lib/miden/repo';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getNativeAssetId, getVerificationBaseFee } from 'lib/miden-chain/native-asset';
import { reportOperation } from 'lib/telemetry/report-operation';

import {
  beginAttemptInThisRealm,
  endAttemptInThisRealm,
  markStartedInThisRealm,
  withAttemptInThisRealm
} from './cancel';
import {
  cancelTransaction,
  claimBridgeSubmit,
  completeConsumeTransaction,
  forceCaneclAllInProgressTransactions,
  initiateConsumeTransaction,
  markAgglayerExitUnfiled,
  markBridgedSendFailed,
  pinAgglayerDeposit,
  recordAgglayerExitTxHash,
  recordBridgeNoteLanded,
  requestCustomTransaction,
  safeGenerateTransactionsLoop,
  startBackgroundTransactionProcessing,
  updateBridgeClaimStatus,
  verifyStuckTransactionsFromNode,
  waitForConsumeTx,
  waitForTransactionCompletion
} from './index';
import { midenClientProxy } from '../back/miden-client-proxy';
import {
  IBridgeClaimStatus,
  ITransaction,
  ITransactionStatus,
  ReplaceHotKeyTransaction,
  SwitchGuardianTransaction,
  Transaction
} from '../db/types';
import { __resetSyncFuseStateForTests, isSyncFused, noteSyncParked } from '../front/sync-fuse';
import { installLandedTrapRetirement } from '../sdk/landed-trap-retirement';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from '../sdk/wasm-client-poison';
import { type ConsumableNote, NoteTypeEnum } from '../types';
import * as ClaimFee from './claim-fee';
import { initiateConsumeTransactionFromId, queueConsumeNotes } from './initiate';

// The mocked `lib/miden/repo` reconstructs a fresh `modify` jest.fn() per
// `.where()` call, so call-count on `where` itself is what proves a promotion
// landed in one Dexie write rather than two (#1250).
const mockedRepoWhere = jest.mocked(Repo.transactions.where);

// Real module, spied on `reportOperation` only - `reportProve` (used elsewhere
// in the pipeline this file drives) keeps its own real implementation.
jest.mock('lib/telemetry/report-operation', () => ({
  ...jest.requireActual('lib/telemetry/report-operation'),
  reportOperation: jest.fn()
}));
const mockedReportOperation = jest.mocked(reportOperation);

jest.mock('./claim-fee', () => ({
  ...jest.requireActual('./claim-fee'),
  readClaimFeeContext: jest.fn(jest.requireActual('./claim-fee').readClaimFeeContext)
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getNativeAssetId: jest.fn(jest.requireActual('lib/miden-chain/native-asset').getNativeAssetId),
  getVerificationBaseFee: jest.fn(jest.requireActual('lib/miden-chain/native-asset').getVerificationBaseFee),
  refreshVerificationBaseFee: jest.fn(jest.requireActual('lib/miden-chain/native-asset').refreshVerificationBaseFee)
}));

// In-memory db so liveQuery has something to subscribe to.
const _g = globalThis as any;
_g.__txExtTest = {
  rows: [] as any[],
  liveQueryCallbacks: [] as Array<(rows: any) => void>
};

const txStore: any[] = _g.__txExtTest.rows;

// Mirror Dexie's rw-transaction serialization: run each cb to completion before the next
// starts. This is what the atomic-dedup fix relies on — tests run concurrent callers and
// assert only one row is added.
let _dbTxChain: Promise<unknown> = Promise.resolve();
function _serializedDbTransaction<T>(...args: unknown[]): Promise<T> {
  const callback = args[args.length - 1];
  if (typeof callback !== 'function') return Promise.reject(new Error('db.transaction mock expected a callback'));
  const next = _dbTxChain.then(() => (callback as () => Promise<T>)());
  _dbTxChain = next.catch(() => undefined);
  return next;
}

jest.mock('lib/miden/repo', () => ({
  db: {
    transaction: _serializedDbTransaction
  },
  spendingLimits: {
    get: jest.fn(async () => undefined)
  },
  transactions: {
    add: jest.fn(async (tx: any) => {
      txStore.push({ ...tx });
    }),
    filter: jest.fn((fn: (tx: any) => boolean) => ({
      toArray: jest.fn(async () => txStore.filter(fn))
    })),
    where: jest.fn((arg: any) => {
      // Indexed lookup path: where('fieldName').equals(value).filter(fn).toArray()
      if (typeof arg === 'string') {
        const field = arg;
        return {
          equals: (val: any) => {
            // `noteIds` is a multi-entry index: a row matches when the value is
            // in the array. Scalar fields match by equality.
            const matches = () =>
              txStore.filter(t => (Array.isArray(t[field]) ? t[field].includes(val) : t[field] === val));
            return {
              toArray: async () => matches(),
              filter: (fn: (tx: any) => boolean) => ({
                toArray: async () => matches().filter(fn)
              })
            };
          }
        };
      }
      // Primary-key path: where({ id }).first() / .modify()
      return {
        first: jest.fn(async () => txStore.find(t => t.id === arg.id)),
        modify: jest.fn(async (fn: (tx: any) => void) => {
          const tx = txStore.find(t => t.id === arg.id);
          if (tx) fn(tx);
        })
      };
    })
  }
}));

// Mock dexie's liveQuery — return an Observable-like with subscribe.
jest.mock('dexie', () => ({
  liveQuery: jest.fn((cb: () => any) => ({
    subscribe: (subscriber: any) => {
      const dispatch = async () => {
        const value = await cb();
        if (typeof subscriber === 'function') {
          subscriber(value);
        } else if (subscriber && typeof subscriber.next === 'function') {
          subscriber.next(value);
        }
      };
      // Immediately deliver the current state
      dispatch();
      // Re-deliver whenever the test calls __txExtTest.notify()
      const handler = () => dispatch();
      _g.__txExtTest.liveQueryCallbacks.push(handler);
      return {
        unsubscribe: () => {
          const idx = _g.__txExtTest.liveQueryCallbacks.indexOf(handler);
          if (idx !== -1) _g.__txExtTest.liveQueryCallbacks.splice(idx, 1);
        }
      };
    }
  }))
}));

const mockGetInputNoteDetails = jest.fn();
const mockSyncState = jest.fn().mockResolvedValue(undefined);
let mockWasmLockBusy = false;
const mockTryWithWasmClientLock = jest.fn(async (fn: () => Promise<unknown>, _options?: unknown) =>
  mockWasmLockBusy ? { ran: false } : { ran: true, value: await fn() }
);
// The #260 offscreen client proxy reads (syncState/getInputNoteDetails) through
// the `lib/...` alias of miden-client, which jest mocks separately from the
// relative specifier below; delegate the alias to the same mock so the proxy's
// flag-off passthrough hits it.
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: async () => ({
    syncState: mockSyncState,
    getInputNoteDetails: mockGetInputNoteDetails
  }),
  getCurrentWasmLockHold: () => null,
  assertWasmHoldCurrent: jest.fn(),
  tryWithWasmClientLock: (fn: () => Promise<unknown>, options?: unknown) => mockTryWithWasmClientLock(fn, options),
  withWasmClientLock: async <T>(fn: () => Promise<T>) => fn()
}));

jest.mock('../activity/notes', () => ({
  importAllNotes: jest.fn(),
  queueNoteImport: jest.fn()
}));

jest.mock('../activity/helpers', () => ({
  interpretTransactionResult: jest.fn((tx: any) => ({ ...tx, displayMessage: 'Executed' }))
}));

jest.mock('lib/platform', () => ({
  isDesktop: () => false,
  isMobile: () => false,
  isExtension: () => true
}));

jest.mock('shared/logger', () => ({
  logger: { warning: jest.fn(), error: jest.fn() }
}));

// Mock toNoteTypeString — tests can switch between 'public' and 'private' via
// the global control variable.
const _gh = globalThis as any;
_gh.__noteTypeForTest = 'public';
// A note whose metadata reports a string type maps through as itself, so a batch
// can mix types per note; numeric stand-ins keep using the global switch.
jest.mock('../helpers', () => ({
  ...jest.requireActual('../helpers'),
  toNoteTypeString: (noteType: unknown) =>
    typeof noteType === 'string' ? noteType : (globalThis as any).__noteTypeForTest
}));

jest.mock('../sdk/helpers', () => ({
  getBech32AddressFromAccountId: (x: any) => (typeof x === 'string' ? x : 'bech32-stub'),
  // Mirrors the real helper for the consume dedup's note-holding read: a `_<suffix>` names the same account.
  sameWalletAccountId: (a: string, b: string) => a.split('_')[0] === b.split('_')[0],
  canonicalWalletAccountId: (id: string) => id.split('_')[0] ?? id
}));

const mockGetIntercom = jest.fn(() => ({
  request: jest.fn(() => Promise.resolve({}))
}));
jest.mock('lib/store', () => ({
  getIntercom: () => mockGetIntercom()
}));

// Mock navigator.locks for safeGenerateTransactionsLoop. jsdom's `navigator`
// object is non-configurable, so we attach `.locks` to whatever object it
// already is rather than re-assigning navigator itself.
const installNavigatorLocksMock = (lockResult: any = {}) => {
  const nav = (globalThis as any).navigator || {};
  Object.defineProperty(nav, 'locks', {
    value: {
      request: jest.fn(async (_name: string, _opts: any, cb: any) => cb(lockResult))
    },
    writable: true,
    configurable: true
  });
};
installNavigatorLocksMock();

beforeEach(() => {
  jest.clearAllMocks();
  mockWasmLockBusy = false;
  txStore.length = 0;
  _g.__txExtTest.liveQueryCallbacks.length = 0;
  installNavigatorLocksMock();
});

describe('requestCustomTransaction', () => {
  it('creates a Transaction record with the supplied bytes and returns its id', async () => {
    const id = await requestCustomTransaction(
      'acc-1',
      Buffer.from('hello').toString('base64'),
      ['note-1'],
      undefined,
      true,
      'recipient-1'
    );
    expect(typeof id).toBe('string');
    expect(txStore).toHaveLength(1);
    expect(txStore[0]!.accountId).toBe('acc-1');
  });

  it('queues note imports when importNotes is provided', async () => {
    const { queueNoteImport } = jest.requireMock('../activity/notes');
    await requestCustomTransaction('acc-1', Buffer.from('x').toString('base64'), undefined, [
      'note-bytes-1',
      'note-bytes-2'
    ]);
    expect(queueNoteImport).toHaveBeenCalledTimes(2);
  });
});

describe('forceCaneclAllInProgressTransactions', () => {
  it('marks every in-progress transaction as failed', async () => {
    txStore.push(
      { id: 'tx-1', status: ITransactionStatus.GeneratingTransaction, initiatedAt: 100 },
      { id: 'tx-2', status: ITransactionStatus.GeneratingTransaction, initiatedAt: 200 }
    );
    await forceCaneclAllInProgressTransactions();
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[1]!.status).toBe(ITransactionStatus.Failed);
  });

  it('is a no-op when there are no in-progress transactions', async () => {
    await forceCaneclAllInProgressTransactions();
    expect(txStore).toHaveLength(0);
  });
});

describe('verifyStuckTransactionsFromNode', () => {
  it('returns 0 when no in-progress transactions exist', async () => {
    expect(await verifyStuckTransactionsFromNode()).toBe(0);
  });

  it('joins a run still in progress instead of starting another', async () => {
    txStore.push({
      id: 'tx-1',
      type: 'consume',
      noteId: 'note-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    let release: (notes: unknown[]) => void = () => {};
    mockGetInputNoteDetails.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve;
        })
    );
    const first = verifyStuckTransactionsFromNode();
    const second = verifyStuckTransactionsFromNode();
    expect(second).toBe(first);
    await new Promise(resolve => setTimeout(resolve, 0));
    release([]);
    await Promise.all([first, second]);
    expect(mockGetInputNoteDetails).toHaveBeenCalledTimes(1);
  });

  it('returns 0 when in-progress transactions are not consume type', async () => {
    txStore.push({
      id: 'tx-1',
      type: 'send',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    expect(await verifyStuckTransactionsFromNode()).toBe(0);
  });

  it('marks consume transaction as completed when note has been consumed on chain', async () => {
    txStore.push({
      id: 'tx-1',
      type: 'consume',
      noteId: 'note-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    // Use the wasmMock InputNoteState — ConsumedAuthenticatedLocal is in the array
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.ConsumedAuthenticatedLocal }]);
    const resolved = await verifyStuckTransactionsFromNode();
    expect(resolved).toBe(1);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('marks consume transaction as failed IMMEDIATELY when note is invalid (fast-fail, ignores grace window)', async () => {
    const { INVALID_NOTE_ERROR } = require('./constants');
    txStore.push({
      id: 'tx-1',
      type: 'consume',
      noteId: 'note-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      // FRESH — inside MIN_PROCESSING_TIME_BEFORE_STUCK (60s). An Invalid note can
      // never be consumed, so verifyConsumeLanded reports 'invalid' and the reaper
      // fails it immediately with the specific reason, NOT after the grace window
      // like a 'not-landed' note (W1: restores the fast-fail the #3a refactor lost).
      processingStartedAt: Math.floor(Date.now() / 1000)
    });
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.Invalid }]);
    const resolved = await verifyStuckTransactionsFromNode();
    expect(resolved).toBe(1);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[0]!.error).toBe(INVALID_NOTE_ERROR);
  });

  it('marks consume transaction as failed when note is still claimable AND processing is over the threshold', async () => {
    const longAgo = Math.floor(Date.now() / 1000) - 120;
    txStore.push({
      id: 'tx-1',
      type: 'consume',
      noteId: 'note-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      processingStartedAt: longAgo
    });
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.Committed }]);
    const resolved = await verifyStuckTransactionsFromNode();
    expect(resolved).toBe(1);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
  });

  it('leaves a live consume started in this realm alone after the note grace window', async () => {
    const id = 'tx-live-delegated-consume';
    txStore.push({
      id,
      type: 'consume',
      noteId: 'note-live',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'sending',
      attemptId: 'attempt-live',
      initiatedAt: 100,
      processingStartedAt: Math.floor(Date.now() / 1000) - 120
    });
    markStartedInThisRealm(id);
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.Committed }]);

    const resolved = await withAttemptInThisRealm(id, () => verifyStuckTransactionsFromNode());

    expect(resolved).toBe(0);
    expect(txStore[0]!.status).toBe(ITransactionStatus.GeneratingTransaction);
    expect(mockGetInputNoteDetails).toHaveBeenCalledTimes(1);
  });

  it('leaves a same-realm consume inside the note grace window when its attempt is not on the stack', async () => {
    const id = 'tx-fresh-same-realm-consume';
    txStore.push({
      id,
      type: 'consume',
      noteId: 'note-fresh-same-realm',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'sending',
      attemptId: 'attempt-fresh-same-realm',
      initiatedAt: 100,
      processingStartedAt: Math.floor(Date.now() / 1000)
    });
    markStartedInThisRealm(id);
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.Committed }]);

    const resolved = await verifyStuckTransactionsFromNode();

    expect(resolved).toBe(0);
    expect(txStore[0]!.status).toBe(ITransactionStatus.GeneratingTransaction);
  });

  it.each([
    ['still claimable', 'Committed'],
    ['consumed externally', 'ConsumedExternal']
  ])(
    'fails a same-realm consume after its attempt has ended once the note grace window passes (%s)',
    async (_label, state) => {
      const { TRANSACTION_INTERRUPTED_ERROR } = require('./constants');
      const id = `tx-ended-${state}`;
      txStore.push({
        id,
        type: 'consume',
        noteId: `note-ended-${state}`,
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'sending',
        attemptId: `attempt-ended-${state}`,
        initiatedAt: 100,
        processingStartedAt: Math.floor(Date.now() / 1000) - 120
      });
      markStartedInThisRealm(id);
      const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
      mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState[state] }]);

      const resolved = await verifyStuckTransactionsFromNode();

      expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
      expect(txStore[0]!.error).toBe(TRANSACTION_INTERRUPTED_ERROR);
      expect(resolved).toBe(1);
      expect(txStore[0]!.displayMessage).not.toBe('Received');
    }
  );

  describe('a row that moved on while the reaper read its note', () => {
    const judged = (state: string) => {
      const id = `tx-raced-${state}`;
      txStore.push({
        id,
        type: 'consume',
        noteId: `note-raced-${state}`,
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'sending',
        attemptId: 'attempt-judged',
        initiatedAt: 100,
        processingStartedAt: Math.floor(Date.now() / 1000) - 120
      });
      markStartedInThisRealm(id);
      return id;
    };
    // The store hands the reaper the same object it keeps, so a racing writer replaces the slot instead of mutating it.
    const replaceRow = (changes: Record<string, unknown>) => {
      txStore[0] = { ...txStore[0], ...changes };
    };
    // Runs `race` on the first keyed write after the verdict: the reaper's first await past its open-attempt check.
    const onFirstWriteAfterVerdict = (state: string, race: () => void) => {
      const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
      const realWhere = mockedRepoWhere.getMockImplementation()!;
      mockGetInputNoteDetails.mockImplementationOnce(async () => {
        mockedRepoWhere.mockImplementationOnce((arg: any) => {
          const real = realWhere(arg) as any;
          return {
            ...real,
            modify: async (fn: (tx: any) => void) => {
              race();
              return real.modify(fn);
            }
          };
        });
        return [{ state: InputNoteState[state] }];
      });
    };

    it.each(['Committed', 'Invalid'])('leaves a row the loop requeued during the %s read alone', async state => {
      const id = judged(state);
      const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
      mockGetInputNoteDetails.mockImplementationOnce(async () => {
        replaceRow({ status: ITransactionStatus.Queued, attemptId: undefined, processingStartedAt: undefined });
        return [{ state: InputNoteState[state] }];
      });

      const resolved = await verifyStuckTransactionsFromNode();

      const row = txStore.find(t => t.id === id);
      expect(row.status).toBe(ITransactionStatus.Queued);
      expect(resolved).toBe(0);
      expect(row.submitEvidence).toBeUndefined();
    });

    it.each(['Committed', 'Invalid'])('leaves a retry that began after the %s read alone', async state => {
      const id = judged(state);
      onFirstWriteAfterVerdict(state, () => {
        replaceRow({ attemptId: 'attempt-retry', processingStartedAt: Math.floor(Date.now() / 1000) });
        beginAttemptInThisRealm(id);
      });
      try {
        const resolved = await verifyStuckTransactionsFromNode();

        const row = txStore.find(t => t.id === id);
        expect(row.status).toBe(ITransactionStatus.GeneratingTransaction);
        expect(row.submitEvidence).toBeUndefined();
        expect(resolved).toBe(0);
      } finally {
        endAttemptInThisRealm(id);
      }
    });

    it('does not fail a judged attempt that reopened before the grace-arm write', async () => {
      const id = judged('Committed');
      onFirstWriteAfterVerdict('Committed', () => beginAttemptInThisRealm(id));
      try {
        const resolved = await verifyStuckTransactionsFromNode();

        const row = txStore.find(t => t.id === id);
        expect(row.status).toBe(ITransactionStatus.GeneratingTransaction);
        expect(row.submitEvidence).toBeUndefined();
        expect(resolved).toBe(0);
      } finally {
        endAttemptInThisRealm(id);
      }
    });

    it('still fails a judged attempt with an invalid note while it is open', async () => {
      const { INVALID_NOTE_ERROR } = require('./constants');
      const id = judged('Invalid');
      onFirstWriteAfterVerdict('Invalid', () => beginAttemptInThisRealm(id));
      try {
        const resolved = await verifyStuckTransactionsFromNode();

        const row = txStore.find(t => t.id === id);
        expect(row.status).toBe(ITransactionStatus.Failed);
        expect(row.error).toBe(INVALID_NOTE_ERROR);
        expect(row.submitEvidence?.[0]?.endedBy).toBe('out-of-band');
        expect(resolved).toBe(1);
      } finally {
        endAttemptInThisRealm(id);
      }
    });
  });

  it('completes a live same-realm consume when the node confirms local consumption', async () => {
    const id = 'tx-live-local-consume';
    txStore.push({
      id,
      type: 'consume',
      noteId: 'note-live-local',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'sending',
      attemptId: 'attempt-live-local',
      initiatedAt: 100,
      processingStartedAt: Math.floor(Date.now() / 1000) - 120
    });
    markStartedInThisRealm(id);
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.ConsumedAuthenticatedLocal }]);

    const resolved = await verifyStuckTransactionsFromNode();

    expect(resolved).toBe(1);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('fails a live same-realm consume immediately when the node marks its note invalid', async () => {
    const { INVALID_NOTE_ERROR } = require('./constants');
    const id = 'tx-live-invalid-consume';
    txStore.push({
      id,
      type: 'consume',
      noteId: 'note-live-invalid',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'sending',
      attemptId: 'attempt-live-invalid',
      initiatedAt: 100,
      processingStartedAt: Math.floor(Date.now() / 1000) - 120
    });
    markStartedInThisRealm(id);
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.Invalid }]);

    const resolved = await verifyStuckTransactionsFromNode();

    expect(resolved).toBe(1);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[0]!.error).toBe(INVALID_NOTE_ERROR);
  });

  // FUNDS-2: `ProcessingAuthenticated` / `ProcessingUnauthenticated` used to fall
  // through verifyConsumeLanded's catch-all to 'not-landed', so this reaper
  // terminal-failed a claim whose submit had already reached the node. On a
  // Guardian account (the default) that window is routine: runGuardianPipeline
  // releases the WASM lock after submit()/apply() and only then runs a
  // multi-second service.sync(), during which the row is still
  // GeneratingTransaction and this reaper is free to read the note.
  it.each(['ProcessingAuthenticated', 'ProcessingUnauthenticated'])(
    'leaves a %s consume in progress even past the grace window (its submit already landed)',
    async noteState => {
      const longAgo = Math.floor(Date.now() / 1000) - 120;
      txStore.push({
        id: 'tx-1',
        type: 'consume',
        noteId: 'note-1',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        processingStartedAt: longAgo
      });
      const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
      mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState[noteState] }]);

      const resolved = await verifyStuckTransactionsFromNode();

      expect(resolved).toBe(0);
      expect(txStore[0]!.status).toBe(ITransactionStatus.GeneratingTransaction);
      expect(txStore[0]!.error).toBeUndefined();
    }
  );

  it('skips claimable notes that are still inside the processing grace window', async () => {
    txStore.push({
      id: 'tx-1',
      type: 'consume',
      noteId: 'note-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      processingStartedAt: Math.floor(Date.now() / 1000)
    });
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.Committed }]);
    const resolved = await verifyStuckTransactionsFromNode();
    expect(resolved).toBe(0);
    expect(txStore[0]!.status).toBe(ITransactionStatus.GeneratingTransaction);
  });

  it('continues past errors thrown by getInputNoteDetails', async () => {
    txStore.push({
      id: 'tx-1',
      type: 'consume',
      noteId: 'note-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    mockGetInputNoteDetails.mockRejectedValueOnce(new Error('rpc down'));
    const resolved = await verifyStuckTransactionsFromNode();
    expect(resolved).toBe(0);
  });

  // FUNDS-B: `ConsumedExternal` means the note's nullifier is on chain but the
  // consuming transaction was NOT this client's — a recallable P2IDE the SENDER
  // recalled lands in exactly that state, as does losing a race to another consumer
  // of the same public note. The reaper used to accept it alongside 'landed-local'
  // and write Completed / 'Received', so Bob's history claimed he received funds
  // Alice took back. It must never do that, and this is not a low-exposure path: it
  // is the ONLY consume reconciler that runs on mobile and desktop (useClaimNotes
  // polls it every 3s and returns early on isExtension(), while
  // tryCompleteKilledConsume fires only on the Chrome-offscreen abort error).
  it('never marks a ConsumedExternal note Received — it is consumed by someone, not provably us', async () => {
    txStore.push({
      id: 'tx-ext',
      type: 'consume',
      noteId: 'note-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      // FRESH — inside the grace window, so the funds-safe outcome is "leave it".
      processingStartedAt: Math.floor(Date.now() / 1000)
    });
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.ConsumedExternal }]);

    const resolved = await verifyStuckTransactionsFromNode();

    expect(resolved).toBe(0);
    expect(txStore[0]!.status).not.toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.displayMessage).not.toBe('Received');
  });

  it('fails a ConsumedExternal consume past the grace window instead of completing it', async () => {
    // A false-Failed is the safe residual: a re-consume harmlessly collides on the
    // spent nullifier and the next sync reconciles the row. A false 'Received' is not.
    const { TRANSACTION_INTERRUPTED_ERROR } = require('./constants');
    const longAgo = Math.floor(Date.now() / 1000) - 120;
    txStore.push({
      id: 'tx-ext-stale',
      type: 'consume',
      noteId: 'note-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      processingStartedAt: longAgo
    });
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    mockGetInputNoteDetails.mockResolvedValueOnce([{ state: InputNoteState.ConsumedExternal }]);

    const resolved = await verifyStuckTransactionsFromNode();

    expect(resolved).toBe(1);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[0]!.error).toBe(TRANSACTION_INTERRUPTED_ERROR);
    expect(txStore[0]!.displayMessage).not.toBe('Received');
  });

  it('does NOT sync once per stuck consume — at most one sync per cycle (rides AutoSync)', async () => {
    // W2: verifyConsumeLanded syncs only when its caller asks (sync=true). The reaper
    // passes sync=false, so N stuck consumes must NOT trigger N syncs/cycle.
    const { InputNoteState } = require('@miden-sdk/miden-sdk/lazy');
    for (const id of ['s-1', 's-2', 's-3']) {
      txStore.push({
        id,
        type: 'consume',
        noteId: `note-${id}`,
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        processingStartedAt: Math.floor(Date.now() / 1000)
      });
    }
    // Committed-and-fresh → nothing resolves; the only thing under test is sync count.
    mockGetInputNoteDetails.mockResolvedValue([{ state: InputNoteState.Committed }]);
    await verifyStuckTransactionsFromNode();
    expect(mockSyncState.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

const mockGuardianProvider = {
  getAccounts: jest.fn(async () => []),
  getPublicKeyForCommitment: jest.fn(async () => ''),
  signWord: jest.fn(async () => '')
};

describe('safeGenerateTransactionsLoop', () => {
  it('returns idle when there are no queued transactions', async () => {
    const sign = jest.fn();
    const result = await safeGenerateTransactionsLoop(sign, false, mockGuardianProvider);
    expect(result).toBe('idle');
  });

  it('returns idle when navigator.locks.request reports the lock is unavailable', async () => {
    installNavigatorLocksMock(null); // null lock means "not available"
    const result = await safeGenerateTransactionsLoop(jest.fn(), false, mockGuardianProvider);
    expect(result).toBe('idle');
  });
});

describe('startBackgroundTransactionProcessing', () => {
  it('schedules a background loop and returns synchronously', () => {
    // We just verify it returns without throwing — the actual background work
    // happens in a fire-and-forget Promise we don't await.
    expect(() => startBackgroundTransactionProcessing(jest.fn(), false, mockGuardianProvider)).not.toThrow();
  });
});

describe('waitForConsumeTx', () => {
  it('rejects immediately when the AbortSignal is already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(waitForConsumeTx('tx-1', ctrl.signal)).rejects.toThrow(/Aborted/);
  });

  it('resolves with transactionId when liveQuery sees a Completed transaction', async () => {
    txStore.push({
      id: 'tx-1',
      status: ITransactionStatus.Completed,
      transactionId: 'on-chain-hash'
    });
    const result = await waitForConsumeTx('tx-1');
    expect(result).toBe('on-chain-hash');
  });

  it('rejects when the transaction is not found', async () => {
    await expect(waitForConsumeTx('ghost')).rejects.toThrow(/not found/);
  });

  it('rejects when the transaction has Failed status', async () => {
    txStore.push({
      id: 'tx-1',
      status: ITransactionStatus.Failed
    });
    await expect(waitForConsumeTx('tx-1')).rejects.toThrow(/failed/);
  });
});

describe('waitForTransactionCompletion', () => {
  it('resolves with errorMessage when transaction is not found', async () => {
    const res = await waitForTransactionCompletion('ghost');
    expect(res).toEqual({ errorMessage: 'Transaction not found' });
  });

  it('resolves with errorMessage when transaction Failed', async () => {
    txStore.push({ id: 'tx-1', status: ITransactionStatus.Failed, error: 'oops' });
    const res = await waitForTransactionCompletion('tx-1');
    expect(res).toEqual({ errorMessage: 'oops' });
  });
});

describe('completeConsumeTransaction', () => {
  function fakeAccountId(label: string) {
    return label;
  }

  function fakeNote(opts: { senderId: string; faucetId: string; amount: bigint; noteType?: number }) {
    return {
      note: () => ({
        id: () => ({ toString: () => `note-${opts.faucetId}-${opts.amount}` }),
        metadata: () => ({
          sender: () => fakeAccountId(opts.senderId),
          noteType: () => opts.noteType ?? 0
        }),
        assets: () => ({
          fungibleAssets: () => [
            {
              faucetId: () => fakeAccountId(opts.faucetId),
              amount: () => opts.amount
            }
          ]
        })
      })
    };
  }

  it('marks the transaction as completed with the right faucet id and amount', async () => {
    txStore.push({
      id: 'tx-1',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      type: 'consume'
    });
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'on-chain-hash' }),
        inputNotes: () => ({
          notes: () => [fakeNote({ senderId: 'sender-1', faucetId: 'faucet-1', amount: 50n })]
        })
      }),
      serialize: () => new Uint8Array([1, 2, 3])
    } as any;
    await completeConsumeTransaction('tx-1', txResult);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    // The values, not merely their presence: `toBeDefined()` alone passes
    // against a hardcoded faucet id and a dropped amount, which is exactly the
    // pair this test's name claims to protect.
    expect(txStore[0]!.faucetId).toBe('faucet-1');
    expect(txStore[0]!.amount).toBe(50n);
  });

  it('sums every consumed asset for the displayed faucet in a batch', async () => {
    txStore.push({
      id: 'tx-batch',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      type: 'consume'
    });
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'on-chain-hash' }),
        inputNotes: () => ({
          notes: () => [
            fakeNote({ senderId: 'sender-1', faucetId: 'faucet-1', amount: 50n }),
            fakeNote({ senderId: 'sender-1', faucetId: 'faucet-1', amount: 25n })
          ]
        })
      }),
      serialize: () => new Uint8Array([1, 2, 3])
    } as any;

    await completeConsumeTransaction('tx-batch', txResult);

    expect(txStore[0]!.amount).toBe(75n);
  });

  // The completed row is what history, the details card and the receipt read, so
  // these fields have to describe the whole batch — the queue-time estimate the
  // ConsumeTransaction constructor wrote only sees the first asset of each note.
  function fakeMultiAssetNote(opts: { assets: Array<[string, bigint]>; noteType?: string | number }) {
    return {
      note: () => ({
        id: () => ({ toString: () => 'multi-asset-note' }),
        metadata: () => ({
          sender: () => 'sender-1',
          noteType: () => opts.noteType ?? 0
        }),
        assets: () => ({
          fungibleAssets: () =>
            opts.assets.map(([faucetId, amount]) => ({ faucetId: () => faucetId, amount: () => amount }))
        })
      })
    };
  }

  function resultOf(notes: unknown[]) {
    return {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'on-chain-hash' }),
        inputNotes: () => ({ notes: () => notes })
      }),
      serialize: () => new Uint8Array([1, 2, 3])
    } as any;
  }

  it('records a per-faucet total for every asset the batch swept up', async () => {
    txStore.push({
      id: 'tx-multi',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      type: 'consume'
    });

    await completeConsumeTransaction(
      'tx-multi',
      resultOf([
        fakeNote({ senderId: 'sender-1', faucetId: 'faucet-1', amount: 50n }),
        fakeNote({ senderId: 'sender-1', faucetId: 'faucet-2', amount: 10n }),
        fakeNote({ senderId: 'sender-1', faucetId: 'faucet-1', amount: 25n })
      ])
    );

    expect(txStore[0]!.assetTotals).toEqual([
      { faucetId: 'faucet-1', amount: 75n },
      { faucetId: 'faucet-2', amount: 10n }
    ]);
    // `amount` stays the displayed faucet's entry in that list.
    expect(txStore[0]!.faucetId).toBe('faucet-1');
    expect(txStore[0]!.amount).toBe(75n);
  });

  it('counts every asset inside a single note, not just its first', async () => {
    txStore.push({
      id: 'tx-fat-note',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      type: 'consume'
    });

    await completeConsumeTransaction(
      'tx-fat-note',
      resultOf([
        fakeMultiAssetNote({
          assets: [
            ['faucet-1', 5n],
            ['faucet-2', 7n]
          ]
        })
      ])
    );

    expect(txStore[0]!.assetTotals).toEqual([
      { faucetId: 'faucet-1', amount: 5n },
      { faucetId: 'faucet-2', amount: 7n }
    ]);
  });

  it('reports the note type of a uniform batch and nothing for a mixed one', async () => {
    txStore.push({
      id: 'tx-uniform',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      type: 'consume'
    });
    await completeConsumeTransaction(
      'tx-uniform',
      resultOf([
        fakeMultiAssetNote({ assets: [['faucet-1', 1n]], noteType: 'public' }),
        fakeMultiAssetNote({ assets: [['faucet-1', 1n]], noteType: 'public' })
      ])
    );
    expect(txStore[0]!.noteType).toBe('public');

    txStore.length = 0;
    txStore.push({
      id: 'tx-mixed',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      type: 'consume'
    });
    await completeConsumeTransaction(
      'tx-mixed',
      resultOf([
        fakeMultiAssetNote({ assets: [['faucet-1', 1n]], noteType: 'public' }),
        fakeMultiAssetNote({ assets: [['faucet-1', 1n]], noteType: 'private' })
      ])
    );
    // Labelling a mixed batch by its first note would also drag it onto the
    // private-note delivery path further down `completeConsumeTransaction`.
    expect(txStore[0]!.noteType).toBeUndefined();
  });

  it('throws when the executed transaction has no input notes', async () => {
    txStore.push({ id: 'tx-1', status: ITransactionStatus.GeneratingTransaction, initiatedAt: 100 });
    const txResult = {
      executedTransaction: () => ({
        inputNotes: () => ({ notes: () => [] })
      })
    } as any;
    await expect(completeConsumeTransaction('tx-1', txResult)).rejects.toThrow(/no input notes/);
  });

  // A note with no fungible asset (a Miden Name NFA delivery) completes. It has
  // no faucet and no amount.
  const nonFungibleResult = () =>
    ({
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        inputNotes: () => ({
          notes: () => [
            {
              note: () => ({
                id: () => ({ toString: () => 'registry-note' }),
                metadata: () => ({ sender: () => 'registry', noteType: () => 0 }),
                assets: () => ({ fungibleAssets: () => [], nonFungibleAssets: () => [{}] })
              })
            }
          ]
        })
      }),
      serialize: () => new Uint8Array([9])
    }) as any;

  it('completes a consume whose note has no fungible assets, with no amount', async () => {
    txStore.push({
      id: 'tx-1',
      type: 'consume',
      accountId: 'acc-1',
      faucetId: '',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    await completeConsumeTransaction('tx-1', nonFungibleResult());
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.amount).toBeUndefined();
    expect(txStore[0]!.faucetId).toBeUndefined();
    expect(txStore[0]!.assetTotals).toEqual([]);
    expect(txStore[0]!.displayMessage).toBe('Received');
    expect(txStore[0]!.secondaryAccountId).toBe('registry');
  });

  it('labels a Miden Name claim "Name received" and moves the register row to owned', async () => {
    txStore.push(
      {
        id: 'reg-1',
        type: 'register-name',
        accountId: 'acc-1',
        status: ITransactionStatus.Completed,
        initiatedAt: 90,
        extraInputs: { label: 'alice', phase: 'claiming', phaseUpdatedAt: 1 }
      },
      {
        id: 'tx-1',
        type: 'consume',
        accountId: 'acc-1',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        extraInputs: { midenNameClaim: { label: 'alice', registerTxId: 'reg-1' } }
      }
    );
    await completeConsumeTransaction('tx-1', nonFungibleResult());
    const consumeRow = txStore.find(row => row.id === 'tx-1');
    const registerRow = txStore.find(row => row.id === 'reg-1');
    expect(consumeRow.status).toBe(ITransactionStatus.Completed);
    expect(consumeRow.displayMessage).toBe('Name received');
    expect(consumeRow.amount).toBeUndefined();
    expect(registerRow.extraInputs.phase).toBe('owned');
  });

  function failedNameClaim() {
    const registration = {
      id: 'reg-1',
      type: 'register-name',
      accountId: 'acc-1',
      status: ITransactionStatus.Completed,
      initiatedAt: 90,
      extraInputs: {
        network: getEffectiveNetworkName(),
        label: 'alice',
        phase: 'failed',
        phaseUpdatedAt: 1,
        failure: 'claim-failed',
        lastError: 'interrupted',
        deliveryNoteId: '0xdelivery',
        claimTxId: 'tx-1',
        claimAttempts: 2
      }
    };
    const consume: ITransaction = {
      id: 'tx-1',
      type: 'consume',
      accountId: registration.accountId,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      displayIcon: 'RECEIVE',
      noteId: '0xDELIVERY',
      extraInputs: { midenNameClaim: { label: 'Alice.miden', registerTxId: registration.id } }
    };
    return { registration, consume };
  }

  it('recovers an exact linked failed Miden Name claim when its existing consume completes', async () => {
    const { registration, consume } = failedNameClaim();
    txStore.push(registration, consume);

    await completeConsumeTransaction(consume.id, nonFungibleResult());

    expect(consume.status).toBe(ITransactionStatus.Completed);
    expect(registration.extraInputs).toMatchObject({ phase: 'owned', claimAttempts: 2, claimTxId: 'tx-1' });
    expect(registration.extraInputs).not.toHaveProperty('failure');
    expect(registration.extraInputs).not.toHaveProperty('lastError');
    await expect(bindMidenNameClaimRegistration(registration.id, consume.id, 'manual')).resolves.toBe(false);
    expect(registration.extraInputs.phase).toBe('owned');
  });

  it('only binds a queued consume on manual retry', async () => {
    const { registration, consume } = failedNameClaim();
    consume.status = ITransactionStatus.Queued;
    txStore.push(registration, consume);

    await expect(bindMidenNameClaimRegistration(registration.id, consume.id, 'completed')).resolves.toBe(false);
    expect(registration.extraInputs.phase).toBe('failed');
    await expect(bindMidenNameClaimRegistration(registration.id, consume.id, 'manual')).resolves.toBe(true);
    expect(registration.extraInputs).toMatchObject({ phase: 'claiming', claimAttempts: 2, claimTxId: consume.id });
  });

  it('requires the existing claim id for automatic recovery of a completed consume', async () => {
    const { registration, consume } = failedNameClaim();
    registration.extraInputs.claimTxId = 'older';
    consume.status = ITransactionStatus.Completed;
    txStore.push(registration, consume);

    await expect(bindMidenNameClaimRegistration(registration.id, consume.id, 'completed')).resolves.toBe(false);
    expect(registration.extraInputs.phase).toBe('failed');
    await expect(bindMidenNameClaimRegistration(registration.id, consume.id, 'manual')).resolves.toBe(true);
    expect(registration.extraInputs).toMatchObject({ phase: 'owned', claimTxId: consume.id });
  });

  it.each([
    ['different account', { accountId: 'acc-2' }],
    ['missing note membership', { noteId: '0xother' }],
    ['batch excludes the legacy scalar', { noteIds: ['0xother'] }],
    ['different label', { extraInputs: { midenNameClaim: { label: 'bob', registerTxId: 'reg-1' } } }],
    ['different registration', { extraInputs: { midenNameClaim: { label: 'alice', registerTxId: 'reg-2' } } }],
    ['failed without pending verdict', { status: ITransactionStatus.Failed }],
    ['restored consume', { restoredFromBackup: true }],
    [
      'batch link belongs to another note',
      {
        noteId: '0xa',
        noteIds: ['0xa', '0xb', '0xdelivery'],
        extraInputs: { midenNameClaims: { '0xb': { label: 'alice', registerTxId: 'reg-1' } } }
      }
    ]
  ] as const)('refuses a failed Miden Name claim binding with %s', async (_reason, overrides) => {
    const { registration, consume } = failedNameClaim();
    txStore.push(registration, { ...consume, ...overrides });

    await expect(bindMidenNameClaimRegistration(registration.id, consume.id, 'manual')).resolves.toBe(false);
    expect(registration.extraInputs).toMatchObject({ phase: 'failed', failure: 'claim-failed', claimTxId: 'tx-1' });
  });

  it('does not reopen a non-retryable registration failure', async () => {
    const { registration, consume } = failedNameClaim();
    registration.extraInputs.failure = 'taken';
    txStore.push(registration, consume);

    await expect(bindMidenNameClaimRegistration(registration.id, consume.id, 'manual')).resolves.toBe(false);
    expect(registration.extraInputs).toMatchObject({ phase: 'failed', failure: 'taken' });
  });

  it('completes a Miden Name claim even when the register row is missing', async () => {
    txStore.push({
      id: 'tx-1',
      type: 'consume',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      extraInputs: { midenNameClaim: { label: 'alice', registerTxId: 'missing' } }
    });
    await completeConsumeTransaction('tx-1', nonFungibleResult());
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.displayMessage).toBe('Name received');
  });

  it('labels a batch Miden Name claim "Name received" and moves every linked register row in midenNameClaims to owned', async () => {
    txStore.push(
      {
        id: 'reg-1',
        type: 'register-name',
        accountId: 'acc-1',
        status: ITransactionStatus.Completed,
        initiatedAt: 90,
        extraInputs: { label: 'alice', phase: 'claiming', phaseUpdatedAt: 1 }
      },
      {
        id: 'reg-2',
        type: 'register-name',
        accountId: 'acc-1',
        status: ITransactionStatus.Completed,
        initiatedAt: 91,
        extraInputs: { label: 'bob', phase: 'claiming', phaseUpdatedAt: 1 }
      },
      {
        id: 'tx-batch',
        type: 'consume',
        accountId: 'acc-1',
        noteId: '0xa',
        noteIds: ['0xa', '0xb'],
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        extraInputs: {
          midenNameClaims: {
            '0xa': { label: 'alice', registerTxId: 'reg-1' },
            '0xb': { label: 'bob', registerTxId: 'reg-2' }
          }
        }
      }
    );
    await completeConsumeTransaction('tx-batch', nonFungibleResult());
    expect(txStore.find(row => row.id === 'tx-batch')?.displayMessage).toBe('Name received');
    expect(txStore.find(row => row.id === 'reg-1')?.extraInputs.phase).toBe('owned');
    expect(txStore.find(row => row.id === 'reg-2')?.extraInputs.phase).toBe('owned');
  });
});

describe('cancelTransaction error variants', () => {
  it('handles non-Error reasons by stringifying them', async () => {
    txStore.push({ id: 'tx-1', status: ITransactionStatus.Queued, initiatedAt: 100 });
    await cancelTransaction(txStore[0] as Transaction, { code: 1, message: 'oops' });
    expect(txStore[0]!.error).toContain('object Object');
  });
});

// A result whose handles stop answering once `replace()` runs, as after a wait that replaced the client: each later read
// is recorded and throws.
const replaceableResult = (outputNotes: unknown[]) => {
  const lateReads: string[] = [];
  let replaced = false;
  const answer =
    <T>(name: string, read: () => T) =>
    () => {
      if (replaced) {
        lateReads.push(name);
        throw new Error('null pointer passed to rust');
      }
      return read();
    };
  const result = {
    executedTransaction: answer('executedTransaction', () => ({
      id: answer('id', () => ({ toHex: answer('toHex', () => 'h') })),
      outputNotes: answer('outputNotes', () => ({ notes: () => outputNotes })),
      inputNotes: answer('inputNotes', () => ({ notes: () => [] }))
    })),
    serialize: answer('serialize', () => new Uint8Array([1]))
  };
  return { result, lateReads, replace: () => (replaced = true) };
};

describe('completeCustomTransaction', () => {
  let mockSendPrivateNote: jest.Mock;
  let mockWaitForCommit: jest.Mock;

  beforeEach(() => {
    txStore.push({
      id: 'tx-cct',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    mockSendPrivateNote = jest.fn(async () => {});
    mockWaitForCommit = jest.fn(async () => {});
    // Mutate the live mock module so completeCustomTransaction's
    // getMidenClient call returns a stub with the WASM methods it needs.
    const sdk = require('../sdk/miden-client');
    sdk.getMidenClient = async () => ({
      waitForTransactionCommit: mockWaitForCommit,
      sendPrivateNote: mockSendPrivateNote
    });
    _gh.__noteTypeForTest = 'private';
  });

  afterEach(() => {
    _gh.__noteTypeForTest = 'public';
  });

  it('processes private output notes by sending them via the WASM client', async () => {
    const fakeNote = {
      id: () => ({ toString: () => '0xnote' }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => ({ valid: true }) as any
    };
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [fakeNote] })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);
    expect(mockSendPrivateNote).toHaveBeenCalled();
    expect(mockWaitForCommit).toHaveBeenCalled();
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('handles sendPrivateNote rejections gracefully and still marks the tx complete', async () => {
    mockSendPrivateNote.mockRejectedValueOnce(new Error('transport down'));
    const fakeNote = {
      id: () => ({ toString: () => '0xnote' }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => ({}) as any
    };
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [fakeNote] })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('skips notes whose intoFull returns undefined', async () => {
    const fakeNote = {
      id: () => ({ toString: () => '0xnote' }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => undefined
    };
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [fakeNote] })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);
    expect(mockSendPrivateNote).not.toHaveBeenCalled();
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('skips notes whose intoFull throws', async () => {
    const fakeNote = {
      id: () => ({ toString: () => '0xnote' }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => {
        throw new Error('boom');
      }
    };
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [fakeNote] })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);
    expect(mockSendPrivateNote).not.toHaveBeenCalled();
  });

  it('handles transactions without secondaryAccountId by skipping the note', async () => {
    txStore[0]!.secondaryAccountId = undefined;
    const fakeNote = {
      id: () => ({ toString: () => '0xnote' }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => ({}) as any
    };
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [fakeNote] })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);
    expect(mockSendPrivateNote).not.toHaveBeenCalled();
  });

  it('skips public notes entirely', async () => {
    _gh.__noteTypeForTest = 'public';
    const fakeNote = {
      metadata: () => ({ noteType: () => 'public' }),
      intoFull: () => ({}) as any
    };
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [fakeNote] })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);
    expect(mockSendPrivateNote).not.toHaveBeenCalled();
  });

  it('records only the private note as owed a relay when a public note rides along', async () => {
    // `outputNoteIds` lists both, so without this the sweep cannot tell which id its verdict is about.
    const note = (id: string, noteType: string) => ({
      id: () => ({ toString: () => id }),
      metadata: () => ({ noteType: () => noteType }),
      intoFull: () => ({}) as any
    });
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [note('0xpublic', 'public'), note('0xprivate', 'private')] })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);
    expect(mockSendPrivateNote).toHaveBeenCalledTimes(1);
    expect(txStore[0]!.relayNoteIds).toEqual(['0xprivate']);
  });

  it('still counts a private note it could not convert as owed a relay', async () => {
    // The row's label and state cover this note too, so a verdict on the other one must not speak for it.
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    const note = (id: string, full: unknown) => ({
      id: () => ({ toString: () => id }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => full
    });
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [note('0xsent', {}), note('0xunconvertible', undefined)] })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);
    errSpy.mockRestore();
    expect(mockSendPrivateNote).toHaveBeenCalledTimes(1);
    expect(txStore[0]!.relayNoteIds).toEqual(['0xsent', '0xunconvertible']);
    // No push can carry it either, since the sweep re-pushes from the same output note record.
    expect(txStore[0]!.relayDeadNoteIds).toEqual(['0xunconvertible']);
  });

  it('records the recipient the relay used, not the sender a consume reading puts in its place', async () => {
    jest
      .requireMock('../activity/helpers')
      .interpretTransactionResult.mockImplementationOnce((tx: any) =>
        Object.assign(tx, { type: 'consume', secondaryAccountId: 'sender', displayMessage: 'Received' })
      );
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({
          notes: () => [
            {
              id: () => ({ toString: () => '0xprivate' }),
              metadata: () => ({ noteType: () => 'private' }),
              intoFull: () => ({}) as any
            }
          ]
        })
      })
    } as any;
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, txResult);

    expect(mockSendPrivateNote).toHaveBeenCalledWith({}, 'acc-2');
    expect(txStore[0]).toMatchObject({ secondaryAccountId: 'sender', relayRecipientId: 'acc-2' });
  });

  it('records the interpreted result a custom transaction read before its commit wait', async () => {
    const { result, lateReads, replace } = replaceableResult([
      {
        id: () => ({ toString: () => '0xprivate' }),
        metadata: () => ({ noteType: () => 'private' }),
        intoFull: () => ({}) as any
      }
    ]);
    jest
      .requireMock('../activity/helpers')
      .interpretTransactionResult.mockImplementationOnce((tx: any, landed: typeof result) => ({
        ...tx,
        transactionId: landed.executedTransaction().id().toHex(),
        resultBytes: landed.serialize()
      }));
    mockWaitForCommit.mockImplementationOnce(async () => {
      replace();
    });
    const { completeCustomTransaction } = require('./index');
    await completeCustomTransaction(txStore[0]!, result);

    expect(mockWaitForCommit).toHaveBeenCalledWith('h');
    expect(mockSendPrivateNote).toHaveBeenCalledWith({}, 'acc-2');
    expect(txStore[0]).toMatchObject({
      status: ITransactionStatus.Completed,
      transactionId: 'h',
      resultBytes: new Uint8Array([1]),
      noteDelivery: 'relayed'
    });
    expect(lateReads).toEqual([]);
  });

  const twoPrivateNotes = () =>
    ({
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({
          notes: () =>
            ['0xa', '0xb'].map(id => ({
              id: () => ({ toString: () => id }),
              metadata: () => ({ noteType: () => 'private' }),
              intoFull: () => ({ id })
            }))
        })
      })
    }) as any;

  // A pipeline that never reaches its terminal write leaves only the pending stamp, so the stamp has to name what the
  // sweep re-pushes and to whom.
  it('names the notes it owes and their recipient in the pending stamp, before the commit wait', async () => {
    let enterWait: () => void = () => {};
    const waiting = new Promise<void>(resolve => {
      enterWait = resolve;
    });
    let releaseWait: () => void = () => {};
    mockWaitForCommit.mockImplementationOnce(() => {
      enterWait();
      return new Promise<void>(resolve => {
        releaseWait = resolve;
      });
    });
    const { completeCustomTransaction } = require('./index');
    const completing = completeCustomTransaction(txStore[0]!, twoPrivateNotes());

    await waiting;
    expect(txStore[0]).toMatchObject({
      noteDelivery: 'pending',
      relayNoteIds: ['0xa', '0xb'],
      relayRecipientId: 'acc-2'
    });

    releaseWait();
    await completing;
  });

  // Cancel or the stuck-row reaper can fail the row while its relays run; the terminal write then throws, and only
  // what each relay persisted on its own is left.
  it('keeps an acknowledgement each relay persisted when the terminal write throws', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    mockSendPrivateNote.mockRejectedValueOnce(new Error('transport down')).mockImplementationOnce(async () => {
      txStore[0]!.status = ITransactionStatus.Failed;
    });
    const { completeCustomTransaction } = require('./index');

    await expect(completeCustomTransaction(txStore[0]!, twoPrivateNotes())).rejects.toThrow('finalized');
    errSpy.mockRestore();

    expect(txStore[0]!.relayAckedNoteIds).toEqual(['0xb']);
  });
});

describe('completeSendTransaction relay acknowledgement', () => {
  it('records the note the transport acknowledged', async () => {
    txStore.push({
      id: 'tx-send',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      noteType: NoteTypeEnum.Private,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const sdk = require('../sdk/miden-client');
    const originalGetMidenClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      waitForTransactionCommit: jest.fn(async () => {}),
      sendPrivateNote: jest.fn(async () => {})
    });
    const fullNote = {
      id: () => ({ toString: () => '0xsent' }),
      metadata: () => ({ noteType: () => 'private' })
    };
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({
          notes: () => [{ metadata: () => ({ noteType: () => 'private' }), intoFull: () => fullNote }]
        })
      }),
      serialize: () => new Uint8Array([1])
    } as any;
    const { completeSendTransaction } = require('./index');

    try {
      await completeSendTransaction(txStore[0]!, txResult);
    } finally {
      sdk.getMidenClient = originalGetMidenClient;
    }

    expect(txStore[0]).toMatchObject({ noteDelivery: 'relayed', relayAckedNoteIds: ['0xsent'] });
  });

  it('records the id, bytes and fee a private send read before its commit wait, not after it', async () => {
    txStore.push({
      id: 'tx-send-read-first',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      noteType: NoteTypeEnum.Private,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const fullNote = {
      id: () => ({ toString: () => '0xsent' }),
      metadata: () => ({ noteType: () => 'private' })
    };
    const { result, lateReads, replace } = replaceableResult([
      { metadata: () => ({ noteType: () => 'private' }), intoFull: () => fullNote }
    ]);
    const waitForTransactionCommit = jest.fn(async (_id: string) => {
      replace();
    });
    const sendPrivateNote = jest.fn(async () => {});
    const sdk = require('../sdk/miden-client');
    const originalGetMidenClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({ waitForTransactionCommit, sendPrivateNote });
    const { completeSendTransaction } = require('./index');

    try {
      await completeSendTransaction(txStore[0]!, result);
    } finally {
      sdk.getMidenClient = originalGetMidenClient;
    }

    expect(waitForTransactionCommit).toHaveBeenCalledWith('h');
    expect(sendPrivateNote).toHaveBeenCalledWith(fullNote, 'acc-2');
    expect(txStore[0]).toMatchObject({
      status: ITransactionStatus.Completed,
      transactionId: 'h',
      resultBytes: new Uint8Array([1]),
      noteDelivery: 'relayed'
    });
    expect(lateReads).toEqual([]);
  });
});

describe('landed tail catches', () => {
  const retire = jest.fn();
  let restoreRetirement: (() => void) | undefined;

  beforeEach(() => {
    restoreRetirement = installLandedTrapRetirement(retire);
  });

  afterEach(() => {
    restoreRetirement?.();
  });

  const userNote = (full: Record<string, unknown>) => ({
    metadata: () => ({ tag: () => ({ asU32: () => 0 }) }),
    intoFull: () => full
  });

  const sendResult = (notes: unknown[], idHex: () => string = () => 'h') => ({
    executedTransaction: () => ({
      id: () => ({ toHex: idHex }),
      outputNotes: () => ({ notes: () => notes })
    }),
    serialize: () => new Uint8Array([1])
  });

  it('completeSendTransaction rejects when the Completed write rejects', async () => {
    txStore.push({
      id: 'tx-send-completed-write',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.Failed,
      initiatedAt: 100
    });
    const { completeSendTransaction } = require('./index');
    await expect(
      completeSendTransaction(
        txStore[0],
        sendResult([
          userNote({
            id: () => ({ toString: () => '0xsent' }),
            metadata: () => ({ noteType: () => 'public' })
          })
        ])
      )
    ).rejects.toThrow(/finalized/);
  });

  it('a private-send metadata trap retires the landed client', async () => {
    const rowId = 'tx-send-metadata-trap';
    txStore.push({
      id: rowId,
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const trap = new WebAssembly.RuntimeError('note-type');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { completeSendTransaction } = require('./index');
      await completeSendTransaction(
        txStore[0],
        sendResult([
          userNote({
            id: () => ({ toString: () => '0xmeta' }),
            metadata: () => ({
              noteType: () => {
                throw trap;
              }
            })
          })
        ])
      );
    } finally {
      warn.mockRestore();
    }

    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(trap, rowId);
    expect(txStore[0]).toMatchObject({ status: ITransactionStatus.Completed });
    expect(txStore[0]!.noteDelivery).toBeUndefined();
  });

  it('a pending-delivery id trap retires the landed client and the relay still runs', async () => {
    const rowId = 'tx-send-pending-trap';
    txStore.push({
      id: rowId,
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      noteType: NoteTypeEnum.Private,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const trap = new WebAssembly.RuntimeError('pending-id');
    let hexCalls = 0;
    const sdk = require('../sdk/miden-client');
    const originalGetMidenClient = sdk.getMidenClient;
    const sendPrivateNote = jest.fn(async () => undefined);
    sdk.getMidenClient = async () => ({
      waitForTransactionCommit: jest.fn(async () => undefined),
      sendPrivateNote
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { completeSendTransaction } = require('./index');
      await completeSendTransaction(
        txStore[0],
        sendResult([userNote({ id: () => ({ toString: () => '0xsent' }) })], () => {
          hexCalls += 1;
          if (hexCalls === 1) throw trap;
          return 'h';
        })
      );
    } finally {
      sdk.getMidenClient = originalGetMidenClient;
      warn.mockRestore();
    }

    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(trap, rowId);
    expect(sendPrivateNote).toHaveBeenCalledTimes(1);
  });

  // The fallback id read throws as the kept one did, so only a record built from the kept values names the note.
  it('a private send whose every id read throws records the note it owes before its relay, and a failed relay keeps it owed', async () => {
    const rowId = 'tx-send-id-reads-throw';
    txStore.push({
      id: rowId,
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      noteType: NoteTypeEnum.Private,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const trap = new WebAssembly.RuntimeError('id');
    const sdk = require('../sdk/miden-client');
    const originalGetMidenClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      waitForTransactionCommit: jest.fn(async () => undefined),
      sendPrivateNote: jest.fn(async () => {
        throw new Error('transport down');
      })
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { completeSendTransaction } = require('./index');
      await expect(
        completeSendTransaction(
          txStore[0],
          sendResult([userNote({ id: () => ({ toString: () => '0xsent' }) })], () => {
            throw trap;
          })
        )
      ).rejects.toBe(trap);
    } finally {
      sdk.getMidenClient = originalGetMidenClient;
      warn.mockRestore();
      error.mockRestore();
    }

    expect(txStore[0]).toMatchObject({ outputNoteIds: ['0xsent'], noteDelivery: 'undelivered' });
  });

  it.each([
    ['serialize', 'rhk-serialize-trap'],
    ['the transaction id', 'rhk-id-trap']
  ])(
    'a replace-hot-key trap reading %s retires once and the committed rotation is Completed',
    async (read, account) => {
      const tx = new ReplaceHotKeyTransaction(account, false);
      tx.extraInputs = { newHotPublicKey: 'new-hot-pub' };
      txStore.push({
        id: tx.id,
        type: 'replace-hot-key',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100,
        // Skips the failure report, which reads a platform helper this file's mock does not provide.
        restoredFromBackup: true
      });
      const trap = new WebAssembly.RuntimeError(read);
      const result = {
        executedTransaction: () => ({
          id: () =>
            read === 'serialize'
              ? { toHex: () => 'hex' }
              : (() => {
                  throw trap;
                })(),
          outputNotes: () => ({ notes: () => [] })
        }),
        serialize: () => {
          throw trap;
        }
      };
      const swapHotKey = jest.fn(async () => undefined);
      const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const { completeReplaceHotKeyTransaction } = require('./index');
        await completeReplaceHotKeyTransaction(
          tx,
          result,
          { getAccounts: async () => [{ publicKey: account }], swapHotKey },
          {}
        );
      } finally {
        err.mockRestore();
        warn.mockRestore();
      }

      expect(retire).toHaveBeenCalledTimes(1);
      expect(retire).toHaveBeenCalledWith(trap, tx.id);
      expect(swapHotKey).toHaveBeenCalledTimes(1);
      const row = txStore.find(entry => entry.id === tx.id)!;
      expect(row).toMatchObject({ status: ITransactionStatus.Completed, displayMessage: 'Everyday key rotated' });
      expect(row.transactionId).toBeUndefined();
      expect(row.resultBytes).toBeUndefined();
    }
  );

  it('retires when a guardian switch cannot read its result and still completes without those fields', async () => {
    const tx = new SwitchGuardianTransaction('acc-sw', 'https://new.guardian', false);
    txStore.push({
      id: tx.id,
      type: 'switch-guardian',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const trap = new WebAssembly.RuntimeError('executed');
    let reads = 0;
    const result = {
      executedTransaction: () => {
        reads += 1;
        if (reads === 1) throw trap;
        return {
          id: () => ({ toHex: () => 'hex' }),
          outputNotes: () => ({ notes: () => [] })
        };
      },
      serialize: () => new Uint8Array([4])
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { completeSwitchGuardianTransaction } = require('./index');
      await completeSwitchGuardianTransaction(
        tx,
        result,
        { finalizeGuardianSwitch: async () => undefined },
        { getAccounts: async () => [{ publicKey: 'acc-sw' }], setGuardianEndpoint: async () => undefined }
      );
    } finally {
      warn.mockRestore();
    }

    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(trap, tx.id);
    const row = txStore.find(stored => stored.id === tx.id);
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.transactionId).toBeUndefined();
    expect(row.resultBytes).toBeUndefined();
  });

  it('stays Completed when consume tagging metadata traps and retires the landed client', async () => {
    const rowId = 'tx-consume-tag-trap';
    txStore.push({
      id: rowId,
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      type: 'consume'
    });
    const trap = new WebAssembly.RuntimeError('tag-metadata');
    let metadataReads = 0;
    const note = () => ({
      id: () => ({ toString: () => 'note-1' }),
      metadata: () => {
        metadataReads += 1;
        if (metadataReads >= 3) throw trap;
        return { sender: () => 'sender-1', noteType: () => 1 };
      },
      assets: () => ({
        fungibleAssets: () => [{ faucetId: () => 'faucet-1', amount: () => 50n }]
      })
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await completeConsumeTransaction(rowId, {
        executedTransaction: () => ({
          id: () => ({ toHex: () => 'on-chain-hash' }),
          inputNotes: () => ({ notes: () => [{ note }] }),
          outputNotes: () => ({ notes: () => [] })
        }),
        serialize: () => new Uint8Array([1, 2, 3])
      } as any);
    } finally {
      warn.mockRestore();
    }

    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(trap, rowId);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('a private-send relay trap retires the landed client and labels the note undelivered', async () => {
    const rowId = 'tx-send-relay-trap';
    txStore.push({
      id: rowId,
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      noteType: NoteTypeEnum.Private,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const trap = new WebAssembly.RuntimeError('relay');
    const sdk = require('../sdk/miden-client');
    const originalGetMidenClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      waitForTransactionCommit: jest.fn(async () => undefined),
      sendPrivateNote: jest.fn(async () => {
        throw trap;
      })
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { completeSendTransaction } = require('./index');
      await completeSendTransaction(txStore[0], sendResult([userNote({ id: () => ({ toString: () => '0xsent' }) })]));
    } finally {
      sdk.getMidenClient = originalGetMidenClient;
      warn.mockRestore();
      error.mockRestore();
    }

    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(trap, rowId);
    expect(txStore[0]).toMatchObject({ status: ITransactionStatus.Completed, noteDelivery: 'undelivered' });
  });

  it('a private-send commit-wait trap retires the landed client and the relay still runs', async () => {
    const rowId = 'tx-send-commit-trap';
    txStore.push({
      id: rowId,
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'acc-2',
      noteType: NoteTypeEnum.Private,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const trap = new WebAssembly.RuntimeError('commit-wait');
    const sdk = require('../sdk/miden-client');
    const originalGetMidenClient = sdk.getMidenClient;
    const sendPrivateNote = jest.fn(async () => undefined);
    sdk.getMidenClient = async () => ({
      waitForTransactionCommit: jest.fn(async () => {
        throw trap;
      }),
      sendPrivateNote
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { completeSendTransaction } = require('./index');
      await completeSendTransaction(txStore[0], sendResult([userNote({ id: () => ({ toString: () => '0xsent' }) })]));
    } finally {
      sdk.getMidenClient = originalGetMidenClient;
      warn.mockRestore();
    }

    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(trap, rowId);
    expect(sendPrivateNote).toHaveBeenCalledTimes(1);
    expect(txStore[0]).toMatchObject({ status: ITransactionStatus.Completed, noteDelivery: 'relayed' });
  });

  describe('a custom transaction relaying private notes', () => {
    const privateNote = (full: unknown) => ({
      id: () => ({ toString: () => '0xnote' }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => full
    });
    const customResult = (notes: unknown[], idHex: () => string) => ({
      executedTransaction: () => ({
        id: () => ({ toHex: idHex }),
        outputNotes: () => ({ notes: () => notes })
      })
    });
    let waitForTransactionCommit: jest.Mock;
    let sendPrivateNote: jest.Mock;
    let originalGetMidenClient: unknown;

    beforeEach(() => {
      waitForTransactionCommit = jest.fn(async () => undefined);
      sendPrivateNote = jest.fn(async () => undefined);
      const sdk = require('../sdk/miden-client');
      originalGetMidenClient = sdk.getMidenClient;
      sdk.getMidenClient = async () => ({ waitForTransactionCommit, sendPrivateNote });
      _gh.__noteTypeForTest = 'private';
    });

    afterEach(() => {
      require('../sdk/miden-client').getMidenClient = originalGetMidenClient;
      _gh.__noteTypeForTest = 'public';
    });

    const run = async (rowId: string, result: unknown) => {
      txStore.push({
        id: rowId,
        type: 'execute',
        accountId: 'acc-1',
        secondaryAccountId: 'acc-2',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: 100
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const { completeCustomTransaction } = require('./index');
        await completeCustomTransaction(txStore[0]!, result);
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    };

    // The first id read is the pending-delivery record's; later reads answer.
    const trappingFirstId = (trap: WebAssembly.RuntimeError) => {
      let reads = 0;
      return () => {
        reads += 1;
        if (reads === 1) throw trap;
        return 'h';
      };
    };

    it('retires a trap from the pending-delivery id read, and still waits and relays', async () => {
      const trap = new WebAssembly.RuntimeError('pending-id');
      await run('tx-cct-pending-trap', customResult([privateNote({ valid: true })], trappingFirstId(trap)));

      expect(retire).toHaveBeenCalledTimes(1);
      expect(retire).toHaveBeenCalledWith(trap, 'tx-cct-pending-trap');
      expect(waitForTransactionCommit).toHaveBeenCalledTimes(1);
      expect(sendPrivateNote).toHaveBeenCalledTimes(1);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    });

    it('retires a trap from the commit wait, and still relays', async () => {
      const trap = new WebAssembly.RuntimeError('commit-wait');
      waitForTransactionCommit.mockRejectedValueOnce(trap);
      await run(
        'tx-cct-commit-trap',
        customResult([privateNote({ valid: true })], () => 'h')
      );

      expect(retire).toHaveBeenCalledTimes(1);
      expect(retire).toHaveBeenCalledWith(trap, 'tx-cct-commit-trap');
      expect(sendPrivateNote).toHaveBeenCalledTimes(1);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    });

    it('retires a trap from a relay, and labels the row undelivered', async () => {
      const trap = new WebAssembly.RuntimeError('relay');
      sendPrivateNote.mockRejectedValueOnce(trap);
      await run(
        'tx-cct-relay-trap',
        customResult([privateNote({ valid: true })], () => 'h')
      );

      expect(retire).toHaveBeenCalledTimes(1);
      expect(retire).toHaveBeenCalledWith(trap, 'tx-cct-relay-trap');
      expect(txStore[0]).toMatchObject({ status: ITransactionStatus.Completed, noteDelivery: 'undelivered' });
    });

    // The fallback id read throws as the kept one did, and so does each interpretation, which reads the id too: only a
    // record built from the kept values names the notes and their recipient.
    it('records which notes it owes and to whom before its relays when every id read throws', async () => {
      const trap = new WebAssembly.RuntimeError('id');
      const interpret = jest.requireMock('../activity/helpers').interpretTransactionResult as jest.Mock;
      const failedInterpretation = () => {
        throw trap;
      };
      interpret.mockImplementationOnce(failedInterpretation).mockImplementationOnce(failedInterpretation);
      sendPrivateNote.mockRejectedValueOnce(new Error('transport down'));

      await expect(
        run(
          'tx-cct-id-reads-throw',
          customResult([privateNote({ valid: true })], () => {
            throw trap;
          })
        )
      ).rejects.toBe(trap);

      expect(sendPrivateNote).toHaveBeenCalledTimes(1);
      expect(txStore[0]).toMatchObject({
        relayNoteIds: ['0xnote'],
        relayRecipientId: 'acc-2',
        noteDelivery: 'undelivered'
      });
    });

    it('retires a trap from the undelivered record when no note can be relayed', async () => {
      const trap = new WebAssembly.RuntimeError('undelivered-id');
      await run('tx-cct-undelivered-trap', customResult([privateNote(undefined)], trappingFirstId(trap)));

      expect(retire).toHaveBeenCalledTimes(1);
      expect(retire).toHaveBeenCalledWith(trap, 'tx-cct-undelivered-trap');
      expect(sendPrivateNote).not.toHaveBeenCalled();
      expect(txStore[0]).toMatchObject({ status: ITransactionStatus.Completed, noteDelivery: 'undelivered' });
    });
  });
});

describe('initiateConsumeTransactionFromId', () => {
  it('a live from-id row with known token-only assets ahead does not admit a later token-only claim', async () => {
    const context = jest.mocked(ClaimFee.readClaimFeeContext);
    context.mockResolvedValue({ vaultFeeAsset: 10000n, nativeAssetId: 'native-faucet', verificationBaseFee: 10000 });
    const summary = jest.spyOn(midenClientProxy, 'getInputNoteSummary').mockResolvedValue({
      noteType: 0,
      assets: [{ faucetId: 'token-faucet', amount: '7' }]
    });
    try {
      const id = await initiateConsumeTransactionFromId(
        'acc-1',
        'from-id-token',
        false,
        true,
        undefined,
        'bridge_reclaim'
      );
      const stored = txStore.find(row => row.id === id);
      expect(stored).toMatchObject({
        faucetId: '',
        amount: undefined,
        secondaryAccountId: '',
        consumedNotes: [{ id: 'from-id-token', faucetId: '', senderAddress: '' }]
      });
      context.mockResolvedValue({ vaultFeeAsset: 0n, nativeAssetId: 'native-faucet', verificationBaseFee: 10000 });
      const later: ConsumableNote = {
        id: 'later-token',
        faucetId: 'token-faucet',
        amount: '9',
        senderAddress: 'sender',
        isBeingClaimed: false,
        standardPayment: true,
        type: NoteTypeEnum.Public,
        carriesMoreAssets: false
      };

      await expect(queueConsumeNotes('acc-1', [later])).rejects.toBeInstanceOf(ClaimFee.ClaimFeeRefusedError);
      expect(txStore).toHaveLength(1);
      expect(Reflect.get(stored.consumedNotes[0], 'feeAssets')).toEqual([{ faucetId: 'token-faucet', amount: 7n }]);
    } finally {
      context.mockImplementation(jest.requireActual('./claim-fee').readClaimFeeContext);
      summary.mockRestore();
    }
  });

  it('from-id refuses known token-only assets but admits native and unknown assets without changing display fields', async () => {
    const ACCOUNT = 'acc-1';
    const nativeId = 'native-faucet';
    const tokenId = 'token-faucet';
    const context = jest.mocked(ClaimFee.readClaimFeeContext).mockResolvedValue({
      vaultFeeAsset: 0n,
      nativeAssetId: nativeId,
      verificationBaseFee: 10000
    });
    const summary = jest.spyOn(midenClientProxy, 'getInputNoteSummary');
    const { initiateConsumeTransactionFromId } = require('./index');
    const tokenSummary = { noteType: 0, assets: [{ faucetId: tokenId, amount: '7' }] };
    const nativeSummary = { noteType: 0, assets: [{ faucetId: nativeId, amount: '10000' }] };
    const multiSummary = {
      noteType: 0,
      assets: [
        { faucetId: tokenId, amount: '7' },
        { faucetId: nativeId, amount: '10000' }
      ]
    };
    const unknownSummary = { noteType: 0, assets: null };
    const emptySummary = { noteType: 0, assets: [] };

    try {
      summary.mockResolvedValue(tokenSummary);
      await expect(
        initiateConsumeTransactionFromId(ACCOUNT, 'token', false, true, undefined, 'bridge_reclaim')
      ).rejects.toMatchObject({
        name: 'ClaimFeeRefusedError'
      });
      expect(txStore.filter(tx => tx.type === 'consume')).toEqual([]);

      summary.mockResolvedValue(emptySummary);
      await expect(
        initiateConsumeTransactionFromId(ACCOUNT, 'empty', false, true, undefined, 'bridge_reclaim')
      ).rejects.toMatchObject({
        name: 'ClaimFeeRefusedError'
      });
      expect(txStore.filter(tx => tx.type === 'consume')).toEqual([]);

      summary.mockResolvedValue(nativeSummary);
      const nativeClaimId = await initiateConsumeTransactionFromId(
        ACCOUNT,
        'native',
        false,
        true,
        undefined,
        'bridge_reclaim'
      );
      expect(txStore.find(tx => tx.id === nativeClaimId)).toMatchObject({ faucetId: '', amount: undefined });
      expect(txStore.find(tx => tx.id === nativeClaimId)).toMatchObject({
        secondaryAccountId: '',
        assetTotals: undefined,
        consumedNotes: [{ id: 'native', faucetId: '', senderAddress: '' }]
      });
      expect(txStore[0]?.consumedNotes[0]?.amount).toBeUndefined();

      for (const [noteId, dto] of [
        ['multi', multiSummary],
        ['unknown', unknownSummary]
      ] as const) {
        // Each case starts without a possibly funding claim ahead.
        txStore.length = 0;
        summary.mockResolvedValue(dto);
        const id = await initiateConsumeTransactionFromId(ACCOUNT, noteId, false, true, undefined, 'bridge_reclaim');
        expect(txStore).toHaveLength(1);
        expect(txStore.find(tx => tx.id === id)).toMatchObject({
          faucetId: '',
          amount: undefined,
          secondaryAccountId: '',
          assetTotals: undefined,
          consumedNotes: [{ id: noteId, faucetId: '', senderAddress: '' }]
        });
        expect(txStore[0]?.consumedNotes[0]?.amount).toBeUndefined();
      }
    } finally {
      summary.mockRestore();
      context.mockImplementation(jest.requireActual('./claim-fee').readClaimFeeContext);
    }
  });

  it('throws when the note is not found', async () => {
    const sdk = require('../sdk/miden-client');
    const orig = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      getInputNote: jest.fn(async () => null)
    });
    const { initiateConsumeTransactionFromId } = require('./index');
    await expect(
      initiateConsumeTransactionFromId('acc-1', 'note-missing', undefined, undefined, undefined, 'bridge_reclaim')
    ).rejects.toThrow(/not found/);
    sdk.getMidenClient = orig;
  });

  it('queues a consume transaction for an existing note', async () => {
    const sdk = require('../sdk/miden-client');
    const orig = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      getInputNote: jest.fn(async () => ({
        metadata: () => ({ noteType: () => 0 }),
        details: () => {
          throw new Error('note details unavailable');
        }
      }))
    });
    const { initiateConsumeTransactionFromId } = require('./index');
    const id = await initiateConsumeTransactionFromId(
      'acc-1',
      'note-exists',
      undefined,
      undefined,
      undefined,
      'bridge_reclaim'
    );
    expect(typeof id).toBe('string');
    sdk.getMidenClient = orig;
  });

  it('queues and tags midenNameClaim atomically inside queueConsumeRows and adopts untagged existing claims', async () => {
    const summary = jest.spyOn(midenClientProxy, 'getInputNoteSummary').mockResolvedValue({
      noteType: 0,
      assets: null
    });
    try {
      const id = await initiateConsumeTransactionFromId('acc-1', '0xNameNote', false, false, undefined, undefined, {
        label: 'alice',
        registerTxId: 'reg-1'
      });
      const inserted = txStore.find(row => row.id === id);
      expect(inserted?.extraInputs).toEqual({
        midenNameClaim: { label: 'alice', registerTxId: 'reg-1' },
        midenNameClaims: { '0xnamenote': { label: 'alice', registerTxId: 'reg-1' } }
      });

      txStore.push({
        id: 'existing-untagged',
        type: 'consume',
        accountId: 'acc-1',
        noteId: '0xExisting',
        noteIds: ['0xExisting', '0xOther'],
        status: ITransactionStatus.Completed,
        initiatedAt: 1
      });
      const reusedId = await initiateConsumeTransactionFromId(
        'acc-1',
        '0xExisting',
        false,
        false,
        undefined,
        undefined,
        { label: 'bob', registerTxId: 'reg-2' }
      );
      expect(reusedId).toBe('existing-untagged');
      expect(txStore.find(row => row.id === 'existing-untagged')?.extraInputs).toEqual({
        midenNameClaims: { '0xexisting': { label: 'bob', registerTxId: 'reg-2' } }
      });

      const conflictId = await initiateConsumeTransactionFromId(
        'acc-1',
        '0xExisting',
        false,
        false,
        undefined,
        undefined,
        { label: 'mallory', registerTxId: 'reg-other' }
      );
      expect(conflictId).toBe('existing-untagged');
      expect(txStore.find(row => row.id === 'existing-untagged')?.extraInputs).toEqual({
        midenNameClaims: { '0xexisting': { label: 'bob', registerTxId: 'reg-2' } }
      });
    } finally {
      summary.mockRestore();
    }
  });
});

/**
 * The bounded-retry gate (#215) exists to throttle auto-consume's background
 * polling. `initiateConsumeTransactionFromId` is reached only from paths that run
 * AFTER an explicit user approval — the dApp consume sheet and the failed-bridge
 * "Reclaim funds" button — so it must forward `manualRetry` and never be
 * throttled by it.
 */
describe('initiateConsumeTransactionFromId manual-retry gate', () => {
  const seedFailedConsume = () => {
    const nowSec = Math.floor(Date.now() / 1000);
    txStore.push({
      id: 'failed-consume-1',
      type: 'consume',
      noteId: 'note-approved',
      noteIds: ['note-approved'],
      accountId: 'acc-1',
      status: ITransactionStatus.Failed,
      initiatedAt: nowSec - 120,
      // 60s ago — well inside the 5-minute base backoff.
      completedAt: nowSec - 60
    });
  };

  const withResolvableNote = async <T>(run: () => Promise<T>): Promise<T> => {
    const sdk = require('../sdk/miden-client');
    const orig = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      getInputNote: jest.fn(async () => ({
        metadata: () => ({ noteType: () => 0 }),
        details: () => {
          throw new Error('note details unavailable');
        }
      }))
    });
    try {
      return await run();
    } finally {
      sdk.getMidenClient = orig;
    }
  };

  it('queues a fresh consume for a user-approved claim inside the backoff window', async () => {
    seedFailedConsume();
    const { initiateConsumeTransactionFromId } = require('./index');

    const id = await withResolvableNote(() =>
      initiateConsumeTransactionFromId('acc-1', 'note-approved', false, true, undefined, 'bridge_reclaim')
    );

    expect(id).not.toBe('failed-consume-1');
    const queued = txStore.find(row => row.id === id);
    expect(queued?.status).toBe(ITransactionStatus.Queued);
    expect(queued?.noteIds).toEqual(['note-approved']);
  });

  it('still throttles background auto-consume, answering with the most recent Failed row', async () => {
    seedFailedConsume();
    const { initiateConsumeTransactionFromId } = require('./index');

    const id = await withResolvableNote(() =>
      initiateConsumeTransactionFromId('acc-1', 'note-approved', false, undefined, undefined, 'bridge_reclaim')
    );

    expect(id).toBe('failed-consume-1');
    expect(txStore).toHaveLength(1);
  });
});

describe('initiateConsumeTransaction reuse path', () => {
  const buildNote = (overrides: Partial<any> = {}) => ({
    id: 'note-1',
    faucetId: 'f',
    amount: '1',
    senderAddress: 'sender',
    isBeingClaimed: false,
    standardPayment: true,
    type: NoteTypeEnum.Public,
    ...overrides
  });

  it('does not duplicate when an in-flight consume already exists for the same note', async () => {
    txStore.push({
      id: 'existing',
      type: 'consume',
      noteId: 'note-1',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const result = await initiateConsumeTransaction('acc-1', buildNote());
    expect(result).toBe('existing');
    expect(txStore.filter(t => t.type === 'consume')).toHaveLength(1);
  });

  it('does not duplicate when a Completed consume already exists for the same note', async () => {
    // Regression test for issue #171: after a consume completes, getConsumableNotes()
    // may still return the same note briefly. Auto-consume must not enqueue another tx.
    txStore.push({
      id: 'completed',
      type: 'consume',
      noteId: 'note-1',
      accountId: 'acc-1',
      status: ITransactionStatus.Completed,
      initiatedAt: 100,
      completedAt: 200
    });
    const result = await initiateConsumeTransaction('acc-1', buildNote());
    expect(result).toBe('completed');
    expect(txStore.filter(t => t.type === 'consume')).toHaveLength(1);
  });

  it('allows retry when only a Failed consume exists for the same note', async () => {
    txStore.push({
      id: 'failed',
      type: 'consume',
      noteId: 'note-1',
      accountId: 'acc-1',
      status: ITransactionStatus.Failed,
      initiatedAt: 100,
      completedAt: 200
    });
    const result = await initiateConsumeTransaction('acc-1', buildNote());
    expect(result).not.toBe('failed');
    expect(txStore.filter(t => t.type === 'consume')).toHaveLength(2);
  });

  it('does not dedup a consume from a different account with the same noteId', async () => {
    txStore.push({
      id: 'other-account',
      type: 'consume',
      noteId: 'note-1',
      accountId: 'acc-2',
      status: ITransactionStatus.Completed,
      initiatedAt: 100
    });
    const result = await initiateConsumeTransaction('acc-1', buildNote());
    expect(result).not.toBe('other-account');
    expect(txStore.filter(t => t.type === 'consume')).toHaveLength(2);
  });

  it('collapses concurrent calls for the same note into a single row (atomic dedup)', async () => {
    // Regression: without the Dexie rw-transaction wrapper, two simultaneous
    // initiateConsumeTransaction calls both read [] from the dedup query and both .add(),
    // producing two rows — the second of which fails on-chain with "already consumed" and
    // spuriously trips the connectivity banner. With the fix, the rw-transaction serializes
    // the check+add so the second caller sees the first caller's row and returns its id.
    const [idA, idB] = await Promise.all([
      initiateConsumeTransaction('acc-1', buildNote()),
      initiateConsumeTransaction('acc-1', buildNote())
    ]);
    expect(idA).toBe(idB);
    expect(txStore.filter(t => t.type === 'consume' && t.noteId === 'note-1')).toHaveLength(1);
  });

  describe('markBridgedSendFailed', () => {
    it('demotes a completed bridged-send row to Failed and records the reclaimable state', async () => {
      // A `bridged-send` row is Completed / 'Bridged to EVM' as soon as its P2IDE
      // note commits — but the allocator can still reject the intent afterwards.
      txStore.push({
        id: 'bs-fail-1',
        type: 'bridged-send',
        status: ITransactionStatus.Completed,
        displayMessage: 'Bridged to EVM',
        outputNoteIds: ['note-stamped'],
        extraInputs: {
          provider: 'epoch',
          claimStatus: 'not-applicable',
          epochStatus: 'pending',
          reclaimHeight: 3016,
          reclaimNoteId: 'note-stamped'
        }
      });

      await markBridgedSendFailed('bs-fail-1', 'P2IDE reclaim window too small');

      const row = txStore.find(t => t.id === 'bs-fail-1')!;
      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.displayMessage).toBe('Bridge failed - funds reclaimable');
      expect(row.extraInputs.claimStatus).toBe('failed');
      expect(row.extraInputs.epochStatus).toBe('failed');
      // Stamped when the note was built; the demotion keeps both (#1250).
      expect(row.extraInputs.reclaimHeight).toBe(3016);
      expect(row.extraInputs.reclaimNoteId).toBe('note-stamped');
      expect(mockedReportOperation).toHaveBeenCalledWith(
        expect.objectContaining({ result: 'errored', step: 'submitting' })
      );
    });

    it('leaves a row the note pipeline already failed untouched, and reports nothing (#1250)', async () => {
      // `cancelTransaction` already wrote this row's own Failed status, reason
      // and classification before the allocator rejection this call carries even
      // reached it - a late demotion here must not overwrite that story.
      txStore.push({
        id: 'bs-fail-pipeline',
        type: 'bridged-send',
        status: ITransactionStatus.Failed,
        error: 'P2IDE note pipeline rejected: reclaim window too small',
        displayMessage: 'Bridge failed - funds unspent',
        extraInputs: { provider: 'epoch', claimStatus: 'failed', epochStatus: 'pending' }
      });

      await markBridgedSendFailed('bs-fail-pipeline', 'allocator rejected the intent');

      const row = txStore.find(t => t.id === 'bs-fail-pipeline')!;
      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.error).toBe('P2IDE note pipeline rejected: reclaim window too small');
      expect(row.displayMessage).toBe('Bridge failed - funds unspent');
      expect(row.extraInputs).toEqual({ provider: 'epoch', claimStatus: 'failed', epochStatus: 'pending' });
      expect(mockedReportOperation).not.toHaveBeenCalled();
    });

    it('demotes an in-flight row whose pipeline claimed the submit as reclaimable (#1250)', async () => {
      txStore.push({
        id: 'bs-fail-in-flight',
        type: 'bridged-send',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'sending',
        extraInputs: {
          provider: 'epoch',
          claimStatus: 'not-applicable',
          epochStatus: 'pending',
          reclaimNoteId: 'note-stamped',
          submitClaimed: true
        }
      });

      await markBridgedSendFailed('bs-fail-in-flight', 'allocator rejected the intent');

      const row = txStore.find(t => t.id === 'bs-fail-in-flight')!;
      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.displayMessage).toContain('funds reclaimable');
      expect(row.extraInputs.claimStatus).toBe('failed');
      expect(row.extraInputs.epochStatus).toBe('failed');
      expect(row.extraInputs.submitClaimed).toBe(true);
      expect(row.extraInputs.reclaimNoteId).toBe('note-stamped');
      expect(mockedReportOperation).toHaveBeenCalledWith(
        expect.objectContaining({ result: 'errored', step: 'sending' })
      );
    });

    it('demotes a Queued row as a plain failure, reporting where it stood (#1250)', async () => {
      txStore.push({
        id: 'bs-fail-queued',
        type: 'bridged-send',
        status: ITransactionStatus.Queued,
        extraInputs: {
          provider: 'epoch',
          claimStatus: 'not-applicable',
          epochStatus: 'pending',
          reclaimNoteId: 'note-stamped'
        }
      });

      await markBridgedSendFailed('bs-fail-queued', 'allocator rejected the intent');

      const row = txStore.find(t => t.id === 'bs-fail-queued')!;
      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.displayMessage).toBe('Bridge failed');
      expect(row.extraInputs.epochStatus).toBe('failed');
      expect(mockedReportOperation).toHaveBeenCalledTimes(1);
      expect(mockedReportOperation.mock.lastCall?.[0].step).not.toBe('submitting');
    });
  });
});

describe('claimBridgeSubmit (#1250)', () => {
  it('claims a row in flight, recording that its note may be submitted', async () => {
    txStore.push({
      id: 'bs-claim',
      type: 'bridged-send',
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: { provider: 'epoch', claimStatus: 'not-applicable', epochStatus: 'pending', reclaimNoteId: 'note-1' }
    });

    await expect(claimBridgeSubmit('bs-claim')).resolves.toBe(true);

    const row = txStore.find(t => t.id === 'bs-claim')!;
    expect(row.extraInputs.submitClaimed).toBe(true);
    expect(row.extraInputs.reclaimNoteId).toBe('note-1');
    // Bridge-only: the retry and unconfirmed-outcome readers of this flag see no submit.
    expect(row.mayHaveSubmitted).toBeUndefined();
  });

  it('refuses a row markBridgedSendFailed already abandoned, writing nothing', async () => {
    const extraInputs = { provider: 'epoch', claimStatus: 'failed', epochStatus: 'failed', reclaimNoteId: 'note-1' };
    txStore.push({
      id: 'bs-claim-abandoned',
      type: 'bridged-send',
      status: ITransactionStatus.Failed,
      extraInputs: { ...extraInputs }
    });

    await expect(claimBridgeSubmit('bs-claim-abandoned')).resolves.toBe(false);

    const row = txStore.find(t => t.id === 'bs-claim-abandoned')!;
    expect(row.extraInputs).toEqual(extraInputs);
    expect(row.mayHaveSubmitted).toBeUndefined();
  });
});

describe('recordBridgeNoteLanded (#1250)', () => {
  it('records the landed note and the failed route on an Epoch row (#1250)', async () => {
    const extraInputs = {
      provider: 'epoch',
      claimStatus: 'not-applicable',
      reclaimNoteId: 'note-stamped',
      submitClaimed: true
    };
    txStore.push(
      {
        id: 'bs-landed-generating',
        type: 'bridged-send',
        status: ITransactionStatus.GeneratingTransaction,
        displayMessage: 'Generating',
        extraInputs: { ...extraInputs }
      },
      {
        // Already failed by a demotion that landed first.
        id: 'bs-landed-failed',
        type: 'bridged-send',
        status: ITransactionStatus.Failed,
        error: 'allocator rejected the intent',
        displayMessage: 'Bridge failed',
        extraInputs: { ...extraInputs }
      }
    );

    await recordBridgeNoteLanded('bs-landed-generating');
    await recordBridgeNoteLanded('bs-landed-failed');

    const generating = txStore.find(t => t.id === 'bs-landed-generating')!;
    expect(generating.outputNoteIds).toEqual(['note-stamped']);
    expect(generating.extraInputs).toEqual({ ...extraInputs, claimStatus: 'failed', epochStatus: 'failed' });
    expect(generating.status).toBe(ITransactionStatus.GeneratingTransaction);
    expect(generating.error).toBeUndefined();
    expect(generating.displayMessage).toBe('Generating');
    const failed = txStore.find(t => t.id === 'bs-landed-failed')!;
    expect(failed.outputNoteIds).toEqual(['note-stamped']);
    expect(failed.extraInputs).toEqual({ ...extraInputs, claimStatus: 'failed', epochStatus: 'failed' });
    expect(failed.status).toBe(ITransactionStatus.Failed);
    expect(failed.error).toBe('allocator rejected the intent');
    expect(failed.displayMessage).toBe('Bridge failed');
    expect(mockedReportOperation).not.toHaveBeenCalled();
  });

  it('keeps an existing epochStatus and outputNoteIds (#1250)', async () => {
    const recorded = () => ({
      id: 'bs-landed-recorded',
      type: 'bridged-send',
      status: ITransactionStatus.Completed,
      outputNoteIds: ['note-1'],
      extraInputs: {
        provider: 'epoch',
        claimStatus: 'not-applicable',
        epochStatus: 'pending',
        reclaimNoteId: 'note-stamped',
        submitClaimed: true
      }
    });
    txStore.push(recorded(), {
      id: 'bs-landed-pending',
      type: 'bridged-send',
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: {
        provider: 'epoch',
        claimStatus: 'not-applicable',
        epochStatus: 'pending',
        reclaimNoteId: 'note-2',
        submitClaimed: true
      }
    });

    await recordBridgeNoteLanded('bs-landed-recorded');
    await recordBridgeNoteLanded('bs-landed-pending');

    expect(txStore.find(t => t.id === 'bs-landed-recorded')).toEqual(recorded());
    const pending = txStore.find(t => t.id === 'bs-landed-pending')!;
    expect(pending.outputNoteIds).toEqual(['note-2']);
    expect(pending.extraInputs.epochStatus).toBe('pending');
    expect(pending.extraInputs.claimStatus).toBe('not-applicable');
  });

  it('records nothing for an Agglayer row or a row without a stamped id (#1250)', async () => {
    const agglayer = () => ({
      id: 'bs-landed-agglayer',
      type: 'bridged-send',
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: { provider: 'agglayer', claimStatus: 'pending', reclaimNoteId: 'note-stamped', submitClaimed: true }
    });
    const unstamped = () => ({
      id: 'bs-landed-unstamped',
      type: 'bridged-send',
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: { provider: 'epoch', claimStatus: 'not-applicable', submitClaimed: true }
    });
    txStore.push(agglayer(), unstamped());

    await recordBridgeNoteLanded('bs-landed-agglayer');
    await recordBridgeNoteLanded('bs-landed-unstamped');

    expect(txStore.find(t => t.id === 'bs-landed-agglayer')).toEqual(agglayer());
    expect(txStore.find(t => t.id === 'bs-landed-unstamped')).toEqual(unstamped());
  });

  it('records nothing for a row whose submit was never claimed (#1250)', async () => {
    txStore.push({
      id: 'bs-landed-unclaimed',
      type: 'bridged-send',
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: { provider: 'epoch', claimStatus: 'not-applicable', reclaimNoteId: 'note-stamped' }
    });

    await recordBridgeNoteLanded('bs-landed-unclaimed');

    const row = txStore.find(t => t.id === 'bs-landed-unclaimed')!;
    expect(row.outputNoteIds).toBeUndefined();
    expect(row.extraInputs.epochStatus).toBeUndefined();
    expect(row.extraInputs.claimStatus).toBe('not-applicable');
  });
});

// This row's own route evidence promotes a Failed bridged-send to Completed, or leaves it Failed
// (#1250) - never a sibling's, and never when the merged write itself reports the route failed.
describe('updateBridgeClaimStatus', () => {
  const pushFailedBridgedSend = (overrides: Record<string, unknown> = {}) =>
    txStore.push({
      id: 'bs-1',
      type: 'bridged-send',
      status: ITransactionStatus.Failed,
      transactionId: '0xabc',
      error: 'some error',
      rawError: 'some raw error',
      displayMessage: 'Bridge failed - funds reclaimable',
      displayIcon: 'FAILED',
      extraInputs: { provider: 'agglayer', claimStatus: 'pending', agglayerExitTxHash: '0xabc' },
      ...overrides
    });
  const row = () => txStore.find(t => t.id === 'bs-1')!;

  it("promotes to Completed when 'ready' is bound to this row's own exit hash, clearing error/rawError", async () => {
    pushFailedBridgedSend();
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true }, '0xABC');
    expect(row().status).toBe(ITransactionStatus.Completed);
    expect(row().error).toBeUndefined();
    expect(row().rawError).toBeUndefined();
    expect(row().displayMessage).toBe('Bridged to EVM');
    expect(row().displayIcon).toBe('SEND');
  });

  it("promotes to Completed when 'claimed' is bound to this row's own exit hash", async () => {
    pushFailedBridgedSend();
    await updateBridgeClaimStatus('bs-1', 'claimed', { claimTxHash: '0xclaim' }, '0xABC');
    expect(row().status).toBe(ITransactionStatus.Completed);
  });

  it("leaves the row Failed on a 'ready' write with no bound hash", async () => {
    pushFailedBridgedSend();
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true });
    expect(row().status).toBe(ITransactionStatus.Failed);
  });

  it("leaves the row Failed on a 'ready' write bound to a different row's hash", async () => {
    pushFailedBridgedSend();
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true }, '0xsibling');
    expect(row().status).toBe(ITransactionStatus.Failed);
  });

  it("promotes to Completed on a 'not-applicable' write once the Epoch fill confirms", async () => {
    pushFailedBridgedSend({ extraInputs: { provider: 'epoch', claimStatus: 'not-applicable' } });
    await updateBridgeClaimStatus('bs-1', 'not-applicable', { epochStatus: 'confirmed', fillTxHash: '0xfill' });
    expect(row().status).toBe(ITransactionStatus.Completed);
  });

  it('promotes a Failed Epoch row to Completed and stores the merged extraInputs from a SINGLE modify (#1250)', async () => {
    // The evidence write and the status promotion must land in one Dexie
    // write, never a write recording the evidence followed by a second one
    // settling the row - `where` is called once per `.modify()` chain, so its
    // call count is what distinguishes one write from two.
    pushFailedBridgedSend({
      extraInputs: { provider: 'epoch', claimStatus: 'not-applicable', epochStatus: 'pending' }
    });

    await updateBridgeClaimStatus('bs-1', 'not-applicable', { epochStatus: 'confirmed' });

    expect(mockedRepoWhere).toHaveBeenCalledTimes(1);
    expect(row().status).toBe(ITransactionStatus.Completed);
    expect(row().extraInputs).toEqual({ provider: 'epoch', claimStatus: 'not-applicable', epochStatus: 'confirmed' });
  });

  it('leaves the row Failed when the merged write itself reports the Epoch fill failed, even with a fillTxHash', async () => {
    pushFailedBridgedSend({ extraInputs: { provider: 'epoch', claimStatus: 'not-applicable' } });
    await updateBridgeClaimStatus('bs-1', 'not-applicable', { epochStatus: 'failed', fillTxHash: '0xfill' });
    expect(row().status).toBe(ITransactionStatus.Failed);
  });

  it("leaves the row Failed on a claimStatus 'failed' write", async () => {
    pushFailedBridgedSend();
    await updateBridgeClaimStatus('bs-1', 'failed');
    expect(row().status).toBe(ITransactionStatus.Failed);
  });

  it("leaves the row Failed on a 'pending' write", async () => {
    pushFailedBridgedSend();
    await updateBridgeClaimStatus('bs-1', 'pending');
    expect(row().status).toBe(ITransactionStatus.Failed);
  });

  it('changes no status on an already-Completed row', async () => {
    pushFailedBridgedSend({ status: ITransactionStatus.Completed });
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true }, '0xABC');
    expect(row().status).toBe(ITransactionStatus.Completed);
  });

  it('changes no status on a still-pending (queued) row', async () => {
    pushFailedBridgedSend({ status: ITransactionStatus.Queued });
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true }, '0xABC');
    expect(row().status).toBe(ITransactionStatus.Queued);
  });

  it('promotes an Unconfirmed row to Completed on its own exit-hash deposit, in one write (#1081)', async () => {
    pushFailedBridgedSend({ status: ITransactionStatus.Unconfirmed, transactionId: '0xmiden' });
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true }, '0xABC');
    expect(mockedRepoWhere).toHaveBeenCalledTimes(1);
    expect(row().status).toBe(ITransactionStatus.Completed);
    expect(row().error).toBeUndefined();
    expect(row().displayIcon).toBe('SEND');
  });

  it.each(['0xmiden', undefined])(
    'leaves the transactionId %s of an Unconfirmed row it promotes as it was (#1081)',
    async transactionId => {
      pushFailedBridgedSend({ status: ITransactionStatus.Unconfirmed, transactionId });
      await updateBridgeClaimStatus('bs-1', 'claimed', { claimTxHash: '0xclaim' }, '0xABC');
      expect(row().status).toBe(ITransactionStatus.Completed);
      expect(row().transactionId).toBe(transactionId);
    }
  );

  it('leaves an Unconfirmed row Unconfirmed on an unbound write (#1081)', async () => {
    pushFailedBridgedSend({ status: ITransactionStatus.Unconfirmed });
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true });
    expect(row().status).toBe(ITransactionStatus.Unconfirmed);
  });

  it("leaves an Unconfirmed row Unconfirmed on a bound write whose route status is 'failed' (#1081)", async () => {
    pushFailedBridgedSend({ status: ITransactionStatus.Unconfirmed });
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true, epochStatus: 'failed' }, '0xABC');
    expect(row().extraInputs.claimStatus).toBe('ready');
    expect(row().status).toBe(ITransactionStatus.Unconfirmed);
  });

  // The indexer's tx_hash is the exit hash of the row's B2AGG note, never its Miden transaction id (#1325).
  it('promotes a Failed row with no transaction id on a deposit carrying its exit hash', async () => {
    pushFailedBridgedSend({ transactionId: undefined });
    await updateBridgeClaimStatus('bs-1', 'claimed', { claimTxHash: '0xclaim' }, '0xABC');
    expect(row().status).toBe(ITransactionStatus.Completed);
  });

  it('leaves the row Failed when the bound hash is its transaction id but not its exit hash', async () => {
    pushFailedBridgedSend({
      transactionId: '0xabc',
      extraInputs: { provider: 'agglayer', claimStatus: 'pending', agglayerExitTxHash: '0xexit' }
    });
    await updateBridgeClaimStatus('bs-1', 'ready', { depositReady: true }, '0xabc');
    expect(row().status).toBe(ITransactionStatus.Failed);
  });
});

// The claim flow and the background poll each write from a snapshot, so an Agglayer row's claim status only moves
// forward: `claimed` is final and `ready` advances only `pending` (#1325).
describe('updateBridgeClaimStatus, Agglayer claim order', () => {
  const pushAgglayerRow = (extraInputs: Record<string, unknown>) =>
    txStore.push({
      id: 'bs-2',
      type: 'bridged-send',
      status: ITransactionStatus.Completed,
      extraInputs: { provider: 'agglayer', agglayerExitTxHash: '0xexit', ...extraInputs }
    });
  const extraInputs = () => txStore.find(t => t.id === 'bs-2')!.extraInputs;
  const lateWrites: Array<[IBridgeClaimStatus, { depositReady: boolean } | undefined]> = [
    ['failed', undefined],
    ['ready', { depositReady: true }],
    ['claiming', undefined]
  ];

  it.each(lateWrites)('keeps a claimed row claimed through a late %s write', async (status, extra) => {
    pushAgglayerRow({ claimStatus: 'claimed', claimTxHash: '0xmine' });
    await updateBridgeClaimStatus('bs-2', status, extra, '0xexit');
    expect(extraInputs()).toEqual({
      provider: 'agglayer',
      agglayerExitTxHash: '0xexit',
      claimStatus: 'claimed',
      claimTxHash: '0xmine'
    });
  });

  it('takes a second claimed write, keeping the stored claim hash when it brings none', async () => {
    pushAgglayerRow({ claimStatus: 'claimed', claimTxHash: '0xmine' });
    await updateBridgeClaimStatus('bs-2', 'claimed', { agglayerDepositCnt: 16 }, '0xexit');
    expect(extraInputs()).toMatchObject({ claimStatus: 'claimed', claimTxHash: '0xmine', agglayerDepositCnt: 16 });
  });

  it.each<IBridgeClaimStatus>(['claiming', 'failed'])('never lets a stale ready write undo %s', async status => {
    pushAgglayerRow({ claimStatus: status });
    await updateBridgeClaimStatus('bs-2', 'ready', { depositReady: true }, '0xexit');
    expect(extraInputs().claimStatus).toBe(status);
    expect(extraInputs().depositReady).toBeUndefined();
  });

  it('applies a ready write to a row with no claim status yet', async () => {
    pushAgglayerRow({});
    await updateBridgeClaimStatus('bs-2', 'ready', { depositReady: true }, '0xexit');
    expect(extraInputs()).toMatchObject({ claimStatus: 'ready', depositReady: true });
  });

  it('leaves an Epoch row to take any write', async () => {
    txStore.push({
      id: 'bs-2',
      type: 'bridged-send',
      status: ITransactionStatus.Completed,
      extraInputs: { provider: 'epoch', claimStatus: 'claimed' }
    });
    await updateBridgeClaimStatus('bs-2', 'not-applicable', { epochStatus: 'confirmed' });
    expect(extraInputs()).toEqual({ provider: 'epoch', claimStatus: 'not-applicable', epochStatus: 'confirmed' });
  });
});

describe('pinAgglayerDeposit (#1325)', () => {
  it('writes only the pin, never the claim status', async () => {
    txStore.push({
      id: 'bs-3',
      type: 'bridged-send',
      status: ITransactionStatus.Completed,
      extraInputs: { provider: 'agglayer', claimStatus: 'pending', agglayerExitTxHash: '0xexit' }
    });
    await pinAgglayerDeposit('bs-3', 17);
    expect(txStore.find(t => t.id === 'bs-3')!.extraInputs).toEqual({
      provider: 'agglayer',
      claimStatus: 'pending',
      agglayerExitTxHash: '0xexit',
      agglayerDepositCnt: 17
    });
  });
});

describe('recordAgglayerExitTxHash (#1325)', () => {
  const pushRow = (extraInputs: Record<string, unknown> | undefined) =>
    txStore.push({ id: 'bs-4', type: 'bridged-send', status: ITransactionStatus.Completed, extraInputs });
  const extraInputs = () => txStore.find(t => t.id === 'bs-4')!.extraInputs;

  it('records a back-filled exit hash', async () => {
    pushRow({ provider: 'agglayer', claimStatus: 'pending' });
    await recordAgglayerExitTxHash('bs-4', '0xexit');
    expect(extraInputs()).toEqual({ provider: 'agglayer', claimStatus: 'pending', agglayerExitTxHash: '0xexit' });
  });

  it('marks a row whose bytes held no note as unavailable', async () => {
    pushRow({ provider: 'agglayer', claimStatus: 'pending' });
    await recordAgglayerExitTxHash('bs-4', undefined);
    expect(extraInputs()).toEqual({
      provider: 'agglayer',
      claimStatus: 'pending',
      agglayerExitTxHashUnavailable: true
    });
  });

  it.each([
    ['an exit hash', { agglayerExitTxHash: '0xfirst' }],
    ['an unavailable mark', { agglayerExitTxHashUnavailable: true }]
  ])('never overwrites %s another surface recorded first', async (_label, recorded) => {
    pushRow({ provider: 'agglayer', claimStatus: 'pending', ...recorded });
    await recordAgglayerExitTxHash('bs-4', '0xsecond');
    await recordAgglayerExitTxHash('bs-4', undefined);
    expect(extraInputs()).toEqual({ provider: 'agglayer', claimStatus: 'pending', ...recorded });
  });

  it('writes nothing to a row with no extraInputs', async () => {
    pushRow(undefined);
    await recordAgglayerExitTxHash('bs-4', '0xexit');
    expect(extraInputs()).toBeUndefined();
  });
});

describe('markAgglayerExitUnfiled (#1325)', () => {
  const pushRow = (extraInputs: Record<string, unknown> | undefined) =>
    txStore.push({ id: 'bs-5', type: 'bridged-send', status: ITransactionStatus.Completed, extraInputs });
  const extraInputs = () => txStore.find(t => t.id === 'bs-5')!.extraInputs;

  it('marks an unpinned Agglayer row', async () => {
    pushRow({ provider: 'agglayer', claimStatus: 'pending', agglayerExitTxHash: '0xexit' });
    await markAgglayerExitUnfiled('bs-5');
    expect(extraInputs()).toEqual({
      provider: 'agglayer',
      claimStatus: 'pending',
      agglayerExitTxHash: '0xexit',
      agglayerExitUnfiled: true
    });
  });

  it.each([
    ['a pinned Agglayer row', { provider: 'agglayer', claimStatus: 'pending', agglayerDepositCnt: 16 }],
    ['an Epoch row', { provider: 'epoch', epochStatus: 'pending' }],
    ['a row with no extraInputs', undefined]
  ])('never marks %s', async (_label, recorded) => {
    pushRow(recorded);
    await markAgglayerExitUnfiled('bs-5');
    expect(extraInputs()).toEqual(recorded);
  });

  it('never overwrites a mark already stored', async () => {
    pushRow({ provider: 'agglayer', claimStatus: 'pending', agglayerExitUnfiled: true });
    const stored = extraInputs();
    await markAgglayerExitUnfiled('bs-5');
    expect(extraInputs()).toBe(stored);
  });
});

describe('completeSwapTransaction', () => {
  // Regression guard: the maker-side expiry reclaim (reconcileSwapOrderNotes)
  // gates on `extraInputs.expiresAt`, so completion MUST stamp it. A hot-key
  // commit once accidentally reverted this stamp, leaving `expiresAt` undefined
  // → partially-filled orders were never reclaimed (swap-partial-fill e2e stuck
  // `active`). settlement.test.ts hand-sets expiresAt on its mocks, so only a
  // test on completion itself catches the missing stamp.
  const pswapScript = () => ({ root: () => NoteScript.pswap().root() });
  const otherScript = () => ({ root: () => ({ toHex: () => 'other' }) });
  const swapNote = (id: string, felt1: bigint, script: () => { root(): { toHex(): string } }) => ({
    id: () => ({ toString: () => id }),
    metadata: () => ({ noteType: () => 'public' }),
    intoFull: () => ({
      recipient: () => ({
        script,
        serialNum: () => ({ toFelts: () => [{ asInt: () => 0n }, { asInt: () => felt1 }] })
      })
    })
  });
  const swapResult = (notes = [swapNote('out-note-1', 42n, pswapScript)]) =>
    ({
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'swap-hash' }),
        outputNotes: () => ({ notes: () => notes })
      }),
      serialize: () => new Uint8Array()
    }) as any;

  it('stamps an absolute expiresAt (completedAt + expirySeconds) so the remainder can be reclaimed', async () => {
    txStore.push({
      id: 'swap-1',
      type: 'swap',
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: {
        expirySeconds: 100,
        requestedFaucetId: 'f',
        requestedAmount: 1n,
        // An earlier attempt's landed failure decided this; the result's own order replaces it.
        landedOrder: { orderId: '7', expiresAt: 1, noteId: 'earlier-order-note' }
      }
    });
    const { completeSwapTransaction } = require('./index');
    await completeSwapTransaction(
      txStore.find(t => t.id === 'swap-1'),
      swapResult()
    );

    const row = txStore.find(t => t.id === 'swap-1')!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBe(42n);
    expect(row.extraInputs.expiresAt).toBe(row.completedAt + 100);
    expect(row.extraInputs.landedOrder).toBeUndefined();
  });

  it('a PSWAP note listed after an unset-aside fee note is the order', async () => {
    txStore.push({
      id: 'swap-fee-first',
      type: 'swap',
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: { expirySeconds: 100 }
    });
    const { completeSwapTransaction } = require('./index');
    await completeSwapTransaction(
      txStore.find(t => t.id === 'swap-fee-first'),
      swapResult([swapNote('fee-note', 7n, otherScript), swapNote('order-note', 42n, pswapScript)])
    );

    const row = txStore.find(t => t.id === 'swap-fee-first')!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBe(42n);
    expect(row.extraInputs.expiresAt).toBe(row.completedAt + 100);
    expect(row.outputNoteIds).toEqual(['order-note']);
  });

  it('two public notes and no PSWAP root record no order', async () => {
    txStore.push({
      id: 'swap-no-root',
      type: 'swap',
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: {
        expirySeconds: 100,
        landedOrder: { orderId: '7', expiresAt: 1, noteId: 'earlier-order-note' }
      }
    });
    const { completeSwapTransaction } = require('./index');
    await completeSwapTransaction(
      txStore.find(t => t.id === 'swap-no-root'),
      swapResult([swapNote('fee-note', 7n, otherScript), swapNote('other-note', 9n, otherScript)])
    );

    const row = txStore.find(t => t.id === 'swap-no-root')!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBeUndefined();
    expect(row.extraInputs.expiresAt).toBeUndefined();
    expect(row.extraInputs.landedOrder).toBeUndefined();
    expect(row.outputNoteIds).toBeUndefined();
  });

  it('a result that names no order takes the one its saved request names', async () => {
    const savedNote = {
      id: () => ({ toString: () => 'saved-order-note' }),
      metadata: () => ({ noteType: () => 'public' }),
      recipient: () => ({
        script: pswapScript,
        serialNum: () => ({ toFelts: () => [{ asInt: () => 0n }, { asInt: () => 42n }] })
      })
    };
    const deserialize = jest.mocked(TransactionRequest.deserialize);
    deserialize.mockImplementationOnce(
      () => ({ expectedOutputOwnNotes: () => [savedNote] }) as unknown as ReturnType<typeof deserialize>
    );
    txStore.push({
      id: 'swap-saved-order',
      type: 'swap',
      status: ITransactionStatus.GeneratingTransaction,
      requestBytes: new Uint8Array([7, 7, 7]),
      extraInputs: { expirySeconds: 100 }
    });
    const { completeSwapTransaction } = require('./index');
    await completeSwapTransaction(
      txStore.find(t => t.id === 'swap-saved-order'),
      swapResult([swapNote('fee-note', 7n, otherScript), swapNote('other-note', 9n, otherScript)])
    );

    const row = txStore.find(t => t.id === 'swap-saved-order')!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBe(42n);
    expect(row.extraInputs.expiresAt).toBe(row.completedAt + 100);
    expect(row.outputNoteIds).toEqual(['saved-order-note']);
  });

  it('reads the result fields it writes before the saved-request decode can retire the client', async () => {
    const savedNote = {
      id: () => ({ toString: () => 'saved-order-note' }),
      metadata: () => ({ noteType: () => 'public' }),
      recipient: () => ({
        script: pswapScript,
        serialNum: () => ({ toFelts: () => [{ asInt: () => 0n }, { asInt: () => 42n }] })
      })
    };
    // The decode is where the client can be retired: after it, the result's handles no longer answer.
    let decoded = false;
    const deserialize = jest.mocked(TransactionRequest.deserialize);
    deserialize.mockImplementationOnce(() => {
      decoded = true;
      return { expectedOutputOwnNotes: () => [savedNote] } as unknown as ReturnType<typeof deserialize>;
    });
    const notes = [swapNote('fee-note', 7n, otherScript), swapNote('other-note', 9n, otherScript)];
    const result = {
      executedTransaction: () => ({
        id: () => ({
          toHex: () => {
            if (decoded) throw new Error('null pointer passed to rust');
            return 'swap-hash';
          }
        }),
        outputNotes: () => ({ notes: () => notes })
      }),
      serialize: () => {
        if (decoded) throw new Error('null pointer passed to rust');
        return Uint8Array.of(9);
      }
    } as any;
    txStore.push({
      id: 'swap-read-first',
      type: 'swap',
      status: ITransactionStatus.GeneratingTransaction,
      requestBytes: new Uint8Array([7, 7, 7]),
      extraInputs: { expirySeconds: 100 }
    });
    const { completeSwapTransaction } = require('./index');
    await completeSwapTransaction(
      txStore.find(t => t.id === 'swap-read-first'),
      result
    );

    const row = txStore.find(t => t.id === 'swap-read-first')!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.transactionId).toBe('swap-hash');
    expect(row.resultBytes).toEqual(Uint8Array.of(9));
    expect(row.extraInputs.orderId).toBe(42n);
    expect(row.extraInputs.expiresAt).toBe(row.completedAt + 100);
    expect(row.outputNoteIds).toEqual(['saved-order-note']);
  });

  // The order its saved request recorded is the one the bytes name, so the completion opens it with no lock wait.
  it('a result that names no order takes the order the row recorded, with no saved-request decode', async () => {
    const deserialize = jest.mocked(TransactionRequest.deserialize);
    deserialize.mockClear();
    const lock = jest.spyOn(jest.requireMock('../sdk/miden-client'), 'withWasmClientLock');
    const recordedNote = `0x${'ab'.repeat(32)}`;
    txStore.push({
      id: 'swap-recorded-order',
      type: 'swap',
      status: ITransactionStatus.GeneratingTransaction,
      requestBytes: new Uint8Array([7, 7, 7]),
      extraInputs: { expirySeconds: 100, requestOrder: { orderId: '42', noteId: recordedNote } }
    });
    const { completeSwapTransaction } = require('./index');
    try {
      await completeSwapTransaction(
        txStore.find(t => t.id === 'swap-recorded-order'),
        swapResult([swapNote('fee-note', 7n, otherScript), swapNote('other-note', 9n, otherScript)])
      );
    } finally {
      lock.mockRestore();
    }

    const row = txStore.find(t => t.id === 'swap-recorded-order')!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBe(42n);
    expect(row.extraInputs.expiresAt).toBe(row.completedAt + 100);
    expect(row.outputNoteIds).toEqual([recordedNote]);
    expect(deserialize).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
  });

  it('defaults expirySeconds to 120 when absent', async () => {
    txStore.push({ id: 'swap-2', type: 'swap', status: ITransactionStatus.GeneratingTransaction, extraInputs: {} });
    const { completeSwapTransaction } = require('./index');
    await completeSwapTransaction(
      txStore.find(t => t.id === 'swap-2'),
      swapResult()
    );

    const row = txStore.find(t => t.id === 'swap-2')!;
    expect(row.extraInputs.expiresAt).toBe(row.completedAt + 120);
  });
});

describe('consume queue fee probe', () => {
  const tokenNote: ConsumableNote = {
    id: 'probe-note',
    faucetId: 'token-faucet',
    amount: '7',
    senderAddress: 'sender',
    isBeingClaimed: false,
    standardPayment: true,
    type: NoteTypeEnum.Public,
    carriesMoreAssets: false
  };
  const nativeId = jest.mocked(getNativeAssetId);
  const baseFee = jest.mocked(getVerificationBaseFee);

  beforeEach(() => {
    __resetSyncFuseStateForTests();
    nativeId.mockResolvedValue('native-faucet');
    baseFee.mockResolvedValue(10000);
  });

  afterEach(() => {
    __resetSyncFuseStateForTests();
    nativeId.mockImplementation(jest.requireActual('lib/miden-chain/native-asset').getNativeAssetId);
    baseFee.mockImplementation(jest.requireActual('lib/miden-chain/native-asset').getVerificationBaseFee);
  });

  it.each([
    ['queued consume', 'consume', ITransactionStatus.Queued],
    ['generating consume', 'consume', ITransactionStatus.GeneratingTransaction],
    ['completed consume', 'consume', ITransactionStatus.Completed],
    ['backing-off consume', 'consume', ITransactionStatus.Failed],
    ['dApp-held note', 'execute', ITransactionStatus.Queued]
  ])('a queue call that can write nothing reads no fee context: %s', async (_label, type, status) => {
    txStore.push({
      id: 'covering-row',
      accountId: 'acc-1',
      type,
      status,
      initiatedAt: Math.floor(Date.now() / 1000),
      completedAt: status === ITransactionStatus.Failed ? Math.floor(Date.now() / 1000) : undefined,
      noteIds: type === 'consume' ? [tokenNote.id] : [],
      heldNoteIds: type === 'execute' ? [tokenNote.id] : undefined
    });
    const context = jest.mocked(ClaimFee.readClaimFeeContext);
    const getAccount = jest.spyOn(midenClientProxy, 'getAccount').mockResolvedValue(null);
    try {
      const result = await queueConsumeNotes('acc-1', [tokenNote]);

      expect(result.committedId).toBe('covering-row');
      expect(txStore).toHaveLength(1);
      expect(getAccount).not.toHaveBeenCalled();
      expect(context).not.toHaveBeenCalled();
      expect(mockTryWithWasmClientLock).not.toHaveBeenCalled();
    } finally {
      getAccount.mockRestore();
    }
  });

  it('a lit balances fuse skips the fee read and admits', async () => {
    noteSyncParked('balances');
    expect(isSyncFused('balances')).toBe(true);
    const getAccount = jest.spyOn(midenClientProxy, 'getAccount').mockResolvedValue(null);
    try {
      const result = await queueConsumeNotes('acc-1', [tokenNote]);

      expect(result.feeRefusedNoteIds).toEqual([]);
      expect(txStore).toHaveLength(1);
      expect(txStore[0]).toMatchObject({ feeAdmission: 'balance_unknown' });
      expect(getAccount).not.toHaveBeenCalled();
      expect(mockTryWithWasmClientLock).not.toHaveBeenCalled();
      expect(isSyncFused('balances')).toBe(true);
    } finally {
      getAccount.mockRestore();
    }
  });

  it('a busy offscreen document reads as an unknown vault without waiting', async () => {
    let releaseAccount: () => void = () => {};
    const heldAccount = new Promise<null>(resolve => {
      releaseAccount = () => resolve(null);
    });
    const getAccount = jest.spyOn(midenClientProxy, 'getAccount').mockReturnValue(heldAccount);
    const original = Object.getOwnPropertyDescriptor(midenClientProxy, 'tryGetAccount');
    const tryGetAccount = jest.fn(async () => ({ ran: false }));
    Object.defineProperty(midenClientProxy, 'tryGetAccount', { configurable: true, value: tryGetAccount });
    const queuing = queueConsumeNotes('acc-1', [tokenNote]);
    try {
      const outcome = await Promise.race([
        queuing.then(result => ({ state: 'queued', result })),
        new Promise(resolve => setTimeout(() => resolve({ state: 'waiting' }), 0))
      ]);

      expect(outcome).toMatchObject({ state: 'queued', result: { feeRefusedNoteIds: [] } });
      expect(txStore).toHaveLength(1);
      expect(tryGetAccount).toHaveBeenCalledWith('acc-1');
      expect(getAccount).not.toHaveBeenCalled();
      expect(mockTryWithWasmClientLock).toHaveBeenCalledWith(expect.any(Function), {
        watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
        label: 'claim-fee'
      });
    } finally {
      releaseAccount();
      await queuing;
      getAccount.mockRestore();
      if (original) Object.defineProperty(midenClientProxy, 'tryGetAccount', original);
      else Reflect.deleteProperty(midenClientProxy, 'tryGetAccount');
    }
  });
});
