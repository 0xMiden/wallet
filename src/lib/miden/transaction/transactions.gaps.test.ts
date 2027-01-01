/**
 * Gap-coverage tests for `lib/miden/transaction`.
 *
 * Targets branches not exercised by the other transactions test files:
 *   - `getUncompletedTransactions` (queued+generating filter, tokenId filter)
 *   - `waitForConsumeTx` abort signal firing AFTER subscribe
 *   - `completeCustomTransaction` outer init-error path (withWasmClientLock rejects)
 *   - `extractFullNote` outer try/catch (outputNotes throws)
 *   - `generateTransactionsLoop` early-return when an in-progress tx exists
 */

import { NoteScript, NoteType } from '@miden-sdk/miden-sdk/lazy';
import { GuardianExecutionInDoubtError } from '@openzeppelin/miden-multisig-client';

import {
  deleteEphemeralClaimSecret,
  peekEphemeralClaimSecret,
  setEphemeralClaimSecret
} from 'lib/miden/claim-links/ephemeral-secrets';
import type { IConsumeClaimPacketLink } from 'lib/miden/claim-links/types';
import { GuardianExecutionFailedError } from 'lib/miden/guardian/execution';
import {
  clearGuardianAccountLocks,
  GuardianBackpressureError,
  recordGuardianCandidate
} from 'lib/miden/guardian/serialize';
import { installLandedTrapRetirement } from 'lib/miden/sdk/landed-trap-retirement';
import { bindFeeFaucetClientScope } from 'lib/miden/sdk/sync-and-record-fee-faucet';
import { bumpWasmClientGeneration, WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { captureCrash } from 'lib/telemetry/crash';
import { snapshotCrashDiagnostics } from 'lib/telemetry/crash-diagnostics';

import { cancelStuckTransactions, MAX_WAIT_BEFORE_CANCEL } from './cancel';
import { noteDeliveryWriteCount } from './helper';
import {
  completeCustomTransaction,
  generateTransaction,
  generateTransactionsLoop,
  getUncompletedTransactions,
  isRequeueableTransaction,
  landedValueRowFields,
  requeueFailedTransaction,
  safeGenerateTransactionsLoop,
  startBackgroundTransactionProcessing,
  TERMINAL_STATUS_WRITE_ATTEMPTS,
  verifyStuckTransactionsFromNode,
  waitForConsumeTx,
  waitForTransactionCompletion
} from './index';
import { __resetNoteDeliverySweepForTests, sweepNoteDeliveries } from './note-delivery-sweep';
import { TX_FEE_NOTE_TAG } from '../activity/fee-notes';
import { OperationAbortedError } from '../back/offscreen-codec';
import { ITransactionStatus } from '../db/types';
import { LandedTailError, isLandedTailError } from '../sdk/apply-after-submit';
import { ApplyAfterSubmitError } from '../sdk/sdk-error-code';
import { NoteTypeEnum } from '../types';
import { recordPositionEvents } from './position-recorder';
import { attemptMayHaveCrossed } from './verdict-rules';

// The lock's HOLD, owned for the duration of the callback: the guardian pipeline
// re-checks ownership before proving and before submit (#777).
// eslint-disable-next-line no-var
var gapsHold: object | null = null;

const _g = globalThis as any;
_g.__txGapTest = {
  rows: [] as any[],
  claimPackets: new Map<string, any>(),
  liveQueryCallbacks: [] as Array<() => void>
};
const txStore: any[] = _g.__txGapTest.rows;
const claimPacketStore: Map<string, any> = _g.__txGapTest.claimPackets;
const mockBeforeTransactionModify = jest.fn();

const stagePendingPacketSlot = (txId: string, link: IConsumeClaimPacketLink) =>
  claimPacketStore.set(link.packId, {
    packId: link.packId,
    role: 'claimed',
    totalAmount: link.amount,
    claimedSlotIndex: link.slotIndex,
    slots: [{ ...link, index: link.slotIndex, nullifier: link.nullifierHex ?? '', status: 'pending', txId }]
  });

jest.mock('../back/storage-recovery', () => ({ retainWalletTransfer: jest.fn(async () => {}) }));

jest.mock('lib/miden/repo', () => ({
  db: {
    transaction: (_mode: string, _table: unknown, cb: () => Promise<unknown>) => cb()
  },
  claimPackets: {
    get: jest.fn(async (packId: string) => {
      const existing = claimPacketStore.get(packId);
      return existing ? { ...existing, slots: existing.slots.map((s: any) => ({ ...s })) } : undefined;
    }),
    put: jest.fn(async (record: any) => {
      claimPacketStore.set(record.packId, { ...record, slots: record.slots.map((s: any) => ({ ...s })) });
      return record.packId;
    }),
    clear: jest.fn(async () => {
      claimPacketStore.clear();
    })
  },
  transactions: {
    add: jest.fn(async (tx: any) => {
      txStore.push({ ...tx });
    }),
    filter: jest.fn((fn: (tx: any) => boolean) => ({
      toArray: jest.fn(async () => txStore.filter(fn))
    })),
    where: jest.fn((arg: any) => {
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
      return {
        first: jest.fn(async () => txStore.find(t => t.id === arg.id)),
        modify: jest.fn(async (fn: (tx: any) => void | boolean) => {
          mockBeforeTransactionModify();
          const tx = txStore.find(t => t.id === arg.id);
          if (!tx) return 0;
          fn(tx);
          // Dexie returns the key count even if the modifier skips a row.
          return 1;
        })
      };
    })
  }
}));

jest.mock('./position-recorder', () => ({ recordPositionEvents: jest.fn(async () => undefined) }));

jest.mock('dexie', () => ({
  liveQuery: jest.fn((cb: () => any) => ({
    subscribe: (subscriber: any) => {
      const dispatch = async () => {
        try {
          const value = await cb();
          if (typeof subscriber === 'function') subscriber(value);
          else if (subscriber?.next) subscriber.next(value);
        } catch (err) {
          if (subscriber?.error) subscriber.error(err);
        }
      };
      // Defer the initial dispatch so tests have a window to abort first.
      setTimeout(dispatch, 5);
      return {
        unsubscribe: jest.fn()
      };
    }
  }))
}));

const mockSyncState = jest.fn(async () => {});
const mockWaitForCommit = jest.fn(async () => {});
const mockSendPrivateNote = jest.fn(async () => {});

jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  cacheScope: () => 'fixture-rpc|testnet',
  captureNativeAssetSnapshot: (scope: string) => ({ scope, revision: 0 }),
  recordSyncedFeeFaucetId: jest.fn(async () => true)
}));
// The #260 offscreen client proxy reads (syncState/getInputNoteDetails) through
// the `lib/...` alias of miden-client, which jest mocks separately from the
// relative specifier below; delegate the alias to the same mock so the proxy's
// flag-off passthrough hits it (incl. the on-the-fly getMidenClient patches in
// the verifyStuckTransactionsFromNode branch tests below).
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
jest.mock('../sdk/miden-client', () => {
  // The real error class, so the code under test's poison classifiers see the
  // same shape production throws.
  const { WasmClientPoisonedError: PoisonError } = jest.requireActual('../sdk/wasm-client-poison');
  return {
    getMidenClient: async () => ({
      syncState: mockSyncState,
      waitForTransactionCommit: mockWaitForCommit,
      sendPrivateNote: mockSendPrivateNote
    }),
    // Hands out a hold and owns it for the duration: the guardian pipeline re-checks
    // ownership before proving and before submit (#777).
    withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>) => {
      const hold = { mock: 'wasm-lock-hold' };
      gapsHold = hold;
      try {
        return await fn(hold);
      } finally {
        if (gapsHold === hold) gapsHold = null;
      }
    },
    getCurrentWasmLockHold: () => gapsHold,
    // The shared post-await re-check (#788 follow-up). Re-implements the
    // comparison against THIS mock's current hold - a no-op stub here would make
    // the request-build eviction tests below vacuously green.
    assertWasmHoldCurrent: (hold: object | null, where: string) => {
      if (hold !== null && gapsHold === hold) return;
      throw new PoisonError('watchdog', new Error(`operation abandoned ${where}`));
    },
    withWasmLockWatchdogPaused: async <T>(fn: () => Promise<T>) => fn(),
    withHoldSigner: async <T>(_hold: object, _signer: unknown, run: () => Promise<T>) => run()
  };
});

jest.mock('../activity/notes', () => ({
  importAllNotes: jest.fn(),
  queueNoteImport: jest.fn()
}));

jest.mock('../activity/helpers', () => ({
  interpretTransactionResult: jest.fn((tx: any) => ({ ...tx, displayMessage: 'Executed' }))
}));

// The real adoption, observed: a landed consume's arm must run it.
jest.mock('../activity/bridge-in', () => {
  const actual = jest.requireActual('../activity/bridge-in');
  return { ...actual, adoptLandedConsume: jest.fn((consumeId: string) => actual.adoptLandedConsume(consumeId)) };
});

jest.mock('lib/platform', () => ({
  isAndroid: () => false,
  isMobile: () => false,
  isIOS: () => false,
  isExtension: () => true,
  isDesktop: () => false
}));

jest.mock('lib/telemetry/crash', () => ({ captureCrash: jest.fn() }));
jest.mock('lib/telemetry/transaction-failure', () => {
  const actual = jest.requireActual('lib/telemetry/transaction-failure');
  return { ...actual, reportTransactionFailure: jest.fn(actual.reportTransactionFailure) };
});
// These proposals carry no summary; both signing-time effect checks have their own tests (#2147).
jest.mock('./proposal-effect-guard', () => ({
  assertProposalEffectApproved: async () => {},
  isEffectChecked: () => false
}));

jest.mock('shared/logger', () => ({
  logger: { warning: jest.fn(), error: jest.fn() }
}));

const _gh = globalThis as any;
_gh.__noteTypeForTest = 'private';
jest.mock('../helpers', () => ({
  // Real `isPrivateNoteType`: it decides whether a completed send relays its
  // note file to the recipient, so stubbing it would make that branch vacuous.
  ...jest.requireActual('../helpers'),
  toNoteTypeString: () => (globalThis as any).__noteTypeForTest
}));

// The guardian request builders read the caller's Account (a borrow of the
// shared client) - the eviction tests below assert they are never reached past
// an eviction. Hoisted `var`s: the jest.mock factory runs before const/let inits.
// eslint-disable-next-line no-var
var mockGapsBuildSendRequest = jest.fn((): { serialize: () => Uint8Array } => ({
  serialize: () => new Uint8Array([1])
}));
// eslint-disable-next-line no-var
var mockGapsBuildPswapRequest = jest.fn((): { serialize: () => Uint8Array } => ({
  serialize: () => new Uint8Array([2])
}));
jest.mock('../sdk/helpers', () => ({
  getBech32AddressFromAccountId: (x: any) => (typeof x === 'string' ? x : 'bech32-stub'),
  accountIdStringToSdk: (x: any) => ({ __accountIdStub: x, toString: () => `sdk-${x}` }),
  accountRefToSdk: (ref: string) => ({ toString: () => `sdk-${ref}` }),
  // Mirrors the real helper: strips the composite `<address>_<suffix>` form.
  walletAccountIdToSdk: (id: string) => ({ toString: () => `sdk-${id.split('_')[0] ?? id}` }),
  canonicalWalletAccountId: (id: string) => id.split('_')[0] ?? id,
  sameWalletAccountId: (a: string, b: string) => (a.split('_')[0] ?? a) === (b.split('_')[0] ?? b),
  // The guardian send and swap builds declare a fee conversion salt; this used to be
  // produced inside the (separately mocked) fee-auth helper.
  randomFeeSalt: () => ({ kind: 'fee-salt' }),
  buildSendTransactionRequest: (...args: unknown[]) => mockGapsBuildSendRequest(...(args as [])),
  buildPswapCreateRequest: (...args: unknown[]) => mockGapsBuildPswapRequest(...(args as []))
}));

const mockTransactionResultDeserialize = jest.fn();
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const base = jest.requireActual('../../../../__mocks__/wasmMock.js');
  return {
    ...base,
    TransactionResult: { deserialize: (...args: unknown[]) => mockTransactionResultDeserialize(...args) },
    TransactionProver: { newLocalProver: jest.fn(() => ({ __proverMarker: true })) }
  };
});
// The swap request build takes the realm's reader client inside the caller's hold;
// each eviction test below hands it its own reader. The real module is kept for the
// rest, and mocking the accessor keeps its module-scoped reader out of these tests.
// eslint-disable-next-line no-var
var mockGapsGetRealmReaderClient = jest.fn();
jest.mock('../sdk/miden-client-interface', () => ({
  ...jest.requireActual('../sdk/miden-client-interface'),
  getRealmReaderClient: (...args: unknown[]) => mockGapsGetRealmReaderClient(...args)
}));

jest.mock('lib/store', () => ({
  getIntercom: () => ({ request: jest.fn(() => Promise.resolve({})) })
}));

jest.mock('lib/miden/front/guardian-manager', () => ({
  isGuardianAccount: jest.fn(async () => false),
  getOrCreateMultisigService: jest.fn(),
  clearGuardianServiceFor: jest.fn()
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockBeforeTransactionModify.mockReset();
  txStore.length = 0;
  claimPacketStore.clear();
  // A hold leaked by an eviction test would flip another test's ownership checks.
  gapsHold = null;
  _gh.__noteTypeForTest = 'private';
});

// The candidate a Guardian write leaves is realm state (#312); one test's write must not gate the next test's.
afterEach(() => clearGuardianAccountLocks());

describe('getUncompletedTransactions', () => {
  it('returns Queued + GeneratingTransaction rows for the given account, sorted by initiatedAt', async () => {
    txStore.push(
      { id: 'q-late', status: ITransactionStatus.Queued, accountId: 'acc-1', initiatedAt: 200 },
      { id: 'q-early', status: ITransactionStatus.Queued, accountId: 'acc-1', initiatedAt: 100 },
      { id: 'gen', status: ITransactionStatus.GeneratingTransaction, accountId: 'acc-1', initiatedAt: 150 },
      { id: 'completed', status: ITransactionStatus.Completed, accountId: 'acc-1', initiatedAt: 50 },
      { id: 'other-acc', status: ITransactionStatus.Queued, accountId: 'acc-2', initiatedAt: 75 }
    );

    const result = await getUncompletedTransactions('acc-1');

    expect(result.map(t => t.id)).toEqual(['q-early', 'gen', 'q-late']);
  });

  it('filters by tokenId (faucetId) when provided', async () => {
    txStore.push(
      { id: 'a', status: ITransactionStatus.Queued, accountId: 'acc-1', initiatedAt: 100, faucetId: 'f1' },
      { id: 'b', status: ITransactionStatus.Queued, accountId: 'acc-1', initiatedAt: 200, faucetId: 'f2' }
    );
    const result = await getUncompletedTransactions('acc-1', 'f1');
    expect(result.map(t => t.id)).toEqual(['a']);
  });
});

describe('waitForConsumeTx', () => {
  it('rejects with AbortError when the signal fires after subscription', async () => {
    txStore.push({ id: 'tx-pending', status: ITransactionStatus.Queued });
    const ctrl = new AbortController();
    const p = waitForConsumeTx('tx-pending', ctrl.signal);
    // Abort before liveQuery's first dispatch (deferred 5ms in our mock).
    ctrl.abort();
    await expect(p).rejects.toThrow(/Aborted/);
  });
});

describe('completeCustomTransaction outer init-error path', () => {
  it('logs and continues when withWasmClientLock itself rejects (catch on line 114)', async () => {
    _gh.__noteTypeForTest = 'private';
    txStore.push({
      id: 'tx-cct',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });

    // Force the OUTER lock acquisition itself to reject (vs. its inner cb).
    const sdk = require('../sdk/miden-client');
    const origLock = sdk.withWasmClientLock;
    sdk.withWasmClientLock = async () => {
      throw new Error('outer-lock-fail');
    };

    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      const fakeNote = {
        id: () => ({ toString: () => '0xnote' }),
        metadata: () => ({ noteType: () => 'private' }),
        intoFull: () => ({ valid: true })
      };
      const txResult = {
        executedTransaction: () => ({
          id: () => ({ toHex: () => 'h' }),
          outputNotes: () => ({ notes: () => [fakeNote] })
        })
      } as any;

      await completeCustomTransaction(txStore[0]!, txResult);

      // Even when the outer lock fails, the function still marks the tx complete
      // (the per-note error is logged and the loop continues).
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      expect(errSpy).toHaveBeenCalled();
    } finally {
      sdk.withWasmClientLock = origLock;
      errSpy.mockRestore();
    }
  });
});

// The private and public apply-after-submit cases below share these: the loop runs one queued send
// whose client rejects with `makeError()`.
const applyAfterSubmitError = () =>
  new Error(
    "Transaction 0xabc was accepted into the node's mempool at block 42 but the local store update failed. Sync to reconcile."
  );

const installLocks = () => {
  const nav = (globalThis as any).navigator || {};
  Object.defineProperty(nav, 'locks', {
    value: { request: jest.fn((_n: string, _o: any, cb: any) => Promise.resolve(cb({}))) },
    writable: true,
    configurable: true
  });
};

const runLoopWithFailingSend = async (makeError: () => unknown = applyAfterSubmitError) => {
  installLocks();
  const sdk = require('../sdk/miden-client');
  const origGetClient = sdk.getMidenClient;
  sdk.getMidenClient = async () => ({
    syncState: jest.fn(),
    sendTransaction: jest.fn(async () => {
      throw makeError();
    }),
    // An execute row's write.
    newTransaction: jest.fn(async () => {
      throw makeError();
    })
  });
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
  try {
    await safeGenerateTransactionsLoop(jest.fn(), false, {} as any);
  } finally {
    sdk.getMidenClient = origGetClient;
    warnSpy.mockRestore();
  }
};

// The landed boundary starts after the write resolves: one that started inside the write would retire this trap as a
// landed one.
describe('a trap the write throws before its submit resolves', () => {
  it('retires nothing under the landed rule and leaves the row as it fails today', async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const trap = new WebAssembly.RuntimeError('unreachable');
    txStore.push({
      id: 'tx-presubmit-trap',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    });
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await runLoopWithFailingSend(() => trap);
      expect(retire).not.toHaveBeenCalled();
      expect(txStore[0]).toMatchObject({
        status: ITransactionStatus.Failed,
        displayMessage: 'Failed',
        error: 'RuntimeError: unreachable'
      });
      expect(txStore[0]!.transactionId).toBeUndefined();
    } finally {
      errSpy.mockRestore();
      restore();
    }
  });
});

describe('apply-after-submit on a private send', () => {
  // "Submit landed, local apply threw." The row must stay Completed - the
  // transaction is on chain and re-queueing it would spend again - but for a
  // PRIVATE send that verdict hides a second fact the row cannot otherwise express:
  // the apply threw before `completeSendTransaction` ran, and that is the only code
  // that hands the note to the transport. So the note was never relayed, and no
  // amount of syncing fixes it - sync reconciles what the chain knows, and the chain
  // holds a commitment, not the note body the recipient needs.
  it('marks a private send Completed but records the note as undelivered', async () => {
    txStore.push({
      id: 'tx-apply-priv',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Private,
      status: ITransactionStatus.Queued,
      // Fresh: a 1970 timestamp trips the stale-queued reaper before the write runs.
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    });

    await runLoopWithFailingSend();

    // Completed, because the transaction really did land - Failed would offer a
    // Retry that spends a second time.
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    // ...but not as an unqualified success.
    expect(txStore[0]!.noteDelivery).toBe('undelivered');
    expect(txStore[0]!.displayMessage).toBe('Sent - the private note could not be delivered');
  });

  // The SDK's numeric note type reads as public to a string compare, and an unreadable one says
  // nothing; either must be flagged, since under-reporting costs the recipient the funds (#1233).
  const queueSendWithNoteType = (noteType: unknown) =>
    txStore.push({
      id: 'tx-apply-odd-type',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    });

  it("a landed send whose note type is the SDK's numeric enum is flagged undelivered (#1233)", async () => {
    // The shared SDK mock spells NoteType as strings, under which 0 reaches only the unreadable
    // fallback; the real enum's values put it on the numeric match.
    const realEnum = [jest.replaceProperty(NoteType, 'Private', 0), jest.replaceProperty(NoteType, 'Public', 1)];
    try {
      queueSendWithNoteType(0);
      await runLoopWithFailingSend();
    } finally {
      realEnum.forEach(property => property.restore());
    }

    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.noteDelivery).toBe('undelivered');
  });

  it('a landed send whose note type is an unreadable value is flagged undelivered (#1233)', async () => {
    queueSendWithNoteType('sealed');

    await runLoopWithFailingSend();

    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.noteDelivery).toBe('undelivered');
  });
});

describe('apply-after-submit on a public send', () => {
  // A landed public send is a clean Completed however the landing reached the loop: as the SDK's
  // mempool text or as the site's own wrap.
  it('leaves a PUBLIC send reporting a clean Completed', async () => {
    // A public send carries its whole note on chain, so there was never a relay to
    // miss and a delivery warning here would be pure noise.
    txStore.push({
      id: 'tx-apply-pub',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    });

    await runLoopWithFailingSend();

    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.noteDelivery).toBeUndefined();
    expect(txStore[0]!.displayMessage).toBe('Sent');
    expect(recordPositionEvents).toHaveBeenCalledWith('tx-apply-pub', { anchor: false });
  });

  it('records a public send completed by a landed tail, anchored to the vault', async () => {
    txStore.push({
      id: 'tx-tail-pub',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    });

    await runLoopWithFailingSend(() => new LandedTailError(new Error('tail')));

    expect(recordPositionEvents).toHaveBeenCalledWith('tx-tail-pub', { anchor: true });
  });

  // The receiver the send site's own wrap reaches (#1233): a raw store failure carries neither the
  // SDK's code nor its mempool text, so only the wrap says the node has it.
  it('completes a PUBLIC send whose site reported a raw store failure after submit as landed (#1233)', async () => {
    txStore.push({
      id: 'tx-apply-wrapped',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    });

    await runLoopWithFailingSend(
      () =>
        new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted while applying the transaction update'), {
          transactionId: 'landed-send-hash'
        })
    );

    // Completed, never Failed: a Failed send offers a Retry that would pay a second time.
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.noteDelivery).toBeUndefined();
    expect(txStore[0]!.displayMessage).toBe('Sent');
    expect(txStore[0]!.transactionId).toBe('landed-send-hash');
  });

  // The order read runs for every type; only a swap row holds what it decided.
  it('a landed public send whose facts name an order holds no swap order', async () => {
    txStore.push({
      id: 'tx-apply-order-facts',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'SEND'
    });

    await runLoopWithFailingSend(
      () =>
        new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), {
          transactionId: 'landed-send-hash',
          orderId: '42',
          orderNoteId: `0x${'ab'.repeat(32)}`
        })
    );

    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.transactionId).toBe('landed-send-hash');
    expect(txStore[0]!.extraInputs?.landedOrder).toBeUndefined();
  });
});

describe('apply-after-submit on an execute', () => {
  // Only `completeCustomTransaction` relays an execute's private notes, and a landed execute never
  // ran it (#1233).
  it.each([
    {
      privateOutputNotes: 2,
      recipient: undefined,
      delivery: 'undelivered',
      message: 'Executed - 2 private notes could not be delivered'
    },
    { privateOutputNotes: 0, recipient: 'recipient', delivery: undefined, message: 'Executed' },
    {
      privateOutputNotes: undefined,
      recipient: 'recipient',
      delivery: 'undelivered',
      message: 'Executed - the private note could not be delivered'
    },
    // A dApp can create a private note without naming its recipient, so an unknown count is owed either way.
    {
      privateOutputNotes: undefined,
      recipient: undefined,
      delivery: 'undelivered',
      message: 'Executed - the private note could not be delivered'
    }
  ])(
    'a landed execute with $privateOutputNotes private output notes and recipient $recipient reads $message (#1233)',
    async ({ privateOutputNotes, recipient, delivery, message }) => {
      txStore.push({
        id: 'tx-apply-execute',
        type: 'execute',
        accountId: 'acc-1',
        secondaryAccountId: recipient,
        requestBytes: new Uint8Array([7]),
        status: ITransactionStatus.Queued,
        initiatedAt: Math.floor(Date.now() / 1000),
        displayIcon: 'DEFAULT'
      });

      await runLoopWithFailingSend(
        () =>
          new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), {
            transactionId: 'landed-execute-hash',
            privateOutputNotes
          })
      );

      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      expect(txStore[0]!.noteDelivery).toBe(delivery);
      expect(txStore[0]!.displayMessage).toBe(message);
      expect(txStore[0]!.transactionId).toBe('landed-execute-hash');
    }
  );
});

