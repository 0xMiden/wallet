/**
 * Non-guardian `send` → the per-step stage stamp is handed to the proxy
 * UNCONDITIONALLY, whatever the ambient offscreen flag says (PR #524 × issue #260).
 *
 * PR #524 made the send drive execute → prove → submit as distinct stages and
 * threaded a stage callback into the SDK call; those stamps land in
 * `stageTimestamps` on the row and are what the generating-transaction screen turns
 * into a duration per step. Issue #260 then replaced the inline call with
 * `midenClientProxy.sendTransaction`, which flag-ON runs the WHOLE
 * execute→prove→submit→apply op inside the offscreen document.
 *
 * The regression this file pins: for a while the stage callback rode the INLINE
 * (flag-OFF) leaf only. `vite.background.config.ts` defaults
 * MIDEN_USE_OFFSCREEN_CLIENT to `'true'` and the transaction loop runs in the
 * extension's service worker, so on Chrome — the primary platform — that silently
 * deleted the per-step timings.
 *
 * What the flag does and does NOT mean here. `case 'send'` in `./index` deliberately
 * does not read the flag at all — the proxy owns that routing (straight through to
 * the inline `sendTransaction(tx, onStage)` flag-OFF, op-scoped + replayed from
 * OFFSCREEN_STAGE_EVENTs flag-ON; both proven in `miden-client-proxy.test.ts`, which
 * loads the proxy for real under each flag). So the two tests below run the same
 * delegation code, and that INVARIANCE is exactly the property under test: a
 * flag-conditional callback here is the shape the regression took, and only the
 * flag-ON case would catch it (the flag is read per call in `./index`, so an
 * env-var toggle is live). The header claims nothing more than that.
 *
 * Scope: the DELEGATION seam only. The proxy is a spy here. The last describe
 * reuses this harness for #1202: it holds the send open, so the row keeps the
 * GeneratingTransaction stamp the real writer gave it while the cold-start sweep runs,
 * and in one test holds the stamp write itself open, to pin that the writer marks the
 * row as this realm's before that write.
 */

import * as Repo from 'lib/miden/repo';

import {
  cancelTransactionAfterPipelineStopped,
  failInterruptedTransactions,
  MAX_WAIT_BEFORE_CANCEL,
  SESSION_STARTED_AT
} from './cancel';
import { SUBMIT_CROSSING_UNRECORDED_ERROR, TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR } from './constants';
import { generateTransaction, generateTransactionsLoop } from './index';
import { OperationAbortedError } from '../back/offscreen-codec';
import { ITransaction, ITransactionStatus } from '../db/types';
import { isKilledBeforeSubmit, markLockEvictedError } from '../sdk/sdk-error-code';
import { WasmClientPoisonedError } from '../sdk/wasm-client-poison';

const txStore: Array<Record<string, unknown>> = [];

jest.mock('lib/miden/repo', () => ({
  db: { transaction: async (_mode: string, _t: unknown, cb: () => unknown) => cb() },
  transactions: {
    add: jest.fn(async (tx: Record<string, unknown>) => {
      txStore.push({ ...tx });
    }),
    where: jest.fn((query: { id: string }) => ({
      modify: jest.fn(async (fn: (tx: Record<string, unknown>) => void) => {
        const row = txStore.find(r => r.id === query.id);
        if (row) fn(row);
      }),
      first: jest.fn(async () => txStore.find(r => r.id === query.id))
    })),
    filter: jest.fn(() => ({ toArray: jest.fn(async () => []) }))
  }
}));

jest.mock('../back/storage-recovery', () => ({ retainWalletTransfer: jest.fn(async () => {}) }));

// eslint-disable-next-line no-var
var mockAssertWalletStorageAvailable: jest.Mock<Promise<void>, []> = jest.fn(async () => {});
jest.mock('../storage-health', () => {
  const actual = jest.requireActual('../storage-health');
  return {
    ...actual,
    assertWalletStorageAvailable: () => mockAssertWalletStorageAvailable()
  };
});

jest.mock('../front', () => ({
  putToStorage: jest.fn(async () => {}),
  fetchFromStorage: jest.fn(),
  onStorageChanged: jest.fn()
}));

jest.mock('lib/settings/constants', () => ({}));

// Non-guardian throughout: the standard signCallback dispatch path.
jest.mock('lib/miden/front/guardian-manager', () => ({
  isGuardianAccount: jest.fn(async () => false),
  getOrCreateMultisigService: jest.fn(),
  clearGuardianServiceFor: jest.fn()
}));

jest.mock('lib/miden/guardian', () => {
  const actual = jest.requireActual<typeof import('lib/miden/guardian')>('lib/miden/guardian');
  return {
    GUARDIAN_CANDIDATE_HOLD_MS: actual.GUARDIAN_CANDIDATE_HOLD_MS,
    PRIOR_CANDIDATE_CHECK_TIMEOUT_MS: actual.PRIOR_CANDIDATE_CHECK_TIMEOUT_MS,
    MultisigService: { buildColdMultisigService: jest.fn() }
  };
});

// The inline SW client leaf. After #260 nothing on the non-guardian send path may
// reach it directly — the proxy owns that branch — so its spy must stay untouched.
const mockInlineSendTransaction = jest.fn(async () => makeResult());
const mockGetMidenClient = jest.fn(async () => ({ sendTransaction: mockInlineSendTransaction }));
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
jest.mock('../sdk/miden-client', () => ({
  withWasmClientLock: jest.fn(async (fn: () => Promise<unknown>) => fn()),
  getMidenClient: (...a: unknown[]) => mockGetMidenClient(...(a as []))
}));

// The routing seam under test: the proxy's send leaf is a controllable spy that
// also EXERCISES the stage callback it is handed, so we can assert the stamps
// actually reach `setTransactionStage` (not merely that a function was passed).
const mockProxySendTransaction = jest.fn(async (..._a: unknown[]) => makeResult());
jest.mock('../back/miden-client-proxy', () => ({
  dispatchGuardianPipeline: jest.fn(),
  midenClientProxy: {
    syncState: jest.fn(async () => {}),
    getAccount: jest.fn(async () => null),
    waitForTransactionCommit: jest.fn(async () => {}),
    consumeNoteId: jest.fn(async () => makeResult()),
    swapTransaction: jest.fn(async () => makeResult()),
    newTransaction: jest.fn(async () => makeResult()),
    sendTransaction: (...a: unknown[]) => mockProxySendTransaction(...a)
  }
}));

// The stage stamps the callback writes; `setTransactionStage` is the real seam the
// generating-transaction screen reads through `stageTimestamps`. When
// `mockThrowOnStage` names a stage, that one row write REJECTS — the Dexie hiccup a
// stamp must survive.
const stamped: string[] = [];
// eslint-disable-next-line no-var
var mockThrowOnStage: string | null = null;
// When set, the write that records a submit crossing rejects, as an IndexedDB abort under contention does.
// eslint-disable-next-line no-var
var mockCrossingWriteFails = false;
jest.mock('./helper', () => {
  const actual = jest.requireActual('./helper');
  return {
    ...actual,
    recordSubmitCrossing: jest.fn(async (...a: unknown[]) => {
      if (mockCrossingWriteFails) throw new Error('IndexedDB transaction aborted');
      return actual.recordSubmitCrossing(...a);
    }),
    setTransactionStage: jest.fn(async (id: string, stage: string) => {
      if (mockThrowOnStage === stage) throw new Error(`dexie write blew up stamping '${stage}'`);
      stamped.push(`${id}:${stage}`);
    })
  };
});

// Offscreen API present, so the FLAG alone decides the route (inside the proxy).
jest.mock('../back/offscreen-prover', () => ({ isOffscreenAvailable: () => true }));

jest.mock('./complete', () => ({
  completeSendTransaction: jest.fn(async () => {}),
  completeConsumeTransaction: jest.fn(async () => {}),
  completeSwapTransaction: jest.fn(async () => {}),
  completeCustomTransaction: jest.fn(async () => {}),
  completeBridgedSendTransaction: jest.fn(async () => {}),
  completeEarnDepositTransaction: jest.fn(async () => {}),
  completeSwitchGuardianTransaction: jest.fn(async () => {}),
  completeReplaceHotKeyTransaction: jest.fn(async () => {}),
  completeUpdateProcedureThresholdTransaction: jest.fn(async () => {})
}));

jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const actual = jest.requireActual('../../../../__mocks__/wasmMock.js');
  return {
    ...actual,
    TransactionProver: {
      newLocalProver: jest.fn(() => 'local-prover'),
      newCallbackProver: jest.fn(() => 'callback-prover')
    },
    WasmWebClient: { createClient: jest.fn() }
  };
});

jest.mock('../sdk/native-prover-mobile', () => ({
  buildNativeProverCallback: jest.fn(() => async () => new Uint8Array())
}));

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isMobile: () => false
}));

// A checked write decides the chain fee before it runs.
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getVerificationBaseFee: jest.fn(async () => 0),
  refreshVerificationBaseFee: jest.fn(async () => 0)
}));

jest.mock('shared/logger', () => ({
  logger: { warning: jest.fn(), error: jest.fn(), info: jest.fn() }
}));

