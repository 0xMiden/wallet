/**
 * Branch-coverage tests for `lib/miden/transaction`.
 *
 * Targets: completeSendTransaction (private note success, transport error,
 * init error, missing full note), extractFullNote (no output, intoFull
 * undefined, intoFull throws), getCompletedTransactions (includeFailed,
 * tokenId filter), cancelStaleQueuedTransactions, generateTransactionsLoop
 * error paths, waitForTransactionCompletion (completed with resultBytes,
 * error subscription).
 */

import { OperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { GUARDIAN_REQUEST_TIMEOUT_MS, GuardianRequestTimeoutError } from 'lib/miden/guardian/native-http';
import { clearGuardianAccountLocks } from 'lib/miden/guardian/serialize';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';

import { ITransaction, ITransactionStatus, SendTransaction } from '../db/types';
import { NoteTypeEnum } from '../types';
import { cancelTransactionById } from './cancel';
import {
  TRANSACTION_ENGINE_RECOVERED_ERROR,
  TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR,
  TRANSACTION_EXPIRED_ERROR,
  USER_CANCELLED_TRANSACTION_REASON
} from './constants';
import { isLockedError } from './helper';
import {
  completeSendTransaction,
  getCompletedTransactions,
  getCompletedTransactionsPage,
  getSwapSettlementNotes,
  getSwapSettlementNotesForOrders,
  cancelStaleQueuedTransactions,
  waitForTransactionCompletion,
  generateTransactionsLoop,
  isQueuedRowReady,
  safeGenerateTransactionsLoop,
  buildSignCallbackError
} from './index'; // eslint-disable-line import/order

/**
 * The verbatim `Display` text miden-client produces for
 * `ClientError::ApplyTransactionAfterSubmitFailed`, confirmed present in the
 * shipped `@miden-sdk/miden-sdk@0.16.0-rc.4` wasm. That SDK attaches NO code
 * property for this variant, so this string is the ONLY signal the wallet's
 * classifier has. Building the fixture from the real message — instead of
 * hand-setting an `errorCode` the SDK never sets — is what makes these tests
 * fail if the classifier stops recognising what the SDK actually throws.
 */
const APPLY_AFTER_SUBMIT_ERROR_MESSAGE =
  "Transaction 0xdeadbeef was accepted into the node's mempool at block 42 but the local store update failed. " +
  'The pending update is attached to this error as `pending_update`; you can re-apply it later via ' +
  '`Client::apply_transaction_update`. Do NOT resubmit the same transaction.';

const _g = globalThis as any;
_g.__txBrTest = {
  rows: [] as any[],
  liveQueryCallbacks: [] as Array<(rows: any) => void>,
  isExtension: true
};

const txStore: any[] = _g.__txBrTest.rows;
const transactionQueryMetrics = { rowsVisited: 0 };
type HistoryRepoTestMock = {
  openTransactionIndexCursor: jest.Mock<Promise<unknown>, [unknown, string, boolean, unknown?]>;
  transactions: { filter: jest.Mock };
};

// Stable across `where()` calls so a per-id `.equals` loop is zero calls here, not a fresh mock each time.
const settlementAnyOf = jest.fn((values: readonly string[]) => ({
  filter: jest.fn((fn: (tx: any) => boolean) => ({
    toArray: jest.fn(async () => txStore.filter(tx => values.includes(tx.extraInputs?.swapOrderTxId)).filter(fn))
  }))
}));

jest.mock('lib/miden/repo', () => {
  const db = {
    transaction: (_mode: string, _table: unknown, cb: () => Promise<unknown>) => cb()
  };
  // Ordered stand-in for the `completedAt` / `initiatedAt` indexes. Each landed row counts as a visit,
  // including rows the merge skips, and rows the cursor never reaches do not.
  const openTransactionIndexCursor = jest.fn(
    async (
      _table: unknown,
      indexName: string,
      reverse: boolean,
      bound?: {
        lower?: number;
        lowerOpen?: boolean;
        upper?: number;
        upperOpen?: boolean;
        resumeAt?: { key: number; primaryKey: string };
        resumeAfter?: { key: number; primaryKey: string };
      }
    ) => {
      const keyOf = (tx: ITransaction): number | undefined => {
        const value =
          indexName === 'completedAt' ? tx.completedAt : indexName === 'initiatedAt' ? tx.initiatedAt : undefined;
        return typeof value === 'number' && !Number.isNaN(value) ? value : undefined;
      };
      const inBound = (key: number): boolean => {
        if (bound?.lower !== undefined && (bound.lowerOpen ? key <= bound.lower : key < bound.lower)) return false;
        if (bound?.upper !== undefined && (bound.upperOpen ? key >= bound.upper : key > bound.upper)) return false;
        return true;
      };
      const indexed: Array<{ key: number; tx: ITransaction }> = [];
      for (const tx of txStore) {
        const key = keyOf(tx);
        if (key === undefined || !inBound(key)) continue;
        indexed.push({ key, tx });
      }
      indexed.sort((a, b) => a.key - b.key || (a.tx.id < b.tx.id ? -1 : a.tx.id > b.tx.id ? 1 : 0));
      const rows = indexed.map(entry => entry.tx);
      if (reverse) rows.reverse();
      const target = bound?.resumeAfter ?? bound?.resumeAt;
      if (target !== undefined) {
        const inclusive = bound?.resumeAfter === undefined;
        const cmpEntry = (tx: ITransaction): number => {
          const key = keyOf(tx) ?? 0;
          if (key !== target.key) return key < target.key ? -1 : 1;
          return tx.id < target.primaryKey ? -1 : tx.id > target.primaryKey ? 1 : 0;
        };
        const firstIdx = rows.findIndex(tx => {
          const order = reverse ? -cmpEntry(tx) : cmpEntry(tx);
          return inclusive ? order >= 0 : order > 0;
        });
        if (firstIdx === -1) return null;
        rows.splice(0, firstIdx);
      }
      if (rows.length === 0) return null;
      let index = 0;
      transactionQueryMetrics.rowsVisited += 1;
      return {
        done: false,
        get value() {
          return rows[index];
        },
        async next(this: { done: boolean }) {
          index += 1;
          if (index >= rows.length) {
            this.done = true;
            return this;
          }
          transactionQueryMetrics.rowsVisited += 1;
          return this;
        }
      };
    }
  );
  return {
    db,
    openTransactionIndexCursor,
    transactions: {
      db,
      add: jest.fn(async (tx: any) => {
        txStore.push({ ...tx });
      }),
      filter: jest.fn((fn: (tx: any) => boolean) => ({
        toArray: jest.fn(async () => {
          transactionQueryMetrics.rowsVisited += txStore.length;
          return txStore.filter(fn);
        })
      })),
      where: jest.fn((query: any) => {
        if (query === 'extraInputs.swapOrderTxId') {
          return {
            equals: jest.fn((value: string) => ({
              filter: jest.fn((fn: (tx: any) => boolean) => ({
                toArray: jest.fn(async () => txStore.filter(tx => tx.extraInputs?.swapOrderTxId === value).filter(fn))
              }))
            })),
            anyOf: settlementAnyOf
          };
        }
        return {
          first: jest.fn(async () => txStore.find(t => t.id === query.id)),
          modify: jest.fn(async (fn: (tx: any) => void) => {
            const tx = txStore.find(t => t.id === query.id);
            if (tx) fn(tx);
          })
        };
      })
    }
  };
});

jest.mock('dexie', () => ({
  liveQuery: jest.fn((cb: () => any) => ({
    subscribe: (subscriber: any) => {
      const dispatch = async () => {
        try {
          const value = await cb();
          if (typeof subscriber === 'function') {
            subscriber(value);
          } else if (subscriber && typeof subscriber.next === 'function') {
            subscriber.next(value);
          }
        } catch (err) {
          if (subscriber && typeof subscriber.error === 'function') {
            subscriber.error(err);
          }
        }
      };
      dispatch();
      const handler = () => dispatch();
      _g.__txBrTest.liveQueryCallbacks.push(handler);
      return {
        unsubscribe: () => {
          const idx = _g.__txBrTest.liveQueryCallbacks.indexOf(handler);
          if (idx !== -1) _g.__txBrTest.liveQueryCallbacks.splice(idx, 1);
        }
      };
    }
  }))
}));

const mockSyncState = jest.fn().mockResolvedValue(undefined);
const mockWaitForTransactionCommit = jest.fn().mockResolvedValue(undefined);
const mockSendPrivateNote = jest.fn().mockResolvedValue(undefined);
// The note read a killed consume's node adjudication makes (`verifyConsumeLanded`).
const mockGetInputNoteDetails = jest.fn().mockResolvedValue([]);
// The #260 offscreen client proxy (through which non-guardian send/swap/execute
// now route their flag-off write) imports getMidenClient / withWasmClientLock via
// the `lib/...` alias, which jest mocks separately from the relative specifier
// below; bridge the alias to the same mock so the proxy's flag-off passthrough
// takes the same lock the old inline switch did.
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: async () => ({
    syncState: mockSyncState,
    waitForTransactionCommit: mockWaitForTransactionCommit,
    sendPrivateNote: mockSendPrivateNote,
    getInputNoteDetails: mockGetInputNoteDetails
  }),
  withWasmClientLock: async <T>(fn: () => Promise<T>) => fn()
}));

// A checked write decides the chain fee before it runs.
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getVerificationBaseFee: jest.fn(async () => 0),
  refreshVerificationBaseFee: jest.fn(async () => 0)
}));

jest.mock('lib/miden/swap/fee-context', () => ({
  readSwapFeeContext: jest.fn(async () => ({
    scope: 'testnet|rpc',
    nativeAssetId: 'native',
    feeFaucetId: null,
    baseFee: 0n
  })),
  assertSwapFeeContextMatches: jest.fn((_queued: unknown, current: unknown) => current),
  getSwapFeeContextSync: jest.fn(() => ({
    scope: 'testnet|rpc',
    nativeAssetId: 'native',
    feeFaucetId: null,
    baseFee: 0n
  })),
  assertSwapFeeContextCurrent: jest.fn()
}));

// Default to non-Guardian so generateTransaction takes the standard
// signCallback dispatch path. generateTransaction now guards on
// isGuardianAccount(accountId, guardianProvider); these branch tests drive
// the loop without a guardianProvider, so the real implementation would throw
// on `provider.getAccounts()`.
jest.mock('lib/miden/front/guardian-manager', () => ({
  isGuardianAccount: jest.fn(async () => false),
  getOrCreateMultisigService: jest.fn(),
  clearGuardianServiceFor: jest.fn()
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
  isExtension: () => (globalThis as any).__txBrTest?.isExtension ?? true
}));

jest.mock('shared/logger', () => ({
  logger: { warning: jest.fn(), error: jest.fn() }
}));

jest.mock('../helpers', () => ({
  ...jest.requireActual('../helpers'),
  toNoteTypeString: () => 'public'
}));

jest.mock('../sdk/helpers', () => ({
  __esModule: true,
  ...jest.requireActual('../sdk/helpers'),
  getBech32AddressFromAccountId: (x: any) => (typeof x === 'string' ? x : 'bech32-stub'),
  // Needed once a test enters the Guardian branch of generateTransaction
  // (isGuardianAccount → true): the per-account lock key is canonicalized and
  // wallet-account matching is done via these helpers.
  canonicalWalletAccountId: (id: string) => id
}));

// The guardian branch wraps generateGuardianTransaction in a per-account lock;
// run the callback straight through so the branch is exercised without the real
// navigator.locks-backed serializer. The error classifiers stay real, so the
// guardian catch reads a 409 or a 429 as it does in production.
jest.mock('lib/miden/guardian/serialize', () => ({
  ...jest.requireActual('lib/miden/guardian/serialize'),
  withGuardianAccountLock: (_key: string, fn: () => Promise<unknown>) => fn(),
  withGuardianConflictRetry: (fn: () => Promise<unknown>) => fn()
}));

jest.mock('lib/store', () => ({
  getIntercom: () => ({
    request: jest.fn(() => Promise.resolve({}))
  })
}));

jest.mock('./sepolia-approval', () => {
  const actual = jest.requireActual<typeof import('./sepolia-approval')>('./sepolia-approval');
  return {
    ...actual,
    assertQueuedSepoliaCurrent: jest.fn(actual.assertQueuedSepoliaCurrent)
  };
});

jest.mock('lib/bridge/operation', () => {
  const actual = jest.requireActual<typeof import('lib/bridge/operation')>('lib/bridge/operation');
  return {
    ...actual,
    assertBridgeOperationCurrent: jest.fn(actual.assertBridgeOperationCurrent)
  };
});

jest.mock('lib/shared/helpers', () => ({
  u8ToB64: (u8: Uint8Array) => Buffer.from(u8).toString('base64')
}));

// Mock navigator.locks for safeGenerateTransactionsLoop
Object.defineProperty(globalThis.navigator, 'locks', {
  value: {
    request: jest.fn(async (_name: string, opts: any, fn: any) => {
      // ifAvailable: true ⇒ pass a truthy lock object
      const lock = opts?.ifAvailable ? {} : {};
      return fn(lock);
    })
  },
  writable: true,
  configurable: true
});

const stubGuardianProvider = {
  getAccounts: jest.fn(async () => []),
  getPublicKeyForCommitment: jest.fn(async () => 'pk'),
  signWord: jest.fn(async () => 'sig')
};

beforeEach(() => {
  jest.clearAllMocks();
  txStore.length = 0;
  transactionQueryMetrics.rowsVisited = 0;
  _g.__txBrTest.liveQueryCallbacks.length = 0;
});

// The candidate a Guardian write leaves is realm state (#312); one test's write must not gate the next test's.
afterEach(() => clearGuardianAccountLocks());