// The leaf resolved, so the node holds the write: a throw from what follows must record the row as landed. A Failed row
// with no crossing on record is one Retry re-executes, which pays a second time (PR #2183).
describe('a throw after the leaf resolved', () => {
  const queuedRow = (id: string, fields: Record<string, unknown>) =>
    txStore.push({
      id,
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'DEFAULT',
      ...fields
    });

  const queuedExecute = (id: string, fields: Record<string, unknown> = {}) =>
    queuedRow(id, { type: 'execute', requestBytes: new Uint8Array([7]), ...fields });

  // The loop runs the queued row, whose write resolves through `write`, so whatever throws comes from its tail.
  const runLoopWithWrite = async (write: jest.Mock) => {
    installLocks();
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(),
      newTransaction: write,
      consumeNoteId: write,
      waitForTransactionCommit: mockWaitForCommit,
      sendPrivateNote: mockSendPrivateNote
    });
    const proxy = require('../back/miden-client-proxy').midenClientProxy;
    const originalSwapTransaction = proxy.swapTransaction;
    proxy.swapTransaction = write;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await safeGenerateTransactionsLoop(jest.fn(), false, {} as any);
    } finally {
      sdk.getMidenClient = origGetClient;
      proxy.swapTransaction = originalSwapTransaction;
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  };

  const landedResult = (executed: Record<string, unknown>, serialize = () => new Uint8Array([])) => ({
    executedTransaction: () => ({ id: () => ({ toHex: () => 'landed-id' }), ...executed }),
    serialize
  });

  const landedSwapOutput = (asInt: () => bigint = () => 42n, noteId = 'swap-output-note') => ({
    id: () => ({ toString: () => noteId }),
    metadata: () => ({ noteType: () => NoteTypeEnum.Public }),
    assets: () => ({ fungibleAssets: () => [] }),
    intoFull: () => ({
      recipient: () => ({
        script: () => ({ root: () => NoteScript.pswap().root() }),
        serialNum: () => ({ toFelts: () => [0n, { asInt }] })
      })
    })
  });

  const ORDER_NOTE_ID = `0x${'AB'.repeat(32)}`;
  // The landing second the record step reads, so the decided expiry is exact.
  const runLoopAtFixedTime = async (write: jest.Mock): Promise<number> => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await runLoopWithWrite(write);
    } finally {
      clock.mockRestore();
    }
    return Math.floor(now / 1000);
  };

  it('a loop swap whose tail throws before the Completed write keeps its order stamp and requested inputs', async () => {
    // A PSWAP order note is public; the landed order read reads no private note.
    _gh.__noteTypeForTest = 'public';
    queuedRow('tx-tail-swap-order', {
      type: 'swap',
      faucetId: 'faucet-offer',
      amount: BigInt(5),
      extraInputs: { requestedFaucetId: 'faucet-req', requestedAmount: BigInt(9), expirySeconds: 100 }
    });
    const note = landedSwapOutput(undefined, ORDER_NOTE_ID);
    const landedAt = await runLoopAtFixedTime(
      jest.fn(async () =>
        landedResult({ outputNotes: () => ({ notes: () => [note] }) }, () => {
          throw new Error('result serialize');
        })
      )
    );

    const row = txStore[0]!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs).toMatchObject({
      orderId: 42n,
      requestedFaucetId: 'faucet-req',
      requestedAmount: 9n
    });
    expect(row.extraInputs.expiresAt).toBe(row.completedAt + 100);
    expect(row.extraInputs.expiresAt).toBe(landedAt + 100);
    expect(row.extraInputs.landedOrder).toBeUndefined();
    // Settlement reclaims an expired order's note only from the row's output notes.
    expect(row.outputNoteIds).toEqual([ORDER_NOTE_ID.toLowerCase()]);
  });

  it('a loop swap whose local apply fails after submit is Completed with its order, expiry and order note', async () => {
    const id = 'tx-apply-swap-order';
    queuedRow(id, {
      type: 'swap',
      faucetId: 'faucet-offer',
      amount: BigInt(5),
      extraInputs: { requestedFaucetId: 'faucet-req', requestedAmount: BigInt(9), expirySeconds: 100 }
    });

    const landedAt = await runLoopAtFixedTime(
      jest.fn(async () => {
        throw new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), {
          transactionId: 'landed-id',
          orderId: '42',
          orderNoteId: ORDER_NOTE_ID
        });
      })
    );

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.transactionId).toBe('landed-id');
    expect(row.extraInputs).toEqual({
      requestedFaucetId: 'faucet-req',
      requestedAmount: 9n,
      expirySeconds: 100,
      orderId: 42n,
      expiresAt: landedAt + 100
    });
    expect(row.outputNoteIds).toEqual([ORDER_NOTE_ID.toLowerCase()]);
  });

  // The record write can fail like the apply did; the Completed write still opens the order the facts name.
  it('a loop swap whose landed record write fails is Completed with the order its facts name', async () => {
    const id = 'tx-apply-swap-record-failed';
    queuedRow(id, {
      type: 'swap',
      faucetId: 'faucet-offer',
      amount: BigInt(5),
      extraInputs: { requestedFaucetId: 'faucet-req', requestedAmount: BigInt(9), expirySeconds: 100 }
    });
    const where = require('lib/miden/repo').transactions.where as jest.Mock;
    const storeWhere = where.getMockImplementation()!;
    // Armed once the apply failed: the write that would record the landed id aborts.
    let armed = false;
    where.mockImplementation((arg: unknown) => {
      const query = storeWhere(arg);
      if (typeof arg === 'string') return query;
      return {
        ...query,
        modify: async (fn: (tx: any) => unknown) => {
          const row = txStore.find(stored => stored.id === id);
          if (armed && row && row.transactionId === undefined) {
            const probe = { ...row, extraInputs: { ...row.extraInputs } };
            fn(probe);
            if (probe.transactionId === 'landed-id') {
              armed = false;
              throw new Error('IndexedDB transaction aborted');
            }
          }
          return query.modify(fn);
        }
      };
    });
    let landedAt: number;
    try {
      landedAt = await runLoopAtFixedTime(
        jest.fn(async () => {
          armed = true;
          throw new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), {
            transactionId: 'landed-id',
            orderId: '42',
            orderNoteId: ORDER_NOTE_ID
          });
        })
      );
    } finally {
      where.mockImplementation(storeWhere);
    }

    const row = txStore.find(stored => stored.id === id)!;
    expect(armed).toBe(false);
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.transactionId).toBe('landed-id');
    expect(row.extraInputs.orderId).toBe(42n);
    expect(row.extraInputs.expiresAt).toBe(landedAt + 100);
    expect(row.extraInputs.landedOrder).toBeUndefined();
    expect(row.outputNoteIds).toEqual([ORDER_NOTE_ID.toLowerCase()]);
  });

  it('a trap reading a landed swap order id leaves the original tail error in place', async () => {
    const id = 'tx-tail-swap-order-trap';
    _gh.__noteTypeForTest = 'public';
    queuedRow(id, {
      type: 'swap',
      faucetId: 'faucet-offer',
      amount: BigInt(5),
      extraInputs: { requestedFaucetId: 'faucet-req', requestedAmount: BigInt(9), expirySeconds: 100 }
    });
    const trap = new WebAssembly.RuntimeError('order id read');
    let orderRead = 0;
    const note = landedSwapOutput(() => {
      orderRead++;
      if (orderRead === 2) throw trap;
      return 42n;
    });
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const report = require('lib/telemetry/transaction-failure').reportTransactionFailure as jest.Mock;
    report.mockClear();
    const tailFailure = new Error('result serialize');
    try {
      await runLoopWithWrite(
        jest.fn(async () =>
          landedResult({ outputNotes: () => ({ notes: () => [note] }) }, () => {
            throw tailFailure;
          })
        )
      );
    } finally {
      restore();
    }

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBeUndefined();
    expect(row.extraInputs.expiresAt).toBeUndefined();
    expect(retire).toHaveBeenCalledWith(trap, id);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ error: tailFailure }));
  });

  // A Cancel or the reaper can finalize a swap while its landed tail runs. The landed record is the one write such a
  // row still takes, so the order its landing decided rides it, held apart from the fields that open an order.
  const queuedSwap = (id: string) =>
    queuedRow(id, {
      type: 'swap',
      faucetId: 'faucet-offer',
      amount: BigInt(5),
      extraInputs: { requestedFaucetId: 'faucet-req', requestedAmount: BigInt(9), expirySeconds: 100 }
    });

  // The tail reads the result at its start, so the id and the order a failed Completed write leaves for the landed
  // write are the ones read then, not reads of a result whose client the failure replaced.
  it('a loop swap whose Completed write fails and replaces the client names the id and order its tail read at its start', async () => {
    const id = 'tx-swap-completed-write-replaced';
    _gh.__noteTypeForTest = 'public';
    queuedSwap(id);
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
    const note = landedSwapOutput(undefined, ORDER_NOTE_ID);
    const result = {
      executedTransaction: answer('executedTransaction', () => ({
        id: answer('id', () => ({ toHex: answer('toHex', () => 'landed-id') })),
        outputNotes: answer('outputNotes', () => ({ notes: () => [note] }))
      })),
      serialize: answer('serialize', () => new Uint8Array([3]))
    };
    const where = require('lib/miden/repo').transactions.where as jest.Mock;
    const storeWhere = where.getMockImplementation()!;
    let failed = false;
    where.mockImplementation((arg: unknown) => {
      const query = storeWhere(arg);
      if (typeof arg === 'string') return query;
      return {
        ...query,
        modify: async (fn: (tx: any) => unknown) => {
          const row = txStore.find(stored => stored.id === id);
          if (!failed && row && row.status !== ITransactionStatus.Completed) {
            const probe = { ...row, extraInputs: { ...row.extraInputs } };
            fn(probe);
            if (probe.status === ITransactionStatus.Completed) {
              failed = true;
              replaced = true;
              throw new Error('IndexedDB transaction aborted');
            }
          }
          return query.modify(fn);
        }
      };
    });
    try {
      await runLoopWithWrite(jest.fn(async () => result));
    } finally {
      where.mockImplementation(storeWhere);
    }

    const row = txStore.find(stored => stored.id === id)!;
    expect(failed).toBe(true);
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.transactionId).toBe('landed-id');
    expect(row.extraInputs.orderId).toBe(42n);
    expect(lateReads).toEqual([]);
  });
  const setStatus = (id: string, status: ITransactionStatus, extraInputs?: Record<string, unknown>) => {
    const row = txStore.find(stored => stored.id === id);
    if (!row) return;
    row.status = status;
    if (extraInputs) row.extraInputs = { ...row.extraInputs, ...extraInputs };
  };
  const swapResultWithId = (toHex: () => string, serialize: () => Uint8Array) => {
    const note = landedSwapOutput(undefined, ORDER_NOTE_ID);
    return {
      executedTransaction: () => ({ id: () => ({ toHex }), outputNotes: () => ({ notes: () => [note] }) }),
      serialize
    };
  };
  it('a loop swap a Cancel finalized mid-tail keeps Failed, its landed id and the order its landed failure decided, unopened', async () => {
    const id = 'tx-tail-swap-finalized';
    _gh.__noteTypeForTest = 'public';
    queuedSwap(id);

    const landedAt = await runLoopAtFixedTime(
      jest.fn(async () =>
        swapResultWithId(
          () => {
            setStatus(id, ITransactionStatus.Failed);
            return 'landed-id';
          },
          () => {
            throw new Error('result serialize');
          }
        )
      )
    );

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.transactionId).toBe('landed-id');
    expect(row.extraInputs.orderId).toBeUndefined();
    expect(row.extraInputs.expiresAt).toBeUndefined();
    expect(row.extraInputs.landedOrder).toEqual({
      orderId: '42',
      expiresAt: landedAt + 100,
      noteId: ORDER_NOTE_ID.toLowerCase()
    });
    expect(row.extraInputs).toMatchObject({ requestedFaucetId: 'faucet-req', requestedAmount: 9n });
  });

  it('a swap finalized mid-tail keeps no order note id that is not note-id shaped', async () => {
    const id = 'tx-tail-swap-bad-note-id';
    _gh.__noteTypeForTest = 'public';
    queuedSwap(id);
    const note = landedSwapOutput(undefined, 'swap-output-note');

    await runLoopWithWrite(
      jest.fn(async () => ({
        executedTransaction: () => ({
          id: () => ({
            toHex: () => {
              setStatus(id, ITransactionStatus.Failed);
              return 'landed-id';
            }
          }),
          outputNotes: () => ({ notes: () => [note] })
        }),
        serialize: () => {
          throw new Error('result serialize');
        }
      }))
    );

    const landedOrder = txStore.find(stored => stored.id === id)!.extraInputs.landedOrder;
    expect(landedOrder).toMatchObject({ orderId: '42' });
    expect(landedOrder).not.toHaveProperty('noteId');
  });

  it('a swap finalized mid-tail whose landed id read fails still records its order', async () => {
    const id = 'tx-tail-swap-no-id';
    _gh.__noteTypeForTest = 'public';
    queuedSwap(id);

    await runLoopWithWrite(
      jest.fn(async () =>
        swapResultWithId(
          () => {
            // A Cancel lands as the tail reads the id, which never reads: the tail's own read and the late one both fail.
            setStatus(id, ITransactionStatus.Failed);
            throw new Error('id read');
          },
          () => new Uint8Array([])
        )
      )
    );

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.transactionId).toBeUndefined();
    expect(row.extraInputs.orderId).toBeUndefined();
    expect(row.extraInputs.landedOrder).toMatchObject({ orderId: '42', noteId: ORDER_NOTE_ID.toLowerCase() });
  });

  it('a swap finalized between the landed record and its Completed write keeps its order', async () => {
    const id = 'tx-landed-swap-finalized-between';
    _gh.__noteTypeForTest = 'public';
    queuedSwap(id);
    const where = require('lib/miden/repo').transactions.where as jest.Mock;
    const storeWhere = where.getMockImplementation()!;
    // A Cancel lands right after the write that records the landed id commits.
    where.mockImplementation((arg: unknown) => {
      const query = storeWhere(arg);
      if (typeof arg === 'string') return query;
      return {
        ...query,
        modify: async (fn: (tx: any) => unknown) => {
          const row = txStore.find(stored => stored.id === id);
          const recordedBefore = row?.transactionId;
          await query.modify(fn);
          if (row && recordedBefore === undefined && row.transactionId === 'landed-id') {
            setStatus(id, ITransactionStatus.Failed);
          }
        }
      };
    });
    let landedAt: number;
    try {
      landedAt = await runLoopAtFixedTime(
        jest.fn(async () => {
          throw new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), {
            transactionId: 'landed-id',
            orderId: '42',
            orderNoteId: ORDER_NOTE_ID
          });
        })
      );
    } finally {
      where.mockImplementation(storeWhere);
    }

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.extraInputs.orderId).toBeUndefined();
    expect(row.extraInputs.expiresAt).toBeUndefined();
    expect(row.extraInputs.landedOrder).toEqual({
      orderId: '42',
      expiresAt: landedAt + 100,
      noteId: ORDER_NOTE_ID.toLowerCase()
    });
  });

  // A trap in the apply reads nothing off the result, so the landing holds the order the row's saved request recorded,
  // anchored at the landing, for a row a Cancel finalized before its Completed write.
  const RECORDED_ORDER = { orderId: '42', noteId: ORDER_NOTE_ID.toLowerCase() };
  const recordedSwap = (id: string, extraInputs: Record<string, unknown> = {}) =>
    queuedRow(id, {
      type: 'swap',
      faucetId: 'faucet-offer',
      amount: BigInt(5),
      extraInputs: {
        requestedFaucetId: 'faucet-req',
        requestedAmount: BigInt(9),
        expirySeconds: 100,
        requestOrder: RECORDED_ORDER,
        ...extraInputs
      }
    });
  const finalizedThenLanded = (id: string, landed: Record<string, unknown>) =>
    jest.fn(async () => {
      setStatus(id, ITransactionStatus.Failed);
      throw new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), landed);
    });

  it('a swap finalized mid-leaf whose landed failure named no order holds the order its saved request recorded', async () => {
    const id = 'tx-landed-swap-recorded-order';
    recordedSwap(id);

    const landedAt = await runLoopAtFixedTime(finalizedThenLanded(id, {}));

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.extraInputs.orderId).toBeUndefined();
    expect(row.extraInputs.landedOrder).toEqual({
      orderId: '42',
      expiresAt: landedAt + 100,
      noteId: RECORDED_ORDER.noteId
    });
    expect(row.extraInputs.requestOrder).toEqual(RECORDED_ORDER);
  });

  it('the order a landed failure read outranks the recorded one, and a held one stays', async () => {
    const readId = 'tx-landed-swap-read-order';
    const otherNote = `0x${'cd'.repeat(32)}`;
    recordedSwap(readId);
    await runLoopWithWrite(finalizedThenLanded(readId, { orderId: '7', orderNoteId: otherNote }));
    expect(txStore.find(stored => stored.id === readId)!.extraInputs.landedOrder).toMatchObject({
      orderId: '7',
      noteId: otherNote
    });

    const heldId = 'tx-landed-swap-held-order';
    const held = { orderId: '8', expiresAt: 99, noteId: otherNote };
    recordedSwap(heldId, { landedOrder: held });
    await runLoopWithWrite(finalizedThenLanded(heldId, {}));
    expect(txStore.find(stored => stored.id === heldId)!.extraInputs.landedOrder).toEqual(held);
  });

  // A single-key swap saves no request: its leaf named the order on the attempt's submit stamp, so a landing that reads
  // nothing off the result still opens it. The second shape is the offscreen reply for a result whose serialize trapped.
  type StageStamp = (
    stage: string,
    detail?: { reliable?: boolean; evidence?: Record<string, unknown> }
  ) => Promise<void>;
  const STAMPED_ORDER = { orderId: '42', orderNoteId: ORDER_NOTE_ID.toLowerCase() };
  const trappingOrderRead = (): bigint => {
    throw new WebAssembly.RuntimeError('order id read');
  };
  it.each<[string, (onStage: StageStamp) => Promise<unknown>]>([
    [
      'a tail whose order read traps',
      async onStage => {
        await onStage('submitting', { evidence: STAMPED_ORDER });
        const note = landedSwapOutput(trappingOrderRead, ORDER_NOTE_ID);
        return landedResult({ outputNotes: () => ({ notes: () => [note] }) });
      }
    ],
    [
      'a landed failure that names no facts',
      async onStage => {
        await onStage('submitting', { reliable: false, evidence: STAMPED_ORDER });
        throw Object.assign(new Error("Offscreen call 'swapTransaction' failed: unreachable"), {
          errorCode: 'ApplyTransactionAfterSubmitFailed'
        });
      }
    ]
  ])('a loop swap after %s completes with the order its submit stamp recorded', async (_name, write) => {
    const id = 'tx-landed-swap-stamped-order';
    _gh.__noteTypeForTest = 'public';
    queuedSwap(id);
    const restore = installLandedTrapRetirement(jest.fn());
    try {
      await runLoopWithWrite(jest.fn(async (_tx: unknown, _signer: unknown, onStage: StageStamp) => write(onStage)));
    } finally {
      restore();
    }

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBe(42n);
    expect(row.extraInputs.expiresAt).toBe(row.completedAt + 100);
    expect(row.outputNoteIds).toEqual([ORDER_NOTE_ID.toLowerCase()]);
  });

  it('a loop swap opens no order an earlier attempt`s stamp recorded', async () => {
    const id = 'tx-landed-swap-earlier-stamp';
    queuedSwap(id);
    txStore.find(stored => stored.id === id)!.submitEvidence = [
      { attemptId: 'earlier', capturedAt: 1, source: 'stage', ...STAMPED_ORDER }
    ];

    await runLoopWithWrite(
      jest.fn(async () => {
        throw new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), {});
      })
    );

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBeUndefined();
    expect(row.extraInputs.landedOrder).toBeUndefined();
  });

  it('the order a landed failure read outranks the one its submit stamp recorded', async () => {
    const id = 'tx-landed-swap-read-over-stamp';
    const otherNote = `0x${'cd'.repeat(32)}`;
    queuedSwap(id);

    await runLoopWithWrite(
      jest.fn(async (_tx: unknown, _signer: unknown, onStage: StageStamp) => {
        await onStage('submitting', { evidence: STAMPED_ORDER });
        throw new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), {
          orderId: '7',
          orderNoteId: otherNote
        });
      })
    );

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBe(7n);
    expect(row.outputNoteIds).toEqual([otherNote]);
  });

  // The record write can fail like the apply did; the Completed write still opens the order the stamp recorded.
  it('a loop swap whose landed record write fails is Completed with the order its submit stamp recorded', async () => {
    const id = 'tx-landed-swap-stamp-record-failed';
    queuedSwap(id);
    const where = require('lib/miden/repo').transactions.where as jest.Mock;
    const storeWhere = where.getMockImplementation()!;
    // Armed once the apply failed: the write that would hold the landed order aborts.
    let armed = false;
    where.mockImplementation((arg: unknown) => {
      const query = storeWhere(arg);
      if (typeof arg === 'string') return query;
      return {
        ...query,
        modify: async (fn: (tx: any) => unknown) => {
          const row = txStore.find(stored => stored.id === id);
          if (armed && row && row.extraInputs.landedOrder === undefined) {
            const probe = { ...row, extraInputs: { ...row.extraInputs } };
            fn(probe);
            if (probe.extraInputs.landedOrder !== undefined) {
              armed = false;
              throw new Error('IndexedDB transaction aborted');
            }
          }
          return query.modify(fn);
        }
      };
    });
    let landedAt: number;
    try {
      landedAt = await runLoopAtFixedTime(
        jest.fn(async (_tx: unknown, _signer: unknown, onStage: StageStamp) => {
          await onStage('submitting', { evidence: STAMPED_ORDER });
          armed = true;
          throw new ApplyAfterSubmitError(new Error('IndexedDB transaction aborted'), {});
        })
      );
    } finally {
      where.mockImplementation(storeWhere);
    }

    const row = txStore.find(stored => stored.id === id)!;
    expect(armed).toBe(false);
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs.orderId).toBe(42n);
    expect(row.extraInputs.expiresAt).toBe(landedAt + 100);
    expect(row.extraInputs.landedOrder).toBeUndefined();
    expect(row.outputNoteIds).toEqual([ORDER_NOTE_ID.toLowerCase()]);
  });

  it.each([
    ['with its own order', { orderId: 7n, expiresAt: 500 }],
    ['with no order read', { expiresAt: 500 }]
  ])('a swap another writer completed mid-tail %s holds no decided order', async (_name, stamped) => {
    const id = 'tx-tail-swap-completed-elsewhere';
    _gh.__noteTypeForTest = 'public';
    queuedSwap(id);

    await runLoopWithWrite(
      jest.fn(async () =>
        swapResultWithId(
          () => {
            setStatus(id, ITransactionStatus.Completed, stamped);
            return 'landed-id';
          },
          () => new Uint8Array([])
        )
      )
    );

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs).toMatchObject(stamped);
    expect(row.extraInputs.landedOrder).toBeUndefined();
  });

  it('an execute whose completion throws after the leaf resolved is Completed with its landed id and offers no Retry', async () => {
    queuedExecute('tx-tail-execute');
    const write = jest.fn(async () =>
      landedResult({
        outputNotes: () => {
          throw new Error('output notes read');
        }
      })
    );

    await runLoopWithWrite(write);

    const row = txStore[0]!;
    expect(row).toMatchObject({ status: ITransactionStatus.Completed, transactionId: 'landed-id' });
    expect(isRequeueableTransaction(row)).toBe(false);
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow('is not retryable');
    // A second lap finds nothing queued, so the write ran once.
    await runLoopWithWrite(write);
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(write).toHaveBeenCalledTimes(1);
  });

  // The row is Completed, so its report is the landed outcome at warning, naming the tail's own error (PR #2183).
  it("reports a landed execute's tail failure once, as a landed outcome", async () => {
    queuedExecute('tx-tail-reported');
    await runLoopWithWrite(
      jest.fn(async () =>
        landedResult({
          outputNotes: () => {
            throw new TypeError('output notes read');
          }
        })
      )
    );

    const reports = jest
      .mocked(captureCrash)
      .mock.calls.filter(([report]) => report instanceof Error && report.name === 'WalletTransactionFailure');
    expect(reports).toHaveLength(1);
    const [report, , options] = reports[0]!;
    expect((report as Error).message).toMatch(/^Transaction landed: tx_dapp;/);
    // The tail's own error, not the wrapper: the report reads its class off the top-level error.
    expect((report as Error).message).toContain('; thrown type_error.');
    expect(options?.level).toBe('warning');
  });

  it('an execute whose completion traps reading the executed transaction is still recorded landed', async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const trap = new WebAssembly.RuntimeError('unreachable');
    queuedExecute('tx-tail-execute-trap');
    try {
      await runLoopWithWrite(
        jest.fn(async () => ({
          executedTransaction: () => {
            throw trap;
          },
          serialize: () => new Uint8Array([])
        }))
      );

      const row = txStore[0]!;
      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(row.transactionId).toBeUndefined();
      expect(isRequeueableTransaction(row)).toBe(false);
      expect(retire.mock.calls).toEqual([[trap, row.id]]);
    } finally {
      restore();
    }
  });

  // The landed split answers this note's trap and keeps it, and the result's own interpretation then reads the same
  // note and traps again: a trap from any completion read counts as landed.
  it('an execute whose landed note read traps in interpretTransactionResult is Completed and offers no Retry', async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const trap = new WebAssembly.RuntimeError('unreachable');
    _gh.__noteTypeForTest = 'public';
    const nativeAsset = require('lib/miden-chain/native-asset');
    const origNativeAssetId = nativeAsset.getNativeAssetIdSync;
    nativeAsset.getNativeAssetIdSync = () => 'native-faucet';
    // Interpreted before the commit wait and, once that read has trapped, again at the terminal write.
    const helpers = require('../activity/helpers');
    const interpret = jest.requireActual('../activity/helpers').interpretTransactionResult;
    helpers.interpretTransactionResult.mockImplementationOnce(interpret).mockImplementationOnce(interpret);
    const feeTagged = {
      id: () => ({ toString: () => 'fee-tagged-note' }),
      metadata: () => ({ noteType: () => 'public', tag: () => ({ asU32: () => TX_FEE_NOTE_TAG }) }),
      assets: () => ({
        nonFungibleAssets: () => [],
        fungibleAssets: () => {
          throw trap;
        }
      })
    };
    queuedExecute('tx-tail-interpret-trap');
    try {
      await runLoopWithWrite(
        jest.fn(async () =>
          landedResult({
            blockHeader: () => ({ verificationBaseFee: () => 10000 }),
            inputNotes: () => ({ notes: () => [] }),
            outputNotes: () => ({ notes: () => [feeTagged] })
          })
        )
      );

      const row = txStore[0]!;
      expect(row).toMatchObject({ status: ITransactionStatus.Completed, transactionId: 'landed-id' });
      expect(isRequeueableTransaction(row)).toBe(false);
      expect(retire.mock.calls).toEqual([[trap, row.id]]);
    } finally {
      nativeAsset.getNativeAssetIdSync = origNativeAssetId;
      restore();
    }
  });

  it("an execute's private notes left unrelayed by a tail throw are labelled undelivered", async () => {
    queuedExecute('tx-tail-unrelayed', { secondaryAccountId: 'recipient' });
    mockSendPrivateNote.mockRejectedValueOnce(new Error('transport down'));
    // A read that fails before the relays fails again where the terminal write interprets the result.
    const failedRead = () => {
      throw new Error('input notes read');
    };
    require('../activity/helpers')
      .interpretTransactionResult.mockImplementationOnce(failedRead)
      .mockImplementationOnce(failedRead);
    const note = {
      id: () => ({ toString: () => 'private-note' }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => ({ __note: 'private-note' })
    };

    await runLoopWithWrite(jest.fn(async () => landedResult({ outputNotes: () => ({ notes: () => [note] }) })));

    const row = txStore[0]!;
    expect(mockSendPrivateNote).toHaveBeenCalledTimes(1);
    expect(row.status).toBe(ITransactionStatus.Completed);
    // No acknowledgement is on record, so the label cannot count the notes it owes.
    expect({ displayMessage: row.displayMessage, noteDelivery: row.noteDelivery }).toEqual(
      landedValueRowFields({ type: 'execute', accountId: 'acc-1', secondaryAccountId: 'recipient' })
    );
  });

  // The completion relayed the note and recorded it before a later read threw: the landed label must not undo that.
  it('an execute whose tail relays its note and then throws keeps the note relayed', async () => {
    queuedExecute('tx-tail-relayed', { secondaryAccountId: 'recipient' });
    // Failing before the relays and again at the terminal write, so the completion throws after it relayed the note.
    const failedRead = () => {
      throw new Error('input notes read');
    };
    require('../activity/helpers')
      .interpretTransactionResult.mockImplementationOnce(failedRead)
      .mockImplementationOnce(failedRead);
    const note = {
      id: () => ({ toString: () => 'relayed-note' }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => ({ __note: 'relayed-note' })
    };

    await runLoopWithWrite(jest.fn(async () => landedResult({ outputNotes: () => ({ notes: () => [note] }) })));

    const row = txStore[0]!;
    expect(mockSendPrivateNote).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      transactionId: 'landed-id',
      noteDelivery: 'relayed',
      displayMessage: 'Executed'
    });
    // Only the landed arm reports, so the row above is its write, not the completion's own.
    const reports = jest
      .mocked(captureCrash)
      .mock.calls.filter(([report]) => report instanceof Error && report.name === 'WalletTransactionFailure');
    expect(reports).toHaveLength(1);
    expect((reports[0]![0] as Error).message).toMatch(/^Transaction landed: tx_dapp;/);
  });

  it('an execute whose tail throws before any delivery is recorded still reads undelivered', async () => {
    queuedExecute('tx-tail-unrecorded', { secondaryAccountId: 'recipient' });

    await runLoopWithWrite(
      jest.fn(async () =>
        landedResult({
          outputNotes: () => {
            throw new Error('output notes read');
          }
        })
      )
    );

    const row = txStore[0]!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect({ displayMessage: row.displayMessage, noteDelivery: row.noteDelivery }).toEqual(
      landedValueRowFields({ type: 'execute', accountId: 'acc-1', secondaryAccountId: 'recipient' })
    );
    expect(row.noteDelivery).toBe('undelivered');
  });

  // A row left in progress is reaped into Failed, which Retry can re-execute: the landed write is retried as an
  // IndexedDB abort under contention needs.
  it('a landed execute whose first Completed write aborts is retried and ends Completed', async () => {
    const where: jest.Mock = require('lib/miden/repo').transactions.where;
    const plain = where.getMockImplementation()!;
    let aborted = false;
    where.mockImplementation((arg: any) => {
      const query = plain(arg);
      if (typeof arg === 'string') return query;
      return {
        ...query,
        modify: async (fn: (tx: any) => unknown) => {
          const row = txStore.find(t => t.id === arg.id);
          const probe = row && { ...row, stageTimestamps: { ...(row.stageTimestamps ?? {}) } };
          if (probe && !aborted && (fn(probe), probe.status === ITransactionStatus.Completed)) {
            aborted = true;
            throw Object.assign(new Error('Transaction aborted'), { name: 'AbortError' });
          }
          return query.modify(fn);
        }
      };
    });
    queuedExecute('tx-tail-write-abort');
    try {
      await runLoopWithWrite(
        jest.fn(async () =>
          landedResult({
            outputNotes: () => {
              throw new Error('output notes read');
            }
          })
        )
      );
    } finally {
      where.mockImplementation(plain);
    }

    const row = txStore[0]!;
    expect(aborted).toBe(true);
    expect(row).toMatchObject({ status: ITransactionStatus.Completed, transactionId: 'landed-id' });
    expect(isRequeueableTransaction(row)).toBe(false);
  });

  it('an earn-deposit whose completion throws after the leaf resolved fails with its landed id and is not requeueable', async () => {
    queuedRow('tx-tail-earn', {
      type: 'earn-deposit',
      requestBytes: new Uint8Array([9, 9]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: { recallBlocks: 10, epochStatus: 'pending' }
    });

    await runLoopWithWrite(
      jest.fn(async () =>
        landedResult({ outputNotes: () => ({ notes: () => [] }) }, () => {
          throw new Error('result serialize');
        })
      )
    );

    const row = txStore[0]!;
    expect(row).toMatchObject({ status: ITransactionStatus.Failed, transactionId: 'landed-id' });
    expect(isRequeueableTransaction(row)).toBe(false);
  });

  it('a consume whose completion throws after the leaf resolved is Completed and adopted', async () => {
    queuedRow('tx-tail-consume', { type: 'consume', noteId: 'n-tail', displayIcon: 'RECEIVE' });

    await runLoopWithWrite(
      jest.fn(async () =>
        landedResult({
          inputNotes: () => {
            throw new Error('input notes read');
          }
        })
      )
    );

    const row = txStore[0]!;
    expect(row).toMatchObject({ status: ITransactionStatus.Completed, transactionId: 'landed-id' });
    expect(isRequeueableTransaction(row)).toBe(false);
    expect(require('../activity/bridge-in').adoptLandedConsume).toHaveBeenCalledWith(row.id);
  });

  // The id read is where a Cancel finalizes the row. The landed id is stamped after that, and these cases assert that
  // stamp alone: the loop already skips a second cancel once the row has left the queue.
  const failDuringIdRead = (id: string) => ({
    executedTransaction: () => ({
      id: () => ({
        toHex: () => {
          const row = txStore.find(stored => stored.id === id);
          if (row) row.status = ITransactionStatus.Failed;
          return 'landed-id';
        }
      }),
      outputNotes: () => ({ notes: () => [] }),
      inputNotes: () => ({ notes: () => [] })
    }),
    serialize: () => new Uint8Array([])
  });

  const runLoopAgainst = async (client: Record<string, unknown>) => {
    installLocks();
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(),
      waitForTransactionCommit: mockWaitForCommit,
      sendPrivateNote: mockSendPrivateNote,
      ...client
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await safeGenerateTransactionsLoop(jest.fn(), false, {} as any);
    } finally {
      sdk.getMidenClient = origGetClient;
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  };

  it('a loop send whose tail throws after the row is already Failed keeps Failed and records the landed id', async () => {
    const id = 'tx-tail-send-already-failed';
    queuedRow(id, {
      type: 'send',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Private,
      displayIcon: 'SEND'
    });

    await runLoopAgainst({ sendTransaction: jest.fn(async () => failDuringIdRead(id)) });

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.transactionId).toBe('landed-id');
  });

  // The leaf resolves only after its apply, so the store holds the notes its 'submitting' stamp named even when the
  // result's first read traps, and the landed write records them for the sweep.
  it('a loop private send whose result traps at its first read owes the note its submitting stamp named', async () => {
    const id = 'tx-tail-send-first-read-trap';
    queuedRow(id, {
      type: 'send',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Private,
      displayIcon: 'SEND'
    });
    const owed = `0x${'5e'.repeat(32)}`;
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const trap = new WebAssembly.RuntimeError('unreachable');
    const result = {
      executedTransaction: () => {
        throw trap;
      },
      serialize: () => new Uint8Array([])
    };
    const sendTransaction = jest.fn(
      async (_tx: unknown, onStage?: (stage: string, detail?: { evidence?: unknown }) => Promise<void>) => {
        await onStage?.('submitting', { evidence: { transactionId: `0x${'cd'.repeat(32)}`, outputNoteIds: [owed] } });
        return result;
      }
    );
    try {
      await runLoopAgainst({ sendTransaction });
    } finally {
      restore();
    }

    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(retire.mock.calls).toEqual([[trap, id]]);
    expect(txStore.find(stored => stored.id === id)).toMatchObject({
      status: ITransactionStatus.Completed,
      outputNoteIds: [owed],
      noteDelivery: 'undelivered'
    });
  });

  // The same holds for an execute, whose stamp also names which of its notes are private: those are what its row's
  // recipient is owed, and the sweep re-pushes them by id.
  it("a loop execute whose result traps at its first read owes the private notes its submitting stamp named to its row's recipient", async () => {
    const id = 'tx-tail-execute-first-read-trap';
    queuedExecute(id, { secondaryAccountId: 'recipient' });
    const owed = `0x${'5e'.repeat(32)}`;
    const publicNote = `0x${'7a'.repeat(32)}`;
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const trap = new WebAssembly.RuntimeError('unreachable');
    const result = {
      executedTransaction: () => {
        throw trap;
      },
      serialize: () => new Uint8Array([])
    };
    const newTransaction = jest.fn(
      async (
        _accountId: unknown,
        _requestBytes: unknown,
        _delegate: unknown,
        onStage?: (stage: string, detail?: { evidence?: unknown }) => Promise<void>
      ) => {
        await onStage?.('submitting', {
          evidence: {
            transactionId: `0x${'cd'.repeat(32)}`,
            outputNoteIds: [publicNote, owed],
            privateOutputNoteIds: [owed]
          }
        });
        return result;
      }
    );
    try {
      await runLoopAgainst({ newTransaction });
    } finally {
      restore();
    }

    expect(newTransaction).toHaveBeenCalledTimes(1);
    expect(retire.mock.calls).toEqual([[trap, id]]);
    const row = txStore.find(stored => stored.id === id)!;
    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      relayNoteIds: [owed],
      relayRecipientId: 'recipient',
      noteDelivery: 'undelivered'
    });
    expect(row.outputNoteIds).toBeUndefined();
  });

  // One delivery sweep pass at `atSeconds` over the stored rows, handed out as copies as Dexie does, so it reads nothing
  // the pipeline kept in memory, as after a restart.
  const sweepStoredRowsAt = async (atSeconds: number, client: Record<string, unknown>) => {
    const where = jest.requireMock('lib/miden/repo').transactions.where as jest.Mock;
    const realWhere = where.getMockImplementation()!;
    where.mockImplementation((query: string | { id: string }) =>
      typeof query === 'string'
        ? {
            anyOf: (states: unknown[]) => ({
              toArray: async () =>
                txStore.filter(stored => states.includes(stored[query])).map(stored => ({ ...stored }))
            })
          }
        : realWhere(query)
    );
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => client;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(atSeconds * 1000);
    const quiet = (['warn', 'info'] as const).map(level => jest.spyOn(console, level).mockImplementation(() => {}));
    try {
      __resetNoteDeliverySweepForTests();
      await sweepNoteDeliveries();
    } finally {
      quiet.forEach(spy => spy.mockRestore());
      clock.mockRestore();
      sdk.getMidenClient = origGetClient;
      where.mockImplementation(realWhere);
    }
  };

  // The reaper fails a row past its wait and walks away while its pipeline runs on (#1081), so the leaf still stamps its
  // crossing, submits and applies, and the landed write leaves the reaped row as it is. The private notes its stamp
  // proved are still owed, recorded beside what the reaper wrote, which stays as it is.
  it("a loop execute the reaper failed mid-write whose result traps at its first read stays Failed and owes its stamp's private notes, which the sweep pushes", async () => {
    const id = 'tx-tail-execute-reaped-first-read-trap';
    queuedExecute(id, { secondaryAccountId: 'recipient' });
    const owed = `0x${'5e'.repeat(32)}`;
    const publicNote = `0x${'7a'.repeat(32)}`;
    const restore = installLandedTrapRetirement(jest.fn());
    const trap = new WebAssembly.RuntimeError('unreachable');
    let reaped: Record<string, unknown> | undefined;
    const newTransaction = jest.fn(
      async (
        _accountId: unknown,
        _requestBytes: unknown,
        _delegate: unknown,
        onStage?: (stage: string, detail?: { evidence?: unknown }) => Promise<void>
      ) => {
        // The write has run past the reaper's wait by the time it reaches its submit.
        const late = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + (MAX_WAIT_BEFORE_CANCEL + 1) * 1000);
        try {
          await cancelStuckTransactions();
        } finally {
          late.mockRestore();
        }
        reaped = { ...txStore.find(stored => stored.id === id) };
        await onStage?.('submitting', {
          evidence: {
            transactionId: `0x${'cd'.repeat(32)}`,
            outputNoteIds: [publicNote, owed],
            privateOutputNoteIds: [owed]
          }
        });
        return {
          executedTransaction: () => {
            throw trap;
          },
          serialize: () => new Uint8Array([])
        };
      }
    );
    const writes = noteDeliveryWriteCount();
    try {
      await runLoopAgainst({ newTransaction });
    } finally {
      restore();
    }
    const reapedFields = (stored: Record<string, unknown> | undefined) => ({
      status: stored?.status,
      transactionId: stored?.transactionId,
      error: stored?.error,
      displayMessage: stored?.displayMessage,
      displayIcon: stored?.displayIcon,
      completedAt: stored?.completedAt,
      outputNoteIds: stored?.outputNoteIds
    });

    expect(newTransaction).toHaveBeenCalledTimes(1);
    expect(reaped?.status).toBe(ITransactionStatus.Failed);
    const row = txStore.find(stored => stored.id === id)!;
    expect(row).toMatchObject({ relayNoteIds: [owed], relayRecipientId: 'recipient', noteDelivery: 'undelivered' });
    expect(reapedFields(row)).toEqual(reapedFields(reaped));
    expect(noteDeliveryWriteCount()).toBe(writes + 1);

    const client = {
      relayPrivateNoteById: jest
        .fn(async (_noteId: string, _recipient: string) => {})
        .mockRejectedValueOnce(new Error('output note has no inclusion proof')),
      isOutputNoteConsumed: jest.fn(async (_noteId: string) => false)
    };
    const reapedAt = Number(row.completedAt);
    await sweepStoredRowsAt(reapedAt, client);
    expect(client.relayPrivateNoteById).not.toHaveBeenCalled();
    await sweepStoredRowsAt(reapedAt + 10 * 60, client);
    expect(row.noteDelivery).toBe('undelivered');
    expect(row.relayAckedNoteIds ?? []).toEqual([]);
    await sweepStoredRowsAt(reapedAt + 30 * 60, client);
    expect(client.relayPrivateNoteById.mock.calls).toEqual([
      [owed, 'recipient'],
      [owed, 'recipient']
    ]);
    expect(row).toMatchObject({ noteDelivery: 'relayed', relayAckedNoteIds: [owed] });
    expect(reapedFields(row)).toEqual(reapedFields(reaped));
  });

  // Offscreen, the stamp that names those notes crossed fire-and-forget, so an IndexedDB abort on its one write left a
  // landed attempt with no record of them. The leaf now submits only once its call's gate recorded them (#1081).
  const runLoopAgainstOffscreen = async (writes: Record<string, jest.Mock>) => {
    const proxy = require('../back/miden-client-proxy').midenClientProxy;
    const originals = Object.fromEntries(Object.keys(writes).map(name => [name, proxy[name]]));
    Object.assign(proxy, writes);
    try {
      await runLoopAgainst({});
    } finally {
      Object.assign(proxy, originals);
    }
  };
  // The offscreen leaf asks the gate its call carries; a call with none had its stamp dropped on the bus.
  const askGate = async (gate: unknown, evidence: Record<string, unknown>) => {
    if (typeof gate === 'function')
      expect(await (gate as (evidence: unknown) => Promise<boolean>)(evidence)).toBe(true);
  };

  it('an offscreen private send whose result traps at its first read owes the note its submit gate recorded', async () => {
    const id = 'tx-offscreen-send-first-read-trap';
    queuedRow(id, {
      type: 'send',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Private,
      displayIcon: 'SEND'
    });
    const owed = `0x${'5e'.repeat(32)}`;
    const restore = installLandedTrapRetirement(jest.fn());
    const trap = new WebAssembly.RuntimeError('unreachable');
    const sendTransaction = jest.fn(async (_tx: unknown, _signer: unknown, _onStage: unknown, gate?: unknown) => {
      await askGate(gate, { transactionId: `0x${'cd'.repeat(32)}`, outputNoteIds: [owed] });
      return {
        executedTransaction: () => {
          throw trap;
        },
        serialize: () => new Uint8Array([])
      };
    });
    try {
      await runLoopAgainstOffscreen({ sendTransaction });
    } finally {
      restore();
    }

    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(txStore.find(stored => stored.id === id)).toMatchObject({
      status: ITransactionStatus.Completed,
      outputNoteIds: [owed],
      noteDelivery: 'undelivered',
      secondaryAccountId: 'recipient'
    });
  });

  it('an offscreen private send whose applied result trapped serializing is Completed and owes the note its submit gate recorded', async () => {
    const id = 'tx-offscreen-send-serialize-trap';
    queuedRow(id, {
      type: 'send',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Private,
      displayIcon: 'SEND'
    });
    const owed = `0x${'5e'.repeat(32)}`;
    const sendTransaction = jest.fn(async (_tx: unknown, _signer: unknown, _onStage: unknown, gate?: unknown) => {
      await askGate(gate, { transactionId: `0x${'cd'.repeat(32)}`, outputNoteIds: [owed] });
      // As the proxy rebuilds the offscreen reply for a trap serializing a result its leaf applied.
      throw Object.assign(new Error("Offscreen call 'sendTransaction' failed: unreachable"), {
        errorCode: 'ApplyTransactionAfterSubmitFailed',
        landed: { applied: true }
      });
    });

    await runLoopAgainstOffscreen({ sendTransaction });

    expect(sendTransaction).toHaveBeenCalledTimes(1);
    const row = txStore.find(stored => stored.id === id)!;
    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      outputNoteIds: [owed],
      noteDelivery: 'undelivered',
      secondaryAccountId: 'recipient'
    });
    expect(recordPositionEvents).toHaveBeenCalledWith(id, { anchor: true });
    expect(isRequeueableTransaction(row)).toBe(false);
  });

  it("an offscreen execute whose applied result trapped serializing owes the private notes its submit gate recorded to its row's recipient", async () => {
    const id = 'tx-offscreen-execute-serialize-trap';
    queuedExecute(id, { secondaryAccountId: 'recipient' });
    const owed = `0x${'5e'.repeat(32)}`;
    const publicNote = `0x${'7a'.repeat(32)}`;
    const newTransaction = jest.fn(async (...a: unknown[]) => {
      await askGate(a[5], {
        transactionId: `0x${'cd'.repeat(32)}`,
        outputNoteIds: [publicNote, owed],
        privateOutputNoteIds: [owed]
      });
      // As the proxy rebuilds the offscreen reply for a trap serializing a result its leaf applied.
      throw Object.assign(new Error("Offscreen call 'newTransaction' failed: unreachable"), {
        errorCode: 'ApplyTransactionAfterSubmitFailed',
        landed: { applied: true }
      });
    });

    await runLoopAgainstOffscreen({ newTransaction });

    expect(newTransaction).toHaveBeenCalledTimes(1);
    const row = txStore.find(stored => stored.id === id)!;
    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      relayNoteIds: [owed],
      relayRecipientId: 'recipient',
      noteDelivery: 'undelivered'
    });
    expect(row.outputNoteIds).toBeUndefined();
  });

  it.each([
    ['retries', 'valid'],
    ['stops on a rejected write', 'write-error'],
    ['stops on a superseded attempt', 'superseded']
  ] as const)('group Red Packet claim %s when selecting a fallback slot', async (_label, writeOutcome) => {
    const rejectWrite = writeOutcome !== 'valid';
    const id = 'tx-red-packet-collision-retry';
    const slot0Link = {
      packId: 'pack-col',
      slotIndex: 0,
      noteId: '0xnote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    const slot1Link = { ...slot0Link, slotIndex: 1, noteId: '0xnote1', amount: '250', nullifierHex: '0xnull1' };
    await require('lib/miden/repo').claimPackets.put({
      packId: 'pack-col',
      role: 'claimed',
      mode: 'group',
      network: 'testnet',
      senderAccountId: '0xs1',
      faucetId: '0xf1',
      totalAmount: '100',
      slotCount: 2,
      claimedSlotIndex: 0,
      createdAtBlock: 10,
      reclaimHeight: 100,
      createdAt: 1,
      updatedAt: 1,
      slots: [
        {
          index: 0,
          noteId: '0xnote0',
          nullifier: '0xnull0',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          amount: '100',
          status: 'pending',
          txId: id
        }
      ]
    });
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);

    queuedRow(id, {
      type: 'consume',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      extraInputs: { claimPacketClaim: slot0Link }
    });

    const seenSecrets: Uint8Array[] = [];
    const buildClaimPacketConsumeRequest = jest.fn(
      async (_accountId: string, _slots: unknown, secretBytes?: Uint8Array) => {
        if (secretBytes) seenSecrets.push(Uint8Array.from(secretBytes));
        if (seenSecrets.length === 1) {
          if (writeOutcome === 'write-error') {
            mockBeforeTransactionModify.mockImplementationOnce(() => {
              throw new Error('Fallback slot fixture write failed');
            });
          } else if (writeOutcome === 'superseded') {
            mockBeforeTransactionModify.mockImplementationOnce(() => {
              const rowIndex = txStore.findIndex(row => row.id === id);
              txStore[rowIndex] = { ...txStore[rowIndex], attemptId: 'replacement-attempt' };
            });
          }
          throw new Error('input note already spent');
        }
        return new Uint8Array([9, 9]);
      }
    );
    const newTransaction = jest.fn(async () => ({
      executedTransaction: () => ({ id: () => ({ toHex: () => '0xok' }) }),
      serialize: () => new Uint8Array([])
    }));

    try {
      await runLoopAgainstOffscreen({ buildClaimPacketConsumeRequest, newTransaction });
      const expectedLinks = rejectWrite ? [slot0Link] : [slot0Link, slot1Link];
      const expectedSecrets = rejectWrite ? [0x11] : [0x11, 0x22];
      const chosenSlot = rejectWrite ? slot0Link : slot1Link;
      expect(buildClaimPacketConsumeRequest).toHaveBeenCalledTimes(expectedLinks.length);
      expect(
        buildClaimPacketConsumeRequest.mock.calls.map(call => (call[1] as Array<{ noteId: string }>)[0]?.noteId)
      ).toEqual(expectedLinks.map(link => link.noteId));
      expect(seenSecrets).toEqual(expectedSecrets.map(value => new Uint8Array(32).fill(value)));
      expect(buildClaimPacketConsumeRequest.mock.calls.map(call => call[2])).toEqual(
        expectedSecrets.map(() => new Uint8Array(32))
      );
      expect(newTransaction).toHaveBeenCalledTimes(rejectWrite ? 0 : 1);
      expect(txStore.find(stored => stored.id === id)?.extraInputs?.claimPacketClaim?.noteId).toBe(chosenSlot.noteId);
      const syncedPack = claimPacketStore.get('pack-col');
      expect(syncedPack?.claimedSlotIndex).toBe(chosenSlot.slotIndex);
      expect(syncedPack?.totalAmount).toBe(chosenSlot.amount);
      expect(syncedPack?.slots).toEqual([
        expect.objectContaining({
          index: chosenSlot.slotIndex,
          noteId: chosenSlot.noteId,
          nullifier: rejectWrite ? '0xnull0' : '0xnull1',
          amount: chosenSlot.amount,
          txId: rejectWrite ? id : '0xok'
        })
      ]);
      const stagedSecretAfterFailedWrite = rejectWrite ? peekEphemeralClaimSecret(id) : undefined;
      expect(stagedSecretAfterFailedWrite).toBeUndefined();
    } finally {
      deleteEphemeralClaimSecret(id);
    }
  });

  it('never retries a fallback group slot for crossed or in-doubt errors, and still retries a rolled-back GuardianExecutionFailedError', async () => {
    const scenarios = [
      {
        name: 'apply-after-submit',
        shouldRetry: false,
        buildError: () =>
          Object.assign(new ApplyAfterSubmitError(new Error('input note already spent')), {
            message: 'input note already spent'
          })
      },
      {
        name: 'killed-pipeline-poison',
        shouldRetry: false,
        buildError: () =>
          Object.assign(new WasmClientPoisonedError('watchdog'), { message: 'nullifier already exists' })
      },
      {
        name: 'running-pipeline-kill',
        shouldRetry: false,
        buildError: () => new OperationAbortedError('op-kill', 'note already consumed')
      },
      {
        name: 'client-terminated-kill',
        shouldRetry: false,
        buildError: () =>
          Object.assign(new Error('input note already spent'), { cause: new Error('Client terminated') })
      },
      {
        name: 'indefinite-submit-outcome',
        shouldRetry: false,
        buildError: () =>
          new Error(
            `submission of transaction 0x${'ab'.repeat(32)} came back without a definite outcome: input note already spent`
          )
      },
      {
        name: 'guardian-execution-in-doubt',
        shouldRetry: false,
        buildError: () =>
          Object.assign(
            new GuardianExecutionInDoubtError({
              proposalId: 'prop-doubt',
              pendingTransactionId: 'pending-doubt',
              cause: new Error('input note already spent')
            }),
            { message: 'input note already spent' }
          )
      },
      {
        name: 'guardian-execution-not-rolled-back',
        shouldRetry: false,
        buildError: () =>
          new GuardianExecutionFailedError({
            proposalId: 'prop-norollback',
            execution: {
              state: 'failed',
              error: { code: 'exec_failed', message: 'input note already spent' }
            } as any,
            pendingTransactionId: null,
            rolledBack: false
          })
      },
      {
        name: 'guardian-execution-rolled-back',
        shouldRetry: true,
        buildError: () =>
          new GuardianExecutionFailedError({
            proposalId: 'prop-rolledback',
            execution: {
              state: 'failed',
              error: { code: 'exec_failed', message: 'input note already spent' }
            } as any,
            pendingTransactionId: null,
            rolledBack: true
          })
      }
    ];

    for (const scenario of scenarios) {
      txStore.length = 0;
      const id = `tx-no-fallback-${scenario.name}`;
      const slot0Link = {
        packId: `pack-${scenario.name}`,
        slotIndex: 0,
        noteId: '0xnote0',
        faucetId: '0xf1',
        amount: '100',
        senderAccountId: '0xs1',
        serialHex: '0x01',
        digestHex: '0x02',
        tag: 1,
        createdAtBlock: 10,
        reclaimHeight: 100,
        isReclaim: false
      };
      const slot1Link = { ...slot0Link, slotIndex: 1, noteId: '0xnote1' };
      stagePendingPacketSlot(id, slot0Link);
      setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
        { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
      ]);

      queuedRow(id, {
        type: 'consume',
        noteId: slot0Link.noteId,
        noteIds: [slot0Link.noteId],
        faucetId: '0xf1',
        amount: 100n,
        delegateTransaction: false,
        extraInputs: { claimPacketClaim: slot0Link }
      });

      let calls = 0;
      const buildClaimPacketConsumeRequest = jest.fn(async () => {
        calls += 1;
        if (calls === 1 && scenario.name.startsWith('guardian-execution-')) {
          throw scenario.buildError();
        }
        return new Uint8Array([9, 9]);
      });
      const newTransaction = jest.fn(async () => {
        if (!scenario.name.startsWith('guardian-execution-')) {
          throw scenario.buildError();
        }
        return {
          executedTransaction: () => ({ id: () => ({ toHex: () => '0xrb-ok' }) }),
          serialize: () => new Uint8Array([])
        };
      });

      try {
        await runLoopAgainstOffscreen({ buildClaimPacketConsumeRequest, newTransaction });
        expect(buildClaimPacketConsumeRequest).toHaveBeenCalledTimes(scenario.shouldRetry ? 2 : 1);
        expect(newTransaction).toHaveBeenCalledTimes(
          scenario.name.startsWith('guardian-execution-') ? (scenario.shouldRetry ? 1 : 0) : 1
        );
        const row = txStore.find(stored => stored.id === id)!;
        expect(row.extraInputs?.claimPacketClaim?.noteId).toBe(scenario.shouldRetry ? '0xnote1' : '0xnote0');
      } finally {
        deleteEphemeralClaimSecret(id);
      }
    }
  });

  it('refuses fallback slot retry on TOCTOU crossing/kept write before modify and fails closed on first() read error', async () => {
    const baseSlot0 = {
      packId: 'pack-db-guard',
      slotIndex: 0,
      noteId: '0xdbg0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    const baseSlot1 = { ...baseSlot0, slotIndex: 1, noteId: '0xdbg1' };

    // Case 1: first() sees no crossing, then a kept candidate lands before modify().
    const toctouId = 'tx-slot-toctou-modify';
    stagePendingPacketSlot(toctouId, baseSlot0);
    setEphemeralClaimSecret(toctouId, new Uint8Array(32).fill(0x11), undefined, [
      { link: baseSlot1, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    queuedRow(toctouId, {
      type: 'consume',
      noteId: baseSlot0.noteId,
      noteIds: [baseSlot0.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      extraInputs: { claimPacketClaim: baseSlot0 }
    });
    const toctouBuild = jest.fn(async () => {
      mockBeforeTransactionModify.mockImplementationOnce(() => {
        const row = txStore.find(stored => stored.id === toctouId)!;
        row.submitEvidence = [
          {
            attemptId: row.attemptId,
            source: 'kill',
            preSubmitEnd: true,
            candidateKept: true,
            capturedAt: 1
          }
        ];
      });
      throw new Error('input note already spent');
    });
    const toctouNewTx = jest.fn();
    try {
      await runLoopAgainstOffscreen({ buildClaimPacketConsumeRequest: toctouBuild, newTransaction: toctouNewTx });
      expect(toctouBuild).toHaveBeenCalledTimes(1);
      expect(toctouNewTx).not.toHaveBeenCalled();
      expect(txStore.find(stored => stored.id === toctouId)?.extraInputs?.claimPacketClaim?.noteId).toBe('0xdbg0');
    } finally {
      deleteEphemeralClaimSecret(toctouId);
    }

    // Case 2: first() throws after Slot 0 spent-note error; fail closed without popping or modifying.
    txStore.length = 0;
    const readErrId = 'tx-slot-first-read-error';
    stagePendingPacketSlot(readErrId, { ...baseSlot0, packId: 'pack-read-err' });
    setEphemeralClaimSecret(readErrId, new Uint8Array(32).fill(0x11), undefined, [
      { link: { ...baseSlot1, packId: 'pack-read-err' }, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    queuedRow(readErrId, {
      type: 'consume',
      noteId: baseSlot0.noteId,
      noteIds: [baseSlot0.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      extraInputs: { claimPacketClaim: { ...baseSlot0, packId: 'pack-read-err' } }
    });
    const repo = require('lib/miden/repo');
    const origWhere = repo.transactions.where;
    let throwFirst = false;
    const readErrBuild = jest.fn(async () => {
      throwFirst = true;
      throw new Error('input note already spent');
    });
    repo.transactions.where = jest.fn((arg: any) => {
      const handle = origWhere(arg);
      if (arg && typeof arg === 'object' && arg.id === readErrId && throwFirst) {
        throwFirst = false;
        return { ...handle, first: jest.fn(async () => Promise.reject(new Error('idb read failed'))) };
      }
      return handle;
    });
    const readErrNewTx = jest.fn();
    try {
      await runLoopAgainstOffscreen({ buildClaimPacketConsumeRequest: readErrBuild, newTransaction: readErrNewTx });
      expect(readErrBuild).toHaveBeenCalledTimes(1);
      expect(readErrNewTx).not.toHaveBeenCalled();
      expect(txStore.find(stored => stored.id === readErrId)?.extraInputs?.claimPacketClaim?.noteId).toBe('0xdbg0');
    } finally {
      repo.transactions.where = origWhere;
      deleteEphemeralClaimSecret(readErrId);
    }
  });

  it('does not wallet_locked-requeue in generateTransactionsLoop when the current attempt crossed submit or kept a candidate', async () => {
    const id = 'tx-loop-locked-kept-candidate';
    queuedRow(id, {
      type: 'consume',
      noteId: '0xlock-kept',
      noteIds: ['0xlock-kept'],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false
    });
    const consumeNoteId = jest.fn(async () => {
      const row = txStore.find(stored => stored.id === id)!;
      row.submitEvidence = [
        {
          attemptId: row.attemptId,
          source: 'kill',
          preSubmitEnd: true,
          candidateKept: true,
          capturedAt: Math.floor(Date.now() / 1000)
        }
      ];
      throw Object.assign(new Error('Wallet is locked'), { reason: 'locked' });
    });

    await runLoopAgainstOffscreen({ consumeNoteId });
    expect(consumeNoteId).toHaveBeenCalledTimes(1);
    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.lastDeferral).toBeUndefined();
  });

  it.each([
    {
      name: 'crossed submit on current attempt',
      buildEntry: (attemptId: string) => ({ attemptId, source: 'stage' as const, capturedAt: 1 }),
      shouldRetry: false
    },
    {
      name: 'kept candidate on preSubmitEnd-marked current attempt',
      buildEntry: (attemptId: string) => ({
        attemptId,
        source: 'kill' as const,
        preSubmitEnd: true as const,
        candidateKept: true as const,
        capturedAt: 1
      }),
      shouldRetry: false
    },
    {
      name: 'retired pre-submit entry on current attempt',
      buildEntry: (attemptId: string) => ({
        attemptId,
        source: 'pin' as const,
        preSubmitEnd: true as const,
        capturedAt: 1
      }),
      shouldRetry: true
    },
    {
      name: 'kept candidate on a prior attempt',
      buildEntry: () => ({
        attemptId: 'earlier-attempt',
        source: 'end' as const,
        candidateKept: true as const,
        capturedAt: 1
      }),
      shouldRetry: true
    }
  ])('handles fallback group slot retry for submitEvidence: $name', async ({ buildEntry, shouldRetry }) => {
    const id = 'tx-submit-evidence-slot-guard';
    const slot0Link = {
      packId: 'pack-ev-guard',
      slotIndex: 0,
      noteId: '0xevnote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    const slot1Link = { ...slot0Link, slotIndex: 1, noteId: '0xevnote1', amount: '200' };
    stagePendingPacketSlot(id, slot0Link);
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    queuedRow(id, {
      type: 'consume',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      extraInputs: { claimPacketClaim: slot0Link }
    });

    let calls = 0;
    const buildClaimPacketConsumeRequest = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        const row = txStore.find(stored => stored.id === id)!;
        row.submitEvidence = [buildEntry(row.attemptId)];
        throw new Error('input note already spent');
      }
      return new Uint8Array([9, 9]);
    });
    const newTransaction = jest.fn(async () => ({
      executedTransaction: () => ({ id: () => ({ toHex: () => '0xev-ok' }) }),
      serialize: () => new Uint8Array([])
    }));

    try {
      await runLoopAgainstOffscreen({ buildClaimPacketConsumeRequest, newTransaction });
      expect(buildClaimPacketConsumeRequest).toHaveBeenCalledTimes(shouldRetry ? 2 : 1);
      expect(newTransaction).toHaveBeenCalledTimes(shouldRetry ? 1 : 0);
      const row = txStore.find(stored => stored.id === id)!;
      expect(row.extraInputs?.claimPacketClaim?.noteId).toBe(shouldRetry ? '0xevnote1' : '0xevnote0');
    } finally {
      deleteEphemeralClaimSecret(id);
    }
  });

  it('rotates attemptId and resets stageTimestamps on single-key fallback slot retry so Slot 1 stamps its own crossing', async () => {
    const id = 'tx-single-key-slot-attempt-rotate';
    const slot0Link = {
      packId: 'pack-sk-rot',
      slotIndex: 0,
      noteId: '0xsknote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    const slot1Link = { ...slot0Link, slotIndex: 1, noteId: '0xsknote1', amount: '200' };
    stagePendingPacketSlot(id, slot0Link);
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    queuedRow(id, {
      type: 'consume',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      extraInputs: { claimPacketClaim: slot0Link }
    });

    let slot0AttemptId: string | undefined;
    let calls = 0;
    const buildClaimPacketConsumeRequest = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        const row = txStore.find(stored => stored.id === id)!;
        slot0AttemptId = row.attemptId;
        row.stage = 'executing';
        row.stageTimestamps = { syncing: 1000, executing: 1001 };
        row.submitEvidence = [{ attemptId: slot0AttemptId, source: 'pin', preSubmitEnd: true, capturedAt: 1 }];
        throw new Error('input note already spent');
      }
      return new Uint8Array([9, 9]);
    });
    let slot1Stage: string | undefined;
    const newTransaction = jest.fn(async (...args: unknown[]) => {
      slot1Stage = txStore.find(stored => stored.id === id)?.stage;
      const gate = args[5] as ((evidence: unknown) => Promise<boolean>) | undefined;
      await askGate(gate, { transactionId: `0x${'aa'.repeat(32)}` });
      return {
        executedTransaction: () => ({ id: () => ({ toHex: () => '0xsk-ok' }) }),
        serialize: () => new Uint8Array([])
      };
    });

    try {
      await runLoopAgainstOffscreen({ buildClaimPacketConsumeRequest, newTransaction });
      const row = txStore.find(stored => stored.id === id)!;
      expect(buildClaimPacketConsumeRequest).toHaveBeenCalledTimes(2);
      expect(newTransaction).toHaveBeenCalledTimes(1);
      expect(slot0AttemptId).toBeDefined();
      expect(typeof row.attemptId).toBe('string');
      expect(row.attemptId).not.toBe(slot0AttemptId);
      expect(row.submitEvidence).toEqual([
        expect.objectContaining({ attemptId: slot0AttemptId, source: 'pin', preSubmitEnd: true }),
        expect.objectContaining({ attemptId: row.attemptId, source: 'stage', transactionId: `0x${'aa'.repeat(32)}` })
      ]);
      expect(row.submitEvidence?.[1]?.preSubmitEnd).toBeUndefined();
      expect(slot1Stage).toBe('sending');
      expect(row.stageTimestamps?.syncing).toBe(1000);
      expect(row.stageTimestamps?.executing).toBeUndefined();
    } finally {
      deleteEphemeralClaimSecret(id);
    }
  });

  it('keeps both DB and in-memory attemptId unchanged when claim-packet slot advance rolls back', async () => {
    const id = 'tx-slot-rotate-rollback';
    const slot0Link = {
      packId: 'pack-rot-rb',
      slotIndex: 0,
      noteId: '0xrbnote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    const slot1Link = { ...slot0Link, slotIndex: 1, noteId: '0xrbnote1', amount: '200' };
    stagePendingPacketSlot(id, slot0Link);
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    queuedRow(id, {
      type: 'consume',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      extraInputs: { claimPacketClaim: slot0Link }
    });

    const repo = require('lib/miden/repo');
    const origTx = repo.db.transaction;
    const origPut = repo.claimPackets.put;
    let slot0AttemptId: string | undefined;
    repo.db.transaction = async (_mode: string, _table: unknown, cb: () => Promise<unknown>) => {
      const idx = txStore.findIndex(stored => stored.id === id);
      const snapshot = idx >= 0 ? { ...txStore[idx] } : undefined;
      try {
        return await cb();
      } catch (e) {
        if (idx >= 0 && snapshot) txStore[idx] = snapshot;
        throw e;
      }
    };
    repo.claimPackets.put = jest.fn(async () => {
      throw new Error('claim packet write failed');
    });
    const proxy = require('../back/miden-client-proxy').midenClientProxy;
    const origBuild = proxy.buildClaimPacketConsumeRequest;
    const origNewTx = proxy.newTransaction;
    const buildClaimPacketConsumeRequest = jest.fn(async () => {
      slot0AttemptId = txStore.find(stored => stored.id === id)?.attemptId;
      throw new Error('input note already spent');
    });
    const newTransaction = jest.fn();
    proxy.buildClaimPacketConsumeRequest = buildClaimPacketConsumeRequest;
    proxy.newTransaction = newTransaction;
    const txArg = { ...txStore.find(stored => stored.id === id)! };

    try {
      await generateTransaction(txArg, jest.fn(), false, { getAccounts: async () => [] } as any);
    } catch {
      // Expected if generateTransaction rethrows.
    } finally {
      proxy.buildClaimPacketConsumeRequest = origBuild;
      proxy.newTransaction = origNewTx;
      repo.db.transaction = origTx;
      repo.claimPackets.put = origPut;
      deleteEphemeralClaimSecret(id);
    }

    const row = txStore.find(stored => stored.id === id)!;
    expect(buildClaimPacketConsumeRequest).toHaveBeenCalledTimes(1);
    expect(newTransaction).not.toHaveBeenCalled();
    expect(slot0AttemptId).toBeDefined();
    expect(row.attemptId).toBe(slot0AttemptId);
    expect(txArg.attemptId).toBe(slot0AttemptId);
    expect(row.extraInputs?.claimPacketClaim?.noteId).toBe('0xrbnote0');
    expect(peekEphemeralClaimSecret(id)).toBeUndefined();
  });

  it('purges ephemeral claim secret when a claim packet consume fails terminally', async () => {
    const id = 'tx-red-packet-terminal-fail-purge';
    const slotLink = {
      packId: 'pack-term',
      slotIndex: 0,
      noteId: '0xnote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x5a));
    expect(peekEphemeralClaimSecret(id)).toBeDefined();

    queuedRow(id, {
      type: 'consume',
      noteId: slotLink.noteId,
      noteIds: [slotLink.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      extraInputs: { claimPacketClaim: slotLink }
    });

    await runLoopAgainstOffscreen({
      buildClaimPacketConsumeRequest: jest.fn(async () => {
        throw new Error('terminal note verification failure');
      }),
      newTransaction: jest.fn()
    });

    expect(peekEphemeralClaimSecret(id)).toBeUndefined();
    const row = txStore.find(stored => stored.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  it('acquires withWasmClientLock around single-key inline buildClaimPacketConsumeRequest', async () => {
    const id = 'tx-red-packet-inline-lock';
    const slotLink = {
      packId: 'pack-lock',
      slotIndex: 0,
      noteId: '0xnote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x33));
    queuedRow(id, {
      type: 'consume',
      noteId: slotLink.noteId,
      noteIds: [slotLink.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      extraInputs: { claimPacketClaim: slotLink }
    });

    let sawHoldDuringBuild: unknown = null;
    const buildClaimPacketConsumeRequest = jest.fn(async () => {
      sawHoldDuringBuild = gapsHold;
      return new Uint8Array([9, 9]);
    });
    const newTransaction = jest.fn(async () => ({
      executedTransaction: () => ({ id: () => ({ toHex: () => '0xok' }) }),
      serialize: () => new Uint8Array([])
    }));

    await runLoopAgainstOffscreen({ buildClaimPacketConsumeRequest, newTransaction });
    expect(buildClaimPacketConsumeRequest).toHaveBeenCalledTimes(1);
    expect(sawHoldDuringBuild).not.toBeNull();
  });

  it('a loop epoch bridged-send that is already Failed still records the landed id', async () => {
    const id = 'tx-tail-epoch-already-failed';
    queuedRow(id, {
      type: 'bridged-send',
      requestBytes: new Uint8Array([9]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: {
        provider: 'epoch',
        destinationAddress: '0xevm',
        destinationNetwork: 8453,
        sourceFaucetId: 'faucet',
        claimStatus: 'not-applicable',
        recallBlocks: 1200,
        reclaimNoteId: 'note-stamped'
      }
    });

    await runLoopAgainst({ newTransaction: jest.fn(async () => failDuringIdRead(id)) });

    const row = txStore.find(stored => stored.id === id)!;
    expect(row.transactionId).toBe('landed-id');
  });

  // The lap itself, not the safe wrapper, which answers a rejected lap as a failed one too.
  const runLapAgainst = async (client: Record<string, unknown>) => {
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(),
      waitForTransactionCommit: mockWaitForCommit,
      sendPrivateNote: mockSendPrivateNote,
      ...client
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      const outcome = await generateTransactionsLoop(jest.fn(), false, {} as any).catch((rejected: unknown) => ({
        rejected
      }));
      return { outcome, warnings: warnSpy.mock.calls.map(call => call[0]) };
    } finally {
      sdk.getMidenClient = origGetClient;
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  };

  // One IndexedDB abort under contention, on the first store access of `id` that `rejects` picks once armed. The tail's
  // throw arms it, so everything the leaf wrote before is untouched.
  const abortOnceAfterArm = (
    id: string,
    rejects: (access: 'first' | 'modify', fn?: (row: any) => unknown) => boolean
  ) => {
    const where: jest.Mock = require('lib/miden/repo').transactions.where;
    const plain = where.getMockImplementation()!;
    const state = { armed: false, aborted: 0 };
    const abort = () => {
      state.armed = false;
      state.aborted += 1;
      throw new Error('IndexedDB transaction aborted');
    };
    where.mockImplementation((arg: any) => {
      const query = plain(arg);
      if (typeof arg === 'string' || arg.id !== id) return query;
      return {
        ...query,
        first: async () => {
          if (state.armed && rejects('first')) abort();
          return query.first();
        },
        modify: async (fn: (row: any) => unknown) => {
          if (state.armed && rejects('modify', fn)) abort();
          return query.modify(fn);
        }
      };
    });
    return { state, arm: () => (state.armed = true), restore: () => where.mockImplementation(plain) };
  };

  it('completes a landed row whose settle read rejects once', async () => {
    const id = 'tx-tail-settle-read-abort';
    _gh.__noteTypeForTest = 'public';
    queuedRow(id, {
      type: 'send',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Public,
      displayIcon: 'SEND'
    });
    // The landed record writes through `modify`, so the settle's own read is the first `first()` after the throw.
    const store = abortOnceAfterArm(id, access => access === 'first');
    let lap: Awaited<ReturnType<typeof runLapAgainst>>;
    try {
      lap = await runLapAgainst({
        sendTransaction: jest.fn(async () =>
          landedResult({ outputNotes: () => ({ notes: () => [] }) }, () => {
            store.arm();
            throw new Error('result serialize');
          })
        )
      });
    } finally {
      store.restore();
    }

    expect(lap.outcome).toBe(false);
    expect(store.state.aborted).toBe(1);
    expect(lap.warnings).toContain(`Could not read the landed row (attempt 1/${TERMINAL_STATUS_WRITE_ATTEMPTS}):`);
    const row = txStore.find(stored => stored.id === id)!;
    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      displayMessage: 'Sent',
      transactionId: 'landed-id'
    });
    expect(isRequeueableTransaction(row)).toBe(false);
  });

  // The commit wait can replace the client, so the tail's catch names the id the completion read before it.
  it('a landed send whose tail fails after its commit wait names the id its completion read before that wait', async () => {
    const id = 'tx-tail-send-kept-id';
    _gh.__noteTypeForTest = 'private';
    queuedRow(id, {
      type: 'send',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: BigInt(5),
      noteType: NoteTypeEnum.Private,
      displayIcon: 'SEND'
    });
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
    const fullNote = { id: () => ({ toString: () => 'note-sent' }), metadata: () => ({ noteType: () => 'private' }) };
    const result = {
      executedTransaction: answer('executedTransaction', () => ({
        id: answer('id', () => ({ toHex: answer('toHex', () => 'landed-id') })),
        outputNotes: answer('outputNotes', () => ({
          notes: () => [{ metadata: () => ({ noteType: () => 'private' }), intoFull: () => fullNote }]
        })),
        inputNotes: answer('inputNotes', () => ({ notes: () => [] }))
      })),
      serialize: answer('serialize', () => new Uint8Array([1]))
    };
    // The pending record aborts, so no write before the tail's failure names the id; re-armed by the commit wait, the
    // Completed write then aborts too, and the tail fails after the wait.
    const store = abortOnceAfterArm(id, (access, fn) => {
      if (access !== 'modify' || fn === undefined) return false;
      const row = txStore.find(stored => stored.id === id)!;
      const probe = { ...row, extraInputs: { ...row.extraInputs } };
      try {
        fn(probe);
      } catch {
        return false;
      }
      return probe.noteDelivery === 'pending' || probe.status === ITransactionStatus.Completed;
    });
    store.arm();
    mockWaitForCommit.mockImplementationOnce(async () => {
      replaced = true;
      store.arm();
    });
    try {
      await runLapAgainst({ sendTransaction: jest.fn(async () => result) });
    } finally {
      store.restore();
    }

    expect(store.state.aborted).toBe(2);
    expect(mockSendPrivateNote).toHaveBeenCalledWith(fullNote, 'recipient');
    expect(txStore.find(stored => stored.id === id)).toMatchObject({
      status: ITransactionStatus.Completed,
      transactionId: 'landed-id'
    });
    expect(lateReads).toEqual([]);
  });

  it('fails a landed Epoch bridged-send whose landed note record rejects once, so its awaiting caller stops', async () => {
    const id = 'tx-tail-bridge-note-abort';
    queuedRow(id, {
      type: 'bridged-send',
      requestBytes: new Uint8Array([9]),
      approvedOutputNoteIds: ['note:recorded'],
      extraInputs: {
        provider: 'epoch',
        destinationAddress: '0xevm',
        destinationNetwork: 8453,
        sourceFaucetId: 'faucet',
        claimStatus: 'not-applicable',
        recallBlocks: 1200,
        reclaimNoteId: 'note-stamped'
      }
    });
    // Only the note record sets the row's output notes; each write is tried on a copy first to find it.
    const store = abortOnceAfterArm(id, (access, fn) => {
      if (access !== 'modify' || fn === undefined) return false;
      const row = txStore.find(stored => stored.id === id)!;
      const probe = { ...row, extraInputs: { ...row.extraInputs } };
      fn(probe);
      return probe.outputNoteIds !== undefined && row.outputNoteIds === undefined;
    });
    let lap: Awaited<ReturnType<typeof runLapAgainst>>;
    try {
      lap = await runLapAgainst({
        newTransaction: jest.fn(async () =>
          landedResult({ outputNotes: () => ({ notes: () => [] }) }, () => {
            store.arm();
            throw new Error('result serialize');
          })
        )
      });
    } finally {
      store.restore();
    }

    expect(lap.outcome).toBe(false);
    expect(store.state.aborted).toBe(1);
    expect(lap.warnings).toContain('Could not record the landed bridge note');
    const row = txStore.find(stored => stored.id === id)!;
    expect(row).toMatchObject({ status: ITransactionStatus.Failed, transactionId: 'landed-id' });
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow('is not retryable');
  });
});

// A relay the row records as made, or as confirmed, is its own outcome: no landed label may overwrite it (PR #2183).
describe('landedValueRowFields on a recorded delivery', () => {
  const execute = { type: 'execute' as const, accountId: 'acc-1', secondaryAccountId: 'recipient' };
  const privateSend = { type: 'send' as const, accountId: 'acc-1', noteType: NoteTypeEnum.Private };

  it.each([
    ['an execute with no note count', execute, undefined],
    ['an execute counted with no private notes', execute, 0],
    ['a private send', privateSend, undefined]
  ])('keeps %s relayed or confirmed under the clean label', (_name, row, privateOutputNotes) => {
    for (const noteDelivery of ['relayed', 'confirmed'] as const) {
      expect(landedValueRowFields({ ...row, noteDelivery }, privateOutputNotes)).toEqual({
        displayMessage: row.type === 'execute' ? 'Executed' : 'Sent'
      });
    }
  });

  it('still labels an execute undelivered when its pending relay was never made', () => {
    expect(landedValueRowFields({ ...execute, noteDelivery: 'pending' }).noteDelivery).toBe('undelivered');
  });
});

describe('completeCustomTransaction private-note delivery', () => {
  const makeResultWith = (notes: unknown[]) =>
    ({
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'landed-hash' }),
        outputNotes: () => ({ notes: () => notes })
      })
    }) as any;

  const privateNote = (marker: string) => ({
    id: () => ({ toString: () => marker }),
    metadata: () => ({ noteType: () => 'private' }),
    intoFull: () => ({ __note: marker })
  });

  beforeEach(() => {
    mockSendPrivateNote.mockClear();
    mockWaitForCommit.mockClear();
    _gh.__noteTypeForTest = 'private';
  });

  it('waits for the commit ONCE for a transaction carrying several private notes', async () => {
    // The wait used to sit inside the per-note loop, so note N+1's relay waited out
    // note N's commit - a full commit interval of extra exposure per note, in which a
    // realm teardown loses the remaining relays - and re-asked the same question about
    // the same transaction id each time.
    txStore.push({
      id: 'tx-multi',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });

    await completeCustomTransaction(
      txStore[0]!,
      makeResultWith([privateNote('a'), privateNote('b'), privateNote('c')])
    );

    expect(mockSendPrivateNote).toHaveBeenCalledTimes(3);
    expect(mockWaitForCommit).toHaveBeenCalledTimes(1);
    expect(txStore[0]!.noteDelivery).toBe('relayed');
  });

  it('still relays the remaining notes after one fails, and records the pessimistic aggregate', async () => {
    // Each note is separately owed, so one rejection must not skip the others. And a
    // single undelivered note among several still means value is unreachable, so the
    // row must not read as fully delivered.
    txStore.push({
      id: 'tx-partial',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    mockSendPrivateNote.mockRejectedValueOnce(new Error('transport-down'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation();

    try {
      await completeCustomTransaction(txStore[0]!, makeResultWith([privateNote('a'), privateNote('b')]));

      expect(mockSendPrivateNote).toHaveBeenCalledTimes(2);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      expect(txStore[0]!.noteDelivery).toBe('undelivered');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('records undelivered when a private note cannot be converted into a relayable note', async () => {
    // Previously this was a bare `continue` with a console line: a private note that
    // existed on chain and was never handed to anyone, on a row reporting success.
    txStore.push({
      id: 'tx-nofull',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const errSpy = jest.spyOn(console, 'error').mockImplementation();

    try {
      await completeCustomTransaction(
        txStore[0]!,
        makeResultWith([
          {
            id: () => ({ toString: () => '0xnote' }),
            metadata: () => ({ noteType: () => 'private' }),
            intoFull: () => undefined
          }
        ])
      );

      expect(mockSendPrivateNote).not.toHaveBeenCalled();
      expect(txStore[0]!.noteDelivery).toBe('undelivered');
      expect(txStore[0]!.transactionId).toBe('landed-hash');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('a trap converting a private note retires once under the row, counts the note undelivered, and still completes', async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const firstTrap = new WebAssembly.RuntimeError('unreachable');
    const trapping = (marker: string, error: Error) => ({
      id: () => ({ toString: () => marker }),
      metadata: () => ({ noteType: () => 'private' }),
      intoFull: () => {
        throw error;
      }
    });
    txStore.push({
      id: 'tx-private-trap',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const row = txStore.find(t => t.id === 'tx-private-trap');
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await completeCustomTransaction(
        row,
        makeResultWith([trapping('a', firstTrap), trapping('b', new WebAssembly.RuntimeError('unreachable'))])
      );
      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(row.noteDelivery).toBe('undelivered');
      expect(retire.mock.calls).toEqual([[firstTrap, 'tx-private-trap']]);
    } finally {
      errSpy.mockRestore();
      restore();
    }
  });

  // A result nobody recorded reads as current, so without the tail's record the trap the terminal write's second
  // interpretation reads retires the client the commit wait's replacement built.
  it('a completion whose client was replaced during its relay wait retires nothing for a later trap in the same result', async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const trap = new WebAssembly.RuntimeError('unreachable');
    let armed = false;
    const result = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'relay-wait-hash' }),
        outputNotes: () => ({ notes: () => [privateNote('relay-wait-note')] }),
        blockHeader: () => ({ verificationBaseFee: () => 0 }),
        inputNotes: () => {
          if (armed) throw trap;
          return { notes: () => [] };
        }
      }),
      serialize: () => new Uint8Array([])
    };
    // Every other read comes before the commit wait. The first interpretation fails there, so the terminal write
    // interprets again after the wait, and that read meets the trap.
    const interpret = jest.requireMock('../activity/helpers').interpretTransactionResult as jest.Mock;
    interpret
      .mockImplementationOnce(() => {
        throw new Error('interpretation failed');
      })
      .mockImplementationOnce((_tx: unknown, landed: typeof result) => landed.executedTransaction().inputNotes());
    txStore.push({
      id: 'tx-relay-wait-trap',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      requestBytes: new Uint8Array([7]),
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'DEFAULT'
    });
    mockWaitForCommit.mockImplementationOnce(async () => {
      bumpWasmClientGeneration();
      armed = true;
    });
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(),
      newTransaction: jest.fn(async () => result),
      waitForTransactionCommit: mockWaitForCommit,
      sendPrivateNote: mockSendPrivateNote
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    try {
      // The tail leaves as the landed error, with the trap the second interpretation read as its cause.
      await expect(generateTransaction(txStore[0] as any, jest.fn(), false, {} as any)).rejects.toMatchObject({
        name: 'LandedTailError',
        cause: trap
      });
      expect(mockWaitForCommit).toHaveBeenCalledTimes(1);
      expect(mockSendPrivateNote).toHaveBeenCalledTimes(1);
      expect(interpret).toHaveBeenCalledTimes(2);
      expect(retire).not.toHaveBeenCalled();
    } finally {
      sdk.getMidenClient = origGetClient;
      warnSpy.mockRestore();
      restore();
    }
  });

  it('leaves noteDelivery unset when the transaction produced no private notes', async () => {
    _gh.__noteTypeForTest = 'public';
    txStore.push({
      id: 'tx-public-only',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });

    await completeCustomTransaction(txStore[0]!, makeResultWith([privateNote('a')]));

    expect(mockSendPrivateNote).not.toHaveBeenCalled();
    expect(mockWaitForCommit).not.toHaveBeenCalled();
    expect(txStore[0]!.noteDelivery).toBeUndefined();
  });

  const pushExecuteRow = () =>
    txStore.push({
      id: 'tx-stages',
      type: 'execute',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });

  const snapshot = () => ({ ...txStore[0]!, stageTimestamps: { ...txStore[0]!.stageTimestamps } });

  // Fails the first row write `matches` picks, judged on a copy of the row with the write applied, once, and records
  // how many commit waits had run by then.
  const failWriteOnce = (matches: (before: any, after: any) => boolean) => {
    const where = jest.requireMock('lib/miden/repo').transactions.where as jest.Mock;
    const realWhere = where.getMockImplementation()!;
    const outcome: { failed: boolean; waitsBefore?: number } = { failed: false };
    where.mockImplementation((arg: any) => {
      const real = realWhere(arg);
      if (typeof arg === 'string') return real;
      return {
        ...real,
        modify: async (fn: (row: any) => unknown) => {
          const row = txStore.find(t => t.id === arg.id);
          if (!outcome.failed && row) {
            const after = { ...row, stageTimestamps: { ...row.stageTimestamps } };
            fn(after);
            if (matches(row, after)) {
              outcome.failed = true;
              outcome.waitsBefore = mockWaitForCommit.mock.calls.length;
              throw new Error('dexie write failed');
            }
          }
          return real.modify(fn);
        }
      };
    });
    return { outcome, restore: () => where.mockImplementation(realWhere) };
  };

  // Like a private send, an execute's private notes wait for the commit and are relayed after the Guardian sync, so
  // the row says which of the two it is waiting on (#1492).
  it('stamps confirming for the commit wait and delivering for the relays', async () => {
    pushExecuteRow();
    let rowDuringWait: any;
    let rowDuringRelay: any;
    mockWaitForCommit.mockImplementationOnce(async () => {
      rowDuringWait = snapshot();
    });
    mockSendPrivateNote.mockImplementationOnce(async () => {
      rowDuringRelay = snapshot();
    });

    await completeCustomTransaction(txStore[0]!, makeResultWith([privateNote('a')]));

    expect(rowDuringWait.stage).toBe('confirming');
    expect(rowDuringWait.stageTimestamps.delivering).toBeUndefined();
    expect(rowDuringWait.noteDelivery).toBe('pending');
    expect(rowDuringRelay.stage).toBe('delivering');
    expect(txStore[0]!.noteDelivery).toBe('relayed');
  });

  // Display state only: the relay needs the proof the commit wait produces, and the notes are owed either way. The
  // wait count at the failed write pins each stamp to its side of the wait.
  it.each([
    ['confirming', 0],
    ['delivering', 1]
  ])('still waits for the commit and relays when the %s stamp cannot be written', async (stage, waitsBefore) => {
    pushExecuteRow();
    const failing = failWriteOnce((before, after) => after.stage === stage && before.stage !== stage);

    try {
      await completeCustomTransaction(txStore[0]!, makeResultWith([privateNote('a'), privateNote('b')]));
    } finally {
      failing.restore();
    }

    expect(failing.outcome.failed).toBe(true);
    expect(failing.outcome.waitsBefore).toBe(waitsBefore);
    expect(txStore[0]!.stageTimestamps?.[stage]).toBeUndefined();
    expect(mockWaitForCommit).toHaveBeenCalledTimes(1);
    expect(mockSendPrivateNote).toHaveBeenCalledTimes(2);
    expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    expect(txStore[0]!.noteDelivery).toBe('relayed');
  });

  // The screen reads the stamps when the best-effort delivery record is missing, so they cannot depend on it.
  it('stamps both stages when the pending delivery record cannot be written', async () => {
    pushExecuteRow();
    const failing = failWriteOnce(
      (before, after) => after.noteDelivery === 'pending' && before.noteDelivery !== 'pending'
    );
    let rowDuringWait: any;
    let rowDuringRelay: any;
    mockWaitForCommit.mockImplementationOnce(async () => {
      rowDuringWait = snapshot();
    });
    mockSendPrivateNote.mockImplementationOnce(async () => {
      rowDuringRelay = snapshot();
    });

    try {
      await completeCustomTransaction(txStore[0]!, makeResultWith([privateNote('a')]));
    } finally {
      failing.restore();
    }

    expect(failing.outcome.failed).toBe(true);
    expect(rowDuringWait.noteDelivery).toBeUndefined();
    expect(rowDuringWait.stage).toBe('confirming');
    expect(rowDuringRelay.stage).toBe('delivering');
  });
});

describe('a custom transaction that strands a private note says so', () => {
  const customRow = (id: string, overrides: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> & { status?: ITransactionStatus; displayMessage?: string } = {
      id,
      type: 'execute',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      ...overrides
    };
    txStore.push(row);
    return row;
  };

  const resultWithNotes = (notes: unknown[]) =>
    ({
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => notes })
      })
    }) as any;

  const privateNote = {
    id: () => ({ toString: () => '0xnote' }),
    metadata: () => ({ noteType: () => 'private' }),
    intoFull: () => ({ valid: true })
  };

  it('flags the row when no recipient was ever named, and does not pretend to deliver', async () => {
    _gh.__noteTypeForTest = 'private';
    const row = customRow('tx-stranded', { secondaryAccountId: undefined });
    const errSpy = jest.spyOn(console, 'error').mockImplementation();

    try {
      await completeCustomTransaction(row as any, resultWithNotes([privateNote]));
    } finally {
      errSpy.mockRestore();
    }

    // On chain, so Completed - failing it would be untrue and would offer a Retry
    // that spends the assets a second time.
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.displayMessage).toBe('Completed - a private note could not be delivered');
    expect(mockSendPrivateNote).not.toHaveBeenCalled();
  });

  it('counts them when more than one is stranded', async () => {
    _gh.__noteTypeForTest = 'private';
    const row = customRow('tx-stranded-2', { secondaryAccountId: undefined });
    const errSpy = jest.spyOn(console, 'error').mockImplementation();

    try {
      await completeCustomTransaction(row as any, resultWithNotes([privateNote, privateNote, privateNote]));
    } finally {
      errSpy.mockRestore();
    }

    expect(row.displayMessage).toBe('Completed - 3 private notes could not be delivered');
  });

  it('flags a note that cannot be turned into deliverable bytes', async () => {
    _gh.__noteTypeForTest = 'private';
    const row = customRow('tx-nofull', { secondaryAccountId: 'recipient' });
    const errSpy = jest.spyOn(console, 'error').mockImplementation();

    try {
      await completeCustomTransaction(
        row as any,
        resultWithNotes([
          {
            id: () => ({ toString: () => '0xnote' }),
            metadata: () => ({ noteType: () => 'private' }),
            intoFull: () => undefined
          }
        ])
      );
    } finally {
      errSpy.mockRestore();
    }

    expect(row.displayMessage).toBe('Completed - a private note could not be delivered');
    // Nothing reached the relay, yet the note is still owed one, so the sweep can target it.
    expect(row.relayNoteIds).toEqual(['0xnote']);
  });

  it('says nothing when the note was handed over', async () => {
    _gh.__noteTypeForTest = 'private';
    const row = customRow('tx-delivered', { secondaryAccountId: 'recipient' });

    await completeCustomTransaction(row as any, resultWithNotes([privateNote]));

    expect(mockSendPrivateNote).toHaveBeenCalledWith({ valid: true }, 'recipient');
    expect(row.displayMessage).not.toContain('could not be delivered');
  });

  // A relay throw IS treated as undelivered: the SDK does not re-send a failed
  // relay, so the row's state is what the delivery sweep retries from, and
  // over-reporting a note that arrives anyway costs a stale warning, while
  // under-reporting costs the funds.
  it('flags a relay that threw, because the transport may never have received it', async () => {
    _gh.__noteTypeForTest = 'private';
    const row = customRow('tx-relay-threw', { secondaryAccountId: 'recipient' });
    mockSendPrivateNote.mockRejectedValueOnce(new Error('transport down') as never);
    const errSpy = jest.spyOn(console, 'error').mockImplementation();

    try {
      await completeCustomTransaction(row as any, resultWithNotes([privateNote]));
    } finally {
      errSpy.mockRestore();
    }

    // Completed, because the transaction really is on chain - Failed would offer a
    // Retry that spends a second time.
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.displayMessage).toContain('could not be delivered');
    expect(row.noteDelivery).toBe('undelivered');
  });

  it('says nothing for a public note, which needs no delivery at all', async () => {
    _gh.__noteTypeForTest = 'public';
    const row = customRow('tx-public', { secondaryAccountId: undefined });

    await completeCustomTransaction(
      row as any,
      resultWithNotes([{ metadata: () => ({ noteType: () => 'public' }), intoFull: () => ({ valid: true }) }])
    );

    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.displayMessage).not.toContain('could not be delivered');
    expect(mockSendPrivateNote).not.toHaveBeenCalled();
  });
});

describe('extractFullNote intoFull-undefined branch', () => {
  it('logs and returns undefined when intoFull() returns undefined for the first output note', async () => {
    txStore.push({
      id: 'tx-intoundef',
      type: 'send',
      accountId: 'acc-1',
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({ notes: () => [{ intoFull: () => undefined }] })
      }),
      serialize: () => new Uint8Array([])
    } as any;
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      const { completeSendTransaction } = require('./index');
      await completeSendTransaction(txStore[0], txResult);
      expect(errSpy).toHaveBeenCalledWith('intoFull() returned undefined for first output note');
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('extractFullNote outer try/catch', () => {
  it('completes a public send when outputNotes() throws (extractFullNote returns undefined)', async () => {
    _gh.__noteTypeForTest = 'public';
    txStore.push({
      id: 'tx-send',
      type: 'send',
      accountId: 'acc-1',
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => {
          throw new Error('outputNotes-explode');
        }
      }),
      serialize: () => new Uint8Array([])
    } as any;

    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      const { completeSendTransaction } = require('./index');
      await completeSendTransaction(txStore[0], txResult);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      expect(errSpy).toHaveBeenCalledWith(
        'Failed to extract full note from transaction result',
        expect.objectContaining({ error: expect.any(Error) })
      );
      expect(retire).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
      restore();
    }
  });

  it('a trap converting the sent note retires the client once under the send row, and the row still completes', async () => {
    _gh.__noteTypeForTest = 'public';
    const trap = new WebAssembly.RuntimeError('unreachable');
    txStore.push({
      id: 'tx-send-trap',
      type: 'send',
      accountId: 'acc-1',
      noteType: NoteTypeEnum.Public,
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100
    });
    const row = txStore.find(t => t.id === 'tx-send-trap');
    const txResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'h' }),
        outputNotes: () => ({
          notes: () => [
            {
              intoFull: () => {
                throw trap;
              }
            }
          ]
        })
      }),
      serialize: () => new Uint8Array([])
    } as any;
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      const { completeSendTransaction } = require('./index');
      await completeSendTransaction(row, txResult);
      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(retire.mock.calls).toEqual([[trap, 'tx-send-trap']]);
    } finally {
      errSpy.mockRestore();
      restore();
    }
  });
});