jest.mock('lib/miden/sdk/helpers', () => ({
  accountIdStringToSdk: (id: string) => ({ toString: () => `sdk-${id}` }),
  canonicalWalletAccountId: (id: string) => id,
  sameWalletAccountId: (a: string, b: string) => a === b
}));

jest.mock('lib/intercom', () => ({ getIntercom: () => ({ broadcast: jest.fn(), request: jest.fn() }) }));
jest.mock('lib/store', () => ({
  useWalletStore: { getState: () => ({ accounts: [], setLastCompletedTxHash: jest.fn() }) }
}));

/** A TransactionResult-like whose serialize() + executedTransaction() are stable. */
function makeResult() {
  return {
    executedTransaction: () => ({
      id: () => ({ toHex: () => 'exec-tx-hash' }),
      outputNotes: () => ({ notes: () => [] }),
      inputNotes: () => ({ notes: () => [] })
    }),
    serialize: () => new Uint8Array([7, 7, 7])
  };
}

const signCallback = jest.fn(async () => new Uint8Array([2]));
const provider = {
  getAccounts: async () => [] as unknown[],
  getPublicKeyForCommitment: async () => 'pk',
  signWord: async () => 'sig'
};

async function runSend(id: string) {
  const tx = {
    id,
    type: 'send',
    accountId: 'acc-1',
    secondaryAccountId: 'mtst1qrecipient',
    faucetId: 'faucet',
    amount: 1000n,
    noteType: 'public',
    status: ITransactionStatus.Queued,
    displayMessage: 'Queued',
    displayIcon: 'SEND',
    delegateTransaction: false,
    initiatedAt: Math.floor(Date.now() / 1000)
  };
  txStore.push({ ...tx });
  await generateTransaction(tx as never, signCallback, false, provider as never);
  return tx;
}

/** Invoke the stage callback the switch handed the proxy, as the staged pipeline
 * does, and report the stamps IT produced. The loop writes its own coarse stages
 * around the write (`syncing`, …), so the log is cleared first to isolate the
 * callback's contribution. */
async function driveStages(): Promise<string[]> {
  stamped.length = 0;
  const onStage = mockProxySendTransaction.mock.calls[0]![2] as (s: string) => Promise<void>;
  for (const stage of ['executing', 'proving', 'submitting']) {
    // eslint-disable-next-line no-await-in-loop
    await onStage(stage);
  }
  return stamped;
}

beforeEach(() => {
  jest.clearAllMocks();
  txStore.length = 0;
  stamped.length = 0;
  mockThrowOnStage = null;
  mockCrossingWriteFails = false;
  mockAssertWalletStorageAvailable.mockReset().mockResolvedValue(undefined);
  delete process.env.MIDEN_USE_OFFSCREEN_CLIENT;
});

afterEach(() => {
  delete process.env.MIDEN_USE_OFFSCREEN_CLIENT;
});

describe('non-guardian send → the stage callback reaches the proxy whatever the offscreen flag says (PR #524 × #260)', () => {
  it('flag OFF → one proxy call carrying (tx, signCallback, onStage); the stamps land on THIS row', async () => {
    const tx = await runSend('tx-send-flagoff');

    expect(mockProxySendTransaction).toHaveBeenCalledTimes(1);
    const [sentTx, sentSign, onStage] = mockProxySendTransaction.mock.calls[0]!;
    expect(sentTx).toBe(tx);
    expect(typeof sentSign).toBe('function');
    expect(sentSign).not.toBe(signCallback);
    signCallback.mockClear();
    const signed =
      typeof sentSign === 'function'
        ? Promise.resolve(Reflect.apply(sentSign, undefined, ['pk', 'aa']))
        : Promise.reject(new Error('expected a signer'));
    await expect(signed).rejects.toThrow();
    expect(signCallback).not.toHaveBeenCalled();
    expect(typeof onStage).toBe('function');
    // The callback is row-bound: every stamp it makes is keyed by this tx's id.
    expect(await driveStages()).toEqual([
      'tx-send-flagoff:executing',
      'tx-send-flagoff:proving',
      'tx-send-flagoff:submitting'
    ]);
    // The switch never forks to an inline leaf of its own.
    expect(mockGetMidenClient).not.toHaveBeenCalled();
    expect(mockInlineSendTransaction).not.toHaveBeenCalled();
  });

  it('the delegation is IDENTICAL with MIDEN_USE_OFFSCREEN_CLIENT=true — the switch must not branch on the flag', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const tx = await runSend('tx-send-flagon');

    // Flag ON is the ambient state of the SW build, and the switch must be blind to
    // it: exactly ONE proxy call, with the SAME arguments the flag-OFF case
    // asserted plus the submit gate the proxy uses only offscreen, and no second
    // flag-conditional branch anywhere near it.
    expect(mockProxySendTransaction).toHaveBeenCalledTimes(1);
    expect(mockProxySendTransaction.mock.calls[0]!).toHaveLength(4);
    const [sentTx, sentSign, onStage] = mockProxySendTransaction.mock.calls[0]!;
    expect(sentTx).toBe(tx);
    expect(typeof sentSign).toBe('function');
    expect(sentSign).not.toBe(signCallback);
    signCallback.mockClear();
    const signed =
      typeof sentSign === 'function'
        ? Promise.resolve(Reflect.apply(sentSign, undefined, ['pk', 'aa']))
        : Promise.reject(new Error('expected a signer'));
    await expect(signed).rejects.toThrow();
    expect(signCallback).not.toHaveBeenCalled();
    // The load-bearing assertion: a third argument EXISTS flag-ON. Without it the
    // per-step timings vanish on Chrome, silently.
    expect(typeof onStage).toBe('function');
    expect(await driveStages()).toEqual([
      'tx-send-flagon:executing',
      'tx-send-flagon:proving',
      'tx-send-flagon:submitting'
    ]);
    expect(mockGetMidenClient).not.toHaveBeenCalled();
  });

  it('flag OFF: a stamp whose row write REJECTS never fails the write — the inline SDK AWAITS this callback', async () => {
    // Flag-OFF the proxy hands this exact callback to
    // `MidenClientInterface.sendTransaction`, which does `await onStage?.('proving')`
    // between execute and prove. Model that faithfully: the leaf awaits each stamp,
    // so an unguarded rejection would propagate out of the send and Fail the row.
    mockThrowOnStage = 'proving';
    mockProxySendTransaction.mockImplementationOnce(async (..._a: unknown[]) => {
      const onStage = _a[2] as (s: string) => Promise<void>;
      await onStage('executing');
      await onStage('proving');
      await onStage('submitting');
      return makeResult();
    });

    await runSend('tx-send-throwing-stamp');

    // The write ran past the failed stamp to `submitting` and finished; the row is
    // not Failed. Only the one stamp is missing — a blank duration, never a
    // transaction.
    expect(stamped).toContain('tx-send-throwing-stamp:executing');
    expect(stamped).toContain('tx-send-throwing-stamp:submitting');
    expect(stamped).not.toContain('tx-send-throwing-stamp:proving');
    expect(txStore.find(r => r.id === 'tx-send-throwing-stamp')!.status).not.toBe(ITransactionStatus.Failed);
  });
});

describe('attempts (#1081)', () => {
  it('stamps a fresh attemptId at pickup and records the crossing under it, with its evidence', async () => {
    await runSend('tx-attempt');
    const row = txStore.find(r => r.id === 'tx-attempt');
    expect(typeof row?.attemptId).toBe('string');
    const onStage = mockProxySendTransaction.mock.calls[0]![2] as (s: string, d?: unknown) => Promise<void>;
    const id = `0x${'a'.repeat(64)}`;
    await onStage('submitting', { reliable: false, evidence: { transactionId: id } });
    expect(row?.mayHaveSubmitted).toBe(true);
    expect(row?.submitEvidence).toEqual([
      expect.objectContaining({ attemptId: row?.attemptId, source: 'stage', transactionId: id })
    ]);
  });

  it('gives every run its own attemptId', async () => {
    await runSend('tx-one');
    await runSend('tx-two');
    const ids = txStore.map(r => r.attemptId);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('an attempt that may have crossed is never invisible (#1081)', () => {
  const entriesOf = (id: string) => txStore.find(r => r.id === id)?.submitEvidence ?? [];

  it('offscreen: an untagged leaf failure leaves an evidence-less end entry', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    mockProxySendTransaction.mockRejectedValueOnce(new Error('sendTransaction: result decode failed'));
    await expect(runSend('tx-end')).rejects.toThrow('result decode failed');
    expect(entriesOf('tx-end')).toEqual([expect.objectContaining({ source: 'end' })]);
  });

  it('offscreen: an untagged execute failure leaves an end entry marked as an execute', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    proxyMock().newTransaction.mockRejectedValueOnce(new Error('newTransaction: result decode failed'));
    await expect(runRow({ id: 'tx-exec-end', type: 'execute', requestBytes: new Uint8Array([1]) })).rejects.toThrow(
      'result decode failed'
    );
    expect(entriesOf('tx-exec-end')).toEqual([expect.objectContaining({ source: 'end', fromExecute: true })]);
  });

  it('offscreen: a tagged failure leaves none', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const { markErrorBeforeSubmit } = jest.requireActual('../sdk/sdk-error-code');
    mockProxySendTransaction.mockRejectedValueOnce(markErrorBeforeSubmit(new Error('vault slot missing')));
    await expect(runSend('tx-pre')).rejects.toThrow('vault slot missing');
    expect(entriesOf('tx-pre')).toEqual([]);
  });

  it('in realm: a stamp-free failure leaves none', async () => {
    mockProxySendTransaction.mockRejectedValueOnce(new Error('prover exploded'));
    await expect(runSend('tx-inline')).rejects.toThrow('prover exploded');
    expect(entriesOf('tx-inline')).toEqual([]);
  });

  it('a kill or the indefinite outcome is left to its own route', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const { WasmClientPoisonedError } = jest.requireActual('../sdk/wasm-client-poison');
    mockProxySendTransaction.mockRejectedValueOnce(new WasmClientPoisonedError('watchdog', new Error('x')));
    await expect(runSend('tx-kill')).rejects.toThrow();
    mockProxySendTransaction.mockRejectedValueOnce(
      new Error(`submission of transaction 0x${'a'.repeat(64)} came back without a definite outcome`)
    );
    await expect(runSend('tx-unknown')).rejects.toThrow();
    expect(entriesOf('tx-kill')).toEqual([]);
    expect(entriesOf('tx-unknown')).toEqual([]);
  });
});