describe('completeSendTransaction', () => {
  function makeSendTx(overrides: Partial<SendTransaction> = {}): SendTransaction {
    return {
      id: 'tx-send-1',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      noteType: NoteTypeEnum.Public,
      faucetId: 'faucet-1',
      ...overrides
    } as SendTransaction;
  }

  function makeResult(opts: { hasOutputNote?: boolean; intoFullReturns?: any; intoFullThrows?: boolean } = {}) {
    const {
      hasOutputNote = true,
      intoFullReturns = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) },
      intoFullThrows = false
    } = opts;
    const fakeOutputNote = hasOutputNote
      ? {
          metadata: () => ({ noteType: () => 'public' }),
          intoFull: intoFullThrows
            ? () => {
                throw new Error('intoFull-fail');
              }
            : () => intoFullReturns
        }
      : undefined;
    return {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'tx-hash-1' }),
        outputNotes: () => ({
          notes: () => (fakeOutputNote ? [fakeOutputNote] : [])
        })
      }),
      serialize: () => new Uint8Array([9])
    } as any;
  }

  it('marks public send as completed without sending private note', async () => {
    const tx = makeSendTx();
    txStore.push({ ...tx });
    await completeSendTransaction(tx, makeResult());
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(mockSendPrivateNote).not.toHaveBeenCalled();
  });

  it('handles private send with successful note delivery', async () => {
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    const fullNote = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) };
    await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
    // When noteType is Private, it should call sendPrivateNote or handle transport
    // The mock toNoteTypeString returns 'public' so this won't enter the private branch
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('rejects when extractFullNote returns undefined for a private note and writes no Failed row', async () => {
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    // Need to make the helpers mock return 'private' for this test
    const helpers = require('../helpers');
    const orig = helpers.toNoteTypeString;
    helpers.toNoteTypeString = () => 'private';
    try {
      await expect(completeSendTransaction(tx, makeResult({ hasOutputNote: false }))).rejects.toThrow(
        'Missing full note for private send'
      );
      expect(txStore[0]!.status).toBe(ITransactionStatus.GeneratingTransaction);
      expect(txStore[0]!.displayMessage).not.toBe('Send failed: note unavailable');
    } finally {
      helpers.toNoteTypeString = orig;
    }
  });

  it('records undelivered and qualifies the message when the private-note relay fails', async () => {
    // The row stays Completed — the assets have left the account, so Failed would be
    // untrue and would offer a Retry that spends a second time — but it must not
    // read as an unqualified success. The SDK does not re-send a failed relay, so
    // the row is what tells the user, and what the delivery sweep retries from.
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    mockSendPrivateNote.mockRejectedValueOnce(new Error('transport-down'));
    const helpers = require('../helpers');
    const orig = helpers.toNoteTypeString;
    helpers.toNoteTypeString = () => 'private';
    const fullNote = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) };
    try {
      await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      expect(txStore[0]!.noteDelivery).toBe('undelivered');
      expect(txStore[0]!.displayMessage).toBe('Sent - the private note could not be delivered');
      // The landed tx id is still recorded: the transaction is on chain regardless.
      expect(txStore[0]!.transactionId).toBeTruthy();
    } finally {
      helpers.toNoteTypeString = orig;
    }
  });

  it('records relayed and reports a clean Sent when the relay succeeds', async () => {
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    const helpers = require('../helpers');
    const orig = helpers.toNoteTypeString;
    helpers.toNoteTypeString = () => 'private';
    const fullNote = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) };
    try {
      await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
      expect(mockSendPrivateNote).toHaveBeenCalled();
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      expect(txStore[0]!.noteDelivery).toBe('relayed');
      expect(txStore[0]!.displayMessage).toBe('Sent');
    } finally {
      helpers.toNoteTypeString = orig;
    }
  });

  it('records the relay as OWED before attempting it, with the landed tx id and note', async () => {
    // The ordering is the fix, not an implementation detail: the SDK keeps no record
    // of a relay it could not make, so without this stamp an interruption between
    // submit and the outcome would read like a delivered note. Observed from inside
    // the relay call, which is the only place the intermediate state is visible.
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    const helpers = require('../helpers');
    const orig = helpers.toNoteTypeString;
    helpers.toNoteTypeString = () => 'private';
    let rowDuringRelay: ITransaction | undefined;
    mockSendPrivateNote.mockImplementationOnce(async () => {
      rowDuringRelay = { ...txStore[0]! };
    });
    const fullNote = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) };
    try {
      await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
      expect(rowDuringRelay!.noteDelivery).toBe('pending');
      expect(rowDuringRelay!.status).not.toBe(ITransactionStatus.Completed);
      // Enough evidence to reason about the note afterwards without the result bytes.
      expect(rowDuringRelay!.transactionId).toBeTruthy();
      expect(rowDuringRelay!.outputNoteIds).toEqual(['note-out-1']);
    } finally {
      helpers.toNoteTypeString = orig;
    }
  });

  // 'confirming' is the commit wait and 'delivering' the relay, so the screen can say which one the user waits
  // on; stamping 'delivering' before the wait booked the wait under the relay and announced the two in reverse
  // (#1492).
  it('stamps confirming for the commit wait and delivering only once the relay starts', async () => {
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    const snapshot = () => ({ ...txStore[0]!, stageTimestamps: { ...txStore[0]!.stageTimestamps } });
    let rowDuringWait: ITransaction | undefined;
    let rowDuringRelay: ITransaction | undefined;
    mockWaitForTransactionCommit.mockImplementationOnce(async () => {
      rowDuringWait = snapshot();
    });
    mockSendPrivateNote.mockImplementationOnce(async () => {
      rowDuringRelay = snapshot();
    });
    const fullNote = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) };

    await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));

    expect(rowDuringWait!.stage).toBe('confirming');
    expect(rowDuringWait!.stageTimestamps?.delivering).toBeUndefined();
    // The owed relay is still on record before the wait.
    expect(rowDuringWait!.noteDelivery).toBe('pending');
    expect(rowDuringRelay!.stage).toBe('delivering');
    expect(txStore[0]!.noteDelivery).toBe('relayed');
  });

  it('still relays the note when the delivering stamp cannot be written', async () => {
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    const where = jest.requireMock('lib/miden/repo').transactions.where as jest.Mock;
    const realWhere = where.getMockImplementation()!;
    // Fails the write that would stamp 'delivering', judged on a copy of the row, and counts the commit waits run by
    // then, so the case fails on an unguarded stamp and on one written before the wait.
    let waitsBeforeFailure: number | undefined;
    where.mockImplementation((query: any) => {
      const real = realWhere(query);
      if (typeof query === 'string') return real;
      return {
        ...real,
        modify: async (fn: (row: any) => unknown) => {
          const row = txStore.find(t => t.id === query.id);
          if (waitsBeforeFailure === undefined && row) {
            const after = { ...row, stageTimestamps: { ...row.stageTimestamps } };
            fn(after);
            if (after.stage === 'delivering' && row.stage !== 'delivering') {
              waitsBeforeFailure = mockWaitForTransactionCommit.mock.calls.length;
              throw new Error('dexie write failed');
            }
          }
          return real.modify(fn);
        }
      };
    });
    const fullNote = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) };

    try {
      await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
    } finally {
      where.mockImplementation(realWhere);
    }

    expect(waitsBeforeFailure).toBe(1);
    expect(txStore[0]!.stageTimestamps?.delivering).toBeUndefined();
    expect(mockSendPrivateNote).toHaveBeenCalled();
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.noteDelivery).toBe('relayed');
  });

  // The relay hands over the inclusion proof only the commit wait produces, so a lost display stamp must not skip
  // the wait.
  it('still waits for the commit and relays the note when the confirming stamp cannot be written', async () => {
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    const where = jest.requireMock('lib/miden/repo').transactions.where as jest.Mock;
    const realWhere = where.getMockImplementation()!;
    // The first row write after the pending record is the confirming stamp.
    let pendingRecorded = false;
    let failNextWrite = false;
    where.mockImplementation((query: any) => {
      const real = realWhere(query);
      return {
        ...real,
        modify: async (fn: (row: any) => unknown) => {
          if (failNextWrite) {
            failNextWrite = false;
            throw new Error('dexie write failed');
          }
          const written = await real.modify(fn);
          if (!pendingRecorded && txStore[0]!.noteDelivery === 'pending') {
            pendingRecorded = true;
            failNextWrite = true;
          }
          return written;
        }
      };
    });
    const fullNote = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) };

    try {
      await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
    } finally {
      where.mockImplementation(realWhere);
    }

    expect(mockWaitForTransactionCommit).toHaveBeenCalledTimes(1);
    expect(mockSendPrivateNote).toHaveBeenCalled();
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.noteDelivery).toBe('relayed');
    // The failed write was the confirming stamp; the delivering stamp after the wait still landed.
    expect(txStore[0]!.stageTimestamps?.confirming).toBeUndefined();
    expect(txStore[0]!.stageTimestamps?.delivering).toBeDefined();
  });

  it('records undelivered when the WASM client lock cannot be acquired during a private send', async () => {
    // A lock failure on this path means the relay never ran, so the note was never
    // handed to anyone, and only the row's state lets the delivery sweep retry it.
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    const helpers = require('../helpers');
    const orig = helpers.toNoteTypeString;
    helpers.toNoteTypeString = () => 'private';
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    sdk.withWasmClientLock = async () => {
      throw new Error('init-fail');
    };
    const fullNote = { id: () => ({ toString: () => 'note-out-1' }), serialize: () => new Uint8Array([1]) };
    try {
      await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      expect(txStore[0]!.noteDelivery).toBe('undelivered');
      expect(txStore[0]!.displayMessage).toBe('Sent - the private note could not be delivered');
    } finally {
      helpers.toNoteTypeString = orig;
      sdk.withWasmClientLock = origLock;
    }
  });

  it('leaves noteDelivery unset on a public send and never relays', async () => {
    const tx = makeSendTx({ noteType: NoteTypeEnum.Public });
    txStore.push({ ...tx });
    const helpers = require('../helpers');
    const orig = helpers.toNoteTypeString;
    helpers.toNoteTypeString = () => 'public';
    const fullNote = {
      id: () => ({ toString: () => 'note-out-1' }),
      serialize: () => new Uint8Array([1]),
      metadata: () => ({ noteType: () => 'public' })
    };
    try {
      await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
      expect(mockSendPrivateNote).not.toHaveBeenCalled();
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      // Not 'relayed' and not 'undelivered' — the question does not apply, and a
      // public send must not surface a delivery warning.
      expect(txStore[0]!.noteDelivery).toBeUndefined();
      expect(txStore[0]!.displayMessage).toBe('Sent');
    } finally {
      helpers.toNoteTypeString = orig;
    }
  });

  it('relays when the row says public but the note metadata says private', async () => {
    // The row's noteType is a wallet-side string; the note's metadata is what the
    // transaction actually put on chain. When they disagree the note wins, because
    // skipping the relay for a genuinely private note strands it with no trace,
    // while relaying a public one only wastes a request.
    const tx = makeSendTx({ noteType: NoteTypeEnum.Public });
    txStore.push({ ...tx });
    const helpers = require('../helpers');
    const orig = helpers.toNoteTypeString;
    helpers.toNoteTypeString = () => 'private';
    const fullNote = {
      id: () => ({ toString: () => 'note-out-1' }),
      serialize: () => new Uint8Array([1]),
      // The note's own metadata is the authority the row is checked against.
      metadata: () => ({ noteType: () => 'private' })
    };
    try {
      await completeSendTransaction(tx, makeResult({ intoFullReturns: fullNote }));
      expect(mockSendPrivateNote).toHaveBeenCalled();
      expect(txStore[0]!.noteDelivery).toBe('relayed');
    } finally {
      helpers.toNoteTypeString = orig;
    }
  });

  it('rejects when the full note is unavailable for a private send and writes no Failed row', async () => {
    // The landed arm records the stamp. This direct call throws and writes nothing, so the row stays
    // unfailed and never shows "Send failed: note unavailable".
    const tx = makeSendTx({ noteType: NoteTypeEnum.Private });
    txStore.push({ ...tx });
    const helpers = require('../helpers');
    const orig = helpers.toNoteTypeString;
    helpers.toNoteTypeString = () => 'private';
    try {
      await expect(completeSendTransaction(tx, makeResult({ hasOutputNote: false }))).rejects.toThrow(
        'Missing full note for private send'
      );
      expect(txStore[0]!.status).toBe(ITransactionStatus.GeneratingTransaction);
      expect(txStore[0]!.displayMessage).not.toBe('Send failed: note unavailable');
    } finally {
      helpers.toNoteTypeString = orig;
    }
  });

  it('handles extractFullNote when intoFull throws', async () => {
    const tx = makeSendTx();
    txStore.push({ ...tx });
    await completeSendTransaction(tx, makeResult({ intoFullThrows: true }));
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('handles extractFullNote when intoFull returns undefined', async () => {
    const tx = makeSendTx();
    txStore.push({ ...tx });
    await completeSendTransaction(tx, makeResult({ intoFullReturns: undefined }));
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('handles extractFullNote when no output notes exist', async () => {
    const tx = makeSendTx();
    txStore.push({ ...tx });
    await completeSendTransaction(tx, makeResult({ hasOutputNote: false }));
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('lets a failed Completed write leave the tail, so the landed arm records the row', async () => {
    const tx = makeSendTx();
    // Not in txStore, so updateTransactionStatus throws 'No transaction found'
    await expect(completeSendTransaction(tx, makeResult())).rejects.toThrow('No transaction found');
  });
});

describe('getCompletedTransactions', () => {
  it('includes failed transactions when includeFailed is true', async () => {
    txStore.push(
      { id: 'tx-1', status: ITransactionStatus.Completed, accountId: 'acc-1', initiatedAt: 100, completedAt: 200 },
      { id: 'tx-2', status: ITransactionStatus.Failed, accountId: 'acc-1', initiatedAt: 150, completedAt: 250 }
    );
    const txs = await getCompletedTransactions('acc-1', undefined, undefined, true);
    expect(txs).toHaveLength(2);
  });

  it('filters by tokenId when provided', async () => {
    txStore.push(
      { id: 'tx-1', status: ITransactionStatus.Completed, accountId: 'acc-1', faucetId: 'f1', initiatedAt: 100 },
      { id: 'tx-2', status: ITransactionStatus.Completed, accountId: 'acc-1', faucetId: 'f2', initiatedAt: 200 }
    );
    const txs = await getCompletedTransactions('acc-1', undefined, undefined, false, 'f1');
    expect(txs).toHaveLength(1);
    expect(txs[0]!.faucetId).toBe('f1');
  });

  // A batch claim is filed under its FIRST note's faucet while sweeping up every
  // other faucet, so filtering on `faucetId` alone hides the arrival of every
  // secondary asset from that token's own history — the funds appear in no row.
  it('files a batch claim under every faucet it swept up, not just its own', async () => {
    txStore.push(
      {
        id: 'claim',
        type: 'consume',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        faucetId: 'f1',
        initiatedAt: 100,
        assetTotals: [
          { faucetId: 'f1', amount: 20n },
          { faucetId: 'f2', amount: 10n }
        ]
      },
      {
        id: 'unrelated',
        type: 'send',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        faucetId: 'f3',
        initiatedAt: 200
      }
    );

    // The secondary faucet's page must show the claim...
    expect((await getCompletedTransactions('acc-1', undefined, undefined, false, 'f2')).map(t => t.id)).toEqual([
      'claim'
    ]);
    // ...the primary's still does...
    expect((await getCompletedTransactions('acc-1', undefined, undefined, false, 'f1')).map(t => t.id)).toEqual([
      'claim'
    ]);
    // ...and a faucet the claim never touched must not.
    expect((await getCompletedTransactions('acc-1', undefined, undefined, false, 'f3')).map(t => t.id)).toEqual([
      'unrelated'
    ]);
  });

  it('applies offset and limit correctly', async () => {
    for (let i = 0; i < 10; i++) {
      txStore.push({ id: `tx-${i}`, status: ITransactionStatus.Completed, accountId: 'acc-1', initiatedAt: i });
    }
    // `limit` is a page size, so this is "skip 2, take 5" — not "rows 2 to 5".
    const txs = await getCompletedTransactions('acc-1', 2, 5);
    expect(txs.map(tx => tx.id)).toEqual(['tx-2', 'tx-3', 'tx-4', 'tx-5', 'tx-6']);
  });

  // The infinite-scroll caller asks for page N as `offset = pageSize * N`, which
  // under the old end-index reading made every page after the first empty and
  // silently capped history at one page.
  it('returns a full page for offsets past the first page', async () => {
    for (let i = 0; i < 10; i++) {
      txStore.push({ id: `tx-${i}`, status: ITransactionStatus.Completed, accountId: 'acc-1', initiatedAt: i });
    }
    const page1 = await getCompletedTransactions('acc-1', 4, 4);
    expect(page1.map(tx => tx.id)).toEqual(['tx-4', 'tx-5', 'tx-6', 'tx-7']);
  });

  it('returns every row when no limit is given', async () => {
    for (let i = 0; i < 10; i++) {
      txStore.push({ id: `tx-${i}`, status: ITransactionStatus.Completed, accountId: 'acc-1', initiatedAt: i });
    }
    expect(await getCompletedTransactions('acc-1')).toHaveLength(10);
    expect(await getCompletedTransactions('acc-1', 8)).toHaveLength(2);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects page limit %p before opening history cursors',
    async limit => {
      const repo = jest.requireMock<HistoryRepoTestMock>('lib/miden/repo');

      await expect(getCompletedTransactionsPage({ accountId: 'acc-1', limit })).rejects.toThrow(RangeError);

      expect(repo.openTransactionIndexCursor).not.toHaveBeenCalled();
    }
  );

  it('stops the indexed scan after enough account and token matches', async () => {
    const history = Array.from({ length: 2000 }, (_, index) => {
      const isAccountMatch = index % 4 !== 0;
      const isTokenMatch = index % 3 !== 0;
      return {
        id: `tx-${String(index).padStart(4, '0')}`,
        status: ITransactionStatus.Completed,
        accountId: isAccountMatch ? 'acc-1_tag' : 'acc-2_tag',
        type: 'send',
        faucetId: isTokenMatch ? 'f1' : 'f2',
        completedAt: index % 2 === 0 ? index + 1000 : 0,
        initiatedAt: index + 1000
      };
    });
    txStore.push(...history);

    const pageLimit = 8;
    const probeBound = 64;
    const expected = history
      .filter(tx => tx.accountId === 'acc-1_tag' && tx.faucetId === 'f1')
      .sort((a, b) => (a.completedAt || a.initiatedAt) - (b.completedAt || b.initiatedAt) || a.id.localeCompare(b.id))
      .slice(0, pageLimit);
    const page = await getCompletedTransactions('acc-1', 0, pageLimit, false, 'f1');

    expect(page.map(tx => tx.id)).toEqual(expected.map(tx => tx.id));
    expect(transactionQueryMetrics.rowsVisited).toBeLessThanOrEqual(pageLimit + probeBound);
    const repo = jest.requireMock<HistoryRepoTestMock>('lib/miden/repo');
    const indexes = repo.openTransactionIndexCursor.mock.calls.map(([, indexName]) => indexName);
    expect(indexes).toEqual(expect.arrayContaining(['completedAt', 'initiatedAt']));
    expect(repo.transactions.filter).not.toHaveBeenCalled();
  });

  it('merges completion, fallback, status and token matches without reading the whole table', async () => {
    const repo = jest.requireMock<HistoryRepoTestMock>('lib/miden/repo');
    const rows = [
      {
        id: 'neg',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 100,
        completedAt: -5
      },
      {
        id: 'miss',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 10
      },
      {
        id: 'zero-a',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'consume',
        faucetId: 'other',
        initiatedAt: 10,
        completedAt: 0,
        assetTotals: [{ faucetId: 'f1', amount: 1n }]
      },
      {
        id: 'zero-b',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'swap',
        faucetId: 'f2',
        initiatedAt: 10,
        completedAt: 0,
        extraInputs: { requestedFaucetId: 'f1' }
      },
      {
        id: 'fail',
        status: ITransactionStatus.Failed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 1,
        completedAt: 15
      },
      {
        id: 'fall-20',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 20,
        completedAt: 0
      },
      {
        id: 'prim',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 1,
        completedAt: 20
      },
      {
        id: 'tie-a',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 3,
        completedAt: 20
      },
      {
        id: 'tie-b',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 50,
        completedAt: 20
      },
      {
        id: 'unconf',
        status: ITransactionStatus.Unconfirmed,
        accountId: 'acc-1_tag',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 30,
        completedAt: 30
      },
      {
        id: 'other-acct',
        status: ITransactionStatus.Completed,
        accountId: 'acc-2',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 1,
        completedAt: 1
      },
      {
        id: 'other-tok',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f2',
        initiatedAt: 12,
        completedAt: 12
      },
      {
        id: 'queued',
        status: ITransactionStatus.Queued,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 16,
        completedAt: 16
      },
      {
        id: 'newer-wrong',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        faucetId: 'f2',
        initiatedAt: 90,
        completedAt: 90
      },
      {
        id: 'newer-other',
        status: ITransactionStatus.Completed,
        accountId: 'acc-2',
        type: 'send',
        faucetId: 'f1',
        initiatedAt: 100,
        completedAt: 100
      }
    ];
    txStore.push(...rows);
    const ascending = ['neg', 'miss', 'zero-a', 'zero-b', 'fail', 'fall-20', 'prim', 'tie-a', 'tie-b', 'unconf'];

    const newest = await getCompletedTransactionsPage({
      accountId: 'acc-1',
      tokenId: 'f1',
      includeFailed: true,
      fromEnd: true,
      limit: 3
    });
    expect(newest.transactions.map(tx => tx.id)).toEqual(['unconf', 'tie-b', 'tie-a']);
    expect(newest.rawCount).toBe(3);
    expect(newest.hasMore).toBe(true);
    expect(newest.nextCursor).toEqual({
      effectiveTimestamp: 20,
      transactionId: 'tie-a',
      status: ITransactionStatus.Completed,
      initiatedAt: 3
    });
    expect(transactionQueryMetrics.rowsVisited).toBeLessThanOrEqual(rows.length);

    const older = await getCompletedTransactionsPage({
      accountId: 'acc-1',
      tokenId: 'f1',
      includeFailed: true,
      limit: 3,
      cursor: newest.nextCursor
    });
    expect(older.transactions.map(tx => tx.id)).toEqual(['prim', 'fall-20', 'fail']);
    expect(older.nextCursor).toEqual({
      effectiveTimestamp: 15,
      transactionId: 'fail',
      status: ITransactionStatus.Failed,
      initiatedAt: 1
    });
    expect(older.hasMore).toBe(true);

    const rest = await getCompletedTransactionsPage({
      accountId: 'acc-1',
      tokenId: 'f1',
      includeFailed: true,
      limit: 10,
      cursor: older.nextCursor
    });
    expect(rest.transactions.map(tx => tx.id)).toEqual(['zero-b', 'zero-a', 'miss', 'neg']);
    expect(rest.hasMore).toBe(false);
    expect(rest.rawCount).toBe(4);
    expect([...newest.transactions, ...older.transactions, ...rest.transactions].map(tx => tx.id).reverse()).toEqual(
      ascending
    );

    const completedOnly = await getCompletedTransactions('acc-1', undefined, 20, false, 'f1');
    expect(completedOnly.map(tx => tx.id)).toEqual([
      'neg',
      'miss',
      'zero-a',
      'zero-b',
      'fall-20',
      'prim',
      'tie-a',
      'tie-b'
    ]);
    expect(repo.transactions.filter).not.toHaveBeenCalled();
  });

  it('pages equal-time status groups in deterministic id order', async () => {
    txStore.push(
      {
        id: 'z-completed',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        initiatedAt: 1,
        completedAt: 50
      },
      {
        id: 'a-failed',
        status: ITransactionStatus.Failed,
        accountId: 'acc-1',
        type: 'send',
        initiatedAt: 2,
        completedAt: 50
      },
      {
        id: 'b-unconfirmed',
        status: ITransactionStatus.Unconfirmed,
        accountId: 'acc-1',
        type: 'send',
        initiatedAt: 3,
        completedAt: 50
      }
    );

    const unlimited = await getCompletedTransactions('acc-1', undefined, undefined, true);
    const newestFirst: ITransaction[] = [];
    let page = await getCompletedTransactionsPage({ accountId: 'acc-1', includeFailed: true, fromEnd: true, limit: 1 });
    for (;;) {
      newestFirst.push(...page.transactions);
      if (!page.hasMore || page.nextCursor === null) break;
      page = await getCompletedTransactionsPage({
        accountId: 'acc-1',
        includeFailed: true,
        limit: 1,
        cursor: page.nextCursor
      });
    }

    const oldestFirstPageIds = ['a-failed', 'b-unconfirmed', 'z-completed'];
    expect(newestFirst.reverse().map(tx => tx.id)).toEqual(oldestFirstPageIds);
    expect(unlimited.map(tx => tx.id)).toEqual(['z-completed', 'a-failed', 'b-unconfirmed']);
  });

  it('pages equal-time fallback and failed rows in deterministic id order', async () => {
    txStore.push(
      {
        id: 'z-done',
        status: ITransactionStatus.Completed,
        accountId: 'acc-1',
        type: 'send',
        initiatedAt: 1,
        completedAt: 50
      },
      {
        id: 'a-fail',
        status: ITransactionStatus.Failed,
        accountId: 'acc-1',
        type: 'send',
        initiatedAt: 2,
        completedAt: 50
      },
      {
        id: 'b-fall',
        status: ITransactionStatus.Failed,
        accountId: 'acc-1',
        type: 'send',
        initiatedAt: 50,
        completedAt: 0
      },
      {
        id: 'm-open',
        status: ITransactionStatus.Unconfirmed,
        accountId: 'acc-1',
        type: 'send',
        initiatedAt: 3,
        completedAt: 50
      }
    );

    const unlimited = await getCompletedTransactions('acc-1', undefined, undefined, true);
    const newest = await getCompletedTransactionsPage({
      accountId: 'acc-1',
      includeFailed: true,
      fromEnd: true,
      limit: 1
    });
    expect(newest.transactions.map(tx => tx.id)).toEqual(['z-done']);

    const newestFirst: ITransaction[] = [...newest.transactions];
    let page = newest;
    for (;;) {
      if (!page.hasMore || page.nextCursor === null) break;
      page = await getCompletedTransactionsPage({
        accountId: 'acc-1',
        includeFailed: true,
        limit: 1,
        cursor: page.nextCursor
      });
      newestFirst.push(...page.transactions);
    }

    const oldestFirstPageIds = ['a-fail', 'b-fall', 'm-open', 'z-done'];
    expect(newestFirst.reverse().map(tx => tx.id)).toEqual(oldestFirstPageIds);
    expect(unlimited.map(tx => tx.id)).toEqual(['z-done', 'a-fail', 'b-fall', 'm-open']);
  });

  it('reads only the requested rows from a large equal-time bucket and resumes by id', async () => {
    const rows = Array.from({ length: 64 }, (_, index) => ({
      id: `tie-${String(index).padStart(3, '0')}`,
      status:
        index % 3 === 0
          ? ITransactionStatus.Completed
          : index % 3 === 1
            ? ITransactionStatus.Failed
            : ITransactionStatus.Unconfirmed,
      accountId: 'acc-1',
      type: 'send',
      initiatedAt: 1,
      completedAt: 50
    }));
    txStore.push(...rows);

    const newest = await getCompletedTransactionsPage({
      accountId: 'acc-1',
      includeFailed: true,
      limit: 3,
      fromEnd: true
    });
    expect(newest.transactions.map(tx => tx.id)).toEqual(['tie-063', 'tie-062', 'tie-061']);
    expect(newest.nextCursor).toEqual({
      effectiveTimestamp: 50,
      transactionId: 'tie-061',
      status: ITransactionStatus.Failed,
      initiatedAt: 1
    });
    expect(newest.hasMore).toBe(true);
    expect(transactionQueryMetrics.rowsVisited).toBeLessThanOrEqual(8);

    const newestFirst = [...newest.transactions];
    let page = newest;
    while (page.hasMore && page.nextCursor !== null) {
      page = await getCompletedTransactionsPage({
        accountId: 'acc-1',
        includeFailed: true,
        limit: 3,
        cursor: page.nextCursor
      });
      newestFirst.push(...page.transactions);
    }

    expect(newestFirst.map(tx => tx.id)).toEqual(rows.map(tx => tx.id).sort((a, b) => b.localeCompare(a)));
    expect(new Set(newestFirst.map(tx => tx.id)).size).toBe(rows.length);
  });

  it('reads the whole table when history is not bounded', async () => {
    const history: Array<
      Pick<ITransaction, 'id' | 'status' | 'accountId' | 'type' | 'initiatedAt'> & Partial<ITransaction>
    > = Array.from({ length: 40 }, (_, index) => ({
      id: `full-${String(index).padStart(2, '0')}`,
      status: index % 7 === 0 ? ITransactionStatus.Failed : ITransactionStatus.Completed,
      accountId: index % 11 === 0 ? 'acc-1_tag' : 'acc-2',
      type: 'send',
      faucetId: 'f1',
      initiatedAt: 1_000 - index,
      completedAt: index % 2 === 0 ? 0 : 1_000 - index
    }));
    history.push({
      id: 'full-unconfirmed',
      status: ITransactionStatus.Unconfirmed,
      accountId: 'acc-1',
      type: 'swap',
      faucetId: 'other',
      initiatedAt: 50,
      completedAt: 50,
      extraInputs: { requestedFaucetId: 'f1' }
    });
    txStore.push(...history);

    const unlimited = await getCompletedTransactions('acc-1', undefined, undefined, true, 'f1');
    const matches = history.filter(
      tx =>
        (tx.accountId === 'acc-1_tag' || tx.accountId === 'acc-1') &&
        (tx.faucetId === 'f1' || tx.extraInputs?.requestedFaucetId === 'f1') &&
        (tx.status === ITransactionStatus.Completed ||
          tx.status === ITransactionStatus.Failed ||
          tx.status === ITransactionStatus.Unconfirmed)
    );
    expect(unlimited.map(tx => tx.id).sort()).toEqual(matches.map(tx => tx.id).sort());
    expect(unlimited).toHaveLength(matches.length);
    expect(transactionQueryMetrics.rowsVisited).toBe(history.length * 3);

    transactionQueryMetrics.rowsVisited = 0;
    const completedOnly = await getCompletedTransactions('acc-1', undefined, undefined, false, 'f1');
    expect(completedOnly).toHaveLength(3);
    expect(completedOnly.map(tx => tx.id)).toEqual(['full-33', 'full-22', 'full-11']);
    expect(completedOnly.map(tx => tx.status)).toEqual([
      ITransactionStatus.Completed,
      ITransactionStatus.Completed,
      ITransactionStatus.Completed
    ]);
    expect(transactionQueryMetrics.rowsVisited).toBe(history.length);
  });
});

describe('getSwapSettlementNotes', () => {
  it('groups completed settlement consumes by kind and dedupes note ids', async () => {
    txStore.push(
      {
        id: 'c-1',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-1', 'n-2'],
        transactionId: 'chain-c-1',
        amount: 685n,
        faucetId: 'eth-faucet',
        completedAt: 1_700_000_000,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      },
      {
        id: 'c-2',
        type: 'consume',
        status: ITransactionStatus.Completed,
        // Same note re-tagged by a later batch — must not appear twice.
        noteIds: ['n-2'],
        amount: 685n,
        faucetId: 'eth-faucet',
        completedAt: 1_700_000_050,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      },
      {
        id: 'c-3',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteId: 'n-3',
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
      }
    );

    const notes = await getSwapSettlementNotes('swap-1');

    expect(notes.settled).toEqual(['n-1', 'n-2']);
    expect(notes.reclaimed).toEqual(['n-3']);
    expect(notes.settledTransactions[0]).toEqual({
      id: 'c-1',
      transactionId: 'chain-c-1',
      noteIds: ['n-1', 'n-2'],
      amount: 685n,
      faucetId: 'eth-faucet',
      completedAt: 1_700_000_000
    });
    // Deduplicating only the id set left the transaction array disagreeing with
    // it: the receipt drew n-2 in two rows, and a caller summing the rows'
    // amounts to infer the fill counted the same 685 twice. A row whose notes
    // were all claimed by an earlier consume is that same claim seen again.
    expect(notes.settledTransactions.map(tx => tx.id)).toEqual(['c-1']);
    expect(notes.settledTransactions.flatMap(tx => tx.noteIds)).toEqual(['n-1', 'n-2']);
    expect(notes.reclaimedTransactions[0]?.id).toBe('c-3');
  });

  it('sums the recorded payback amounts only when each note of the claim has one', async () => {
    txStore.push(
      {
        id: 'c-1',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-1', 'n-2'],
        amount: 1000n,
        completedAt: 1_700_000_000,
        extraInputs: {
          swapOrderTxId: 'swap-1',
          swapSettleKind: 'settle',
          swapPaybackAmounts: { 'n-1': '400', 'n-2': '600' }
        }
      },
      {
        id: 'c-2',
        type: 'consume',
        status: ITransactionStatus.Completed,
        // A claim that also took a note that settlement did not record: its sum can count another source.
        noteIds: ['n-3', 'n-4'],
        amount: 900n,
        completedAt: 1_700_000_050,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle', swapPaybackAmounts: { 'n-3': '500' } }
      },
      {
        id: 'c-3',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-5'],
        completedAt: 1_700_000_100,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim', swapPaybackAmounts: { 'n-5': '700' } }
      }
    );

    const notes = await getSwapSettlementNotes('swap-1');

    expect(notes.settledTransactions.map(tx => tx.paybackAmount)).toEqual([1000n, undefined]);
    expect(notes.reclaimedTransactions[0]?.paybackAmount).toBeUndefined();
  });

  it('attributes an overlapping note to the earlier consume only', async () => {
    // A later batch that covers a new note as well as one already claimed keeps
    // its row — it delivered something — but not the duplicate id.
    txStore.push(
      {
        id: 'c-1',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-1'],
        transactionId: 'chain-1',
        completedAt: 1_700_000_000,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      },
      {
        id: 'c-2',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-1', 'n-2'],
        transactionId: 'chain-2',
        completedAt: 1_700_000_100,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      }
    );

    const notes = await getSwapSettlementNotes('swap-1');

    expect(notes.settled).toEqual(['n-1', 'n-2']);
    expect(notes.settledTransactions.map(tx => tx.noteIds)).toEqual([['n-1'], ['n-2']]);
  });

  it('reports no amount for a row whose notes were split across consumes', async () => {
    // `amount` is an aggregate over the row's whole note list, so it stops
    // describing the row once part of that list belongs to an earlier consume.
    // Keeping it overstated the money: 400 + 600 read as 1000 received where
    // only 600 arrived. There is no per-note breakdown to split it with, so the
    // honest value is "unknown" — which the receipt renders as such.
    txStore.push(
      {
        id: 'c-1',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-1'],
        transactionId: 'chain-1',
        amount: 400n,
        faucetId: 'eth-faucet',
        completedAt: 1_700_000_000,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      },
      {
        id: 'c-2',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-1', 'n-2'],
        transactionId: 'chain-2',
        amount: 600n,
        faucetId: 'eth-faucet',
        completedAt: 1_700_000_100,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      }
    );

    const notes = await getSwapSettlementNotes('swap-1');

    expect(notes.settledTransactions.map(tx => [tx.id, tx.noteIds, tx.amount])).toEqual([
      ['c-1', ['n-1'], 400n],
      ['c-2', ['n-2'], undefined]
    ]);
  });

  it('orders same-second consumes by chain id so every device numbers the fills alike', async () => {
    // `completedAt` is a one-second local stamp and auto-consume settles a batch
    // within one tick, so ties are ordinary. Falling through to the Dexie scan's
    // primary-key order numbered those fills by row UUID — arbitrary, and
    // different on each device that saw the same order. Rows are pushed in
    // reverse chain order here to prove the comparator, not the input order.
    txStore.push(
      {
        id: 'uuid-a',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-2'],
        transactionId: 'chain-2',
        completedAt: 1_700_000_000,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      },
      {
        id: 'uuid-b',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-1'],
        transactionId: 'chain-1',
        completedAt: 1_700_000_000,
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      }
    );

    const notes = await getSwapSettlementNotes('swap-1');

    expect(notes.settledTransactions.map(tx => tx.transactionId)).toEqual(['chain-1', 'chain-2']);
    expect(notes.settled).toEqual(['n-1', 'n-2']);
  });

  it('treats an untagged kind as a settle and reads the singular noteId', async () => {
    txStore.push({
      id: 'c-1',
      type: 'consume',
      status: ITransactionStatus.Completed,
      noteId: 'n-1',
      extraInputs: { swapOrderTxId: 'swap-1' }
    });

    const notes = await getSwapSettlementNotes('swap-1');

    expect(notes.settled).toEqual(['n-1']);
    expect(notes.reclaimed).toEqual([]);
  });

  it('ignores consumes for other orders, other types and non-completed rows', async () => {
    txStore.push(
      {
        id: 'c-other-order',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-x'],
        extraInputs: { swapOrderTxId: 'swap-2', swapSettleKind: 'settle' }
      },
      {
        id: 'c-queued',
        type: 'consume',
        status: ITransactionStatus.Queued,
        noteIds: ['n-y'],
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
      },
      {
        id: 'c-not-consume',
        type: 'send',
        status: ITransactionStatus.Completed,
        noteIds: ['n-z'],
        extraInputs: { swapOrderTxId: 'swap-1' }
      },
      { id: 'c-untagged', type: 'consume', status: ITransactionStatus.Completed, noteIds: ['n-w'] }
    );

    const notes = await getSwapSettlementNotes('swap-1');

    expect(notes.settled).toEqual([]);
    expect(notes.reclaimed).toEqual([]);
  });

  it('returns empty buckets when the order has no settlement consumes at all', async () => {
    const notes = await getSwapSettlementNotes('swap-unknown');
    expect(notes).toEqual({
      settled: [],
      reclaimed: [],
      settledTransactions: [],
      reclaimedTransactions: []
    });
  });

  it('loads both orders with one indexed query', async () => {
    txStore.push(
      {
        id: 'c-a',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-shared'],
        transactionId: 'chain-a',
        amount: 10n,
        faucetId: 'requested',
        completedAt: 10,
        extraInputs: { swapOrderTxId: 'swap-a', swapSettleKind: 'settle' }
      },
      {
        id: 'c-b',
        type: 'consume',
        status: ITransactionStatus.Completed,
        noteIds: ['n-shared'],
        transactionId: 'chain-b',
        amount: 4n,
        faucetId: 'offered',
        completedAt: 11,
        extraInputs: { swapOrderTxId: 'swap-b', swapSettleKind: 'reclaim' }
      },
      {
        id: 'c-send',
        type: 'send',
        status: ITransactionStatus.Completed,
        noteIds: ['n-send'],
        extraInputs: { swapOrderTxId: 'swap-noise' }
      },
      {
        id: 'c-open',
        type: 'consume',
        status: ITransactionStatus.Queued,
        noteIds: ['n-open'],
        extraInputs: { swapOrderTxId: 'swap-noise', swapSettleKind: 'settle' }
      }
    );

    const notes = await getSwapSettlementNotesForOrders(['swap-a', 'swap-b', 'swap-noise', 'swap-absent']);
    const anyOf = settlementAnyOf;
    expect(anyOf).toHaveBeenCalledTimes(1);
    expect(anyOf).toHaveBeenCalledWith(['swap-a', 'swap-b', 'swap-noise', 'swap-absent']);
    // The same note id on two orders stays on both: each order keeps its own claimed-note set.
    expect(notes.get('swap-a')?.settled).toEqual(['n-shared']);
    expect(notes.get('swap-a')?.reclaimed).toEqual([]);
    expect(notes.get('swap-a')?.settledTransactions.map(tx => tx.id)).toEqual(['c-a']);
    expect(notes.get('swap-b')?.settled).toEqual([]);
    expect(notes.get('swap-b')?.reclaimed).toEqual(['n-shared']);
    expect(notes.get('swap-b')?.reclaimedTransactions.map(tx => tx.id)).toEqual(['c-b']);
    const empty = {
      settled: [],
      reclaimed: [],
      settledTransactions: [],
      reclaimedTransactions: []
    };
    expect(notes.get('swap-noise')).toEqual(empty);
    expect(notes.get('swap-absent')).toEqual(empty);
  });
});

describe('cancelStaleQueuedTransactions', () => {
  it('cancels transactions that exceeded MAX_QUEUED_AGE', async () => {
    const longAgo = Math.floor(Date.now() / 1000) - 3600; // 1 hour ago
    txStore.push({
      id: 'tx-stale',
      status: ITransactionStatus.Queued,
      initiatedAt: longAgo,
      accountId: 'acc-1'
    });
    await cancelStaleQueuedTransactions();
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
  });

  it('does not cancel recent queued transactions', async () => {
    txStore.push({
      id: 'tx-fresh',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
    await cancelStaleQueuedTransactions();
    expect(txStore[0]!.status).toBe(ITransactionStatus.Queued);
  });

  it('leaves stale queuedUncertainBurn rows untouched when called directly', async () => {
    const longAgo = Math.floor(Date.now() / 1000) - 3600;
    const evidence = [{ attemptId: 'att-1', capturedAt: longAgo, source: 'send', transactionId: '0xtx' }];
    txStore.push({
      id: 'tx-uncertain-burn',
      type: 'bridged-send',
      status: ITransactionStatus.Queued,
      initiatedAt: longAgo,
      completedAt: 123456,
      accountId: 'acc-1',
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 },
      submitEvidence: evidence
    });

    await cancelStaleQueuedTransactions();

    expect(txStore[0]!.status).toBe(ITransactionStatus.Queued);
    expect(txStore[0]!.error).toBeUndefined();
    expect(txStore[0]!.submitEvidence).toEqual(evidence);
    expect(txStore[0]!.completedAt).toBe(123456);
  });
});

describe('waitForTransactionCompletion — error subscription', () => {
  it('resolves with errorMessage when liveQuery subscription errors', async () => {
    // Override dexie mock to trigger subscriber.error
    const dexie = require('dexie');
    dexie.liveQuery.mockImplementationOnce(() => ({
      subscribe: (subscriber: any) => {
        setTimeout(() => {
          if (subscriber.error) subscriber.error(new Error('sub-err'));
        }, 0);
        return { unsubscribe: jest.fn() };
      }
    }));
    const result = await waitForTransactionCompletion('tx-error');
    expect(result).toEqual({ errorMessage: 'sub-err' });
  });

  it('resolves with Failed error message (fallback "Transaction failed")', async () => {
    txStore.push({ id: 'tx-f', status: ITransactionStatus.Failed });
    const result = await waitForTransactionCompletion('tx-f');
    expect(result).toEqual({ errorMessage: 'Transaction failed' });
  });

  it('resolves (never hangs) when a row reaches Completed with no resultBytes', async () => {
    // The failure this guards: `TransactionResult.deserialize(undefined)` throws
    // INSIDE dexie's `next` callback, after `cleanup()` has cleared the 5-minute
    // timeout. The promise then settles as neither success nor timeout and the
    // awaiting Epoch bridge/earn note builder blocks forever.
    txStore.push({
      id: 'tx-no-result',
      status: ITransactionStatus.Completed,
      completedAt: Math.floor(Date.now() / 1000)
    });
    const result = await waitForTransactionCompletion('tx-no-result');
    expect(result).toEqual({ errorMessage: 'Transaction completed without a transaction result' });
  });

  it('answers a result the reaper released as expired, not as a missing result', async () => {
    // The reaper stamps resultReleasedAt when it deletes the blob, and a dApp polling
    // window.miden.waitForTransaction must be able to tell that from the defect above.
    txStore.push({
      id: 'tx-expired',
      status: ITransactionStatus.Completed,
      transactionId: '0xabc',
      completedAt: Math.floor(Date.now() / 1000) - 3600,
      resultReleasedAt: Math.floor(Date.now() / 1000) - 3000
    });
    const result = await waitForTransactionCompletion('tx-expired');
    expect(result).toEqual({
      errorMessage: 'Transaction result expired: results are kept for 10 minutes after completion'
    });
  });

  it('keeps the missing-result answer for an old row that never stored a result', async () => {
    // Landed rows marked Completed by a post-submit path carry no result from the start, so age
    // alone must not turn that into an expiry.
    txStore.push({
      id: 'tx-never-stored',
      status: ITransactionStatus.Completed,
      completedAt: Math.floor(Date.now() / 1000) - 3600
    });
    const result = await waitForTransactionCompletion('tx-never-stored');
    expect(result).toEqual({ errorMessage: 'Transaction completed without a transaction result' });
  });

  it('tells the dApp a landed row with no resultBytes was accepted, naming its transaction id (#1233)', async () => {
    // Age alone does not turn it into an expiry either.
    txStore.push({
      id: 'tx-landed',
      status: ITransactionStatus.Completed,
      transactionId: '0xabc',
      completedAt: Math.floor(Date.now() / 1000) - 3600
    });
    const result = await waitForTransactionCompletion('tx-landed');
    expect(result).toEqual({
      errorMessage: 'Transaction 0xabc was accepted by the network, but its result is not available'
    });
  });

  it('returns txHash and delegatedOutputNotes when resultBytes is absent on a delegated Guardian completion', async () => {
    txStore.push({
      id: 'tx-delegated-send',
      status: ITransactionStatus.Completed,
      transactionId: '0xdef',
      delegatedOutputNotes: ['AQID'],
      completedAt: Math.floor(Date.now() / 1000)
    });
    await expect(waitForTransactionCompletion('tx-delegated-send')).resolves.toEqual({
      txHash: '0xdef',
      outputNotes: ['AQID']
    });

    txStore.push({
      id: 'tx-delegated-consume',
      status: ITransactionStatus.Completed,
      transactionId: '0x123',
      delegatedOutputNotes: [],
      completedAt: Math.floor(Date.now() / 1000)
    });
    await expect(waitForTransactionCompletion('tx-delegated-consume')).resolves.toEqual({
      txHash: '0x123',
      outputNotes: []
    });
  });

  it('resolves with the error message when deserializing the result throws', async () => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const original = sdk.TransactionResult.deserialize;
    sdk.TransactionResult.deserialize = jest.fn(() => {
      throw new Error('corrupt result bytes');
    });
    try {
      txStore.push({
        id: 'tx-bad-result',
        status: ITransactionStatus.Completed,
        transactionId: '0xdef',
        resultBytes: new Uint8Array([9, 9, 9])
      });
      const result = await waitForTransactionCompletion('tx-bad-result');
      expect(result).toEqual({ errorMessage: 'corrupt result bytes' });
    } finally {
      sdk.TransactionResult.deserialize = original;
    }
  });
});

describe('generateTransactionsLoop error paths', () => {
  const dummySign = jest.fn(async () => new Uint8Array([1]));
  // Each test below restores the lock it stubs only after its assertions, so a failing one would
  // hand its throwing stub to every later test in the file.
  const lockSdk = require('../sdk/miden-client');
  const realLock = lockSdk.withWasmClientLock;
  afterEach(() => {
    lockSdk.withWasmClientLock = realLock;
  });

  it('returns void when there are no queued transactions', async () => {
    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBeUndefined();
  });

  it('restores stale queuedUncertainBurn rows to Unconfirmed before expiry in generateTransactionsLoop even while another tx is in progress', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const longAgo = nowSec - 3600;
    const evidence = [{ attemptId: 'att-loop', capturedAt: longAgo, source: 'send', transactionId: '0xtx-loop' }];
    txStore.push(
      {
        id: 'tx-in-progress',
        type: 'send',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: nowSec,
        processingStartedAt: nowSec,
        accountId: 'acc-2'
      },
      {
        id: 'tx-uncertain-burn-loop',
        type: 'bridged-send',
        status: ITransactionStatus.Queued,
        initiatedAt: longAgo,
        completedAt: 222222,
        accountId: 'acc-1',
        extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 },
        submitEvidence: evidence
      }
    );

    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);

    const burn = txStore.find(t => t.id === 'tx-uncertain-burn-loop')!;
    expect(burn.status).toBe(ITransactionStatus.Unconfirmed);
    expect(burn.error).toBeUndefined();
    expect(burn.submitEvidence).toEqual(evidence);
    expect(burn.completedAt).toBe(222222);
  });

  it('skips queuedUncertainBurn rows at the stranded-row requeue wake ceiling', async () => {
    const gm = require('lib/miden/front/guardian-manager');
    const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    _g.__txBrTest.isExtension = false;
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const longAgo = nowSec - 3600;
      const evidence = [{ attemptId: 'att-wake', capturedAt: longAgo, source: 'send', transactionId: '0xtx-wake' }];
      gm.isGuardianAccount.mockImplementationOnce(async () => true);
      gm.getOrCreateMultisigService.mockImplementationOnce(async () => {
        throw new TypeError('Failed to fetch');
      });

      txStore.push({
        id: 'tx-uncertain-burn-wake',
        type: 'send',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec,
        completedAt: 333333,
        accountId: 'guardian-acc'
      });

      const outcome = await safeGenerateTransactionsLoop(dummySign, true, stubGuardianProvider);
      expect(outcome).toBe('requeued');
      const row = txStore.find(t => t.id === 'tx-uncertain-burn-wake')!;
      // Simulate the loop lock staying held all the way to the absolute ceiling (the real reason
      // the stranded-row expiry path exists) while the row is a stale queuedUncertainBurn.
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          ...globalThis.navigator,
          locks: {
            request: jest.fn(async (_name: string, _opts: unknown, cb: (lock: unknown) => unknown) => cb(null))
          }
        }
      });
      row.type = 'bridged-send';
      row.extraInputs = { provider: 'usdcx', destinationNetwork: 11155111 };
      row.initiatedAt = longAgo;
      row.submitEvidence = evidence;

      await jest.advanceTimersByTimeAsync(32 * 60 * 1000);

      expect(row.status).toBe(ITransactionStatus.Unconfirmed);
      expect(row.error).not.toBe(TRANSACTION_EXPIRED_ERROR);
      expect(row.error).toBeUndefined();
      expect(row.submitEvidence).toEqual(evidence);
      expect(row.completedAt).toBe(333333);
      expect(jest.getTimerCount()).toBe(0);
      expect(warn.mock.calls.some(call => String(call[0]).includes('expired the row'))).toBe(false);
    } finally {
      if (origNavigator) Object.defineProperty(globalThis, 'navigator', origNavigator);
      warn.mockRestore();
      jest.clearAllTimers();
      jest.useRealTimers();
      _g.__txBrTest.isExtension = true;
    }
  });

  it('re-checks queuedUncertainBurn inside the atomic modify guard at the stranded-row wake ceiling', async () => {
    const gm = require('lib/miden/front/guardian-manager');
    const repo = require('lib/miden/repo');
    const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const realWhere = repo.transactions.where.getMockImplementation();
    _g.__txBrTest.isExtension = false;
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const longAgo = nowSec - 3600;
      const evidence = [{ attemptId: 'att-race', capturedAt: longAgo, source: 'send', transactionId: '0xtx-race' }];
      gm.isGuardianAccount.mockImplementationOnce(async () => true);
      gm.getOrCreateMultisigService.mockImplementationOnce(async () => {
        throw new TypeError('Failed to fetch');
      });

      txStore.push({
        id: 'tx-uncertain-burn-race',
        type: 'send',
        status: ITransactionStatus.Queued,
        initiatedAt: nowSec,
        completedAt: 444444,
        accountId: 'guardian-acc'
      });

      const startMs = Date.now();
      const outcome = await safeGenerateTransactionsLoop(dummySign, true, stubGuardianProvider);
      expect(outcome).toBe('requeued');
      const row = txStore.find(t => t.id === 'tx-uncertain-burn-race')!;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          ...globalThis.navigator,
          locks: {
            request: jest.fn(async (_name: string, _opts: unknown, cb: (lock: unknown) => unknown) => cb(null))
          }
        }
      });
      row.initiatedAt = longAgo;
      let raced = false;
      const modifyResults: unknown[] = [];
      repo.transactions.where.mockImplementation((query: { id?: string }) => {
        const handle = realWhere(query);
        return {
          ...handle,
          first: async () => {
            const seen = await handle.first();
            if (!raced && query.id === 'tx-uncertain-burn-race' && Date.now() >= startMs + 31 * 60 * 1000) {
              raced = true;
              row.type = 'bridged-send';
              row.extraInputs = { provider: 'usdcx', destinationNetwork: 11155111 };
              row.submitEvidence = evidence;
              return { ...seen, type: 'send', submitEvidence: undefined };
            }
            return seen;
          },
          modify: async (fn: (dbTx: Record<string, unknown>) => unknown) => {
            let declined = false;
            const res = await handle.modify((dbTx: Record<string, unknown>) => {
              const out = fn(dbTx);
              if (out === false) declined = true;
              return out;
            });
            modifyResults.push(declined ? false : res);
            return res;
          }
        };
      });

      await jest.advanceTimersByTimeAsync(32 * 60 * 1000);

      expect(raced).toBe(true);
      expect(modifyResults).toContain(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('another driver had already taken it'));
      expect(row.status).toBe(ITransactionStatus.Queued);
      expect(row.error).toBeUndefined();
      expect(row.submitEvidence).toEqual(evidence);
      expect(row.completedAt).toBe(444444);

      await jest.advanceTimersByTimeAsync(32 * 60 * 1000);
      expect(row.status).toBe(ITransactionStatus.Unconfirmed);
      expect(row.error).toBeUndefined();
      expect(row.submitEvidence).toEqual(evidence);
      expect(row.completedAt).toBe(444444);
    } finally {
      if (realWhere) repo.transactions.where.mockImplementation(realWhere);
      if (origNavigator) Object.defineProperty(globalThis, 'navigator', origNavigator);
      warn.mockRestore();
      jest.clearAllTimers();
      jest.useRealTimers();
      _g.__txBrTest.isExtension = true;
    }
  });

  it('cancels the tx when generateTransaction throws a generic error', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    // First call (sync) succeeds, second call (tx execution) throws
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) throw new Error('tx-execution-failed');
      return fn();
    });

    txStore.push({
      id: 'tx-q1',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);

    sdk.withWasmClientLock = origLock;
  });

  it('marks Completed on the SDK apply-after-submit error text', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) {
        throw new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE);
      }
      return fn();
    });

    txStore.push({
      id: 'tx-apply-fail',
      type: 'consume',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    // The whole point of this error code: the transaction IS on chain, only the
    // local apply failed, so the row must not be demoted to Failed — that would
    // offer a retry for a consume that already happened. Accepting either
    // terminal status here made the test's own name unfalsifiable.
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.displayMessage).toBe('Received');

    sdk.withWasmClientLock = origLock;
  });

  it('marks a bridged-send Failed (never Completed) on the apply-after-submit error', async () => {
    // `createBridgeP2IDNote` blocks on `waitForTransactionCompletion` and reads
    // `outputNoteIds` off the finished row. This generic post-submit path has no
    // TransactionResult to write, so a Completed row here would hang the Epoch
    // bridge forever while reporting success — Fail it instead.
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) {
        throw new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE);
      }
      return fn();
    });

    txStore.push({
      id: 'tx-bridge-apply-fail',
      type: 'bridged-send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1',
      requestBytes: new Uint8Array([51, 52, 53]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: { provider: 'epoch', recallBlocks: 1200 }
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    const row = txStore.find(t => t.id === 'tx-bridge-apply-fail');
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.status).not.toBe(ITransactionStatus.Completed);

    sdk.withWasmClientLock = origLock;
  });

  const runEpochBridgeLeafFailing = async (id: string, error: Error) => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) throw error;
      return fn();
    });
    txStore.push({
      id,
      type: 'bridged-send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1',
      requestBytes: new Uint8Array([54, 55, 56]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: {
        provider: 'epoch',
        claimStatus: 'not-applicable',
        recallBlocks: 1200,
        reclaimNoteId: 'note-stamped'
      }
    });
    try {
      expect(await generateTransactionsLoop(dummySign, true, stubGuardianProvider)).toBe(false);
    } finally {
      sdk.withWasmClientLock = origLock;
    }
    return txStore.find(t => t.id === id);
  };

  it('records the landed note of an Epoch bridged-send whose apply failed after submit (#1250)', async () => {
    // Nothing else records it: the bridge's own failure handling runs in the realm driving it, which may be gone.
    const row = await runEpochBridgeLeafFailing('tx-bridge-landed', new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE));

    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.outputNoteIds).toEqual(['note-stamped']);
    expect(row.extraInputs.epochStatus).toBe('failed');
    expect(row.extraInputs.claimStatus).toBe('failed');
  });

  it('records nothing for an Epoch bridged-send that failed before submit (#1250)', async () => {
    const row = await runEpochBridgeLeafFailing('tx-bridge-pre-submit', new Error('tx-execution-failed'));

    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.outputNoteIds).toBeUndefined();
    expect(row.extraInputs.epochStatus).toBeUndefined();
    expect(row.extraInputs.claimStatus).toBe('not-applicable');
  });

  it('records the landed id on the result-awaiting row it fails (#1233)', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      callCount++;
      if (callCount >= 2) {
        throw Object.assign(new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE), { landed: { transactionId: '0xbridge' } });
      }
      return fn();
    });

    txStore.push({
      id: 'tx-bridge-apply-id',
      type: 'bridged-send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1',
      requestBytes: new Uint8Array([57, 58, 59]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: { provider: 'epoch', recallBlocks: 1200 }
    });

    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);

    const row = txStore.find(t => t.id === 'tx-bridge-apply-id');
    expect(row.status).toBe(ITransactionStatus.Failed);
    // Its receipt names the transaction the Epoch caller stopped waiting for.
    expect(row.transactionId).toBe('0xbridge');

    sdk.withWasmClientLock = origLock;
  });

  it('still fails the result-awaiting row when its landed id cannot be recorded (#1233)', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      callCount++;
      if (callCount >= 2) {
        throw Object.assign(new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE), { landed: { transactionId: '0xbridge' } });
      }
      return fn();
    });
    // The store that failed the apply fails the id's write too; every other write lands.
    const repo = require('lib/miden/repo');
    const whereImpl = repo.transactions.where.getMockImplementation();
    repo.transactions.where.mockImplementation((query: { id: string }) => {
      const handle = whereImpl(query);
      return {
        ...handle,
        modify: async (fn: (tx: Record<string, unknown>) => void) => {
          const probe: Record<string, unknown> = {};
          fn(probe);
          if (Object.keys(probe).length === 1 && probe.transactionId === '0xbridge') throw new Error('store closed');
          return handle.modify(fn);
        }
      };
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    txStore.push({
      id: 'tx-bridge-apply-id-lost',
      type: 'bridged-send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1',
      requestBytes: new Uint8Array([61, 62, 63]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: { provider: 'epoch', recallBlocks: 1200 }
    });

    try {
      await expect(generateTransactionsLoop(dummySign, true, stubGuardianProvider)).resolves.toBe(false);

      const row = txStore.find(t => t.id === 'tx-bridge-apply-id-lost');
      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.transactionId).toBeUndefined();
    } finally {
      repo.transactions.where.mockImplementation(whereImpl);
      warnSpy.mockRestore();
      sdk.withWasmClientLock = origLock;
    }
  });

  it('marks an AGGLAYER bridged-send Completed (never Failed) on the apply-after-submit error', async () => {
    // The route matters, not the type. An Agglayer (Slow) bridge-out is queued by
    // `initiateB2AggBridge`, which returns the txId immediately and never awaits the
    // row — so there is no waiter to strand, and the B2AGG note IS on chain. Failing
    // it is actively harmful: `BridgeClaimSection` gates the deposit tracker and the
    // whole Connect-wallet / Claim-Asset block on `status !== Failed`, so a Failed row
    // removes the only in-wallet path to claim the bridged funds on L1 (the "Reclaim
    // funds" fallback is Epoch-only), and Retry re-submits the same pre-built
    // requestBytes, which the node rejects.
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) {
        throw new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE);
      }
      return fn();
    });

    txStore.push({
      id: 'tx-agglayer-apply-fail',
      type: 'bridged-send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1',
      requestBytes: new Uint8Array([9]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: { provider: 'agglayer', destinationAddress: '0xdest', claimStatus: 'pending' }
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    const row = txStore.find(t => t.id === 'tx-agglayer-apply-fail');
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.status).not.toBe(ITransactionStatus.Failed);
    expect(row.displayMessage).toBe('Bridged to EVM');

    sdk.withWasmClientLock = origLock;
  });

  // The loop catch has no result to label from, so a landed row takes the label its type's normal
  // completion writes, the one the Guardian catch gives it too (#1233).
  it.each([
    ['self-reclaim consume', { type: 'consume', secondaryAccountId: 'acc-1' }, 'Reclaimed'],
    [
      'swap',
      {
        type: 'swap',
        faucetId: 'faucet-1',
        amount: '5',
        requestBytes: new Uint8Array([7]),
        extraInputs: { requestedFaucetId: 'faucet-2', requestedAmount: '10' }
      },
      'Swapped'
    ],
    // No private-note count is known, so the execute may owe one.
    [
      'execute',
      { type: 'execute', requestBytes: new Uint8Array([8]) },
      'Executed - the private note could not be delivered'
    ]
  ])(
    'labels a landed %s as its completion handler would on the apply-after-submit error (#1233)',
    async (_label, fields, label) => {
      const sdk = require('../sdk/miden-client');
      const origLock = sdk.withWasmClientLock;
      let callCount = 0;
      sdk.withWasmClientLock = jest.fn(async (fn: any) => {
        callCount++;
        if (callCount >= 2) {
          throw new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE);
        }
        return fn();
      });
      txStore.push({
        id: 'tx-landed-label',
        status: ITransactionStatus.Queued,
        initiatedAt: Math.floor(Date.now() / 1000),
        accountId: 'acc-1',
        ...fields
      });

      try {
        const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
        expect(result).toBe(false);
      } finally {
        sdk.withWasmClientLock = origLock;
      }
      const row = txStore.find(t => t.id === 'tx-landed-label');
      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(row.displayMessage).toBe(label);
    }
  );

  it('cancels when errorCode is InputNoteAlreadyConsumedOnChain', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) {
        const err: any = new Error('note consumed');
        err.errorCode = 'InputNoteAlreadyConsumedOnChain';
        throw err;
      }
      return fn();
    });

    txStore.push({
      id: 'tx-consumed',
      type: 'consume',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);

    sdk.withWasmClientLock = origLock;
  });

  it('defers on the locked tag the hold carried out, with no locked text in the message (#878)', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      // What withWasmClientLock rejects with once its hold's sign recorded locked.
      if (callCount >= 2) {
        throw Object.assign(new Error('failed to execute transaction: JsValue(Error: opaque)'), { reason: 'locked' });
      }
      return fn();
    });
    txStore.push({
      id: 'tx-locked-tag',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Queued);
    sdk.withWasmClientLock = origLock;
  });

  it('fails a plain rejection: the loop reads only the error (the hold-keyed isolation is pinned in miden-client.test.ts)', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) throw new Error('failed to execute transaction: JsValue(Error: node timeout)');
      return fn();
    });
    txStore.push({
      id: 'tx-plain-failure',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    sdk.withWasmClientLock = origLock;
  });

  it('leaves the tx Queued (not Failed) when the wallet was locked mid-sign', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) throw new Error('executeTransaction failed: vault is null');
      return fn();
    });
    txStore.push({
      id: 'tx-locked',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      lastDeferral: 'preflight_sync_failed',
      accountId: 'acc-1'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    // Locked → the loop skips cancellation (NOT Failed) AND genuinely returns the
    // row to Queued. `generateTransaction` had already advanced it to
    // GeneratingTransaction, which is exactly what `getTransactionsInProgress()`
    // selects — leaving it there would head-of-line block the FIFO for every
    // account until the stuck reaper Failed it (30 min desktop / 2 min mobile).
    expect(txStore[0]!.status).toBe(ITransactionStatus.Queued);
    expect(txStore[0]!.processingStartedAt).toBeUndefined();
    expect(txStore[0]!.lastDeferral).toBe('wallet_locked');
    // Backed off so a still-locked wallet doesn't re-attempt every ~5s poll.
    expect(txStore[0]!.nextEligibleAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    // The in-progress set is empty, so the very next loop pass can pick up
    // another account's queued transaction instead of returning early.
    expect(txStore.filter(t => t.status === ITransactionStatus.GeneratingTransaction)).toEqual([]);

    sdk.withWasmClientLock = origLock;
  });

  const makeSepoliaBurnRow = (id: string) => ({
    id,
    type: 'bridged-send',
    status: ITransactionStatus.Queued,
    initiatedAt: Math.floor(Date.now() / 1000),
    accountId: 'acc-1',
    faucetId: 'faucet-usdcx',
    amount: '1000000',
    requestBytes: new Uint8Array([1, 2, 3]),
    approvedOutputNoteIds: ['0xnote-1'],
    extraInputs: {
      provider: 'usdcx',
      destinationNetwork: 11155111,
      usdcxBurn: { sourceNetwork: 'testnet', destinationDomain: 0, noteId: '0xnote-1' },
      bridgeOperation: {
        owner: 'wallet',
        version: 1,
        operationId: `op-${id}`,
        revision: 'rev-1',
        walletScope: { network: 'testnet', rpcUrl: 'https://rpc.testnet.example' },
        review: {},
        sepoliaBurn: {
          unlockId: 'unlock-1',
          noteId: '0xnote-1',
          requestHash: 'hash-1',
          expiresAt: Date.now() + 60_000
        }
      }
    }
  });

  it('fails a Sepolia burn immediately without preflight_sync_failed requeue when post-sync assertOwnedNativeBridgeSource vetoes', async () => {
    const sepoliaApproval = require('./sepolia-approval');
    const bridgeOperation = require('lib/bridge/operation');
    const actualAssertQueued =
      jest.requireActual<typeof import('./sepolia-approval')>('./sepolia-approval').assertQueuedSepoliaCurrent;
    const actualAssertCurrent =
      jest.requireActual<typeof import('lib/bridge/operation')>('lib/bridge/operation').assertBridgeOperationCurrent;
    sepoliaApproval.assertQueuedSepoliaCurrent.mockImplementation(() => undefined);
    bridgeOperation.assertBridgeOperationCurrent.mockImplementation(() => undefined);
    let syncResolved = false;
    mockSyncState.mockImplementationOnce(async () => {
      syncResolved = true;
      const current = txStore[0]!;
      txStore[0] = {
        ...current,
        extraInputs: {
          ...current.extraInputs,
          bridgeOperation: { ...current.extraInputs.bridgeOperation, revision: 'rev-2' }
        }
      };
    });
    txStore.push(makeSepoliaBurnRow('tx-sepolia-post-sync-veto'));

    try {
      const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
      expect(result).toBe(false);
      expect(syncResolved).toBe(true);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
      expect(txStore[0]!.error).toContain('Bridge operation identity changed');
      expect(txStore[0]!.lastDeferral).not.toBe('preflight_sync_failed');
      expect(txStore[0]!.nextEligibleAt).toBeUndefined();
    } finally {
      sepoliaApproval.assertQueuedSepoliaCurrent.mockImplementation(actualAssertQueued);
      bridgeOperation.assertBridgeOperationCurrent.mockImplementation(actualAssertCurrent);
    }
  });

  it('requeues a transaction with preflight_sync_failed when syncUnderBoundedLock itself rejects', async () => {
    mockSyncState.mockRejectedValueOnce(new Error('node unavailable'));
    txStore.push({
      id: 'tx-sync-rejected',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Queued);
    expect(txStore[0]!.stage).toBe('syncing');
    expect(txStore[0]!.lastDeferral).toBe('preflight_sync_failed');
    expect(txStore[0]!.nextEligibleAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it('fails a locked Sepolia burn immediately without wallet_locked requeue', async () => {
    const sepoliaApproval = require('./sepolia-approval');
    const bridgeOperation = require('lib/bridge/operation');
    const actualAssertQueued =
      jest.requireActual<typeof import('./sepolia-approval')>('./sepolia-approval').assertQueuedSepoliaCurrent;
    const actualAssertCurrent =
      jest.requireActual<typeof import('lib/bridge/operation')>('lib/bridge/operation').assertBridgeOperationCurrent;
    sepoliaApproval.assertQueuedSepoliaCurrent.mockImplementation(() => undefined);
    bridgeOperation.assertBridgeOperationCurrent.mockImplementation(() => undefined);
    mockSyncState.mockRejectedValueOnce(
      Object.assign(new Error('executeTransaction failed: vault is null'), { reason: 'locked' })
    );
    txStore.push(makeSepoliaBurnRow('tx-sepolia-locked'));

    try {
      const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
      expect(result).toBe(false);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
      expect(txStore[0]!.error).toContain('vault is null');
      expect(txStore[0]!.lastDeferral).not.toBe('wallet_locked');
      expect(txStore[0]!.nextEligibleAt).toBeUndefined();
    } finally {
      sepoliaApproval.assertQueuedSepoliaCurrent.mockImplementation(actualAssertQueued);
      bridgeOperation.assertBridgeOperationCurrent.mockImplementation(actualAssertCurrent);
    }
  });

  it('does NOT requeue a lock-recovery eviction that lands alongside a stale locked auth reason (#775)', async () => {
    // The locked-defer branch reads the error alone, and an evicted write's error
    // can read as locked: `withWasmClientLock` tags the hold's rejection with the
    // reason its sign recorded before the eviction landed, and the SDK's message
    // can carry the word. Without the abandonment guard such a
    // WasmClientPoisonedError would take the defer path, which
    // requeues the row as a fresh write on the argument that a locked vault is
    // strictly pre-submit. An eviction is precisely the failure where that does
    // not hold: the abandoned pipeline runs on and can still submit, so
    // requeueing a send is a second payment.
    const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      // An eviction whose text reads as locked. A conjunction pin: isLockedError's type
      // guard and the loop's abandonment guard each keep the row Failed on their own, so
      // this reddens only when both go; the classifier pin owns the type guard, the
      // abort row below owns the loop guard.
      const poison = new WasmClientPoisonedError('watchdog');
      poison.message = 'Wallet is locked: vault unavailable';
      if (callCount >= 2) throw poison;
      return fn();
    });

    txStore.push({
      id: 'tx-poisoned-not-locked',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    // Terminal, and never returned to the queue.
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[0]!.nextEligibleAt).toBeUndefined();

    sdk.withWasmClientLock = origLock;
  });

  it('does NOT requeue an offscreen ABORT that lands alongside a stale locked auth reason (#777)', async () => {
    // The sibling of the poison case above, by the offscreen route:
    // `dispatchOffscreenWrite` re-tags whatever error it caught with `reason:'locked'`
    // whenever the op's reverse-IPC sign reported locked, so a deadline abort reaches
    // `isLockedError` already tagged. An abort is the same
    // abandonment as an eviction — the offscreen pipeline keeps running and can still
    // submit — so the defer branch's "strictly pre-submit" argument fails identically,
    // and the requeue would clear `requestBytes` and rebuild the send with a fresh
    // note serial. One send, two payments.
    const { OperationAbortedError } = require('../back/offscreen-codec');
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      // An abort whose reason text reads as locked: the loop's abandonment guard must win.
      if (callCount >= 2) throw new OperationAbortedError('op-1', 'wallet is locked');
      return fn();
    });

    txStore.push({
      id: 'tx-aborted-not-locked',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[0]!.nextEligibleAt).toBeUndefined();

    sdk.withWasmClientLock = origLock;
  });

  it('never requeues the indefinite outcome as a locked or pre-send failure (#1081)', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      callCount++;
      // Locked-looking text alongside the indefinite outcome: the submit was reached, so nothing is strictly pre-submit.
      if (callCount >= 2) {
        throw new Error(
          `vault is null; submission of transaction 0x${'a'.repeat(64)} came back without a definite outcome`
        );
      }
      return fn();
    });
    txStore.push({
      id: 'tx-indefinite',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Unconfirmed);
    expect(txStore[0]!.mayHaveSubmitted).toBe(true);
    expect(txStore[0]!.nextEligibleAt).toBeUndefined();
    sdk.withWasmClientLock = origLock;
  });

  it('a send a user cancel failed mid-submit keeps Failed when the submit comes back indefinite, and its window ends (#1081)', async () => {
    const indefiniteId = `0x${'ab'.repeat(32)}`;
    let callCount = 0;
    lockSdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      callCount++;
      if (callCount >= 2) {
        await cancelTransactionById('tx-cancelled-indefinite', USER_CANCELLED_TRANSACTION_REASON);
        throw new Error(
          `submission of transaction ${indefiniteId} came back without a definite outcome, so the node may or ` +
            'may not have accepted it; nothing was recorded locally'
        );
      }
      return fn();
    });
    txStore.push({
      id: 'tx-cancelled-indefinite',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    const row = txStore[0]!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.cancelledInFlightAt).toBeUndefined();
    expect(row.submitEvidence).toEqual([
      expect.objectContaining({ attemptId: row.attemptId, transactionId: indefiniteId })
    ]);
  });

  const parsedIndefinite = (transactionId: string) =>
    new Error(
      `failed to submit proven transaction: submission of transaction ${transactionId} came back without a definite ` +
        'outcome, so the node may or may not have accepted it; nothing was recorded locally: grpc request failed for ' +
        'submit_proven_transaction: Miden node is unavailable; check that the node is running and reachable: ' +
        'TypeError: Load failed'
    );

  it('keeps the pickup attempt submit context when a cancelled send later comes back indefinite (#1081)', async () => {
    const indefiniteId = `0x${'cd'.repeat(32)}`;
    let callCount = 0;
    lockSdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      callCount++;
      if (callCount >= 2) {
        await cancelTransactionById('tx-cancelled-indefinite-context', USER_CANCELLED_TRANSACTION_REASON);
        throw parsedIndefinite(indefiniteId);
      }
      return fn();
    });
    txStore.push({
      id: 'tx-cancelled-indefinite-context',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    const row = txStore[0]!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.error).toBe(USER_CANCELLED_TRANSACTION_REASON);
    expect(row.rawError).toBeUndefined();
    expect(row.cancelledInFlightAt).toBeUndefined();
    expect(row.submitEvidence).toEqual([
      expect.objectContaining({
        attemptId: row.attemptId,
        transactionId: indefiniteId,
        submitContext: expect.objectContaining({ endpoint: 'submit_proven_transaction', status: 'unavailable' })
      })
    ]);
  });

  it('does not store submit context on a replaced attempt when the pickup attempt differs (#1081)', async () => {
    const indefiniteId = `0x${'ef'.repeat(32)}`;
    const replacedAttempt = 'replaced-attempt';
    let callCount = 0;
    lockSdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      callCount++;
      if (callCount >= 2) {
        await cancelTransactionById('tx-cancelled-indefinite-replaced', USER_CANCELLED_TRANSACTION_REASON);
        const index = txStore.findIndex(entry => entry.id === 'tx-cancelled-indefinite-replaced');
        const stored = txStore[index];
        txStore[index] = {
          ...stored,
          attemptId: replacedAttempt,
          submitEvidence: stored.submitEvidence?.map((entry: { attemptId: string }) => ({ ...entry }))
        };
        throw parsedIndefinite(indefiniteId);
      }
      return fn();
    });
    txStore.push({
      id: 'tx-cancelled-indefinite-replaced',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    const row = txStore[0]!;
    const replaced = row.submitEvidence.find((entry: { attemptId: string }) => entry.attemptId === replacedAttempt);
    const pickup = row.submitEvidence.find((entry: { attemptId: string }) => entry.attemptId !== replacedAttempt);
    expect(replaced).toBeDefined();
    expect(pickup).toBeDefined();
    expect(replaced.transactionId).toBe(indefiniteId);
    expect(replaced.submitContext).toBeUndefined();
    expect(pickup.submitContext).toBeUndefined();
  });

  // The Unconfirmed write's terminal-row branch is for the indefinite outcome on a row that can await a verdict;
  // any other cancelled row keeps exactly what its cancel wrote.
  const cancelMidLeafThenThrow = (id: string, error: Error): (() => Record<string, unknown>) => {
    let afterCancel: Record<string, unknown> = {};
    let callCount = 0;
    lockSdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      callCount++;
      if (callCount >= 2) {
        await cancelTransactionById(id, USER_CANCELLED_TRANSACTION_REASON);
        const row = txStore[0]!;
        afterCancel = {
          ...row,
          submitEvidence: row.submitEvidence?.map((entry: Record<string, unknown>) => ({ ...entry })),
          extraInputs: row.extraInputs && { ...row.extraInputs }
        };
        throw error;
      }
      return fn();
    });
    return () => afterCancel;
  };

  it('a cancelled send whose submit fails with any other error keeps what its cancel wrote (#1081)', async () => {
    const afterCancel = cancelMidLeafThenThrow(
      'tx-cancelled-other',
      new Error('failed to submit proven transaction: the node rejected the transaction')
    );
    txStore.push({
      id: 'tx-cancelled-other',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(afterCancel()).toMatchObject({
      status: ITransactionStatus.Failed,
      cancelledInFlightAt: expect.any(Number)
    });
    expect(txStore[0]).toEqual(afterCancel());
  });

  it('a cancelled row that cannot await a verdict keeps what its cancel wrote on the indefinite outcome (#1081)', async () => {
    const afterCancel = cancelMidLeafThenThrow(
      'tx-cancelled-earn',
      new Error(
        `submission of transaction 0x${'ab'.repeat(32)} came back without a definite outcome, so the node may or ` +
          'may not have accepted it; nothing was recorded locally'
      )
    );
    // An Earn deposit's caller needs a terminal answer, so it never awaits a verdict.
    txStore.push({
      id: 'tx-cancelled-earn',
      type: 'earn-deposit',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1',
      requestBytes: new Uint8Array([1]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: { recallBlocks: 25 }
    });
    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(afterCancel()).toMatchObject({ status: ITransactionStatus.Failed });
    expect(txStore[0]).toEqual(afterCancel());
    expect(txStore[0]!.status).not.toBe(ITransactionStatus.Unconfirmed);
  });

  // The row left the queue as Unconfirmed while its leaf was failing: only the reconciler moves it now (#1081).
  const failLeafAfterRowLeftAsUnconfirmed = (error: Error) => {
    let callCount = 0;
    lockSdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      callCount++;
      if (callCount >= 2) {
        txStore[0]!.status = ITransactionStatus.Unconfirmed;
        throw error;
      }
      return fn();
    });
    txStore.push({
      id: 'tx-left-unconfirmed',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1'
    });
  };

  it('leaves an Unconfirmed row alone on the apply-after-submit error (#1081)', async () => {
    failLeafAfterRowLeftAsUnconfirmed(new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE));
    // The completion write throws on a row that left the queue, and this catch is the loop's own.
    await expect(generateTransactionsLoop(dummySign, true, stubGuardianProvider)).resolves.toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Unconfirmed);
  });

  it('records no kill end on a row that left the queue as Unconfirmed (#1081)', async () => {
    failLeafAfterRowLeftAsUnconfirmed(new WasmClientPoisonedError('watchdog'));
    expect(await generateTransactionsLoop(dummySign, true, stubGuardianProvider)).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Unconfirmed);
    expect(txStore[0]!.submitEvidence ?? []).not.toContainEqual(expect.objectContaining({ endedBy: 'kill' }));
  });

  it('leaves a Guardian tx Queued (not Failed) when the wallet is locked at consume time (#313)', async () => {
    // A background Guardian consume that runs while the wallet is locked hits
    // `isGuardianAccount` → `guardianProvider.getAccounts()` first, which throws
    // because the vault is null. That failure must be recognised as "locked" and
    // the tx DEFERRED (left non-Failed) for the next cycle — NOT cancelled like a
    // genuine error, otherwise the note-claim is lost.
    const gm = require('lib/miden/front/guardian-manager');
    gm.isGuardianAccount.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Wallet is locked: vault unavailable'), { reason: 'locked' });
    });

    txStore.push({
      id: 'tx-guardian-locked',
      type: 'consume',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'guardian-acc'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Queued);
    expect(txStore.filter(t => t.status === ITransactionStatus.GeneratingTransaction)).toEqual([]);
  });

  it('leaves a Guardian tx Queued (not Failed) when the wallet locks mid-guardian-flow, e.g. at sign time (#313)', async () => {
    // Distinct from the getAccounts-preflight case above: here we ENTER the
    // guardian branch (isGuardianAccount → true, getAccounts already passed) and
    // a locked-classified error surfaces DEEPER inside generateGuardianTransaction
    // — the null-vault sign step (`swSignCallback`) is the motivating case, but the
    // guardian catch is source-agnostic, so any locked error from the flow must
    // route the same way. It must be re-thrown by the guardian catch and DEFERRED
    // by the loop, NOT cancelled to Failed (which would lose the note-claim).
    const gm = require('lib/miden/front/guardian-manager');
    gm.isGuardianAccount.mockImplementationOnce(async () => true);
    gm.getOrCreateMultisigService.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Wallet is locked: vault unavailable'), { reason: 'locked' });
    });

    txStore.push({
      id: 'tx-guardian-sign-locked',
      type: 'consume',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'guardian-acc'
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Queued);
    expect(txStore.filter(t => t.status === ITransactionStatus.GeneratingTransaction)).toEqual([]);
  });

  it('keeps a Guardian Earn deposit request when the wallet locks mid-guardian-flow', async () => {
    // Its bytes carry the mandate-binding attachment and nothing on the row can rebuild it, so the locked-wallet
    // requeue must not drop them.
    const gm = require('lib/miden/front/guardian-manager');
    gm.isGuardianAccount.mockImplementationOnce(async () => true);
    gm.getOrCreateMultisigService.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Wallet is locked: vault unavailable'), { reason: 'locked' });
    });
    const earnBytes = new Uint8Array([5, 5]);

    txStore.push({
      id: 'tx-guardian-earn-locked',
      type: 'earn-deposit',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'guardian-acc',
      secondaryAccountId: 'allocator',
      extraInputs: { recallBlocks: 10, epochStatus: 'pending' },
      requestBytes: earnBytes,
      approvedOutputNoteIds: ['note:recorded']
    });

    const result = await generateTransactionsLoop(dummySign, true, stubGuardianProvider);
    expect(result).toBe(false);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Queued);
    expect(txStore[0]!.requestBytes).toBe(earnBytes);
  });

  it('a requeue drops the bridge submit claim of its attempt (#1250)', async () => {
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    const extraInputs = {
      provider: 'epoch',
      claimStatus: 'not-applicable',
      epochStatus: 'pending',
      recallBlocks: 1200,
      reclaimNoteId: 'note-stamped'
    };
    let claimedAtSign: unknown;
    let callCount = 0;
    sdk.withWasmClientLock = jest.fn(async (fn: any) => {
      callCount++;
      if (callCount >= 2) {
        claimedAtSign = txStore.find(t => t.id === 'tx-bridge-claim-requeued')?.extraInputs.submitClaimed;
        throw Object.assign(new Error('Wallet is locked: vault unavailable'), { reason: 'locked' });
      }
      return fn();
    });
    txStore.push({
      id: 'tx-bridge-claim-requeued',
      type: 'bridged-send',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      accountId: 'acc-1',
      requestBytes: new Uint8Array([64, 65, 66]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: { ...extraInputs }
    });

    try {
      expect(await generateTransactionsLoop(dummySign, true, stubGuardianProvider)).toBe(false);
    } finally {
      sdk.withWasmClientLock = origLock;
    }

    expect(claimedAtSign).toBe(true);
    const row = txStore.find(t => t.id === 'tx-bridge-claim-requeued');
    expect(row.status).toBe(ITransactionStatus.Queued);
    expect(row.extraInputs).toStrictEqual(extraInputs);
  });

  // A kill wrapped in another error is still a kill (#1313). Only the `n`th hold rejects, so the holds the kill
  // verdict takes afterwards still run.
  const rejectNthHold = (n: number, error: unknown) => {
    let calls = 0;
    lockSdk.withWasmClientLock = jest.fn(async (fn: () => unknown) => {
      calls++;
      if (calls === n) throw error;
      return fn();
    });
  };
  const queuedRow = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: Math.floor(Date.now() / 1000),
    accountId: 'acc-1',
    ...extra
  });

  it('asks the node about a consume whose deadline kill arrives wrapped in another error (#1313)', async () => {
    rejectNthHold(2, new Error('consume failed', { cause: new OperationAbortedError('op-1', 'deadline') }));
    txStore.push(queuedRow('tx-consume-wrapped-kill', { type: 'consume', noteId: 'note-1' }));

    expect(await generateTransactionsLoop(dummySign, true, stubGuardianProvider)).toBe(false);

    expect(mockGetInputNoteDetails).toHaveBeenCalledWith({ ids: ['note-1'] }, expect.any(Function));
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
  });

  it('fails, never defers, a pre-flight sync whose deadline kill arrives wrapped in another error (#1313)', async () => {
    rejectNthHold(1, new Error('sync failed', { cause: new OperationAbortedError('op-1', 'deadline') }));
    txStore.push(queuedRow('tx-sync-wrapped-kill'));

    expect(await generateTransactionsLoop(dummySign, true, stubGuardianProvider)).toBe(false);

    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[0]!.error).toBe(TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR);
  });

  it('reads no note for a consume whose pre-flight sync the watchdog evicted under another error (#1313)', async () => {
    rejectNthHold(1, new Error('sync failed', { cause: new WasmClientPoisonedError('watchdog') }));
    txStore.push(queuedRow('tx-sync-wrapped-eviction', { type: 'consume', noteId: 'note-1' }));

    expect(await generateTransactionsLoop(dummySign, true, stubGuardianProvider)).toBe(false);

    // The read would be the first hold after the eviction, against the node that just parked.
    expect(mockGetInputNoteDetails).not.toHaveBeenCalled();
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
  });
});