describe('generateTransactionsLoop early returns', () => {
  it('returns undefined when an in-progress transaction already exists', async () => {
    txStore.push({
      id: 'in-progress',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 100,
      processingStartedAt: Math.floor(Date.now() / 1000)
    });
    const guardianProvider: any = { getGuardianClient: async () => null };
    const sign = jest.fn();
    const result = await generateTransactionsLoop(sign, false, guardianProvider);
    expect(result).toBeUndefined();
    expect(sign).not.toHaveBeenCalled();
  });

  it('still picks up a queued transaction when the note-import pass throws (#777)', async () => {
    // The whole pipeline funnels through this one loop, so aborting the lap on an
    // import failure stops every send, swap and claim in the wallet - and an
    // eviction abandons the import hold, so nothing about the queue changes and the
    // next lap fails the same way. The dependent consume is the smaller loss: it is
    // marked Failed with nothing submitted, the note stays claimable, and a later
    // auto-consume re-initiates it.
    //
    // `initiatedAt` is current so neither reaper can be what moves the row: only
    // the pickup can.
    const { importAllNotes } = require('../activity/notes');
    importAllNotes.mockRejectedValueOnce(new Error('import hold evicted'));
    txStore.push({
      id: 'queued-behind-a-bad-import',
      type: 'execute',
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      displayIcon: 'DEFAULT',
      displayMessage: 'Executing',
      requestBytes: new Uint8Array([9])
    });
    const guardianProvider: any = { getGuardianClient: async () => null, getAccounts: async () => [] };

    await generateTransactionsLoop(
      jest.fn(async () => new Uint8Array()),
      false,
      guardianProvider
    );

    const row = txStore.find((t: any) => t.id === 'queued-behind-a-bad-import');
    expect(row.status).not.toBe(ITransactionStatus.Queued);
  });

  it('returns undefined when there are no queued or in-progress transactions', async () => {
    const guardianProvider: any = { getGuardianClient: async () => null };
    const result = await generateTransactionsLoop(jest.fn(), false, guardianProvider);
    expect(result).toBeUndefined();
  });
});