async function runRow(row: Record<string, unknown>) {
  const tx = {
    status: ITransactionStatus.Queued,
    displayMessage: 'Queued',
    displayIcon: 'DEFAULT',
    delegateTransaction: false,
    initiatedAt: Math.floor(Date.now() / 1000),
    accountId: 'acc-1',
    ...row
  };
  txStore.push({ ...tx });
  await generateTransaction(tx as never, signCallback, false, provider as never);
}

const proxyMock = () => jest.requireMock('../back/miden-client-proxy').midenClientProxy;

describe('which dispatches carry a stamp (#1081)', () => {
  it.each<[string, Record<string, unknown>, 'consumeNoteId' | 'swapTransaction' | 'newTransaction', number, boolean]>([
    ['a claim', { id: 'c', type: 'consume', noteId: 'n', noteIds: ['n'] }, 'consumeNoteId', 2, true],
    [
      'a prepared zero-fill PSWAP reclaim',
      {
        id: 'cr',
        type: 'consume',
        noteId: 'zero-fill-tip',
        noteIds: ['zero-fill-tip'],
        requestBytes: new Uint8Array([1]),
        extraInputs: { swapOrderTxId: 'swap-row', swapSettleKind: 'reclaim' }
      },
      'newTransaction',
      4,
      true
    ],
    [
      'a rotation-funding claim',
      { id: 'cf', type: 'consume', noteId: 'n', noteIds: ['n'], rotationFunding: true },
      'consumeNoteId',
      2,
      false
    ],
    [
      'a swap',
      {
        id: 's',
        type: 'swap',
        faucetId: 'f',
        amount: 1n,
        extraInputs: { requestedFaucetId: 'g', requestedAmount: 2n }
      },
      'swapTransaction',
      2,
      true
    ],
    ['a dApp execute', { id: 'e', type: 'execute', requestBytes: new Uint8Array([1]) }, 'newTransaction', 4, true],
    [
      'an Agglayer bridge',
      {
        id: 'b',
        type: 'bridged-send',
        requestBytes: new Uint8Array([1]),
        approvedOutputNoteIds: ['note:recorded'],
        extraInputs: { provider: 'agglayer' }
      },
      'newTransaction',
      4,
      true
    ],
    [
      'an Epoch bridge',
      {
        id: 'p',
        type: 'bridged-send',
        requestBytes: new Uint8Array([1]),
        approvedOutputNoteIds: ['note:recorded'],
        extraInputs: { provider: 'epoch' }
      },
      'newTransaction',
      4,
      false
    ],
    [
      'a legacy bridge with no stored provider',
      {
        id: 'legacy',
        type: 'bridged-send',
        requestBytes: new Uint8Array([1]),
        approvedOutputNoteIds: ['note:recorded']
      },
      'newTransaction',
      4,
      false
    ]
  ])('%s', async (_label, row, leaf, stampIndex, stamped) => {
    await runRow(row);
    const call = proxyMock()[leaf].mock.calls[0];
    expect(typeof call[stampIndex] === 'function').toBe(stamped);
  });
});