describe('generateTransactionsLoop — head-of-line fairness', () => {
  const dummySign = jest.fn(async () => new Uint8Array([1]));

  it("skips a cooling-down requeued tx and runs another account's eligible tx that cycle", async () => {
    // Regression for the guardian pending-delta requeue starving other accounts:
    // a persistently-conflicting tx is always the OLDEST by initiatedAt, so after
    // it is requeued it would be re-picked every cycle and re-ask the Guardian
    // while a second account's freshly-queued tx never runs — until it ages out at
    // MAX_QUEUED_AGE (~30 min). The backoff (nextEligibleAt) makes it yield the slot.
    const now = Math.floor(Date.now() / 1000);

    // Account A: oldest, but cooling down after a pending-conflict requeue
    // (nextEligibleAt in the future) — must NOT be picked this cycle.
    txStore.push({
      id: 'tx-A-cooldown',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: now - 100,
      nextEligibleAt: now + 300,
      accountId: 'acc-A'
    });
    // Account B: newer, no cooldown — the only eligible tx, must run this cycle.
    txStore.push({
      id: 'tx-B-eligible',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: now - 50,
      accountId: 'acc-B'
    });

    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);

    const a = txStore.find(t => t.id === 'tx-A-cooldown');
    const b = txStore.find(t => t.id === 'tx-B-eligible');
    // A is untouched — still Queued, still cooling down; it did not block B.
    expect(a!.status).toBe(ITransactionStatus.Queued);
    // B was selected and processed (left the queue), proving the cooling-down A
    // yielded the slot instead of being re-picked as the oldest row.
    expect(b!.status).not.toBe(ITransactionStatus.Queued);
  });

  it('still runs a cooling-down tx once its nextEligibleAt has passed (terminal cap unaffected)', async () => {
    const now = Math.floor(Date.now() / 1000);
    // A single queued tx whose cooldown already elapsed — must be picked normally.
    txStore.push({
      id: 'tx-cooldown-expired',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: now - 100,
      nextEligibleAt: now - 1,
      accountId: 'acc-A'
    });

    await generateTransactionsLoop(dummySign, true, stubGuardianProvider);

    const row = txStore.find(t => t.id === 'tx-cooldown-expired');
    // Cooldown elapsed → eligible again → selected and processed (left the queue).
    expect(row!.status).not.toBe(ITransactionStatus.Queued);
  });
});
// #1266: the extension processor skips its 5 s wait only after a `processed` pass, and only toward a row
// `isQueuedRowReady` calls ready, so the predicate has to agree with the loop's own pick.
describe('safeGenerateTransactionsLoop outcome and the ready predicate (#1266)', () => {
  const dummySign = jest.fn(async () => new Uint8Array([1]));
  // A recovery row still waiting for its seed: `generateTransaction` returns without touching the row, so the pass
  // that picks it reports `processed` and the row stays Queued exactly as pushed.
  const seedWaitingProvider = {
    ...stubGuardianProvider,
    prepareRecoveryTransaction: jest.fn(async (_transactionId: string) => ({ ready: false }))
  };
  const nowSec = () => Math.floor(Date.now() / 1000);
  const queued = (id: string, extra: { nextEligibleAt?: number; awaitingRecoverySeed?: boolean } = {}) => ({
    id,
    type: 'send',
    accountId: 'acc-1',
    status: ITransactionStatus.Queued,
    initiatedAt: nowSec(),
    ...extra
  });

  it.each([
    { label: 'a Queued row with no cooldown', row: { status: ITransactionStatus.Queued }, ready: true },
    {
      label: 'a Queued row whose cooldown ends this second',
      row: { status: ITransactionStatus.Queued, nextEligibleAt: 1_000 },
      ready: true
    },
    {
      label: 'a Queued row still cooling down',
      row: { status: ITransactionStatus.Queued, nextEligibleAt: 1_001 },
      ready: false
    },
    {
      label: 'a Queued row awaiting its recovery seed',
      row: { status: ITransactionStatus.Queued, awaitingRecoverySeed: true },
      ready: false
    },
    { label: 'a row in flight', row: { status: ITransactionStatus.GeneratingTransaction }, ready: false },
    { label: 'a Completed row', row: { status: ITransactionStatus.Completed }, ready: false }
  ])('isQueuedRowReady calls $label ready: $ready', ({ row, ready }) => {
    expect(isQueuedRowReady(row, 1_000)).toBe(ready);
  });

  it('returns processed when the pass ran a row', async () => {
    txStore.push(queued('ready'));
    await expect(safeGenerateTransactionsLoop(dummySign, true, seedWaitingProvider)).resolves.toBe('processed');
    expect(seedWaitingProvider.prepareRecoveryTransaction).toHaveBeenCalledWith('ready');
  });

  it('lets an incapable processor take the next ordinary row without touching a signature switch', async () => {
    const rotation = { ...queued('rotation'), type: 'switch-signature-scheme', initiatedAt: nowSec() - 1 };
    txStore.push(rotation, queued('ordinary'));

    await expect(safeGenerateTransactionsLoop(dummySign, true, seedWaitingProvider)).resolves.toBe('processed');

    expect(seedWaitingProvider.prepareRecoveryTransaction.mock.calls).toEqual([['ordinary']]);
    expect(rotation.status).toBe(ITransactionStatus.Queued);
  });

  it('lets the vault-backed processor take a ready signature switch', async () => {
    txStore.push({ ...queued('rotation'), type: 'switch-signature-scheme' });
    const provider = { ...seedWaitingProvider, finalizeSignatureSwitch: jest.fn() };

    await expect(safeGenerateTransactionsLoop(dummySign, true, provider)).resolves.toBe('processed');

    expect(seedWaitingProvider.prepareRecoveryTransaction.mock.calls).toEqual([['rotation']]);
  });

  // Jest 30 keeps a queued one-shot across clearAllMocks, so a case that stops before its one-shots run drops them
  // rather than handing them to the next case.
  const dropOneShots = (mock: jest.Mock): void => {
    const base = mock.getMockImplementation();
    mock.mockReset();
    if (base) mock.mockImplementation(base);
  };

  // A Guardian send whose multisig service rejects, which happens once its stage reaches creating-proposal. `stage`
  // restamps the row first, for a failure the pipeline reports from a later stage.
  const runGuardianSendRejecting = async (
    error: unknown,
    { stage, ...row }: { stage?: string; delegateTransaction?: boolean } = {}
  ) => {
    const gm = require('lib/miden/front/guardian-manager');
    gm.isGuardianAccount.mockImplementationOnce(async () => true);
    gm.getOrCreateMultisigService.mockImplementationOnce(async () => {
      if (stage) txStore.find(t => t.id === 'guardian-send')!.stage = stage;
      throw error;
    });
    txStore.push({ ...queued('guardian-send'), ...row });
    try {
      return await safeGenerateTransactionsLoop(dummySign, true, stubGuardianProvider);
    } finally {
      dropOneShots(gm.isGuardianAccount);
      dropOneShots(gm.getOrCreateMultisigService);
    }
  };

  it.each([
    {
      label: 'a 429',
      error: Object.assign(new Error('Too Many Requests'), { status: 429, code: 'rate_limit_exceeded' }),
      arm: 'guardian-rate-limited',
      cooldownSec: 30
    },
    {
      label: 'an unreachable Guardian',
      error: new TypeError('Failed to fetch'),
      arm: 'guardian-unreachable',
      cooldownSec: 60
    },
    // A timeout says only that the Guardian did not answer: an unreachable Guardian, not a busy one (#312).
    {
      label: 'a Guardian request cut off at its deadline',
      error: new GuardianRequestTimeoutError('https://guardian.test/state', GUARDIAN_REQUEST_TIMEOUT_MS),
      arm: 'guardian-unreachable',
      cooldownSec: 60
    },
    // The same timeout carried as the cause of an error whose own message names no network failure (#1313).
    {
      label: 'a Guardian request timeout wrapped under another message',
      error: Object.assign(new Error('could not create the proposal'), {
        cause: new GuardianRequestTimeoutError('https://guardian.test/delta/proposal', GUARDIAN_REQUEST_TIMEOUT_MS)
      }),
      arm: 'guardian-unreachable',
      cooldownSec: 60
    }
  ])('returns requeued when $label turns a Guardian send back to the queue', async ({ error, arm, cooldownSec }) => {
    const requeuedFrom = nowSec();
    await expect(runGuardianSendRejecting(error)).resolves.toBe('requeued');
    expect(txStore[0]).toMatchObject({ status: ITransactionStatus.Queued, stage: 'creating-proposal' });
    expect(txStore[0]!.requeueStreak).toEqual({ arm, count: 1 });
    expect(txStore[0]!.nextEligibleAt).toBeGreaterThanOrEqual(requeuedFrom + cooldownSec);
    expect(txStore[0]!.guardianBusy).toBeUndefined();
  });

  // The outer message reads as a network failure; only the kill in its cause keeps it off the unreachable arm (#1313).
  it('returns processed, never requeued, when a killed pipeline is the cause of a Guardian send failure', async () => {
    const error = Object.assign(new Error('proposal request aborted'), {
      cause: new OperationAbortedError('op-1', 'deadline')
    });
    await expect(runGuardianSendRejecting(error)).resolves.toBe('processed');
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[0]!.requeueStreak).toBeUndefined();
    expect(txStore[0]!.error).toBe(TRANSACTION_ENGINE_RECOVERED_ERROR);
  });

  // A requeue rebuilds the write while the killed one may still submit.
  it('returns processed, never requeued, when a delegated prove fails with a killed pipeline as its cause (#1313)', async () => {
    const error = new Error('remote prove failed', { cause: new OperationAbortedError('op-1', 'deadline') });
    await expect(runGuardianSendRejecting(error, { stage: 'proving', delegateTransaction: true })).resolves.toBe(
      'processed'
    );
    expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    expect(txStore[0]!.requeueStreak).toBeUndefined();
  });

  it.each([
    {
      label: 'a pending-delta 409',
      error: Object.assign(new Error('Conflict'), {
        status: 409,
        code: 'conflict_pending_delta',
        cause: new OperationAbortedError('op-1', 'deadline')
      })
    },
    {
      label: 'a 429',
      error: Object.assign(new Error('Too Many Requests'), {
        status: 429,
        code: 'rate_limit_exceeded',
        cause: new OperationAbortedError('op-1', 'deadline')
      })
    }
  ])(
    'returns processed, never requeued, when $label carries a killed pipeline as its cause (#1313)',
    async ({ error }) => {
      await expect(runGuardianSendRejecting(error)).resolves.toBe('processed');
      expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
      expect(txStore[0]!.requeueStreak).toBeUndefined();
      expect(txStore[0]!.guardianBusy).toBeUndefined();
    }
  );

  it('returns requeued, releasing the loop, when a pending-delta 409 marks a Guardian send busy (#312)', async () => {
    const error = Object.assign(new Error('Conflict'), { status: 409, code: 'conflict_pending_delta' });
    await expect(runGuardianSendRejecting(error)).resolves.toBe('requeued');
    expect(txStore[0]).toMatchObject({
      status: ITransactionStatus.Queued,
      stage: 'creating-proposal',
      guardianBusy: true
    });
  });

  it('returns processed when a Guardian send whose submit landed ends Completed', async () => {
    await expect(runGuardianSendRejecting(new Error(APPLY_AFTER_SUBMIT_ERROR_MESSAGE))).resolves.toBe('processed');
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
  });

  it('returns idle when nothing is queued', async () => {
    await expect(safeGenerateTransactionsLoop(dummySign, true, seedWaitingProvider)).resolves.toBe('idle');
  });

  it('returns idle while another row is in flight, without picking the ready one', async () => {
    txStore.push({
      ...queued('in-flight'),
      status: ITransactionStatus.GeneratingTransaction,
      processingStartedAt: nowSec()
    });
    txStore.push(queued('ready'));
    await expect(safeGenerateTransactionsLoop(dummySign, true, seedWaitingProvider)).resolves.toBe('idle');
    expect(seedWaitingProvider.prepareRecoveryTransaction).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a ready row', extra: {}, outcome: 'processed' },
    { label: 'a row still cooling down', extra: { nextEligibleAt: nowSec() + 600 }, outcome: 'idle' },
    { label: 'a row awaiting its recovery seed', extra: { awaitingRecoverySeed: true }, outcome: 'idle' }
  ])('picks $label exactly when isQueuedRowReady calls it ready', async ({ extra, outcome }) => {
    const row = queued('only', extra);
    txStore.push(row);
    const ready = isQueuedRowReady(row, nowSec());
    await expect(safeGenerateTransactionsLoop(dummySign, true, seedWaitingProvider)).resolves.toBe(outcome);
    expect(ready).toBe(outcome === 'processed');
  });
});
describe('buildSignCallbackError', () => {
  it("classifies a 'not initialized' vault error as locked", () => {
    const wrapped = buildSignCallbackError(new Error('Wallet is not initialized'));
    expect(wrapped.reason).toBe('locked');
    expect(wrapped.message).toContain('locked');
  });

  it('classifies a null-vault TypeError as locked', () => {
    const wrapped = buildSignCallbackError(new TypeError("Cannot read properties of null (reading 'signData')"));
    expect(wrapped.reason).toBe('locked');
  });

  it('classifies an unrecognized error as internal', () => {
    const wrapped = buildSignCallbackError(new Error('keystore IO failure'));
    expect(wrapped.reason).toBe('internal');
    expect(wrapped.cause).toBeInstanceOf(Error);
  });

  it('wraps a non-Error thrown value (classified internal)', () => {
    const wrapped = buildSignCallbackError('plain string failure');
    expect(wrapped).toBeInstanceOf(Error);
    expect(wrapped.reason).toBe('internal');
    expect(wrapped.message).toContain('plain string failure');
  });

  it('tolerates an empty-message Error (falls back to internal)', () => {
    const wrapped = buildSignCallbackError(new Error(''));
    expect(wrapped.reason).toBe('internal');
  });
});