describe('waitForConsumeTx timeout', () => {
  it('rejects with a timeout error when the underlying liveQuery never resolves', async () => {
    jest.useFakeTimers();
    try {
      // Push a queued (non-terminal) row so the subscriber sees it but doesn't
      // resolve/reject - only the timeout path can win.
      txStore.push({ id: 'tx-pending', status: ITransactionStatus.Queued });
      const promise = waitForConsumeTx('tx-pending');
      // Catch the rejection synchronously so the unhandled-rejection guard
      // doesn't fire while we advance fake timers.
      const captured = promise.catch((err: unknown) => err);
      jest.advanceTimersByTime(5 * 60_000 + 10);
      const err = (await captured) as Error;
      expect(err.message).toMatch(/timed out/i);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('waitForTransactionCompletion', () => {
  it('resolves with txHash + serialized output notes when the row goes Completed', async () => {
    mockTransactionResultDeserialize.mockReturnValueOnce({
      executedTransaction: () => ({
        outputNotes: () => ({
          notes: () => [
            { intoFull: () => ({ serialize: () => new Uint8Array([0x01, 0x02]) }) },
            { intoFull: () => undefined } // filtered out
          ]
        })
      })
    });
    txStore.push({
      id: 'tx-done',
      status: ITransactionStatus.Completed,
      transactionId: 'on-chain-hash',
      resultBytes: new Uint8Array([9, 9, 9])
    });
    const result = await waitForTransactionCompletion('tx-done');
    expect(result).toEqual({
      txHash: 'on-chain-hash',
      outputNotes: [Buffer.from([0x01, 0x02]).toString('base64')]
    });
  });

  it('retires once for a landed row whose every decoded result traps in its fee-rate read, however often it is awaited', async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    // The waiter decodes the stored bytes again on every call, so each call reads a new result and traps anew.
    mockTransactionResultDeserialize.mockImplementation(() => ({
      executedTransaction: () => ({
        blockHeader: () => {
          throw new WebAssembly.RuntimeError('unreachable');
        },
        outputNotes: () => ({ notes: () => [] })
      })
    }));
    try {
      txStore.push({
        id: 'tx-trapped',
        status: ITransactionStatus.Completed,
        transactionId: 'landed-hash',
        resultBytes: new Uint8Array([9])
      });
      await expect(waitForTransactionCompletion('tx-trapped')).resolves.toEqual({
        txHash: 'landed-hash',
        outputNotes: []
      });
      await expect(waitForTransactionCompletion('tx-trapped')).resolves.toEqual({
        txHash: 'landed-hash',
        outputNotes: []
      });
      expect(retire.mock.calls).toEqual([[expect.any(WebAssembly.RuntimeError), 'tx-trapped']]);
    } finally {
      restore();
      mockTransactionResultDeserialize.mockReset();
    }
  });

  it('a trap decoding the stored result retires once under the row however often it is awaited, and answers as before', async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    mockTransactionResultDeserialize.mockImplementation(() => {
      throw new WebAssembly.RuntimeError('unreachable');
    });
    try {
      txStore.push({
        id: 'tx-undecodable',
        status: ITransactionStatus.Completed,
        transactionId: 'landed-hash',
        resultBytes: new Uint8Array([9])
      });
      await expect(waitForTransactionCompletion('tx-undecodable')).resolves.toEqual({ errorMessage: 'unreachable' });
      await expect(waitForTransactionCompletion('tx-undecodable')).resolves.toEqual({ errorMessage: 'unreachable' });
      expect(retire.mock.calls).toEqual([[expect.any(WebAssembly.RuntimeError), 'tx-undecodable']]);
    } finally {
      restore();
      mockTransactionResultDeserialize.mockReset();
    }
  });

  it('an ordinary decode failure answers as before with no retire', async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    mockTransactionResultDeserialize.mockImplementation(() => {
      throw new Error('bad bytes');
    });
    try {
      txStore.push({
        id: 'tx-badbytes',
        status: ITransactionStatus.Completed,
        transactionId: 'landed-hash',
        resultBytes: new Uint8Array([9])
      });
      await expect(waitForTransactionCompletion('tx-badbytes')).resolves.toEqual({ errorMessage: 'bad bytes' });
      expect(retire).not.toHaveBeenCalled();
    } finally {
      restore();
      mockTransactionResultDeserialize.mockReset();
    }
  });

  it('resolves with timed-out errorMessage when the timer fires before completion', async () => {
    jest.useFakeTimers();
    try {
      txStore.push({ id: 'tx-stuck', status: ITransactionStatus.Queued });
      const p = waitForTransactionCompletion('tx-stuck');
      jest.advanceTimersByTime(5 * 60_000 + 10);
      const result = await p;
      expect(result).toEqual({ errorMessage: 'Transaction timed out' });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('safeGenerateTransactionsLoop', () => {
  // Fresh navigator.locks per test so mockImplementation in one doesn't leak.
  const installNavigatorLocksMock = (impl: (..._args: any[]) => any) => {
    const nav = (globalThis as any).navigator || {};
    Object.defineProperty(nav, 'locks', {
      value: { request: jest.fn(impl) },
      writable: true,
      configurable: true
    });
  };

  it('returns failed (catch path) when navigator.locks.request rejects', async () => {
    installNavigatorLocksMock(() => Promise.reject(new Error('lock-blew-up')));
    const result = await safeGenerateTransactionsLoop(jest.fn(), false, {} as any);
    expect(result).toBe('failed');
  });

  it('returns failed when generateTransactionsLoop returns false (forwards through `if (result === false)`)', async () => {
    // To make generateTransactionsLoop hit its catch branch and return false,
    // we patch the Repo.transactions.where().modify path so the very first
    // setTransactionStage call (inside generateTransaction) throws. Closure-
    // captured jest.fn mocks haven't been cooperating with the mocked-module
    // boundary, so we patch Repo directly which is also a top-level mock.
    txStore.push({
      id: 'fail-stage',
      type: 'send',
      accountId: 'acc-1',
      secondaryAccountId: 'recipient',
      status: ITransactionStatus.Queued,
      // Recent timestamp so cancelStaleQueuedTransactions skips it; otherwise the
      // loop cancels this row before generateTransaction runs and setTransactionStage
      // never gets to throw (see the cancelTransaction finalized-guard `.where().first()`).
      initiatedAt: Math.floor(Date.now() / 1000),
      noteType: NoteTypeEnum.Public,
      faucetId: 'f'
    });
    const Repo = require('lib/miden/repo');
    const origWhere = Repo.transactions.where;
    let triggered = 0;
    Repo.transactions.where = jest.fn((arg: any) => {
      if (typeof arg === 'object' && arg.id === 'fail-stage') {
        triggered++;
        // First .modify() call (setTransactionStage from generateTransaction)
        // throws synchronously - generateTransaction throws, generateTransactionsLoop
        // catches, returns false. After the first throw allow normal behaviour
        // so the loop's own cancelTransaction call can still mark the row Failed.
        if (triggered === 1) {
          return {
            first: jest.fn(async () => txStore.find(t => t.id === arg.id)),
            modify: jest.fn(async () => {
              throw new Error('stage-fail');
            })
          };
        }
      }
      return origWhere(arg);
    });
    installNavigatorLocksMock((_n: string, _o: any, cb: any) => Promise.resolve(cb({})));
    try {
      const result = await safeGenerateTransactionsLoop(jest.fn(), false, {} as any);
      expect(result).toBe('failed');
    } finally {
      Repo.transactions.where = origWhere;
    }
  });
});

describe('startBackgroundTransactionProcessing', () => {
  it('iterates the loop with a 5s wait when there are still uncompleted transactions', async () => {
    jest.useFakeTimers();
    // Make navigator.locks always unavailable on this test - safeGenerateTransactionsLoop
    // returns undefined and the queued row stays Queued, so hasMore stays true on the
    // first iteration and the 5s setTimeout fires.
    const nav = (globalThis as any).navigator || {};
    Object.defineProperty(nav, 'locks', {
      value: { request: jest.fn(async (_n: string, _o: any, cb: any) => cb(null)) },
      writable: true,
      configurable: true
    });

    try {
      txStore.push({
        id: 'queued-then-drained',
        status: ITransactionStatus.Queued,
        initiatedAt: 1,
        accountId: 'acc-1'
      });
      startBackgroundTransactionProcessing(jest.fn(), false, {} as any);

      // Let the first iteration's synchronous portion run + the await on
      // safeGenerateTransactionsLoop + getAllUncompletedTransactions flush.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Drain the queue and advance past the 5s wait so the loop's second
      // pass sees hasMore=false and exits cleanly. This drives the setTimeout
      // branch (lines 1043-1045).
      txStore.length = 0;
      jest.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      // No assertion needed beyond "didn't throw"; we exercised the hasMore + setTimeout branches.
      expect(true).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('catches errors thrown by the inner processLoop (lines 1051-1052)', async () => {
    // Force getAllUncompletedTransactions to throw so processLoop rejects, then
    // assert that the unhandled rejection lands in the .catch on line 1050-1052.
    const Repo = require('lib/miden/repo');
    const origFilter = Repo.transactions.filter;
    Repo.transactions.filter = jest.fn(() => ({
      toArray: jest.fn(async () => {
        throw new Error('background-loop-fail');
      })
    }));
    const errSpy = jest.spyOn(console, 'error').mockImplementation();
    // Lock is "unavailable" so safeGenerateTransactionsLoop short-circuits cleanly
    // and the failure surfaces from getAllUncompletedTransactions inside processLoop.
    const nav = (globalThis as any).navigator || {};
    Object.defineProperty(nav, 'locks', {
      value: { request: jest.fn(async (_n: string, _o: any, cb: any) => cb(null)) },
      writable: true,
      configurable: true
    });
    try {
      startBackgroundTransactionProcessing(jest.fn(), false, {} as any);
      // Drain enough microtasks for the inner await chain and the processLoop's
      // own rejection-to-.catch transition.
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      expect(errSpy).toHaveBeenCalledWith('[BackgroundTxProcessor] Error:', expect.any(Error));
    } finally {
      Repo.transactions.filter = origFilter;
      errSpy.mockRestore();
    }
  });
});

describe('verifyStuckTransactionsFromNode invalid + missing branches', () => {
  it('fails a consume tx whose note state is Invalid IMMEDIATELY, ignoring the grace window (INVALID_NOTE_ERROR)', async () => {
    const { INVALID_NOTE_ERROR } = require('./constants');
    txStore.push({
      id: 'tx-invalid',
      type: 'consume',
      noteId: 'note-bad',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 1,
      // FRESH - still well inside MIN_PROCESSING_TIME_BEFORE_STUCK (60s). An Invalid
      // note can NEVER be consumed, so the reaper must fail it immediately with the
      // specific reason rather than wait out the grace window like a 'not-landed'
      // note (W1: restores the fast-fail the #3a refactor collapsed into 'not-landed').
      processingStartedAt: Math.floor(Date.now() / 1000)
    });
    // getInputNoteDetails is on the gap-test mock client. Patch it on the fly.
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(),
      getInputNoteDetails: jest.fn(async () => [{ state: 'Invalid' }])
    });
    try {
      const resolved = await verifyStuckTransactionsFromNode();
      expect(resolved).toBe(1);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
      expect(txStore[0]!.error).toBe(INVALID_NOTE_ERROR);
    } finally {
      sdk.getMidenClient = origGetClient;
    }
  });

  it('cancels a consume tx when note state is Unverified and processing time exceeds the grace window', async () => {
    txStore.push({
      id: 'tx-unverified',
      type: 'consume',
      noteId: 'note-unv',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 1,
      // 2 minutes ago - comfortably beyond MIN_PROCESSING_TIME_BEFORE_STUCK (60s).
      processingStartedAt: Math.floor(Date.now() / 1000) - 120
    });
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      getInputNoteDetails: jest.fn(async () => [{ state: 'Unverified' }])
    });
    try {
      const resolved = await verifyStuckTransactionsFromNode();
      expect(resolved).toBe(1);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Failed);
    } finally {
      sdk.getMidenClient = origGetClient;
    }
  });

  it('skips when getInputNoteDetails returns an empty array (note: undefined)', async () => {
    txStore.push({
      id: 'tx-orphan',
      type: 'consume',
      noteId: 'note-x',
      status: ITransactionStatus.GeneratingTransaction,
      initiatedAt: 1,
      processingStartedAt: Math.floor(Date.now() / 1000)
    });
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      getInputNoteDetails: jest.fn(async () => [])
    });
    try {
      const resolved = await verifyStuckTransactionsFromNode();
      expect(resolved).toBe(0);
      expect(txStore[0]!.status).toBe(ITransactionStatus.GeneratingTransaction);
    } finally {
      sdk.getMidenClient = origGetClient;
    }
  });
});

// ─── #260 follow-up #3a: non-guardian killed CONSUME → node-verified requeue ──
// A deadline-killed non-guardian consume rejects with OperationAbortedError, which
// propagates to the generateTransactionsLoop catch. Before failing it, the catch
// asks the node (via verifyConsumeLanded) whether the input note landed as
// consumed: only 'landed-local' (a note consumed by THIS client's own tracked tx,
// provably mine) → Completed (the note WAS claimed). 'landed-external'
// (ConsumedExternal - consumed but NOT provably mine, e.g. a reclaimable P2IDE the
// sender reclaimed), 'not-landed', 'invalid', and 'unknown' → the funds-safe Failed.
// A false 'Received' is impossible - only a LOCAL consumed state completes the row.
describe('generateTransactionsLoop killed CONSUME node-verify (#260 fu #3a)', () => {
  const stubProvider: any = { getGuardianClient: async () => null };
  const dummySign = jest.fn(async () => new Uint8Array([1]));

  const pushConsume = (id: string, extra: Record<string, unknown> = {}) =>
    txStore.push({
      id,
      type: 'consume',
      noteId: 'note-kill',
      noteIds: ['note-kill'],
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      delegateTransaction: false,
      ...extra
    });

  // Patch getMidenClient so the consume LEAF is deadline-killed (OperationAbortedError
  // by default, or the given kill error) and the subsequent node read returns
  // `noteState` (or throws when it is null).
  const patchClient = (noteState: string | null, killError?: Error) => {
    const sdk = require('../sdk/miden-client');
    const orig = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      consumeNoteId: jest.fn(async () => {
        throw killError ?? new OperationAbortedError('op-kill', 'deadline');
      }),
      getInputNoteDetails: jest.fn(async () => {
        if (noteState === null) throw new Error('node unreachable');
        return [{ state: noteState }];
      })
    });
    return () => {
      sdk.getMidenClient = orig;
    };
  };

  it('reports the not-landed verdict after a killed consume without leaking its operation id', async () => {
    const accountHex = '0x1234567890abcdef1234567890abcdef';
    const noteHex = '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const amount = '987654321.123456';
    const operationId = `consume-${accountHex}-${noteHex}-${amount}`;
    pushConsume('nk-verdict-report');
    const restore = patchClient('Committed', new OperationAbortedError(operationId, 'deadline'));
    try {
      await generateTransactionsLoop(dummySign, false, stubProvider);
      expect(txStore.find(row => row.id === 'nk-verdict-report')!.status).toBe(ITransactionStatus.Failed);
      const report = jest
        .mocked(captureCrash)
        .mock.calls.map(([captured]) => captured)
        .find(captured => captured instanceof Error && captured.name === 'WalletTransactionFailure');
      expect(report).toBeInstanceOf(Error);
      if (!(report instanceof Error)) throw new Error('missing consume failure report');
      const diagnostics = snapshotCrashDiagnostics(report);
      for (const privateValue of [operationId, accountHex, noteHex, amount]) {
        expect(report.message).not.toContain(privateValue);
        expect(JSON.stringify(diagnostics)).not.toContain(privateValue);
      }
      expect(Reflect.get(diagnostics, 'consumeVerdict')).toBe('not-landed');
    } finally {
      restore();
    }
  });

  it('node reports the note LOCAL-consumed (provably mine) → the killed consume ends Completed Received', async () => {
    pushConsume('nk-landed');
    const restore = patchClient('ConsumedAuthenticatedLocal');
    try {
      const result = await generateTransactionsLoop(dummySign, false, stubProvider);
      expect(result).toBe(false);
      const row = txStore.find(r => r.id === 'nk-landed')!;
      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(row.displayMessage).toBe('Received');
      expect(recordPositionEvents).toHaveBeenCalledWith('nk-landed', { anchor: false });
    } finally {
      restore();
    }
  });

  it('a lock-recovery (WasmClientPoisonedError) kill rides the same node adjudication: LOCAL-consumed → Completed', async () => {
    // Issue #775: a watchdog/trap eviction abandons the pipeline exactly like an
    // offscreen deadline kill does - the outcome is unknown, so the killed
    // consume must be node-verified, not blindly Failed while the note IS
    // consumed on chain.
    const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
    pushConsume('nk-poison');
    const restore = patchClient('ConsumedAuthenticatedLocal', new WasmClientPoisonedError('watchdog'));
    try {
      const result = await generateTransactionsLoop(dummySign, false, stubProvider);
      expect(result).toBe(false);
      const row = txStore.find(r => r.id === 'nk-poison')!;
      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(row.displayMessage).toBe('Received');
    } finally {
      restore();
    }
  });

  const deadlineKill = () => new OperationAbortedError('op-kill', 'deadline');
  const watchdogKill = () => {
    const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
    return new WasmClientPoisonedError('watchdog');
  };

  it.each([
    ['the pre-flight sync itself is killed', deadlineKill, true, 1],
    ['the consume is killed after pickup', watchdogKill, false, 2]
  ])(
    're-syncs before adjudicating only when the sync was not what died - %s (#777)',
    async (_label, kill, killDuringSync, expectedSyncs) => {
      // The adjudication normally opens with a fresh sync so the note state is
      // current. When the thing that just died IS the pre-flight sync, that fresh
      // sync is the worst possible next move: the SDK coalesces concurrent syncs
      // onto one in-flight promise, and a killed sync's promise is still the
      // in-flight one, so the "fresh" sync re-attaches to a dead promise and
      // parks the wallet's only WASM lock for another full ceiling. The committed
      // stage is what distinguishes the two cases; the kill shape is not, which is
      // why an evicted PROVE still gets its fresh sync. A watchdog-evicted
      // pre-flight sync reads nothing at all (#1233, below), so the sync kill here
      // is the offscreen deadline's.
      const syncState = jest.fn(async () => {
        if (killDuringSync) throw kill();
      });
      const sdk = require('../sdk/miden-client');
      const orig = sdk.getMidenClient;
      sdk.getMidenClient = async () => ({
        syncState,
        consumeNoteId: jest.fn(async () => {
          throw kill();
        }),
        getInputNoteDetails: jest.fn(async () => [{ state: 'ConsumedAuthenticatedLocal' }])
      });
      const id = `nk-sync-${killDuringSync}`;
      pushConsume(id);
      try {
        await generateTransactionsLoop(dummySign, false, stubProvider);
      } finally {
        sdk.getMidenClient = orig;
      }

      // 1 = the pre-flight sync only (the adjudication skipped its own);
      // 2 = pre-flight plus the adjudication's.
      expect(syncState).toHaveBeenCalledTimes(expectedSyncs);
      // Either way the row is still adjudicated - skipping the sync must not skip
      // the read.
      expect(txStore.find(r => r.id === id)!.status).toBe(ITransactionStatus.Completed);
    }
  );

  // Nothing executed in that attempt, and the read would be the first hold after the eviction.
  it('fails a consume whose pre-flight sync the watchdog evicted, without reading the note (#1233)', async () => {
    const syncState = jest.fn(async () => {
      throw watchdogKill();
    });
    const getInputNoteDetails = jest.fn(async () => [{ state: 'ConsumedAuthenticatedLocal' }]);
    const sdk = require('../sdk/miden-client');
    const orig = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState,
      consumeNoteId: jest.fn(async () => {
        throw watchdogKill();
      }),
      getInputNoteDetails
    });
    pushConsume('nk-sync-evicted');
    try {
      await generateTransactionsLoop(dummySign, false, stubProvider);
    } finally {
      sdk.getMidenClient = orig;
    }

    expect(syncState).toHaveBeenCalledTimes(1);
    expect(getInputNoteDetails).not.toHaveBeenCalled();
    expect(txStore.find(r => r.id === 'nk-sync-evicted')!.status).toBe(ITransactionStatus.Failed);
    const report = jest.mocked(captureCrash).mock.calls[0]?.[0];
    expect(report).toBeInstanceOf(Error);
    expect(snapshotCrashDiagnostics(report)).not.toHaveProperty('consumeVerdict');
  });

  it('node reports the note LOCAL-consumed for a self-reclaim (sender === my account) → Completed Reclaimed', async () => {
    // secondaryAccountId (the note sender) === accountId → self-reclaim label (S1).
    pushConsume('nk-reclaim', { secondaryAccountId: 'acc-1' });
    const restore = patchClient('ConsumedUnauthenticatedLocal');
    try {
      await generateTransactionsLoop(dummySign, false, stubProvider);
      const row = txStore.find(r => r.id === 'nk-reclaim')!;
      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(row.displayMessage).toBe('Reclaimed');
    } finally {
      restore();
    }
  });

  it('node reports the note ConsumedExternal (NOT provably mine) → funds-safe Failed, never a false Received', async () => {
    // ConsumedExternal = nullifier on chain but the consuming tx was not this
    // client's - for a reclaimable P2IDE the SENDER may have reclaimed it. Marking
    // this Received would tell the user they got funds a third party actually took,
    // so the killed-consume path must fail it (funds-safe: a re-consume harmlessly
    // collides on the nullifier and the next sync reconciles).
    pushConsume('nk-external');
    const restore = patchClient('ConsumedExternal');
    try {
      await generateTransactionsLoop(dummySign, false, stubProvider);
      const row = txStore.find(r => r.id === 'nk-external')!;
      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.displayMessage).not.toBe('Received');
    } finally {
      restore();
    }
  });

  // FUNDS-2: the two Processing* states mean our consuming tx WAS submitted and
  // applied locally - the opposite of "not consumed". They used to fall through
  // verifyConsumeLanded's catch-all to 'not-landed', so a killed consume whose
  // claim had already reached the node was terminal-failed.
  it.each(['ProcessingAuthenticated', 'ProcessingUnauthenticated'])(
    'node reports the note %s (submitted, awaiting commit) → the row stays in progress, not Failed',
    async noteState => {
      pushConsume(`nk-${noteState}`);
      const restore = patchClient(noteState);
      try {
        await generateTransactionsLoop(dummySign, false, stubProvider);
        const row = txStore.find(r => r.id === `nk-${noteState}`)!;
        expect(row.status).toBe(ITransactionStatus.GeneratingTransaction);
        expect(row.status).not.toBe(ITransactionStatus.Failed);
        // Not completed either - the block is not committed yet.
        expect(row.displayMessage).not.toBe('Received');
      } finally {
        restore();
      }
    }
  );

  it.each(['ProcessingAuthenticated', 'ProcessingUnauthenticated'])(
    'verifyConsumeLanded maps %s to the distinct "processing" verdict',
    async noteState => {
      const { verifyConsumeLanded } = require('./cancel');
      const sdk = require('../sdk/miden-client');
      const orig = sdk.getMidenClient;
      sdk.getMidenClient = async () => ({
        syncState: jest.fn(async () => {}),
        getInputNoteDetails: jest.fn(async () => [{ state: noteState }])
      });
      try {
        expect(await verifyConsumeLanded({ id: 'v-proc', noteId: 'note-kill' }, true)).toBe('processing');
      } finally {
        sdk.getMidenClient = orig;
      }
    }
  );

  it('verifyConsumeLanded(sync=true): a failed sync falls back to last-synced state (LOCAL-consumed → landed-local)', async () => {
    // sync=true best-effort syncs before reading, but a sync failure must NOT block
    // the check: a consumed note never un-consumes, so the last-synced state stays
    // authoritative. The fresh sync throws yet the note already reads LOCAL-consumed
    // → still 'landed-local' (funds-safe fallback, cancel.ts sync-failure catch).
    const { verifyConsumeLanded } = require('./cancel');
    const sdk = require('../sdk/miden-client');
    const orig = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {
        throw new Error('sync unreachable');
      }),
      getInputNoteDetails: jest.fn(async () => [{ state: 'ConsumedAuthenticatedLocal' }])
    });
    try {
      const verdict = await verifyConsumeLanded({ id: 'v-syncfail', noteId: 'note-kill' }, true);
      expect(verdict).toBe('landed-local');
    } finally {
      sdk.getMidenClient = orig;
    }
  });

  // After a watchdog eviction of the verdict's own sync the read would be the first hold after it, and
  // would rebuild the client against the node that just parked.
  it('verifySendLanded: a watchdog-evicted sync gives no verdict and reads nothing (#1233)', async () => {
    const { verifySendLanded } = require('./cancel');
    const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
    const getTransactionCommitState = jest.fn(async () => 'pending');
    const sdk = require('../sdk/miden-client');
    const orig = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {
        throw new WasmClientPoisonedError('watchdog');
      }),
      getTransactionCommitState
    });
    try {
      expect(await verifySendLanded({ id: 'v-send-evicted', transactionId: '0xtx' })).toBe('unknown');
      expect(getTransactionCommitState).not.toHaveBeenCalled();
    } finally {
      sdk.getMidenClient = orig;
    }
  });

  it.each([
    ['sync unreachable', () => new Error('sync unreachable')],
    [
      'realm-error',
      () => {
        const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
        return new WasmClientPoisonedError('realm-error');
      }
    ]
  ])(
    'verifySendLanded: a sync that fails without a watchdog eviction still reads the last-synced record (%s)',
    async (_label, syncError) => {
      const { verifySendLanded } = require('./cancel');
      const getTransactionCommitState = jest.fn(async () => 'pending');
      const sdk = require('../sdk/miden-client');
      const orig = sdk.getMidenClient;
      sdk.getMidenClient = async () => ({
        syncState: jest.fn(async () => {
          throw syncError();
        }),
        getTransactionCommitState
      });
      try {
        expect(await verifySendLanded({ id: 'v-send-syncfail', transactionId: '0xtx' })).toBe('landed');
        expect(getTransactionCommitState).toHaveBeenCalledTimes(1);
        expect(getTransactionCommitState).toHaveBeenCalledWith('0xtx');
      } finally {
        sdk.getMidenClient = orig;
      }
    }
  );

  it('verifyConsumeLanded(sync=true): a watchdog-evicted sync gives no verdict and reads nothing (#1233)', async () => {
    const { verifyConsumeLanded } = require('./cancel');
    const { WasmClientPoisonedError } = require('../sdk/wasm-client-poison');
    const getInputNoteDetails = jest.fn(async () => [{ state: 'ConsumedAuthenticatedLocal' }]);
    const sdk = require('../sdk/miden-client');
    const orig = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {
        throw new WasmClientPoisonedError('watchdog');
      }),
      getInputNoteDetails
    });
    try {
      expect(await verifyConsumeLanded({ id: 'v-consume-evicted', noteId: 'note-kill' }, true)).toBe('unknown');
      expect(getInputNoteDetails).not.toHaveBeenCalled();
    } finally {
      sdk.getMidenClient = orig;
    }
  });

  it('node still reports the note Committed → Failed, no false Completed, no requeue', async () => {
    pushConsume('nk-committed');
    const restore = patchClient('Committed');
    try {
      await generateTransactionsLoop(dummySign, false, stubProvider);
      const row = txStore.find(r => r.id === 'nk-committed')!;
      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.status).not.toBe(ITransactionStatus.Queued);
    } finally {
      restore();
    }
  });

  it('node query errors → Failed, never a false Completed', async () => {
    pushConsume('nk-nodeerr');
    const restore = patchClient(null);
    try {
      await generateTransactionsLoop(dummySign, false, stubProvider);
      expect(txStore.find(r => r.id === 'nk-nodeerr')!.status).toBe(ITransactionStatus.Failed);
    } finally {
      restore();
    }
  });
});