// Offscreen, a single-key send, swap or custom write submits only once the gate its call carries recorded the
// 'submitting' crossing, so a stamp the bus would drop cannot leave an attempt that crossed with no record (#1081).
describe('which dispatches carry a submit gate (#1081)', () => {
  const swapRow = {
    type: 'swap',
    faucetId: 'f',
    amount: 1n,
    extraInputs: { requestedFaucetId: 'g', requestedAmount: 2n }
  };
  it.each<[string, Record<string, unknown>, string, number, boolean]>([
    ['a claim', { id: 'gc', type: 'consume', noteId: 'n', noteIds: ['n'] }, 'consumeNoteId', 3, false],
    [
      'a prepared zero-fill PSWAP reclaim',
      {
        id: 'gcr',
        type: 'consume',
        noteId: 'zero-fill-tip',
        noteIds: ['zero-fill-tip'],
        requestBytes: new Uint8Array([1]),
        extraInputs: { swapOrderTxId: 'swap-row', swapSettleKind: 'reclaim' }
      },
      'newTransaction',
      5,
      true
    ],
    [
      'a send',
      { id: 'gsend', type: 'send', secondaryAccountId: 'r', faucetId: 'f', amount: 1n, noteType: 'public' },
      'sendTransaction',
      3,
      true
    ],
    ['a swap', { id: 'gs', ...swapRow }, 'swapTransaction', 3, true],
    ['a dApp execute', { id: 'ge', type: 'execute', requestBytes: new Uint8Array([1]) }, 'newTransaction', 5, true],
    [
      'an Agglayer bridge',
      {
        id: 'gb',
        type: 'bridged-send',
        requestBytes: new Uint8Array([1]),
        approvedOutputNoteIds: ['note:recorded'],
        extraInputs: { provider: 'agglayer' }
      },
      'newTransaction',
      5,
      true
    ],
    [
      'an Epoch bridge',
      {
        id: 'gp',
        type: 'bridged-send',
        requestBytes: new Uint8Array([1]),
        approvedOutputNoteIds: ['note:recorded'],
        extraInputs: { provider: 'epoch' }
      },
      'newTransaction',
      5,
      false
    ]
  ])('%s', async (_label, row, leaf, gateIndex, gated) => {
    await runRow(row);
    const calls = leaf === 'sendTransaction' ? mockProxySendTransaction.mock.calls : proxyMock()[leaf].mock.calls;
    expect(typeof calls[0][gateIndex] === 'function').toBe(gated);
  });

  const evidence = { transactionId: `0x${'b'.repeat(64)}`, outputNoteIds: [`0x${'c'.repeat(64)}`] };
  type Gate = (evidence?: unknown) => Promise<boolean>;

  it('records the crossing with its evidence before it answers yes, and answers no once the write settled', async () => {
    let gate: Gate | undefined;
    let answer: unknown = 'no gate';
    let entriesAtAnswer: unknown;
    mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
      if (typeof a[3] === 'function') {
        gate = a[3] as Gate;
        answer = await gate(evidence);
        entriesAtAnswer = txStore.find(r => r.id === 'tx-gate')?.submitEvidence;
      }
      return makeResult();
    });

    await runSend('tx-gate');

    const row = txStore.find(r => r.id === 'tx-gate')!;
    expect(answer).toBe(true);
    expect(entriesAtAnswer).toEqual([
      expect.objectContaining({ attemptId: row.attemptId, source: 'stage', ...evidence })
    ]);
    expect(row.mayHaveSubmitted).toBe(true);
    expect(await gate!(evidence)).toBe(false);
    expect(row.submitEvidence).toHaveLength(1);
  });

  it('stays shut when the crossing write fails, so the write submits nothing and leaves no entry', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    mockCrossingWriteFails = true;
    const { markErrorBeforeSubmit, SubmitCrossingUnrecordedError } = jest.requireActual('../sdk/sdk-error-code');
    const { readSubmitGateRecordFailureReason } = jest.requireActual('lib/telemetry/offscreen-guardian-diagnostics');
    let refusal: unknown;
    let submitted = false;
    mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
      const gate = a[3];
      // A call with no gate is the fire-and-forget stamp, whose loss the offscreen leaf never sees.
      if (typeof gate !== 'function') {
        submitted = true;
        return makeResult();
      }
      refusal = await (gate as Gate)(evidence).catch((error: unknown) => error);
      // As the proxy rebuilds the offscreen leaf's refusal: tagged as before its submit.
      throw markErrorBeforeSubmit(new Error("Offscreen call 'sendTransaction' failed: offscreen submit gate refused"));
    });

    await expect(runSend('tx-gate-shut')).rejects.toThrow('offscreen submit gate refused');

    const row = txStore.find(r => r.id === 'tx-gate-shut')!;
    expect(submitted).toBe(false);
    expect(refusal).toBeInstanceOf(SubmitCrossingUnrecordedError);
    expect(readSubmitGateRecordFailureReason(refusal)).toBe('crossing_write_failed');
    expect(row.submitEvidence ?? []).toEqual([]);
    expect(row.mayHaveSubmitted).toBeUndefined();
  });

  it('tags storage_unavailable and preserves retainWalletTransfer tags inside SubmitCrossingUnrecordedError', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const { markErrorBeforeSubmit, SubmitCrossingUnrecordedError } = jest.requireActual('../sdk/sdk-error-code');
    const { markSubmitGateRecordFailure, readSubmitGateRecordFailureReason } = jest.requireActual(
      'lib/telemetry/offscreen-guardian-diagnostics'
    );
    const storageHealth = await import('../storage-health');
    const storageRecovery = await import('../back/storage-recovery');

    mockAssertWalletStorageAvailable.mockRejectedValueOnce(new storageHealth.WalletStorageUnavailableError());
    let storageRefusal: unknown;
    mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
      const gate = a[3] as Gate;
      storageRefusal = await gate(evidence).catch((error: unknown) => error);
      throw markErrorBeforeSubmit(new Error('gate refused'));
    });
    await expect(runSend('tx-gate-storage')).rejects.toThrow('gate refused');
    expect(storageRefusal).toBeInstanceOf(SubmitCrossingUnrecordedError);
    expect(readSubmitGateRecordFailureReason(storageRefusal)).toBe('storage_unavailable');

    const retainErr = new storageHealth.WalletStorageUnavailableError();
    markSubmitGateRecordFailure(retainErr, 'retain_row_unmarked');
    jest.mocked(storageRecovery.retainWalletTransfer).mockRejectedValueOnce(retainErr);
    let retainRefusal: unknown;
    mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
      const gate = a[3] as Gate;
      retainRefusal = await gate(evidence).catch((error: unknown) => error);
      throw markErrorBeforeSubmit(new Error('gate refused'));
    });
    await expect(runSend('tx-gate-retain')).rejects.toThrow('gate refused');
    expect(retainRefusal).toBeInstanceOf(SubmitCrossingUnrecordedError);
    expect(readSubmitGateRecordFailureReason(retainRefusal)).toBe('retain_row_unmarked');

    mockAssertWalletStorageAvailable
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new storageHealth.WalletStorageUnavailableError());
    let postRetainRefusal: unknown;
    mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
      const gate = a[3] as Gate;
      postRetainRefusal = await gate(evidence).catch((error: unknown) => error);
      throw markErrorBeforeSubmit(new Error('gate refused'));
    });
    await expect(runSend('tx-gate-post-retain')).rejects.toThrow('gate refused');
    expect(postRetainRefusal).toBeInstanceOf(SubmitCrossingUnrecordedError);
    expect(readSubmitGateRecordFailureReason(postRetainRefusal)).toBe('storage_unavailable');
  });

  it('drains in-flight submitGate work in finally on normal completion and awaits tracked external handlers (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const realWhereImpl = jest.mocked(Repo.transactions.where).getMockImplementation()!;
    let stampStarted!: () => void;
    const enteredStamp = new Promise<void>(resolve => {
      stampStarted = resolve;
    });
    let releaseStamp!: () => void;
    const parkedStamp = new Promise<void>(resolve => {
      releaseStamp = resolve;
    });
    let parked = false;
    jest.mocked(Repo.transactions.where).mockImplementation(((query: { id: string }) => {
      const inner = realWhereImpl(query) as unknown as {
        modify: (fn: (tx: Record<string, unknown>) => unknown) => Promise<unknown>;
        first: () => Promise<unknown>;
      };
      return {
        ...inner,
        modify: async (fn: (tx: Record<string, unknown>) => unknown) => {
          const current = (await inner.first()) as Record<string, unknown> | undefined;
          if (!parked && current) {
            const probe = {
              ...current,
              submitEvidence: Array.isArray(current.submitEvidence) ? [...current.submitEvidence] : undefined
            };
            fn(probe);
            if ((probe.submitEvidence as Array<{ source?: string }> | undefined)?.some(e => e.source === 'stage')) {
              parked = true;
              stampStarted();
              await parkedStamp;
            }
          }
          return inner.modify(fn);
        }
      };
    }) as never);

    let pendingGate: Promise<boolean> | undefined;
    let releaseHandler!: () => void;
    const parkedHandler = new Promise<void>(resolve => {
      releaseHandler = resolve;
    });
    mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
      const gate = a[3] as Gate & { track?: (run: Promise<unknown>) => void };
      gate.track?.(parkedHandler);
      pendingGate = gate(evidence);
      await enteredStamp;
      return makeResult();
    });

    try {
      let runSettled = false;
      const run = runSend('tx-gate-finally-drain').then(
        () => {
          runSettled = true;
        },
        () => {
          runSettled = true;
        }
      );
      await enteredStamp;
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(runSettled).toBe(false);

      jest.mocked(Repo.transactions.where).mockImplementation(realWhereImpl);
      releaseStamp();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(runSettled).toBe(false);

      releaseHandler();
      await run;
      expect(await pendingGate).toBe(false);
      const finallyRow = txStore.find(r => r.id === 'tx-gate-finally-drain')!;
      expect(finallyRow.mayHaveSubmitted).toBeUndefined();
      expect(finallyRow.submitEvidence).toEqual([
        expect.objectContaining({ source: 'stage', preSubmitEnd: true, raisedFlag: true })
      ]);
    } finally {
      jest.mocked(Repo.transactions.where).mockImplementation(realWhereImpl);
      releaseStamp?.();
      releaseHandler?.();
    }
  });

  it('keeps opened true and omits preSubmitKill when failClosed hits a failing retireCrossing DB write (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const { isKilledBeforeSubmit } = jest.requireActual('../sdk/sdk-error-code');
    const { OperationAbortedError } = jest.requireActual('../back/offscreen-codec');
    const realWhereImpl = jest.mocked(Repo.transactions.where).getMockImplementation()!;
    let gateOpened = false;
    let retirementAttempted = false;
    jest.mocked(Repo.transactions.where).mockImplementation(((query: { id: string }) => {
      const inner = realWhereImpl(query) as unknown as {
        modify: (fn: (tx: Record<string, unknown>) => unknown) => Promise<unknown>;
        first: () => Promise<unknown>;
      };
      return {
        ...inner,
        modify: async (fn: (tx: Record<string, unknown>) => unknown) => {
          const current = (await inner.first()) as Record<string, unknown> | undefined;
          const probe: Record<string, unknown> = current
            ? {
                ...current,
                submitEvidence: Array.isArray(current.submitEvidence)
                  ? current.submitEvidence.map(entry => ({ ...(entry as Record<string, unknown>) }))
                  : undefined
              }
            : {};
          fn(probe);
          if (
            gateOpened &&
            (probe.submitEvidence as Array<{ preSubmitEnd?: boolean }> | undefined)?.some(e => e.preSubmitEnd === true)
          ) {
            retirementAttempted = true;
            throw new Error('QuotaExceededError during failClosed retirement');
          }
          return inner.modify(fn);
        }
      };
    }) as never);

    try {
      mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
        const gate = a[3] as Gate & { failClosed?: () => Promise<void> };
        expect(await gate(evidence)).toBe(true);
        gateOpened = true;
        await gate.failClosed?.();
        throw new OperationAbortedError('op-failclosed-db-reject', 'deadline');
      });

      const caught = await runSend('tx-failclosed-db-reject').catch((err: unknown) => err);
      expect(retirementAttempted).toBe(true);
      expect(isKilledBeforeSubmit(caught)).toBe(false);
      const row = txStore.find(r => r.id === 'tx-failclosed-db-reject')!;
      expect(row.mayHaveSubmitted).toBe(true);
      expect(row.submitEvidence).toEqual([expect.objectContaining({ source: 'stage', raisedFlag: true })]);
    } finally {
      jest.mocked(Repo.transactions.where).mockImplementation(realWhereImpl);
    }
  });

  it('keeps opened true and omits preSubmitKill when settled gate finishes stamp while retireCrossing throws (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const { isKilledBeforeSubmit } = jest.requireActual('../sdk/sdk-error-code');
    const { OperationAbortedError } = jest.requireActual('../back/offscreen-codec');
    const realWhereImpl = jest.mocked(Repo.transactions.where).getMockImplementation()!;
    let stampStarted!: () => void;
    const enteredStamp = new Promise<void>(resolve => {
      stampStarted = resolve;
    });
    let releaseStamp!: () => void;
    const parkedStamp = new Promise<void>(resolve => {
      releaseStamp = resolve;
    });
    let parked = false;
    let failRetire = false;
    let retirementAttempted = false;
    jest.mocked(Repo.transactions.where).mockImplementation(((query: { id: string }) => {
      const inner = realWhereImpl(query) as unknown as {
        modify: (fn: (tx: Record<string, unknown>) => unknown) => Promise<unknown>;
        first: () => Promise<unknown>;
      };
      return {
        ...inner,
        modify: async (fn: (tx: Record<string, unknown>) => unknown) => {
          const current = (await inner.first()) as Record<string, unknown> | undefined;
          const probe: Record<string, unknown> = current
            ? {
                ...current,
                submitEvidence: Array.isArray(current.submitEvidence)
                  ? current.submitEvidence.map(entry => ({ ...(entry as Record<string, unknown>) }))
                  : undefined
              }
            : {};
          fn(probe);
          if (
            failRetire &&
            (probe.submitEvidence as Array<{ preSubmitEnd?: boolean }> | undefined)?.some(e => e.preSubmitEnd === true)
          ) {
            retirementAttempted = true;
            throw new Error('QuotaExceededError during late-stamp retirement');
          }
          if (!parked && current) {
            if ((probe.submitEvidence as Array<{ source?: string }> | undefined)?.some(e => e.source === 'stage')) {
              parked = true;
              stampStarted();
              await parkedStamp;
            }
          }
          return inner.modify(fn);
        }
      };
    }) as never);

    let pendingGate: Promise<boolean> | undefined;
    mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
      const gate = a[3] as Gate;
      pendingGate = gate(evidence);
      await enteredStamp;
      failRetire = true;
      throw new OperationAbortedError('op-late-stamp-retire-fail', 'deadline');
    });

    try {
      const sendPromise = runSend('tx-late-stamp-retire-fail').catch((err: unknown) => err);
      await enteredStamp;
      await new Promise(resolve => setTimeout(resolve, 10));
      releaseStamp();
      const caught = await sendPromise;
      expect(await pendingGate).toBe(false);
      expect(retirementAttempted).toBe(true);
      expect(isKilledBeforeSubmit(caught)).toBe(false);
      const row = txStore.find(r => r.id === 'tx-late-stamp-retire-fail')!;
      expect(row.mayHaveSubmitted).toBe(true);
      expect(row.submitEvidence).toEqual([expect.objectContaining({ source: 'stage', raisedFlag: true })]);
    } finally {
      jest.mocked(Repo.transactions.where).mockImplementation(realWhereImpl);
      releaseStamp?.();
    }
  });

  it('settles synchronously before recordLeafEnd and retires late crossings on pre-open offscreen failure (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const { hasErrorBeforeSubmit, markErrorBeforeSubmit } = jest.requireActual('../sdk/sdk-error-code');
    let capturedGate: Gate | undefined;
    let settledDuringRecordLeafEnd: boolean | undefined;
    const realWhere = jest.mocked(Repo.transactions.where).getMockImplementation()!;
    jest.mocked(Repo.transactions.where).mockImplementation(((query: { id: string }) => {
      const inner = realWhere(query) as unknown as {
        modify: (fn: (tx: Record<string, unknown>) => unknown) => Promise<unknown>;
        first: () => Promise<unknown>;
      };
      return {
        ...inner,
        modify: async (fn: (tx: Record<string, unknown>) => unknown) => {
          if (query.id === 'tx-gate-preopen' && capturedGate && settledDuringRecordLeafEnd === undefined) {
            settledDuringRecordLeafEnd = !(await capturedGate(evidence));
          }
          return inner.modify(fn);
        }
      };
    }) as never);
    try {
      mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
        capturedGate = a[3] as Gate;
        throw new Error('pre-open bus failure');
      });

      await expect(runSend('tx-gate-preopen')).rejects.toThrow('pre-open bus failure');
      expect(settledDuringRecordLeafEnd).toBe(true);
      expect(txStore.find(r => r.id === 'tx-gate-preopen')?.submitEvidence).toEqual([
        expect.objectContaining({ source: 'end' })
      ]);

      let taggedGate: Gate | undefined;
      mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
        taggedGate = a[3] as Gate;
        throw markErrorBeforeSubmit(new Error('tagged pre-open failure'));
      });
      const caught = await runSend('tx-gate-tagged-preopen').catch((error: unknown) => error);
      expect(hasErrorBeforeSubmit(caught)).toBe(true);
      expect(await taggedGate!(evidence)).toBe(false);
      expect(txStore.find(r => r.id === 'tx-gate-tagged-preopen')?.submitEvidence).toBeUndefined();
    } finally {
      jest.mocked(Repo.transactions.where).mockImplementation(realWhere);
    }

    const realWhereImpl = jest.mocked(Repo.transactions.where).getMockImplementation()!;
    let stampStarted!: () => void;
    const enteredStamp = new Promise<void>(resolve => {
      stampStarted = resolve;
    });
    let releaseStamp!: () => void;
    const parkedStamp = new Promise<void>(resolve => {
      releaseStamp = resolve;
    });
    let parked = false;
    jest.mocked(Repo.transactions.where).mockImplementation(((query: { id: string }) => {
      const inner = realWhereImpl(query) as unknown as {
        modify: (fn: (tx: Record<string, unknown>) => unknown) => Promise<unknown>;
        first: () => Promise<unknown>;
      };
      return {
        ...inner,
        modify: async (fn: (tx: Record<string, unknown>) => unknown) => {
          const current = (await inner.first()) as Record<string, unknown> | undefined;
          if (!parked && current) {
            const probe = {
              ...current,
              submitEvidence: Array.isArray(current.submitEvidence) ? [...current.submitEvidence] : undefined
            };
            fn(probe);
            if ((probe.submitEvidence as Array<{ source?: string }> | undefined)?.some(e => e.source === 'stage')) {
              parked = true;
              stampStarted();
              await parkedStamp;
            }
          }
          return inner.modify(fn);
        }
      };
    }) as never);

    let pendingGate: Promise<boolean> | undefined;
    mockProxySendTransaction.mockImplementationOnce(async (...a: unknown[]) => {
      pendingGate = (a[3] as Gate)(evidence);
      await enteredStamp;
      throw markErrorBeforeSubmit(new Error('pre-open settle while stamp awaits Dexie'));
    });

    try {
      let runSettled = false;
      const run = runSend('tx-gate-late-stamp').then(
        () => {
          runSettled = true;
        },
        () => {
          runSettled = true;
        }
      );
      await enteredStamp;
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(runSettled).toBe(false);
      jest.mocked(Repo.transactions.where).mockImplementation(realWhereImpl);
      releaseStamp();
      await run;
      expect(await pendingGate).toBe(false);

      const rowLate = txStore.find(r => r.id === 'tx-gate-late-stamp')!;
      expect(rowLate.mayHaveSubmitted).toBeUndefined();
      expect(rowLate.submitEvidence).toEqual([
        expect.objectContaining({ source: 'stage', preSubmitEnd: true, raisedFlag: true })
      ]);
      expect(rowLate.submitEvidence).toHaveLength(1);
    } finally {
      jest.mocked(Repo.transactions.where).mockImplementation(realWhereImpl);
      releaseStamp?.();
    }
  });

  it('keeps ungated consumeNoteId crossings untouched outside offscreenSubmitGate (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const proxy = jest.requireMock('../back/miden-client-proxy').midenClientProxy as {
      consumeNoteId: jest.Mock;
    };
    proxy.consumeNoteId.mockImplementationOnce(
      async (_tx: unknown, _signer: unknown, stamp?: (s: string) => Promise<void>) => {
        await stamp?.('submitting');
        throw new Error('apply failed after submit');
      }
    );

    const tx = {
      id: 'tx-ungated-consume',
      type: 'consume',
      noteId: 'n1',
      noteIds: ['n1'],
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      displayMessage: 'Queued',
      displayIcon: 'DEFAULT',
      delegateTransaction: false,
      initiatedAt: Math.floor(Date.now() / 1000)
    };
    txStore.push({ ...tx });
    await generateTransaction(tx as never, signCallback, false, provider as never).catch(() => undefined);

    const row = txStore.find(r => r.id === 'tx-ungated-consume')!;
    expect(row.mayHaveSubmitted).toBe(true);
    expect(row.submitEvidence).toEqual([expect.objectContaining({ source: 'stage', raisedFlag: true })]);
    expect((row.submitEvidence as Array<{ preSubmitEnd?: boolean }>)[0]?.preSubmitEnd).toBeUndefined();
  });

  it('keeps ungated consumeNoteId kills as unconfirmed kill evidence (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const proxy = jest.requireMock('../back/miden-client-proxy').midenClientProxy as {
      consumeNoteId: jest.Mock;
    };
    proxy.consumeNoteId.mockRejectedValueOnce(new OperationAbortedError('op-consume-kill', 'deadline'));

    const tx = {
      id: 'tx-ungated-consume-kill',
      type: 'consume',
      noteId: 'n1',
      noteIds: ['n1'],
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      displayMessage: 'Queued',
      displayIcon: 'DEFAULT',
      delegateTransaction: false,
      initiatedAt: Math.floor(Date.now() / 1000)
    };
    txStore.push({ ...tx });
    const consumeKill = await generateTransaction(tx as never, signCallback, false, provider as never).catch(e => e);
    const liveConsume = txStore.find(r => r.id === 'tx-ungated-consume-kill')!;
    await cancelTransactionAfterPipelineStopped(
      liveConsume as never,
      consumeKill,
      liveConsume.attemptId as string | undefined
    );

    const row = txStore.find(r => r.id === 'tx-ungated-consume-kill')!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.mayHaveSubmitted).toBeUndefined();
    expect((row as unknown as ITransaction & { preSubmitKill?: true }).preSubmitKill).toBeUndefined();
    expect(row.submitEvidence).toEqual([expect.objectContaining({ source: 'kill' })]);
  });

  it('marks offscreen-gated execute pre-submit kills as preSubmitKill without kill evidence (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const proxy = jest.requireMock('../back/miden-client-proxy').midenClientProxy as {
      newTransaction: jest.Mock;
    };
    proxy.newTransaction.mockRejectedValueOnce(new OperationAbortedError('op-exec-kill', 'deadline'));

    const tx = {
      id: 'tx-gated-exec-kill',
      type: 'execute',
      requestBytes: new Uint8Array([1, 2, 3]),
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      displayMessage: 'Queued',
      displayIcon: 'DEFAULT',
      delegateTransaction: false,
      initiatedAt: Math.floor(Date.now() / 1000)
    };
    txStore.push({ ...tx });
    const execKill = await generateTransaction(tx as never, signCallback, false, provider as never).catch(e => e);
    const liveExec = txStore.find(r => r.id === 'tx-gated-exec-kill')!;
    await cancelTransactionAfterPipelineStopped(liveExec as never, execKill, liveExec.attemptId as string | undefined);

    const row = txStore.find(r => r.id === 'tx-gated-exec-kill')!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.error).toBe(TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR);
    expect(row.mayHaveSubmitted).toBeUndefined();
    expect((row as unknown as ITransaction & { preSubmitKill?: true }).preSubmitKill).toBe(true);
    expect(row.cancelledInFlightAt).toBeUndefined();
    expect(row.submitEvidence ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ source: 'kill' })]));
  });

  it('marks prepared consume zero-fill pre-submit kills as preSubmitKill (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const proxy = jest.requireMock('../back/miden-client-proxy').midenClientProxy as {
      newTransaction: jest.Mock;
    };
    proxy.newTransaction.mockRejectedValueOnce(new OperationAbortedError('op-reclaim-kill', 'deadline'));

    const tx = {
      id: 'tx-gated-reclaim-kill',
      type: 'consume',
      noteId: 'zero-fill-tip',
      noteIds: ['zero-fill-tip'],
      requestBytes: new Uint8Array([1]),
      extraInputs: { swapOrderTxId: 'swap-row', swapSettleKind: 'reclaim' },
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      displayMessage: 'Queued',
      displayIcon: 'DEFAULT',
      delegateTransaction: false,
      initiatedAt: Math.floor(Date.now() / 1000)
    };
    txStore.push({ ...tx });
    const killErr = await generateTransaction(tx as never, signCallback, false, provider as never).catch(e => e);
    const live = txStore.find(r => r.id === 'tx-gated-reclaim-kill')!;
    await cancelTransactionAfterPipelineStopped(live as never, killErr, live.attemptId as string | undefined);

    const row = txStore.find(r => r.id === 'tx-gated-reclaim-kill')!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.error).toBe(TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR);
    expect((row as unknown as ITransaction & { preSubmitKill?: true }).preSubmitKill).toBe(true);
    expect(row.submitEvidence ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ source: 'kill' })]));
  });

  it('keeps ungated consumeNoteId evicted inside the leaf as kill evidence rather than preSubmitKill (#2325)', async () => {
    process.env.MIDEN_USE_OFFSCREEN_CLIENT = 'true';
    const proxy = jest.requireMock('../back/miden-client-proxy').midenClientProxy as {
      consumeNoteId: jest.Mock;
    };
    const evicted = new WasmClientPoisonedError('watchdog', new Error('inside consume leaf'));
    markLockEvictedError(evicted);
    proxy.consumeNoteId.mockRejectedValueOnce(evicted);

    const tx = {
      id: 'tx-ungated-consume-evict',
      type: 'consume',
      noteId: 'n1',
      noteIds: ['n1'],
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      displayMessage: 'Queued',
      displayIcon: 'DEFAULT',
      delegateTransaction: false,
      initiatedAt: Math.floor(Date.now() / 1000)
    };
    txStore.push({ ...tx });
    const killErr = await generateTransaction(tx as never, signCallback, false, provider as never).catch(e => e);
    const live = txStore.find(r => r.id === 'tx-ungated-consume-evict')!;
    await cancelTransactionAfterPipelineStopped(live as never, killErr, live.attemptId as string | undefined);

    const row = txStore.find(r => r.id === 'tx-ungated-consume-evict')!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect((row as unknown as ITransaction & { preSubmitKill?: true }).preSubmitKill).toBeUndefined();
    expect(row.submitEvidence).toEqual([expect.objectContaining({ source: 'kill' })]);
  });

  it('marks pre-leaf non-guardian lock eviction before execute leaf as preSubmitKill without kill evidence (#2325)', async () => {
    const evicted = new WasmClientPoisonedError('watchdog', new Error('pre-leaf lock eviction'));
    markLockEvictedError(evicted);
    mockGetMidenClient.mockRejectedValueOnce(evicted);

    const tx = {
      id: 'tx-preleaf-exec-evict',
      type: 'execute',
      requestBytes: new Uint8Array([1, 2, 3]),
      approvedEffects: { summary: { removed: [], created: [] } },
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      displayMessage: 'Queued',
      displayIcon: 'DEFAULT',
      delegateTransaction: false,
      initiatedAt: Math.floor(Date.now() / 1000)
    };
    txStore.push({ ...tx });
    const killErr = await generateTransaction(tx as never, signCallback, false, provider as never).catch(e => e);
    const live = txStore.find(r => r.id === 'tx-preleaf-exec-evict')!;
    await cancelTransactionAfterPipelineStopped(live as never, killErr, live.attemptId as string | undefined);

    const row = txStore.find(r => r.id === 'tx-preleaf-exec-evict')!;
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.error).toBe(TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR);
    expect((row as unknown as ITransaction & { preSubmitKill?: true }).preSubmitKill).toBe(true);
    expect(row.submitEvidence ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ source: 'kill' })]));
  });
});