describe('isLockedError', () => {
  it('never classifies an abandonment as locked, whatever it carries', () => {
    const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
    const { OperationAbortedError } = require('../back/offscreen-codec');
    // A locked vault is strictly pre-submit; an abandoned pipeline can still submit, so
    // deferring it would requeue a payment that may land.
    // A poison error is refused by TYPE, whatever its text says: a locked-reading
    // message must not get past the guard.
    const poisonReadingAsLocked = new WasmClientPoisonedError('watchdog');
    poisonReadingAsLocked.message = 'Wallet is locked: vault unavailable';
    expect(isLockedError(poisonReadingAsLocked)).toBe(false);
    // An abort is NOT refused here: with no locked signal it classifies false, with one
    // it classifies true, and the loop's `!abandoned` is what keeps it out of the
    // requeue (pinned by the full-loop abort test above).
    expect(isLockedError(new OperationAbortedError('op-1', 'deadline'))).toBe(false);
    expect(isLockedError(new OperationAbortedError('op-1', 'wallet is locked'))).toBe(true);
  });

  it('never classifies an error wrapping an eviction as locked, whatever the wrapper carries (#1313)', () => {
    const eviction = new WasmClientPoisonedError('watchdog');
    expect(isLockedError(new Error('Wallet is locked'))).toBe(true);
    expect(isLockedError(Object.assign(new Error('write failed'), { reason: 'locked' }))).toBe(true);
    expect(isLockedError(new Error('Wallet is locked', { cause: eviction }))).toBe(false);
    expect(isLockedError(Object.assign(new Error('write failed', { cause: eviction }), { reason: 'locked' }))).toBe(
      false
    );
  });

  it('reads a locked vault out of an inline SDK rejection, whose message carries the sign callback error (#878)', () => {
    // What the vault throws when locked, classified by the SDK-facing signer, then folded by the SDK
    // into its executeTransaction rejection. Only the message crosses: in worker mode the main
    // thread posts `error.message` (SDK dist/st/index.js, EXECUTE_CALLBACK catch), the worker rethrows
    // `new Error(message)`, and the Rust adapter formats `{context}: JsValue(Error: <message>)`
    // (web_keystore_callbacks.rs) - the same string the inline mode produces. That adaptation cannot
    // run under jest (the Node entry is the napi build), so this pins the shape it is known to emit.
    const classified = buildSignCallbackError(Object.assign(new Error('Wallet is locked'), { reason: 'locked' }));
    const sdkShaped = (message: string) => new Error(`failed to execute transaction: JsValue(Error: ${message})`);
    expect(isLockedError(sdkShaped(classified.message))).toBe(true);
    const other = buildSignCallbackError(new Error('keystore IO failure'));
    expect(isLockedError(sdkShaped(other.message))).toBe(false);
  });

  it('never classifies remote Guardian execution errors as locked even if their server message matches', () => {
    const {
      GuardianExecutionInDoubtError,
      GuardianExecutionRefusedError,
      GuardianHttpError
    } = require('@openzeppelin/miden-multisig-client');
    const { GuardianExecutionFailedError } = require('../guardian/execution');
    const unrolled = new GuardianExecutionFailedError({
      proposalId: '0xabc',
      execution: {
        proposalId: '0xabc',
        state: 'failed',
        attempt: 1,
        error: { code: 'proving_failed', message: 'prover not initialized' }
      },
      pendingTransactionId: '0xpending',
      rolledBack: false
    });
    const rolled = new GuardianExecutionFailedError({
      proposalId: '0xabc',
      execution: {
        proposalId: '0xabc',
        state: 'failed',
        attempt: 1,
        error: { code: 'proving_failed', message: 'prover not initialized' }
      },
      pendingTransactionId: '0xpending',
      rolledBack: true
    });
    const refused = new GuardianExecutionRefusedError({
      code: 'GUARDIAN_EXECUTION_CONFLICT',
      message: 'prover not initialized',
      retryable: true,
      retryAfterSecs: null,
      blockingProposalId: null
    });
    const httpError = new GuardianHttpError(503, 'Service Unavailable', 'prover not initialized');
    const inDoubt = new GuardianExecutionInDoubtError({
      proposalId: '0xabc',
      pendingTransactionId: '0xpending',
      cause: httpError
    });
    expect(isLockedError(unrolled)).toBe(false);
    expect(isLockedError(rolled)).toBe(false);
    expect(isLockedError(refused)).toBe(false);
    expect(isLockedError(httpError)).toBe(false);
    expect(isLockedError(inDoubt)).toBe(false);
  });
});