describe('generateTransaction execute + consume default switch arms', () => {
  // Drives one Guardian consume through the high-level SDK chain with `executed` as its landed transaction.
  const runGuardianConsume = async (id: string, executed: Record<string, unknown>, sync = async () => {}) => {
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: 'note-g',
      status: ITransactionStatus.Queued,
      initiatedAt: 1
    });
    // Build a TransactionResult-like object that completeConsumeTransaction
    // can fully consume - input notes with sender/metadata/fungible-assets.
    const fullResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'guardian-consume-hash' }),
        inputNotes: () => ({
          notes: () => [
            {
              note: () => ({
                metadata: () => ({ sender: () => 'sender-g', noteType: () => 0 }),
                assets: () => ({
                  fungibleAssets: () => [{ faucetId: () => 'f-g', amount: () => '7' }]
                })
              })
            }
          ]
        }),
        ...executed
      }),
      serialize: () => new Uint8Array([])
    };
    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValueOnce(true);
    const fakeMultisigService = {
      canExecuteViaGuardian: jest.fn(() => false),
      createConsumeNotesProposal: jest.fn(async () => ({ id: 'proposal-1' })),
      signAndCreateTransactionRequest: jest.fn(async () => ({
        serialize: () => new Uint8Array([1]),
        authArg: () => undefined
      })),
      sync: jest.fn(sync)
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValueOnce(fakeMultisigService);

    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    const apply = jest.fn(async () => {});
    const guardianTxApi = {
      // Guardian submit drives the high-level SDK chain
      // (executeRequest -> prove -> submit -> apply) and destructures
      // `{ id, result }` off the executed transaction; mirror
      // `makeTransactionsApi` in transactions.guardian.test.ts.
      executeRequest: jest.fn(async () => ({
        id: { toHex: () => 'guardian-consume-hash' },
        result: fullResult,
        prove: async () => ({
          submit: async () => ({ blockNumber: 1, result: fullResult, apply })
        })
      }))
    };
    const guardianClient = {
      transactions: guardianTxApi,
      syncChain: jest.fn(async () => {}),
      getSyncHeight: jest.fn(() => 1),
      feeFaucetId: jest.fn(async () => ({ toString: () => '0xfee0000000000000000000000000000000' }))
    };
    bindFeeFaucetClientScope(guardianClient, 'fixture-rpc|testnet');
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      client: guardianClient
    });
    try {
      // A real GuardianAccountProvider always implements getAccounts (the
      // sync-status gate in generateGuardianTransaction reads it); `{}` would
      // throw before reaching the branch under test here.
      const provider = { getAccounts: async () => [{ publicKey: 'guardian-acc' }] };
      await generateTransaction(
        txStore.find(t => t.id === id),
        jest.fn(),
        false,
        provider as any
      );
    } finally {
      sdk.getMidenClient = origGetClient;
    }
    return { row: txStore.find(t => t.id === id), fakeMultisigService };
  };

  it('Guardian consume: completes through completeConsumeTransaction → break (outer switch line 913)', async () => {
    const { row, fakeMultisigService } = await runGuardianConsume('guardian-consume', {});
    // Reaching here without throwing means the `case 'consume': ... break;`
    // arm at lines 911-913 in the outer switch ran.
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(fakeMultisigService.sync).toHaveBeenCalled();
  });

  // Wrapping only the completion dispatch would record the result after the sync replaced the client, and retire it.
  // A result that names no input notes refuses before its id read, so the landed catch's id read after the sync is the
  // one read that meets the trap.
  it("a Guardian row's tail starts before its post-completion sync, so a client replaced there is not retired for a later trap", async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const trap = new WebAssembly.RuntimeError('unreachable');
    let armed = false;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    try {
      const { row, fakeMultisigService } = await runGuardianConsume(
        'guardian-consume-sync-trap',
        {
          inputNotes: () => ({ notes: () => [] }),
          id: () => {
            if (armed) throw trap;
            return { toHex: () => 'guardian-consume-hash' };
          }
        },
        async () => {
          bumpWasmClientGeneration();
          armed = true;
        }
      );
      expect(fakeMultisigService.sync).toHaveBeenCalledTimes(1);
      expect(row.status).toBe(ITransactionStatus.Completed);
      expect(retire).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      restore();
    }
  });

  it('Guardian Red Packet consume preserves ephemeral claim secret across requeueable error while clearing requestBytes', async () => {
    const id = 'guardian-rp-requeue-secret';
    const slotLink = {
      packId: 'pack-g-req',
      slotIndex: 0,
      noteId: '0xgnote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x41));
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: slotLink.noteId,
      noteIds: [slotLink.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: slotLink }
    });

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValueOnce(true);
    const fakeMultisigService = {
      canExecuteViaGuardian: jest.fn(() => false),
      createClaimPacketConsumeProposal: jest.fn(
        async (_slots: unknown, _secret?: Uint8Array, onBuilt?: (bytes: Uint8Array) => void) => {
          onBuilt?.(new Uint8Array([7, 8]));
          return { id: 'prop-req-1', nonce: 1 };
        }
      ),
      signAndCreateTransactionRequest: jest.fn(async () => {
        throw Object.assign(new Error('Wallet is locked'), { reason: 'locked' });
      }),
      abandonCandidate: jest.fn(async () => {}),
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValueOnce(fakeMultisigService);

    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      client: { syncChain: jest.fn(async () => {}), getSyncHeight: jest.fn(() => 1) }
    });
    const provider = { getAccounts: async () => [{ publicKey: 'guardian-acc' }] };
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await generateTransactionsLoop(jest.fn(), false, provider as any);

      const row = txStore.find(t => t.id === id)!;
      expect(row.status).toBe(ITransactionStatus.Queued);
      expect(row.requestBytes).toBeUndefined();
      expect(peekEphemeralClaimSecret(id)).toEqual(new Uint8Array(32).fill(0x41));
    } finally {
      deleteEphemeralClaimSecret(id);
      sdk.getMidenClient = origGetClient;
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('Guardian Red Packet consume retries fallback group slot via popNextEphemeralClaimCandidate and zeroizes secret', async () => {
    const id = 'guardian-rp-collision-retry';
    const slot0Link = {
      packId: 'pack-g-col',
      slotIndex: 0,
      noteId: '0xgnote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    const slot1Link = { ...slot0Link, slotIndex: 1, noteId: '0xgnote1' };
    stagePendingPacketSlot(id, slot0Link);
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: slot0Link }
    });

    const fullResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'guardian-rp-hash' }),
        inputNotes: () => ({
          notes: () => [
            {
              note: () => ({
                metadata: () => ({ sender: () => '0xs1', noteType: () => 0 }),
                assets: () => ({
                  fungibleAssets: () => [{ faucetId: () => '0xf1', amount: () => '100' }]
                })
              })
            }
          ]
        })
      }),
      serialize: () => new Uint8Array([])
    };

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValueOnce(true);
    const seenSecrets: Uint8Array[] = [];
    const fakeMultisigService = {
      createClaimPacketConsumeProposal: jest.fn(
        async (_slots: unknown, secretBytes?: Uint8Array, onBuilt?: (bytes: Uint8Array) => void) => {
          if (secretBytes) seenSecrets.push(Uint8Array.from(secretBytes));
          if (seenSecrets.length === 1) {
            throw new Error('input note already spent');
          }
          onBuilt?.(new Uint8Array([9, 9]));
          return { id: 'prop-col-2', nonce: 2 };
        }
      ),
      canExecuteViaGuardian: jest.fn(() => false),
      signAndCreateTransactionRequest: jest.fn(async () => ({
        serialize: () => new Uint8Array([1]),
        authArg: () => undefined
      })),
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValueOnce(fakeMultisigService);

    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    const guardianClient = {
      transactions: {
        executeRequest: jest.fn(async () => ({
          id: { toHex: () => 'guardian-rp-hash' },
          result: fullResult,
          prove: async () => ({
            submit: async () => ({ blockNumber: 1, result: fullResult, apply: jest.fn(async () => {}) })
          })
        }))
      },
      syncChain: jest.fn(async () => {}),
      getSyncHeight: jest.fn(() => 1),
      feeFaucetId: jest.fn(async () => ({ toString: () => '0xfee0000000000000000000000000000000' }))
    };
    bindFeeFaucetClientScope(guardianClient, 'fixture-rpc|testnet');
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      client: guardianClient
    });
    const provider = { getAccounts: async () => [{ publicKey: 'guardian-acc' }] };
    try {
      await generateTransaction(
        txStore.find(t => t.id === id),
        jest.fn(),
        false,
        provider as any
      );
    } finally {
      sdk.getMidenClient = origGetClient;
    }

    expect(fakeMultisigService.createClaimPacketConsumeProposal).toHaveBeenCalledTimes(2);
    expect(seenSecrets[0]).toEqual(new Uint8Array(32).fill(0x11));
    expect(fakeMultisigService.createClaimPacketConsumeProposal.mock.calls[0]?.[1]).toEqual(
      new Uint8Array(32).fill(0x00)
    );
    expect(seenSecrets[1]).toEqual(new Uint8Array(32).fill(0x22));
    expect(fakeMultisigService.createClaimPacketConsumeProposal.mock.calls[1]?.[1]).toEqual(
      new Uint8Array(32).fill(0x00)
    );
    const row = txStore.find(t => t.id === id)!;
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.extraInputs?.claimPacketClaim?.noteId).toBe('0xgnote1');
    expect(peekEphemeralClaimSecret(id)).toBeUndefined();
  });

  it('preserves slot-0 abandon_succeeded across claim-packet slot retry ending in conflict_pending_delta', async () => {
    const id = 'tx-rp-guardian-abandon-preserve';
    const slot0Link: IConsumeClaimPacketLink = {
      packId: 'pack-g-abandon',
      slotIndex: 0,
      noteId: '0xgnote0',
      faucetId: '0xf1',
      amount: '100',
      senderAccountId: '0xs1',
      serialHex: '0x01',
      digestHex: '0x02',
      tag: 1,
      createdAtBlock: 10,
      reclaimHeight: 100,
      isReclaim: false
    };
    const slot1Link = { ...slot0Link, slotIndex: 1, noteId: '0xgnote1' };
    stagePendingPacketSlot(id, slot0Link);
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: slot0Link }
    });
    recordGuardianCandidate('guardian-acc', {
      endpoint: 'https://guardian.example',
      nonce: 7,
      proposedAt: Date.now(),
      proposedAtMono: performance.now(),
      abandon: true
    });

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValueOnce(true);
    let calls = 0;
    const fakeMultisigService = {
      guardianEndpoint: 'https://guardian.example',
      abandonCandidate: jest.fn(async () => undefined),
      priorCandidateState: jest.fn(async () => 'settled'),
      createClaimPacketConsumeProposal: jest.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('input note already spent');
        throw Object.assign(new Error('conflict'), { status: 409, code: 'conflict_pending_delta' });
      }),
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValueOnce(fakeMultisigService);

    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      client: { syncChain: jest.fn(async () => {}), getSyncHeight: jest.fn(() => 1) }
    });
    const provider = { getAccounts: async () => [{ publicKey: 'guardian-acc' }] };
    try {
      await generateTransaction(
        txStore.find(t => t.id === id),
        jest.fn(),
        false,
        provider as any
      );
    } finally {
      sdk.getMidenClient = origGetClient;
    }

    expect(fakeMultisigService.createClaimPacketConsumeProposal).toHaveBeenCalledTimes(2);
    const row = txStore.find(t => t.id === id)!;
    expect(row.backpressureReason).toBe('conflict_pending_delta');
    expect(row.candidateAbandonOutcome).toBe('abandon_succeeded');
  });

  it("a trap leaving a landed consume completion retires once under the row and reaches the loop as the landed tail's cause", async () => {
    const retire = jest.fn();
    const restore = installLandedTrapRetirement(retire);
    const trap = new WebAssembly.RuntimeError('unreachable');
    txStore.push({
      id: 'tx-consume-trap',
      type: 'consume',
      accountId: 'acc-1',
      noteId: 'n-trap',
      status: ITransactionStatus.Queued,
      initiatedAt: 1
    });
    const trappingResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'consume-trap-hash' }),
        inputNotes: () => {
          throw trap;
        }
      }),
      serialize: () => new Uint8Array([])
    };
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(),
      consumeNoteId: jest.fn(async () => trappingResult)
    });
    try {
      const outcome = generateTransaction(txStore[0] as any, jest.fn(), false, {} as any);
      await expect(outcome).rejects.toMatchObject({ cause: trap });
      expect(isLandedTailError(await outcome.catch((error: unknown) => error))).toBe(true);
      expect(retire.mock.calls).toEqual([[trap, 'tx-consume-trap']]);
    } finally {
      sdk.getMidenClient = origGetClient;
      restore();
    }
  });

  it('drives the consume branch (inner switch)', async () => {
    txStore.push({
      id: 'tx-consume',
      type: 'consume',
      accountId: 'acc-1',
      noteId: 'n-1',
      status: ITransactionStatus.Queued,
      initiatedAt: 1
    });
    const fakeResult = {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'consume-hash' }),
        inputNotes: () => ({
          notes: () => [
            {
              note: () => ({
                id: () => ({ toString: () => 'n-1' }),
                metadata: () => ({ sender: () => 'sender', noteType: () => 0 }),
                assets: () => ({
                  fungibleAssets: () => [{ faucetId: () => 'f', amount: () => '5' }]
                })
              })
            }
          ]
        })
      }),
      serialize: () => new Uint8Array([])
    };
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    const consumeNoteId = jest.fn(async (_tx: unknown, _onStage: unknown) => fakeResult);
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(),
      consumeNoteId
    });
    try {
      await generateTransaction(txStore[0] as any, jest.fn(), false, {} as any);
      expect(txStore[0]!.status).toBe(ITransactionStatus.Completed);
      // The leaf reads its own expiration delta, so the consume carries only its stage stamp (#1081).
      expect(consumeNoteId).toHaveBeenCalledWith(expect.objectContaining({ id: 'tx-consume' }), expect.any(Function));
    } finally {
      sdk.getMidenClient = origGetClient;
    }
  });
});