describe('the cold-start sweep against a row the real writer moved to GeneratingTransaction (#1202)', () => {
  /** Holds the next proxy send open until `release`, which is safe to call before the send gets there. */
  function holdNextProxySend() {
    let markReached!: () => void;
    const reached = new Promise<void>(resolve => (markReached = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    mockProxySendTransaction.mockImplementationOnce(async () => {
      markReached();
      await released;
      return makeResult();
    });
    return { reached, release };
  }

  it('spares the row this session is sending and fails an orphan stamped before the session, in one sweep', async () => {
    const send = holdNextProxySend();
    const sending = runSend('tx-live');
    try {
      await Promise.race([
        send.reached,
        sending.then(() => {
          throw new Error('send settled before reaching the proxy');
        })
      ]);
      const reachedAt = Math.floor(Date.now() / 1000);

      const live = txStore.find(r => r.id === 'tx-live')!;
      expect(live.status).toBe(ITransactionStatus.GeneratingTransaction);
      expect(Number.isInteger(live.processingStartedAt)).toBe(true);
      // Both bounds pin the unit: a milliseconds stamp clears the lower one and would spare every earlier row.
      expect(live.processingStartedAt).toBeGreaterThanOrEqual(SESSION_STARTED_AT);
      expect(live.processingStartedAt).toBeLessThanOrEqual(reachedAt);

      txStore.push({
        id: 'tx-orphan',
        type: 'send',
        accountId: 'acc-1',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: SESSION_STARTED_AT - 10,
        processingStartedAt: SESSION_STARTED_AT - 1
      });
      jest
        .mocked(Repo.transactions.filter)
        .mockImplementationOnce(pred => ({ toArray: async () => txStore.filter(row => pred(row as never)) }) as never);
      const liveBefore = { ...live };

      await failInterruptedTransactions();

      expect(live).toEqual(liveBefore);
      expect(txStore.find(r => r.id === 'tx-orphan')!.status).toBe(ITransactionStatus.Failed);
    } finally {
      send.release();
    }
    await sending;
  });

  it('spares the row this realm is sending even when the clock stepped back before its stamp', async () => {
    const send = holdNextProxySend();
    const clockStepped = jest.spyOn(Date, 'now').mockReturnValue((SESSION_STARTED_AT - 5) * 1000);
    const sending = runSend('tx-live-clock-stepped-back');
    try {
      try {
        await Promise.race([
          send.reached,
          sending.then(() => {
            throw new Error('send settled before reaching the proxy');
          })
        ]);
      } finally {
        clockStepped.mockRestore();
      }

      const live = txStore.find(r => r.id === 'tx-live-clock-stepped-back')!;
      expect(live.status).toBe(ITransactionStatus.GeneratingTransaction);
      expect(live.processingStartedAt).toBe(SESSION_STARTED_AT - 5);

      txStore.push({
        id: 'tx-orphan',
        type: 'send',
        accountId: 'acc-1',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: SESSION_STARTED_AT - 10,
        processingStartedAt: SESSION_STARTED_AT - 1
      });
      jest
        .mocked(Repo.transactions.filter)
        .mockImplementationOnce(pred => ({ toArray: async () => txStore.filter(row => pred(row as never)) }) as never);
      const liveBefore = { ...live };

      await failInterruptedTransactions();

      expect(live).toEqual(liveBefore);
      expect(txStore.find(r => r.id === 'tx-orphan')!.status).toBe(ITransactionStatus.Failed);
    } finally {
      send.release();
    }
    await sending;
  });

  it('spares the row this realm is sending when its stamp lies beyond the threshold ahead of the sweep clock', async () => {
    const send = holdNextProxySend();
    const sending = runSend('tx-live-far-ahead');
    try {
      await Promise.race([
        send.reached,
        sending.then(() => {
          throw new Error('send settled before reaching the proxy');
        })
      ]);

      const live = txStore.find(r => r.id === 'tx-live-far-ahead')!;
      expect(live.status).toBe(ITransactionStatus.GeneratingTransaction);
      const stamp = live.processingStartedAt;
      if (typeof stamp !== 'number') throw new Error('the writer left no stamp');

      txStore.push({
        id: 'tx-orphan',
        type: 'send',
        accountId: 'acc-1',
        status: ITransactionStatus.GeneratingTransaction,
        initiatedAt: SESSION_STARTED_AT - 10,
        processingStartedAt: SESSION_STARTED_AT - 1
      });
      const repo = jest.requireMock<{
        transactions: {
          filter: jest.Mock<
            { toArray: () => Promise<Array<Record<string, unknown>>> },
            [(row: Record<string, unknown>) => boolean]
          >;
        };
      }>('lib/miden/repo');
      repo.transactions.filter.mockImplementationOnce(pred => ({ toArray: async () => txStore.filter(pred) }));
      const liveBefore = { ...live };
      // Only the id set can spare it: the stamp is past what the sweep's clock allows another realm's row.
      const clockStepped = jest.spyOn(Date, 'now').mockReturnValue((stamp - MAX_WAIT_BEFORE_CANCEL - 1) * 1000);
      try {
        await failInterruptedTransactions();
      } finally {
        clockStepped.mockRestore();
      }

      expect(live).toEqual(liveBefore);
      expect(txStore.find(r => r.id === 'tx-orphan')!.status).toBe(ITransactionStatus.Failed);
    } finally {
      send.release();
    }
    await sending;
  });

  it('marks the row before its stamp write, so a sweep while that write is held spares it', async () => {
    const send = holdNextProxySend();
    const where = jest.mocked(Repo.transactions.where);
    const realWhere = where.getMockImplementation();
    let stampApplied!: () => void;
    const applied = new Promise<void>(resolve => (stampApplied = resolve));
    let releaseStamp!: () => void;
    const stampReleased = new Promise<void>(resolve => (releaseStamp = resolve));
    let stampHeld = false;
    // Applies the row's first write that moves it to GeneratingTransaction, then holds it open; later writes pass through.
    where.mockImplementation(
      query =>
        ({
          first: async () => txStore.find(r => r.id === query.id),
          modify: async (fn: (tx: Record<string, unknown>) => void) => {
            const row = txStore.find(r => r.id === query.id);
            if (!row) return;
            const before = row.status;
            fn(row);
            const setsGenerating =
              before !== ITransactionStatus.GeneratingTransaction &&
              row.status === ITransactionStatus.GeneratingTransaction;
            if (stampHeld || !setsGenerating) return;
            stampHeld = true;
            stampApplied();
            await stampReleased;
          }
        }) as never
    );
    // Stepped through the sweep, so the stamp is below the cutoff and only the id set can spare the row.
    const clockStepped = jest.spyOn(Date, 'now').mockReturnValue((SESSION_STARTED_AT - 5) * 1000);
    const sending = runSend('tx-live-marked-before-stamp');
    try {
      await Promise.race([
        applied,
        sending.then(() => {
          throw new Error('send settled before its stamp write');
        })
      ]);

      const live = txStore.find(r => r.id === 'tx-live-marked-before-stamp')!;
      expect(live.status).toBe(ITransactionStatus.GeneratingTransaction);
      expect(live.processingStartedAt).toBe(SESSION_STARTED_AT - 5);
      jest
        .mocked(Repo.transactions.filter)
        .mockImplementationOnce(pred => ({ toArray: async () => txStore.filter(row => pred(row as never)) }) as never);

      await failInterruptedTransactions();

      expect(live.status).not.toBe(ITransactionStatus.Failed);
    } finally {
      clockStepped.mockRestore();
      where.mockImplementation(realWhere);
      releaseStamp();
      send.release();
    }
    await sending;
  });

  it('marks pre-leaf non-guardian ClientTerminatedError before execute leaf as preSubmitKill (#2325)', async () => {
    mockGetMidenClient.mockRejectedValueOnce(new Error('WebClient terminated'));
    const tx = {
      id: 'tx-preleaf-exec-term',
      type: 'execute',
      requestBytes: new Uint8Array([1, 2, 3]),
      approvedEffects: { summary: { removed: [], created: [] } },
      accountId: 'acc-1',
      status: ITransactionStatus.Queued,
      displayMessage: 'Queued',
      displayIcon: 'DEFAULT',
      delegateTransaction: false,
      initiatedAt: Math.floor(Date.now() / 1000)
    };
    txStore.push({ ...tx });
    const killErr = await generateTransaction(
      tx as never,
      jest.fn(async () => new Uint8Array([1])),
      false,
      { isGuardianAccount: async () => false, getAccounts: async () => [] } as never
    ).catch(e => e);

    expect(isKilledBeforeSubmit(killErr)).toBe(true);
  });

  describe('inline single-key retainWalletTransfer failures retire crossing in stageStampFor', () => {
    const evidence = { transactionId: `0x${'b'.repeat(64)}`, outputNoteIds: [`0x${'c'.repeat(64)}`] };
    const inlineRows = [
      {
        label: 'sendTransaction',
        proxyMethod: 'sendTransaction' as const,
        stageIndex: 2,
        row: {
          type: 'send',
          secondaryAccountId: 'mtst1qrecipient',
          faucetId: 'faucet',
          amount: 1000n,
          noteType: 'public'
        }
      },
      {
        label: 'swapTransaction',
        proxyMethod: 'swapTransaction' as const,
        stageIndex: 2,
        row: {
          type: 'swap',
          faucetId: 'faucet-a',
          amount: 1000n,
          extraInputs: { requestedFaucetId: 'faucet-b', requestedAmount: 500n }
        }
      },
      {
        label: 'consumeNoteId',
        proxyMethod: 'consumeNoteId' as const,
        stageIndex: 2,
        row: {
          type: 'consume',
          noteId: 'note-inline-1'
        }
      }
    ];

    it.each(inlineRows)(
      'retires crossing and requeues inline $label on wallet_locked at retainWalletTransfer',
      async ({ proxyMethod, stageIndex, row }) => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const { markSubmitGateRecordFailure } = jest.requireActual<
          typeof import('lib/telemetry/offscreen-guardian-diagnostics')
        >('lib/telemetry/offscreen-guardian-diagnostics');
        const storageRecovery = await import('../back/storage-recovery');
        const lockErr = new Error('vault is null');
        markSubmitGateRecordFailure(lockErr, 'wallet_locked');
        jest.mocked(storageRecovery.retainWalletTransfer).mockRejectedValueOnce(lockErr);

        const repo = jest.requireMock('lib/miden/repo') as { transactions: { filter: jest.Mock } };
        const realFilter = repo.transactions.filter.getMockImplementation()!;
        repo.transactions.filter.mockImplementation((pred: (tx: Record<string, unknown>) => boolean) => ({
          toArray: jest.fn(async () => txStore.filter(pred)),
          first: jest.fn(async () => txStore.find(pred))
        }));
        const txId = `inline-lock-${proxyMethod}`;
        txStore.push({
          id: txId,
          accountId: 'acc-1',
          status: ITransactionStatus.Queued,
          displayMessage: 'Queued',
          displayIcon: 'SEND',
          delegateTransaction: false,
          initiatedAt: Math.floor(Date.now() / 1000),
          ...row
        });
        const target =
          proxyMethod === 'sendTransaction' ? mockProxySendTransaction : (proxyMock()[proxyMethod] as jest.Mock);
        target.mockImplementationOnce(async (...args: unknown[]) => {
          const onStage = args[stageIndex] as (stage: string, detail?: { evidence?: unknown }) => Promise<void>;
          await onStage('submitting', { evidence });
          throw new Error('submit must not run');
        });
        try {
          await generateTransactionsLoop(signCallback, false, provider as never);
        } finally {
          repo.transactions.filter.mockImplementation(realFilter);
        }
        const saved = txStore.find(r => r.id === txId)!;
        expect(saved).toMatchObject({ status: ITransactionStatus.Queued, lastDeferral: 'wallet_locked' });
        expect(saved.nextEligibleAt).toEqual(expect.any(Number));
        expect(saved.mayHaveSubmitted).toBeUndefined();
        expect(saved.submitEvidence).toEqual([
          expect.objectContaining({ source: 'stage', raisedFlag: true, preSubmitEnd: true })
        ]);
      }
    );

    it.each(inlineRows)(
      'retires crossing and fails inline $label cleanly on non-lock retainWalletTransfer failure',
      async ({ proxyMethod, stageIndex, row }) => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const { markSubmitGateRecordFailure } = jest.requireActual<
          typeof import('lib/telemetry/offscreen-guardian-diagnostics')
        >('lib/telemetry/offscreen-guardian-diagnostics');
        const storageRecovery = await import('../back/storage-recovery');
        const fullErr = new Error('journal is full');
        markSubmitGateRecordFailure(fullErr, 'retain_journal_capacity');
        jest.mocked(storageRecovery.retainWalletTransfer).mockRejectedValueOnce(fullErr);

        const repo = jest.requireMock('lib/miden/repo') as { transactions: { filter: jest.Mock } };
        const realFilter = repo.transactions.filter.getMockImplementation()!;
        repo.transactions.filter.mockImplementation((pred: (tx: Record<string, unknown>) => boolean) => ({
          toArray: jest.fn(async () => txStore.filter(pred)),
          first: jest.fn(async () => txStore.find(pred))
        }));
        const txId = `inline-full-${proxyMethod}`;
        txStore.push({
          id: txId,
          accountId: 'acc-1',
          status: ITransactionStatus.Queued,
          displayMessage: 'Queued',
          displayIcon: 'SEND',
          delegateTransaction: false,
          initiatedAt: Math.floor(Date.now() / 1000),
          ...row
        });
        const target =
          proxyMethod === 'sendTransaction' ? mockProxySendTransaction : (proxyMock()[proxyMethod] as jest.Mock);
        target.mockImplementationOnce(async (...args: unknown[]) => {
          const onStage = args[stageIndex] as (stage: string, detail?: { evidence?: unknown }) => Promise<void>;
          await onStage('submitting', { evidence });
          throw new Error('submit must not run');
        });
        try {
          await generateTransactionsLoop(signCallback, false, provider as never);
        } finally {
          repo.transactions.filter.mockImplementation(realFilter);
        }
        const saved = txStore.find(r => r.id === txId)!;
        expect(saved).toMatchObject({
          status: ITransactionStatus.Failed,
          error: SUBMIT_CROSSING_UNRECORDED_ERROR,
          rawError: expect.stringContaining('could not record its submit crossing (retain_journal_capacity)')
        });
        expect(saved.mayHaveSubmitted).toBeUndefined();
        expect(saved.submitEvidence).toEqual([
          expect.objectContaining({ source: 'stage', raisedFlag: true, preSubmitEnd: true })
        ]);
      }
    );

    it.each(inlineRows)(
      'does not tag locked or requeue inline $label when wallet_locked crossing retirement throws',
      async ({ proxyMethod, stageIndex, row }) => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const { markSubmitGateRecordFailure } = jest.requireActual<
          typeof import('lib/telemetry/offscreen-guardian-diagnostics')
        >('lib/telemetry/offscreen-guardian-diagnostics');
        const storageRecovery = await import('../back/storage-recovery');
        const lockErr = new Error('vault is null');
        markSubmitGateRecordFailure(lockErr, 'wallet_locked');
        jest.mocked(storageRecovery.retainWalletTransfer).mockRejectedValueOnce(lockErr);

        const repo = jest.requireMock('lib/miden/repo') as {
          transactions: { filter: jest.Mock; where: jest.Mock };
        };
        const realFilter = repo.transactions.filter.getMockImplementation()!;
        const realWhere = repo.transactions.where.getMockImplementation()!;
        let retireAttempts = 0;
        repo.transactions.filter.mockImplementation((pred: (tx: Record<string, unknown>) => boolean) => ({
          toArray: jest.fn(async () => txStore.filter(pred)),
          first: jest.fn(async () => txStore.find(pred))
        }));
        repo.transactions.where.mockImplementation((query: { id: string }) => ({
          ...realWhere(query),
          modify: async (fn: (tx: Record<string, unknown>) => void) => {
            const current = txStore.find(r => r.id === query.id);
            const probe: Record<string, unknown> = {
              attemptId: current?.attemptId,
              mayHaveSubmitted: current?.mayHaveSubmitted,
              submitEvidence: current?.submitEvidence
            };
            fn(probe);
            const entries = probe.submitEvidence as Array<{ preSubmitEnd?: boolean }> | undefined;
            if (entries?.some(entry => entry.preSubmitEnd === true)) {
              retireAttempts += 1;
              throw new Error('retirement write failed');
            }
            if (!current) return 0;
            fn(current);
            return 1;
          }
        }));
        const txId = `inline-lock-retire-fail-${proxyMethod}`;
        txStore.push({
          id: txId,
          accountId: 'acc-1',
          status: ITransactionStatus.Queued,
          displayMessage: 'Queued',
          displayIcon: 'SEND',
          delegateTransaction: false,
          initiatedAt: Math.floor(Date.now() / 1000),
          ...row
        });
        const target =
          proxyMethod === 'sendTransaction' ? mockProxySendTransaction : (proxyMock()[proxyMethod] as jest.Mock);
        target.mockImplementationOnce(async (...args: unknown[]) => {
          const onStage = args[stageIndex] as (stage: string, detail?: { evidence?: unknown }) => Promise<void>;
          await onStage('submitting', { evidence });
          throw new Error('submit must not run');
        });
        try {
          await generateTransactionsLoop(signCallback, false, provider as never);
        } finally {
          repo.transactions.filter.mockImplementation(realFilter);
          repo.transactions.where.mockImplementation(realWhere);
        }
        const saved = txStore.find(r => r.id === txId)!;
        expect(retireAttempts).toBe(1);
        expect(saved.status).toBe(ITransactionStatus.Failed);
        expect(saved.error).toBe(SUBMIT_CROSSING_UNRECORDED_ERROR);
        expect(saved.lastDeferral).not.toBe('wallet_locked');
        expect(saved.mayHaveSubmitted).toBe(true);
        expect(
          (saved.submitEvidence as Array<{ preSubmitEnd?: boolean }> | undefined)?.[0]?.preSubmitEnd
        ).toBeUndefined();
      }
    );

    it.each([
      { label: 'clears for single-key swap without requestBytes', requestBytes: undefined, expectCleared: true },
      { label: 'preserves for swap with requestBytes', requestBytes: new Uint8Array([9, 8, 7]), expectCleared: false }
    ])('$label extraInputs.orderNoteBytes on wallet_locked requeue', async ({ requestBytes, expectCleared }) => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const { markSubmitGateRecordFailure } = jest.requireActual<
        typeof import('lib/telemetry/offscreen-guardian-diagnostics')
      >('lib/telemetry/offscreen-guardian-diagnostics');
      const storageRecovery = await import('../back/storage-recovery');
      const lockErr = new Error('vault is null');
      markSubmitGateRecordFailure(lockErr, 'wallet_locked');
      jest.mocked(storageRecovery.retainWalletTransfer).mockRejectedValueOnce(lockErr);

      const repo = jest.requireMock('lib/miden/repo') as { transactions: { filter: jest.Mock } };
      const realFilter = repo.transactions.filter.getMockImplementation()!;
      repo.transactions.filter.mockImplementation((pred: (tx: Record<string, unknown>) => boolean) => ({
        toArray: jest.fn(async () => txStore.filter(pred)),
        first: jest.fn(async () => txStore.find(pred))
      }));
      const txId = expectCleared ? 'inline-swap-clear-order-note' : 'inline-swap-keep-order-note';
      txStore.push({
        id: txId,
        type: 'swap',
        accountId: 'acc-1',
        faucetId: 'faucet-a',
        amount: 1000n,
        status: ITransactionStatus.Queued,
        displayMessage: 'Queued',
        displayIcon: 'SWAP',
        delegateTransaction: false,
        initiatedAt: Math.floor(Date.now() / 1000),
        extraInputs: { requestedFaucetId: 'faucet-b', requestedAmount: 500n },
        ...(requestBytes !== undefined ? { requestBytes } : {})
      });
      (proxyMock().swapTransaction as jest.Mock).mockImplementationOnce(async (...args: unknown[]) => {
        const onStage = args[2] as (stage: string, detail?: { evidence?: unknown }) => Promise<void>;
        await onStage('submitting', { evidence: { ...evidence, orderNoteB64: 'AQID' } });
        throw new Error('submit must not run');
      });
      try {
        await generateTransactionsLoop(signCallback, false, provider as never);
      } finally {
        repo.transactions.filter.mockImplementation(realFilter);
      }
      const saved = txStore.find(r => r.id === txId)!;
      expect(saved).toMatchObject({ status: ITransactionStatus.Queued, lastDeferral: 'wallet_locked' });
      const savedExtra = saved.extraInputs as Record<string, unknown> | undefined;
      expect(savedExtra?.orderNoteBytes).toEqual(expectCleared ? undefined : new Uint8Array([1, 2, 3]));
    });
  });
});