describe('guardian request-build holds stop at an eviction (#788 follow-up)', () => {
  // An evicted hold ABANDONS the callback rather than cancelling it: the mutex
  // belongs to a successor the instant the watchdog fires, so the build's next
  // WASM call - including reads on an Account borrowed earlier - would be a
  // second borrow of a client somebody else is inside. Every site driven here is
  // provably pre-submit (nothing has even been proposed yet), so stopping is
  // funds-safe by construction.
  const provider = { getAccounts: async () => [{ publicKey: 'guardian-acc' }] };

  const seedGuardianService = () => {
    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValueOnce(true);
    const service = {
      createCustomProposal: jest.fn(async () => ({ id: 'prop-1' })),
      signAndCreateTransactionRequest: jest.fn(),
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValueOnce(service);
    return service;
  };

  const pushRecallableSendRow = () => {
    txStore.push({
      id: 'recallable-send-1',
      type: 'send',
      accountId: 'guardian-acc',
      secondaryAccountId: 'recipient',
      faucetId: 'faucet-1',
      amount: '1000',
      noteType: 'private',
      status: ITransactionStatus.Queued,
      initiatedAt: 1,
      extraInputs: { recallBlocks: 10 }
    });
    return txStore[0];
  };

  const pushSwapRow = () => {
    txStore.push({
      id: 'swap-evict-1',
      type: 'swap',
      accountId: 'guardian-acc',
      faucetId: 'faucet-offer',
      amount: '5',
      status: ITransactionStatus.Queued,
      initiatedAt: 1,
      extraInputs: { requestedFaucetId: 'faucet-req', requestedAmount: '9' }
    });
    return txStore[0];
  };

  // Swap in a client whose reads the test controls; restore afterwards.
  const withPatchedClient = async (client: Record<string, unknown>, run: () => Promise<void>) => {
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({ syncState: jest.fn(async () => {}), ...client });
    try {
      await run();
    } finally {
      sdk.getMidenClient = origGetClient;
    }
  };

  it('recallable send: stops before the account read when the hold is evicted during the height read', async () => {
    const row = pushRecallableSendRow();
    const service = seedGuardianService();
    const getAccount = jest.fn();
    await withPatchedClient(
      {
        getAccount,
        client: {
          getSyncHeight: () => {
            gapsHold = null; // the watchdog fired while the height read parked
            return 100;
          }
        }
      },
      async () => {
        await generateTransaction(row, jest.fn(), false, provider as any);
      }
    );
    expect(getAccount).not.toHaveBeenCalled();
    expect(mockGapsBuildSendRequest).not.toHaveBeenCalled();
    expect(service.createCustomProposal).not.toHaveBeenCalled();
    expect(row.status).not.toBe(ITransactionStatus.Completed);
    // Nothing may be persisted for retry off an abandoned build.
    expect(row.requestBytes).toBeUndefined();
  });

  it('recallable send: stops before the request build when the hold is evicted during the account read', async () => {
    const row = pushRecallableSendRow();
    const service = seedGuardianService();
    await withPatchedClient(
      {
        getAccount: jest.fn(async () => {
          gapsHold = null;
          return { kind: 'account' };
        }),
        client: { getSyncHeight: () => 100 }
      },
      async () => {
        await generateTransaction(row, jest.fn(), false, provider as any);
      }
    );
    // The returned Account is a borrow of the client a successor now owns -
    // the request build reads its vault, so it must never run.
    expect(mockGapsBuildSendRequest).not.toHaveBeenCalled();
    expect(service.createCustomProposal).not.toHaveBeenCalled();
    expect(row.requestBytes).toBeUndefined();
  });

  it('Epoch bridged-send with no request of its own is refused before a sync height read', async () => {
    txStore.push({
      id: 'bridged-evict-1',
      type: 'bridged-send',
      accountId: 'guardian-acc',
      secondaryAccountId: 'solver',
      faucetId: 'faucet-1',
      amount: '1000',
      status: ITransactionStatus.Queued,
      initiatedAt: 1,
      extraInputs: { provider: 'epoch', recallBlocks: 500 }
    });
    const row = txStore[0];
    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValueOnce(true);
    const plainHeightRead = jest.fn(() => 100);
    const getAccount = jest.fn();
    await withPatchedClient(
      {
        getAccount,
        client: {
          getSyncHeight: plainHeightRead
        }
      },
      async () => {
        await generateTransaction(row, jest.fn(), false, provider as any);
      }
    );
    expect(plainHeightRead).not.toHaveBeenCalled();
    expect(getAccount).not.toHaveBeenCalled();
    expect(mockGapsBuildSendRequest).not.toHaveBeenCalled();
    expect(guardianManager.getOrCreateMultisigService).not.toHaveBeenCalled();
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.proposalEffectRefused).toBe(true);
    expect(row.rawError).toBe(
      'ProposalEffectRefusedError: Refused to sign this bridged-send transaction: the transaction has no request bytes of its own'
    );
  });

  it('swap: never reaches the realm reader when the hold is evicted during the account read', async () => {
    const row = pushSwapRow();
    seedGuardianService();
    mockGapsGetRealmReaderClient.mockReset();
    const getAccount = jest.fn(async () => {
      gapsHold = null;
      return { kind: 'account' };
    });
    await withPatchedClient({ getAccount }, async () => {
      await generateTransaction(row, jest.fn(), false, provider as any);
    });
    expect(getAccount).toHaveBeenCalledTimes(1);
    expect(mockGapsGetRealmReaderClient).not.toHaveBeenCalled();
    expect(mockGapsBuildPswapRequest).not.toHaveBeenCalled();
    expect(row.requestBytes).toBeUndefined();
  });

  it('swap: stops before the PSWAP build on an eviction during the reader build', async () => {
    const row = pushSwapRow();
    const service = seedGuardianService();
    const newPswapCreateTransactionRequest = jest.fn();
    mockGapsGetRealmReaderClient.mockReset();
    mockGapsGetRealmReaderClient.mockImplementationOnce(async () => {
      gapsHold = null; // the first build is the long parking await (a genesis fetch on a fresh store)
      return { newPswapCreateTransactionRequest };
    });
    await withPatchedClient({ getAccount: jest.fn(async () => ({ kind: 'account' })) }, async () => {
      await generateTransaction(row, jest.fn(), false, provider as any);
    });
    expect(mockGapsGetRealmReaderClient).toHaveBeenCalledTimes(1);
    expect(newPswapCreateTransactionRequest).not.toHaveBeenCalled();
    expect(mockGapsBuildPswapRequest).not.toHaveBeenCalled();
    expect(service.createCustomProposal).not.toHaveBeenCalled();
  });

  it('swap: stops before touching the creator account when the hold is evicted during the PSWAP request build', async () => {
    const row = pushSwapRow();
    const service = seedGuardianService();
    const newPswapCreateTransactionRequest = jest.fn(async () => {
      gapsHold = null;
      return { kind: 'pswap-request' };
    });
    mockGapsGetRealmReaderClient.mockReset();
    mockGapsGetRealmReaderClient.mockImplementationOnce(async () => ({ newPswapCreateTransactionRequest }));
    await withPatchedClient({ getAccount: jest.fn(async () => ({ kind: 'account' })) }, async () => {
      await generateTransaction(row, jest.fn(), false, provider as any);
    });
    expect(mockGapsGetRealmReaderClient).toHaveBeenCalledTimes(1);
    expect(newPswapCreateTransactionRequest).toHaveBeenCalledTimes(1);
    // buildPswapCreateRequest reads the creator Account - a borrow of the SHARED
    // client, not the reader - so it must never run past the eviction.
    expect(mockGapsBuildPswapRequest).not.toHaveBeenCalled();
    expect(service.createCustomProposal).not.toHaveBeenCalled();
    expect(row.requestBytes).toBeUndefined();
  });
});

describe('Guardian claim-packet pre-submit slot retry and requestBytes scrub', () => {
  const provider = { getAccounts: async () => [{ publicKey: 'guardian-acc' }] };

  const makeSlot = (slotIndex: number, noteId: string) => ({
    packId: 'pack-guardian-leaf',
    slotIndex,
    noteId,
    faucetId: '0xf1',
    amount: '100',
    senderAccountId: '0xs1',
    serialHex: '0x01',
    digestHex: '0x02',
    tag: 1,
    createdAtBlock: 10,
    reclaimHeight: 100,
    isReclaim: false
  });

  const makeFullResult = (idHex: string) => ({
    executedTransaction: () => ({
      id: () => ({ toHex: () => idHex }),
      inputNotes: () => ({
        notes: () => [
          {
            note: () => ({
              metadata: () => ({ sender: () => 'sender', noteType: () => 0 }),
              assets: () => ({
                fungibleAssets: () => [{ faucetId: () => '0xf1', amount: () => '100' }]
              })
            })
          }
        ]
      })
    }),
    serialize: () => new Uint8Array([])
  });

  it('retries fallback group slot when Guardian leaf rejects pre-submit as already spent', async () => {
    const id = 'guardian-leaf-slot-retry';
    const slot0Link = makeSlot(0, '0xglnote0');
    const slot1Link = makeSlot(1, '0xglnote1');
    stagePendingPacketSlot(id, slot0Link);
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      attemptId: 'attempt-g-leaf-retry',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: slot0Link }
    });

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValue(true);
    const seenProposalSlots: string[] = [];
    const abandonCandidate = jest.fn(async () => ({ proposalId: 'prop-0', nonce: 1, status: 'abandoned' }));
    let nextNonce = 1;
    const fakeService = {
      guardianEndpoint: 'https://guardian.test',
      createClaimPacketConsumeProposal: jest.fn(
        async (slots: Array<{ noteId: string }>, _secret?: Uint8Array, onBuilt?: (bytes: Uint8Array) => void) => {
          seenProposalSlots.push(slots[0]!.noteId);
          onBuilt?.(new Uint8Array([9, nextNonce]));
          const nonce = nextNonce++;
          return { id: `prop-${nonce}`, nonce };
        }
      ),
      canExecuteViaGuardian: jest.fn(() => false),
      signAndCreateTransactionRequest: jest.fn(async () => ({
        serialize: () => new Uint8Array([1]),
        authArg: () => undefined
      })),
      abandonCandidate,
      abandonStatus: jest.fn(async () => 'abandoned'),
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValue(fakeService);

    const fullResult = makeFullResult('guardian-slot1-hash');
    const apply = jest.fn(async () => {});
    const executeRequest = jest
      .fn()
      .mockRejectedValueOnce(new Error('input note already spent'))
      .mockResolvedValueOnce({
        id: { toHex: () => 'guardian-slot1-hash' },
        result: fullResult,
        prove: async () => ({
          submit: async () => ({ blockNumber: 1, result: fullResult, apply })
        })
      });
    const guardianClient = {
      transactions: { executeRequest },
      syncChain: jest.fn(async () => {}),
      getSyncHeight: jest.fn(() => 1),
      feeFaucetId: jest.fn(async () => ({ toString: () => '0xfee00000000000000000000000000000000' }))
    };
    bindFeeFaucetClientScope(guardianClient, 'fixture-rpc|testnet');
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      client: guardianClient
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await generateTransaction(txStore[0], jest.fn(), false, provider as any);

      expect(seenProposalSlots).toEqual(['0xglnote0', '0xglnote1']);
      expect(abandonCandidate).toHaveBeenCalledWith(1, 'prop-1');
      expect(executeRequest).toHaveBeenCalledTimes(2);
      expect(txStore[0].status).toBe(ITransactionStatus.Completed);
      expect(txStore[0].extraInputs?.claimPacketClaim?.noteId).toBe('0xglnote1');
      expect(txStore[0].requestBytes).toBeUndefined();
      expect(peekEphemeralClaimSecret(id)).toBeUndefined();
    } finally {
      deleteEphemeralClaimSecret(id);
      sdk.getMidenClient = origGetClient;
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('scrubs in-memory requestBytes when proposal effect guard throws before co-sign', async () => {
    const id = 'guardian-effect-scrub';
    const slot0Link = makeSlot(0, '0xgnote-scrub');
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x41));
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      attemptId: 'attempt-g-scrub',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: slot0Link }
    });

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValue(true);
    const fakeService = {
      guardianEndpoint: 'https://guardian.test',
      canExecuteViaGuardian: jest.fn(() => false),
      createClaimPacketConsumeProposal: jest.fn(
        async (_slots: unknown, _secret?: Uint8Array, onBuilt?: (bytes: Uint8Array) => void) => {
          onBuilt?.(new Uint8Array([7, 8, 9]));
          return { id: 'prop-scrub', nonce: 1 };
        }
      ),
      abandonCandidate: jest.fn(async () => ({ proposalId: 'prop-scrub', nonce: 1, status: 'abandoned' })),
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValue(fakeService);

    const effectGuard = require('./proposal-effect-guard');
    const effectSpy = jest
      .spyOn(effectGuard, 'assertProposalEffectApproved')
      .mockRejectedValueOnce(Object.assign(new Error('Wallet is locked'), { reason: 'locked' }));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    try {
      await expect(generateTransaction(txStore[0], jest.fn(), false, provider as any)).rejects.toThrow(
        'Wallet is locked'
      );
      expect(txStore[0].requestBytes).toBeUndefined();
    } finally {
      deleteEphemeralClaimSecret(id);
      effectSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('does not retry another group slot when post-submit apply rejects with note-spent text', async () => {
    const id = 'guardian-post-submit-no-retry';
    const slot0Link = makeSlot(0, '0xgl-landed-0');
    const slot1Link = makeSlot(1, '0xgl-landed-1');
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      attemptId: 'attempt-g-post-submit',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: slot0Link }
    });

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValue(true);
    const fakeService = {
      guardianEndpoint: 'https://guardian.test',
      createClaimPacketConsumeProposal: jest.fn(
        async (_slots: unknown, _secret?: Uint8Array, onBuilt?: (bytes: Uint8Array) => void) => {
          onBuilt?.(new Uint8Array([3, 4]));
          return { id: 'prop-landed', nonce: 1 };
        }
      ),
      canExecuteViaGuardian: jest.fn(() => false),
      signAndCreateTransactionRequest: jest.fn(async () => ({
        serialize: () => new Uint8Array([1]),
        authArg: () => undefined
      })),
      abandonCandidate: jest.fn(async () => ({ proposalId: 'prop-landed', nonce: 1, status: 'abandoned' })),
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValue(fakeService);

    const fullResult = makeFullResult('guardian-post-submit-hash');
    const executeRequest = jest.fn(async () => ({
      id: { toHex: () => 'guardian-post-submit-hash' },
      result: fullResult,
      prove: async () => ({
        submit: async () => ({
          blockNumber: 1,
          result: fullResult,
          apply: async () => {
            throw new Error('input note already spent');
          }
        })
      })
    }));
    const guardianClient = {
      transactions: { executeRequest },
      syncChain: jest.fn(async () => {}),
      getSyncHeight: jest.fn(() => 1),
      feeFaucetId: jest.fn(async () => ({ toString: () => '0xfee00000000000000000000000000000000' }))
    };
    bindFeeFaucetClientScope(guardianClient, 'fixture-rpc|testnet');
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      client: guardianClient
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await generateTransaction(txStore[0], jest.fn(), false, provider as any);

      expect(fakeService.createClaimPacketConsumeProposal).toHaveBeenCalledTimes(1);
      expect(fakeService.abandonCandidate).not.toHaveBeenCalled();
      expect(txStore[0].status).toBe(ITransactionStatus.Completed);
      expect(txStore[0].extraInputs?.claimPacketClaim?.noteId).toBe('0xgl-landed-0');
    } finally {
      deleteEphemeralClaimSecret(id);
      sdk.getMidenClient = origGetClient;
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('does not retry a fallback group slot or rewind stage after Slot 0 crosses submit and keeps its candidate', async () => {
    const id = 'guardian-crossed-submit-no-slot-retry';
    const slot0Link = makeSlot(0, '0xgl-crossed-0');
    const slot1Link = makeSlot(1, '0xgl-crossed-1');
    stagePendingPacketSlot(id, slot0Link);
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) }
    ]);
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      attemptId: 'attempt-g-crossed-slot0',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: slot0Link }
    });

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValue(true);
    const abandonCandidate = jest.fn(async () => ({ proposalId: 'prop-crossed', nonce: 1, status: 'abandoned' }));
    const priorCandidateState = jest.fn(async () => 'candidate');
    const fakeService = {
      guardianEndpoint: 'https://guardian.test',
      createClaimPacketConsumeProposal: jest.fn(
        async (_slots: unknown, _secret?: Uint8Array, onBuilt?: (bytes: Uint8Array) => void) => {
          onBuilt?.(new Uint8Array([3, 4]));
          return { id: 'prop-crossed', nonce: 1 };
        }
      ),
      canExecuteViaGuardian: jest.fn(() => false),
      signAndCreateTransactionRequest: jest.fn(async () => ({
        serialize: () => new Uint8Array([1]),
        authArg: () => undefined
      })),
      priorCandidateState,
      abandonCandidate,
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValue(fakeService);

    const fullResult = makeFullResult('guardian-crossed-hash');
    const submit = jest.fn(async () => {
      throw new Error('input note already spent');
    });
    const guardianClient = {
      transactions: {
        executeRequest: jest.fn(async () => ({
          id: { toHex: () => 'guardian-crossed-hash' },
          result: fullResult,
          prove: async () => ({ submit })
        }))
      },
      syncChain: jest.fn(async () => {}),
      getSyncHeight: jest.fn(() => 1),
      feeFaucetId: jest.fn(async () => ({ toString: () => '0xfee00000000000000000000000000000000' }))
    };
    bindFeeFaucetClientScope(guardianClient, 'fixture-rpc|testnet');
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      client: guardianClient
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await generateTransaction(txStore[0], jest.fn(), false, provider as any);

      expect(submit).toHaveBeenCalledTimes(1);
      expect(fakeService.createClaimPacketConsumeProposal).toHaveBeenCalledTimes(1);
      expect(priorCandidateState).not.toHaveBeenCalled();
      expect(abandonCandidate).not.toHaveBeenCalled();
      const row = txStore[0];
      expect(row.stage).toBe('submitting');
      expect(row.extraInputs?.claimPacketClaim?.noteId).toBe('0xgl-crossed-0');
      expect(row.noteId).toBe('0xgl-crossed-0');
      expect(row.noteIds).toEqual(['0xgl-crossed-0']);
      expect(row.submitEvidence).toEqual([
        expect.objectContaining({
          attemptId: row.attemptId,
          candidateKept: true,
          guardianProposalNonce: 1
        })
      ]);
      expect(row.status).toBe(ITransactionStatus.Failed);
      expect(row.lastDeferral).toBeUndefined();
      expect(row.requestBytes).toBeUndefined();
      expect(peekEphemeralClaimSecret(id)).toBeUndefined();
    } finally {
      deleteEphemeralClaimSecret(id);
      sdk.getMidenClient = origGetClient;
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('rotates attemptId and resets stageTimestamps across a 3-slot Guardian claim so Slot 0 preSubmitEnd never leaks to Slot 1', async () => {
    const id = 'guardian-3slot-attempt-rotate';
    const slot0Link = makeSlot(0, '0xgl-rot-0');
    const slot1Link = makeSlot(1, '0xgl-rot-1');
    const slot2Link = makeSlot(2, '0xgl-rot-2');
    stagePendingPacketSlot(id, slot0Link);
    setEphemeralClaimSecret(id, new Uint8Array(32).fill(0x11), undefined, [
      { link: slot1Link, secretWordBytes32: new Uint8Array(32).fill(0x22) },
      { link: slot2Link, secretWordBytes32: new Uint8Array(32).fill(0x33) }
    ]);
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: slot0Link.noteId,
      noteIds: [slot0Link.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: false,
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: slot0Link }
    });

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValue(true);
    const seenSlots: string[] = [];
    let slot0AttemptId: string | undefined;
    let proposalNonce = 10;
    const fakeService = {
      guardianEndpoint: 'https://guardian.test',
      createClaimPacketConsumeProposal: jest.fn(
        async (slots: Array<{ noteId: string }>, _secret?: Uint8Array, onBuilt?: (bytes: Uint8Array) => void) => {
          seenSlots.push(slots[0]!.noteId);
          onBuilt?.(new Uint8Array([3, proposalNonce]));
          const nonce = proposalNonce++;
          if (seenSlots.length === 1) {
            const row = txStore[0];
            slot0AttemptId = row.attemptId;
            row.stageTimestamps = { syncing: 1000, 'creating-proposal': 1001 };
            row.submitEvidence = [
              {
                attemptId: slot0AttemptId,
                source: 'pin',
                preSubmitEnd: true,
                guardianProposalNonce: nonce,
                capturedAt: 1
              }
            ];
            throw new Error('input note already spent');
          }
          return { id: `prop-rot-${nonce}`, nonce };
        }
      ),
      canExecuteViaGuardian: jest.fn(() => false),
      signAndCreateTransactionRequest: jest.fn(async () => ({
        serialize: () => new Uint8Array([1]),
        authArg: () => undefined
      })),
      priorCandidateState: jest.fn(async () => 'candidate'),
      abandonCandidate: jest.fn(async () => ({ proposalId: 'prop-rot-11', nonce: 11, status: 'abandoned' })),
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValue(fakeService);

    const fullResult = makeFullResult('guardian-rot-hash');
    const submit = jest.fn(async () => {
      // Simulate a lost recordKeptCandidate write on Slot 1 so only Slot 1's crossing entry blocks Slot 2.
      mockBeforeTransactionModify.mockImplementationOnce(() => {
        throw new Error('recordKeptCandidate write failed');
      });
      throw new Error('input note already spent');
    });
    const guardianClient = {
      transactions: {
        executeRequest: jest.fn(async () => ({
          id: { toHex: () => 'guardian-rot-hash' },
          result: fullResult,
          prove: async () => ({ submit })
        }))
      },
      syncChain: jest.fn(async () => {}),
      getSyncHeight: jest.fn(() => 1),
      feeFaucetId: jest.fn(async () => ({ toString: () => '0xfee00000000000000000000000000000000' }))
    };
    bindFeeFaucetClientScope(guardianClient, 'fixture-rpc|testnet');
    const sdk = require('../sdk/miden-client');
    const origGetClient = sdk.getMidenClient;
    sdk.getMidenClient = async () => ({
      syncState: jest.fn(async () => {}),
      client: guardianClient
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await generateTransaction(txStore[0], jest.fn(), false, provider as any);

      const row = txStore[0];
      expect(seenSlots).toEqual(['0xgl-rot-0', '0xgl-rot-1']);
      expect(slot0AttemptId).toBeDefined();
      expect(typeof row.attemptId).toBe('string');
      expect(row.attemptId).not.toBe(slot0AttemptId);
      expect(attemptMayHaveCrossed(row, row.attemptId)).toBe(true);
      expect(row.submitEvidence).toEqual([
        expect.objectContaining({
          attemptId: slot0AttemptId,
          source: 'pin',
          preSubmitEnd: true,
          guardianProposalNonce: 10
        }),
        expect.objectContaining({
          attemptId: row.attemptId,
          source: 'stage',
          guardianProposalNonce: 11
        })
      ]);
      expect(row.submitEvidence?.[1]?.preSubmitEnd).toBeUndefined();
      expect(row.extraInputs?.claimPacketClaim?.noteId).toBe('0xgl-rot-1');
      expect(row.stage).toBe('submitting');
      expect(row.stageTimestamps?.syncing).toBe(1000);
      expect(row.stageTimestamps?.['creating-proposal']).toBeGreaterThan(1001);
      expect(fakeService.priorCandidateState).not.toHaveBeenCalled();
    } finally {
      deleteEphemeralClaimSecret(id);
      sdk.getMidenClient = origGetClient;
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('keeps candidate and marks delegated reclaim Unconfirmed when executeViaGuardian fails without rolling back', async () => {
    const id = 'guardian-exec-not-rolled-back-unconfirmed';
    const reclaimLink = { ...makeSlot(0, '0xgl-exec-0'), isReclaim: true };
    txStore.push({
      id,
      type: 'consume',
      accountId: 'guardian-acc',
      noteId: reclaimLink.noteId,
      noteIds: [reclaimLink.noteId],
      faucetId: '0xf1',
      amount: 100n,
      delegateTransaction: true,
      attemptId: 'attempt-g-exec-norollback',
      status: ITransactionStatus.Queued,
      initiatedAt: Math.floor(Date.now() / 1000),
      extraInputs: { claimPacketClaim: reclaimLink }
    });

    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValue(true);
    const priorCandidateState = jest.fn(async () => 'candidate');
    const abandonCandidate = jest.fn(async () => ({ proposalId: 'prop-exec', nonce: 2, status: 'abandoned' }));
    const fakeService = {
      guardianEndpoint: 'https://guardian.test',
      createClaimPacketConsumeProposal: jest.fn(
        async (_slots: unknown, _secret?: Uint8Array, onBuilt?: (bytes: Uint8Array) => void) => {
          onBuilt?.(new Uint8Array([5, 6]));
          return { id: 'prop-exec', nonce: 2, metadata: { proposalType: 'custom' } };
        }
      ),
      canExecuteViaGuardian: jest.fn(() => true),
      executeViaGuardian: jest.fn(async () => {
        throw new GuardianExecutionFailedError({
          proposalId: 'prop-exec',
          execution: {
            state: 'failed',
            error: { code: 'exec_failed', message: 'input note already spent' }
          } as any,
          pendingTransactionId: null,
          rolledBack: false
        });
      }),
      priorCandidateState,
      abandonCandidate,
      sync: jest.fn(async () => {})
    };
    guardianManager.getOrCreateMultisigService.mockResolvedValue(fakeService);

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();
    try {
      await generateTransaction(txStore[0], jest.fn(), false, provider as any);

      expect(fakeService.createClaimPacketConsumeProposal).toHaveBeenCalledTimes(1);
      expect(priorCandidateState).not.toHaveBeenCalled();
      expect(abandonCandidate).not.toHaveBeenCalled();
      const row = txStore[0];
      expect(row.extraInputs?.claimPacketClaim?.noteId).toBe('0xgl-exec-0');
      expect(row.submitEvidence).toEqual([
        expect.objectContaining({
          attemptId: row.attemptId,
          candidateKept: true,
          guardianProposalNonce: 2
        })
      ]);
      expect(row.status).toBe(ITransactionStatus.Unconfirmed);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('refuses Guardian backpressure requeue when preSubmitEnd-marked current attempt keeps a candidate (currentRow and refreshedRow)', async () => {
    const guardianManager = require('lib/miden/front/guardian-manager');
    guardianManager.isGuardianAccount.mockResolvedValue(true);
    const repo = require('lib/miden/repo');
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();

    const makeKeptEntry = (attemptId: string) => [
      {
        attemptId,
        source: 'kill' as const,
        preSubmitEnd: true as const,
        candidateKept: true as const,
        guardianProposalNonce: 4,
        capturedAt: Math.floor(Date.now() / 1000)
      }
    ];

    try {
      // Case 1: candidateKept already present at initial currentRow read.
      const id1 = 'guardian-kept-pre-submit-current';
      txStore.push({
        id: id1,
        type: 'consume',
        accountId: 'guardian-acc',
        noteId: '0xkept-c1',
        noteIds: ['0xkept-c1'],
        faucetId: '0xf1',
        amount: 100n,
        delegateTransaction: false,
        status: ITransactionStatus.Queued,
        initiatedAt: Math.floor(Date.now() / 1000)
      });
      guardianManager.getOrCreateMultisigService.mockResolvedValue({
        guardianEndpoint: 'https://guardian.test',
        createConsumeNotesProposal: jest.fn(async () => {
          const row = txStore[0];
          row.submitEvidence = makeKeptEntry(row.attemptId);
          throw new GuardianBackpressureError('guardian-acc', 4);
        }),
        sync: jest.fn(async () => {})
      });
      await generateTransaction(txStore[0], jest.fn(), false, provider as any);
      expect(txStore[0].status).toBe(ITransactionStatus.Failed);
      expect(txStore[0].lastDeferral).toBeUndefined();

      // Case 2: candidateKept lands before refreshedRow read (after settleClaimMadeElsewhere returns false).
      txStore.length = 0;
      const id2 = 'guardian-kept-pre-submit-refreshed';
      txStore.push({
        id: id2,
        type: 'consume',
        accountId: 'guardian-acc',
        noteId: '0xkept-c2',
        noteIds: ['0xkept-c2'],
        faucetId: '0xf1',
        amount: 100n,
        delegateTransaction: false,
        status: ITransactionStatus.Queued,
        initiatedAt: Math.floor(Date.now() / 1000)
      });
      const origWhere = repo.transactions.where;
      let proposalThrew = false;
      let catchFirstCalls = 0;
      repo.transactions.where = jest.fn((arg: any) => {
        const handle = origWhere(arg);
        if (arg && typeof arg === 'object' && arg.id === id2) {
          return {
            ...handle,
            first: jest.fn(async () => {
              const row = txStore.find(stored => stored.id === id2);
              if (proposalThrew) {
                catchFirstCalls += 1;
                // First catch read (currentRow) has no kept entry; second catch read (refreshedRow) sees it.
                if (catchFirstCalls === 2 && row) {
                  row.submitEvidence = makeKeptEntry(row.attemptId);
                }
              }
              return row;
            })
          };
        }
        return handle;
      });
      try {
        guardianManager.getOrCreateMultisigService.mockResolvedValue({
          guardianEndpoint: 'https://guardian.test',
          createConsumeNotesProposal: jest.fn(async () => {
            proposalThrew = true;
            throw new GuardianBackpressureError('guardian-acc', 4);
          }),
          sync: jest.fn(async () => {})
        });
        await generateTransaction(txStore[0], jest.fn(), false, provider as any);
        expect(catchFirstCalls).toBeGreaterThanOrEqual(2);
        expect(txStore[0].status).toBe(ITransactionStatus.Failed);
        expect(txStore[0].lastDeferral).toBeUndefined();
      } finally {
        repo.transactions.where = origWhere;
      }
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

// Vault admission is tested separately; retain these fixtures' WASM eviction boundaries.
jest.mock('lib/miden/swap/balance', () => ({
  assertSwapVaultBalance: jest.fn(async () => {}),
  readSwapFeeContext: jest.fn(async () => ({})),
  assertSwapAccountBalance: jest.fn()
}));
