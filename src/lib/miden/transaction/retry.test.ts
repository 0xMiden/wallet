import { getMessage } from 'lib/i18n/core';
import type { IConsumeClaimPacketLink } from 'lib/miden/claim-links/types';
import { paymentTracking } from 'lib/one-click/testing/payment-tracking';
import { snapshotPendingRetry } from 'lib/telemetry/ui-producer-diagnostics';

import {
  PROOF_FRESHNESS_UNKNOWN_ERROR,
  STALE_PROOF_ERROR,
  TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR,
  TRANSACTION_FORCE_CANCELLED_ERROR,
  TRANSACTION_INTERRUPTED_ERROR,
  TRANSACTION_INTERRUPTED_ON_STARTUP,
  TRANSACTION_RETRY_UNSAFE_ERROR,
  TRANSACTION_STUCK_ERROR,
  USER_CANCELLED_TRANSACTION_REASON
} from './constants';
import {
  markAttemptPreSubmitEnd,
  noteDeliveryWriteCount,
  pinGuardianCrossing,
  recordSubmitCrossing,
  retractSubmitCrossing
} from './helper';
import { __resetNoteDeliverySweepForTests, MAX_RELAY_ATTEMPTS, sweepNoteDeliveries } from './note-delivery-sweep';
import {
  RETRY_REFUSAL_COPY,
  UnverifiableSendRetryError,
  acknowledgementOf,
  isCancellableTransaction,
  isRequeueableTransaction,
  requeueFailedTransaction
} from './retry';
import { midenClientProxy } from '../back/miden-client-proxy';
import { ISubmitEvidence, ITransaction, ITransactionStatus } from '../db/types';
import { NoteTypeEnum } from '../types';

const mockTransactionsWhere = jest.fn();
const mockTransactionsFilter = jest.fn();

jest.mock('lib/miden/repo', () => ({
  db: { transaction: (_mode: string, _table: unknown, callback: () => Promise<unknown>) => callback() },
  get transactions() {
    return { where: mockTransactionsWhere, filter: mockTransactionsFilter };
  }
}));

const mockVerifySendLanded = jest.fn();
jest.mock('./cancel', () => ({
  ...jest.requireActual('./cancel'),
  verifySendLanded: (...args: unknown[]) => mockVerifySendLanded(...args)
}));

jest.mock('../sdk/miden-client', () => ({
  getMidenClient: jest.fn(),
  assertWasmHoldCurrent: jest.fn(),
  tryWithWasmClientLock: async () => ({ ran: false }),
  withWasmClientLock: async (fn: () => unknown) => fn()
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  getNativeAssetId: async () => 'native-faucet',
  getVerificationBaseFee: async () => 10000,
  refreshVerificationBaseFee: async () => 10000
}));

// These rows hold no checkable entry, so the tap-time proof never runs; mocked so this suite never builds a client.
jest.mock('./reconcile-unconfirmed', () => ({
  ...jest.requireActual('./reconcile-unconfirmed'),
  checkEvidenceForRetry: jest.fn()
}));

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  isNoteTransportConfigured: () => true
}));

// Real module underneath. The landed-verdict branch used to be asserted purely
// through `expect(mockUpdateTransactionStatus).toHaveBeenCalledWith(...)`, which
// is satisfied by a call that THROWS - and the real `updateTransactionStatus`
// throws on exactly the Failed row this function is defined over, so the guard's
// only success path never worked while this test reported that it did. Running
// the real writers means the assertions below are about the row, not about
// whether a spy was called.
const mockUpdateTransactionStatus = jest.fn().mockResolvedValue(undefined);
jest.mock('./helper', () => ({
  ...jest.requireActual('./helper'),
  updateTransactionStatus: (...args: unknown[]) => mockUpdateTransactionStatus(...args)
}));

/** In-memory row + Dexie-shaped where().first()/where().modify()/where().anyOf().toArray() plumbing. */
function wireRow(row: ITransaction | undefined) {
  mockTransactionsFilter.mockImplementation((predicate: (tx: ITransaction) => boolean) => ({
    toArray: jest.fn().mockResolvedValue(row && predicate(row) ? [row] : [])
  }));
  mockTransactionsWhere.mockImplementation(() => ({
    first: jest.fn().mockResolvedValue(row),
    modify: jest.fn((fn: (tx: ITransaction) => void) => {
      if (row) fn(row);
      return Promise.resolve(row ? 1 : 0);
    }),
    anyOf: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue(row ? [row] : []) })
  }));
}

function failedRow(overrides: Partial<ITransaction> = {}): ITransaction {
  return {
    id: 'tx-1',
    type: 'send',
    accountId: 'acct-1',
    status: ITransactionStatus.Failed,
    initiatedAt: 1000,
    // Every row that enters the queue is stamped with one (see `nextQueuedSeq`);
    // a low literal here stands in for "queued long ago".
    queuedSeq: 1,
    processingStartedAt: 1100,
    attemptId: 'a1',
    completedAt: 1200,
    stage: 'sending',
    nextEligibleAt: 99_999,
    unauthorizedRetryUntil: 99_999,
    requeueStreak: { arm: 'guardian-unreachable', count: 3 },
    lastDeferral: 'guardian_unreachable',
    backpressureReason: 'conflict_pending_delta',
    candidateAbandonOutcome: 'abandon_failed',
    guardianBusy: true,
    error: 'Something broke',
    rawError: 'Error: something broke',
    displayMessage: 'Failed',
    displayIcon: 'FAILED',
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  // Default: node can't confirm the tx landed, so requeue proceeds as before.
  mockVerifySendLanded.mockResolvedValue('unknown');
});

describe('Red Packet retry', () => {
  const claim: IConsumeClaimPacketLink = {
    packId: 'recorded-packet',
    slotIndex: 0,
    noteId: 'recorded-note',
    faucetId: 'recorded-faucet',
    amount: '100',
    senderAccountId: 'recorded-sender',
    serialHex: '0x01',
    digestHex: '0x02',
    tag: 1,
    createdAtBlock: 10,
    reclaimHeight: 200
  };

  it('keeps a failed recipient claim terminal when Retry cannot restore its secret', async () => {
    const row = failedRow({ type: 'consume', extraInputs: { claimPacketClaim: claim } });
    wireRow(row);

    await expect(requeueFailedTransaction(row.id)).rejects.toThrow(getMessage('redPacketsSecretUnavailable'));
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(row.queuedSeq).toBe(1);
  });

  const reclaim = { ...claim, isReclaim: true };
  it.each([
    { format: 'single', extraInputs: { claimPacketClaim: reclaim } },
    { format: 'batch', extraInputs: { claimPacketReclaimSlots: [reclaim] } }
  ])('still requeues a failed sender reclaim without a recipient secret ($format)', async ({ extraInputs }) => {
    const row = failedRow({ type: 'consume', extraInputs });
    wireRow(row);

    await requeueFailedTransaction(row.id);
    expect(row.status).toBe(ITransactionStatus.Queued);
  });
});

/** Retry on a row that may have submitted: refused first, then requeued on the acknowledgement it names. */
const retryAfterAsking = async (id = 'tx-1') => {
  await expect(requeueFailedTransaction(id)).rejects.toThrow(UnverifiableSendRetryError);
  await requeueFailedTransaction(id, { acknowledged: { attemptId: 'a1' } });
};

// GAP 2 (resilience): Retry must never resubmit a send/swap whose original submit
// actually landed - that's a double-send / real fund loss.
describe('requeueFailedTransaction - double-send idempotency guard', () => {
  it('does NOT resubmit a send the node reports as landed; completes it instead', async () => {
    const row = failedRow({ type: 'send', transactionId: 'abc123', error: 'Something broke' });
    wireRow(row);
    mockVerifySendLanded.mockResolvedValue('landed');

    await requeueFailedTransaction('tx-1');

    // Asserted on the ROW: Completed, and never reset to Queued, so no second
    // send is broadcast. The failure is cleared off it too - the row's story is
    // now that it succeeded.
    expect(row.status).toBe(ITransactionStatus.Completed);
    expect(row.status).not.toBe(ITransactionStatus.Queued);
    expect(row.stage).toBe('complete');
    expect(row.error).toBeUndefined();
  });

  // The reconciliation is deliberately one-way. `completeVerifiedLandedTransaction`
  // promotes Failed → Completed on node evidence; it must never touch a row that
  // is already Completed, which is what the terminal guard it bypasses protects.
  it('leaves an already-Completed row alone', async () => {
    const row = failedRow({ type: 'send', transactionId: 'abc123' });
    wireRow(row);
    mockVerifySendLanded.mockResolvedValue('landed');
    row.status = ITransactionStatus.Completed;
    row.displayMessage = 'Completed earlier';

    await requeueFailedTransaction('tx-1').catch(() => undefined);

    expect(row.displayMessage).toBe('Completed earlier');
  });

  it('requeues an execute the node cannot confirm whose run left no entry: that run ended before its submit', async () => {
    // A run that may have crossed its submit always leaves an entry (#1081), so a row with an attempt id and none
    // is not in doubt. (A send or swap here may not be replayed: see the backstop below.)
    const row = failedRow({ type: 'execute', transactionId: 'abc123' });
    wireRow(row);
    mockVerifySendLanded.mockResolvedValue('unknown');

    await requeueFailedTransaction('tx-1');

    expect(mockUpdateTransactionStatus).not.toHaveBeenCalled();
    expect(row.status).toBe(ITransactionStatus.Queued); // requeued for a fresh attempt
  });

  it('deletes the failed attempt auth diagnostics when explicit retry keeps its request bytes', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const diagnostics = { authPreparation: 'provided', authLayout: 'fee', commitmentMatch: 'neither' } as const;
    const row = failedRow({ type: 'execute', stage: 'proving', requestBytes: bytes, failureDiagnostics: diagnostics });
    wireRow(row);
    await requeueFailedTransaction(row.id);
    expect(row.status).toBe(ITransactionStatus.Queued);
    expect(row).not.toHaveProperty('failureDiagnostics');
    expect(row.requestBytes).toBe(bytes);
  });

  it('checks landed-state for swap/agglayer bridged-send/execute too', async () => {
    for (const type of ['swap', 'bridged-send', 'execute'] as const) {
      mockVerifySendLanded.mockClear();
      // `processingStartedAt: undefined` - a row cancelled while still Queued, so
      // the double-send guard is out of the picture and the node check is what
      // this asserts.
      wireRow(
        failedRow({ type, transactionId: 'abc', processingStartedAt: undefined, extraInputs: { provider: 'agglayer' } })
      );
      // eslint-disable-next-line no-await-in-loop
      await requeueFailedTransaction('tx-1');
      expect(mockVerifySendLanded).toHaveBeenCalledTimes(1);
    }
  });

  it('does NOT node-verify a consume (it has its own input-note landed check)', async () => {
    wireRow(failedRow({ type: 'consume' }));
    await requeueFailedTransaction('tx-1');
    expect(mockVerifySendLanded).not.toHaveBeenCalled();
  });
});

// Evidence the reconciler no longer judges leaves Retry the node check on the captured id, and only
// `completeSendTransaction` records a send's note at the root, where the delivery sweep reads it (#1473).
describe('requeueFailedTransaction - a send landed on its verified transaction owes that note', () => {
  const NOTE = `0x${'ab'.repeat(32)}`;
  const OTHER_NOTE = `0x${'cd'.repeat(32)}`;
  const RECIPIENT = 'mtst1recipient';
  const mockRelay = jest.fn<Promise<void>, [string, string]>();
  const spies: { mockRestore: () => void }[] = [];

  /** An attempt the reconciler gave up judging, so Retry's tap-time proof never runs. */
  const unjudged = (overrides: Partial<ISubmitEvidence> = {}): ISubmitEvidence => ({
    attemptId: 'a1',
    capturedAt: 1150,
    source: 'stage',
    transactionId: 'abc123',
    initialCommitment: '0x01',
    finalCommitment: '0x02',
    initialNonce: '5',
    outputNoteIds: [NOTE],
    nullifiers: [],
    refBlock: 100,
    refBlockCommitment: '0x03',
    verdict: 'unresolvable',
    ...overrides
  });

  const privateSend = (submitEvidence: ISubmitEvidence[]) =>
    failedRow({
      type: 'send',
      transactionId: 'abc123',
      noteType: NoteTypeEnum.Private,
      secondaryAccountId: RECIPIENT,
      submitEvidence
    });

  /** Two sweep passes, the second past the wait the first arms: the pushes the sweep made. */
  const pushesAfterTheFirstWait = async (landedAt: number) => {
    await sweepNoteDeliveries();
    spies.push(jest.spyOn(Date, 'now').mockReturnValue((landedAt + 10 * 60) * 1000));
    await sweepNoteDeliveries();
    return mockRelay.mock.calls;
  };

  beforeEach(() => {
    __resetNoteDeliverySweepForTests();
    mockVerifySendLanded.mockResolvedValue('landed');
    mockRelay.mockResolvedValue(undefined);
    spies.push(
      jest.spyOn(midenClientProxy, 'relayPrivateNoteById').mockImplementation((noteId, to) => mockRelay(noteId, to)),
      jest.spyOn(midenClientProxy, 'isOutputNoteConsumed').mockResolvedValue(false),
      jest.spyOn(console, 'info').mockImplementation(() => undefined)
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it('records the note of the attempt that submitted it at the root, and the sweep pushes it to the recipient', async () => {
    const row = privateSend([unjudged()]);
    wireRow(row);
    const writes = noteDeliveryWriteCount();
    const landing = Math.floor(Date.now() / 1000);

    await requeueFailedTransaction('tx-1');

    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      outputNoteIds: [NOTE],
      noteDelivery: 'undelivered'
    });
    expect(row.completedAt).toBeGreaterThanOrEqual(landing);
    expect(noteDeliveryWriteCount()).toBe(writes + 1);
    expect(await pushesAfterTheFirstWait(row.completedAt ?? landing)).toEqual([[NOTE, RECIPIENT]]);
  });

  it('starts the note on a clean schedule, not the one the row kept while it had nothing to push', async () => {
    const landing = Math.floor(Date.now() / 1000);
    const row = privateSend([unjudged()]);
    // The sweep saw the empty root as inert: its attempts ran out and it stopped retries for good.
    Object.assign(row, {
      noteDelivery: 'undelivered',
      relayAttempts: MAX_RELAY_ATTEMPTS,
      nextRelayAt: landing + 24 * 60 * 60,
      relayRetriesStopped: true
    });
    wireRow(row);

    await requeueFailedTransaction('tx-1');

    expect(row).toMatchObject({ status: ITransactionStatus.Completed, outputNoteIds: [NOTE] });
    expect(row).not.toHaveProperty('relayAttempts');
    expect(row).not.toHaveProperty('nextRelayAt');
    expect(row).not.toHaveProperty('relayRetriesStopped');
    expect(await pushesAfterTheFirstWait(row.completedAt ?? landing)).toEqual([[NOTE, RECIPIENT]]);
  });

  /** An earlier attempt the node proved never committed, whose completion recorded its note at the root. */
  const earlierAttempt = () =>
    unjudged({ transactionId: 'def456', outputNoteIds: [OTHER_NOTE], verdict: 'never-committed' });

  it("replaces the note an earlier attempt recorded at the root, and that note's outcome, with the verified attempt's", async () => {
    const landing = Math.floor(Date.now() / 1000);
    const row = privateSend([earlierAttempt(), unjudged({ attemptId: 'a2' })]);
    Object.assign(row, {
      outputNoteIds: [OTHER_NOTE],
      noteDelivery: 'relayed',
      displayMessage: 'Sent',
      relayAckedNoteIds: [OTHER_NOTE],
      relayDeadNoteIds: [OTHER_NOTE],
      relayVerifyPushes: 1,
      relayOutageDeferred: true,
      relayAttempts: MAX_RELAY_ATTEMPTS,
      nextRelayAt: landing + 24 * 60 * 60,
      relayRetriesStopped: true
    });
    wireRow(row);
    const writes = noteDeliveryWriteCount();

    await requeueFailedTransaction('tx-1');

    expect(row).toMatchObject({
      status: ITransactionStatus.Completed,
      outputNoteIds: [NOTE],
      noteDelivery: 'undelivered',
      displayMessage: 'Sent - the private note could not be delivered'
    });
    for (const field of [
      'relayAckedNoteIds',
      'relayDeadNoteIds',
      'relayVerifyPushes',
      'relayOutageDeferred',
      'relayAttempts',
      'nextRelayAt',
      'relayRetriesStopped'
    ]) {
      expect(row).not.toHaveProperty(field);
    }
    expect(noteDeliveryWriteCount()).toBe(writes + 1);
    expect(await pushesAfterTheFirstWait(row.completedAt ?? landing)).toEqual([[NOTE, RECIPIENT]]);
  });

  it("keeps the outcome and schedule of a root that already holds the verified attempt's note", async () => {
    const landing = Math.floor(Date.now() / 1000);
    const row = privateSend([earlierAttempt(), unjudged({ attemptId: 'a2' })]);
    const recorded: Partial<ITransaction> = {
      outputNoteIds: [NOTE],
      noteDelivery: 'relayed',
      displayMessage: 'Sent',
      relayAckedNoteIds: [NOTE],
      relayVerifyPushes: 1,
      relayOutageDeferred: true,
      relayAttempts: 2,
      nextRelayAt: landing + 30 * 60
    };
    Object.assign(row, recorded);
    wireRow(row);
    const writes = noteDeliveryWriteCount();

    await requeueFailedTransaction('tx-1');

    expect(row).toMatchObject({ status: ITransactionStatus.Completed, ...recorded });
    expect(noteDeliveryWriteCount()).toBe(writes);
  });

  it.each<[string, ISubmitEvidence[]]>([
    ['no attempt names the verified transaction', [unjudged({ transactionId: 'def456' })]],
    [
      'the attempts that name it record different notes',
      [unjudged(), unjudged({ attemptId: 'a2', outputNoteIds: [OTHER_NOTE] })]
    ]
  ])('records no target when %s, as before', async (_case, submitEvidence) => {
    const row = privateSend(submitEvidence);
    wireRow(row);
    const writes = noteDeliveryWriteCount();

    await requeueFailedTransaction('tx-1');

    expect(row).toMatchObject({ status: ITransactionStatus.Completed, noteDelivery: 'undelivered' });
    expect(row.outputNoteIds).toBeUndefined();
    expect(noteDeliveryWriteCount()).toBe(writes);
  });
});

// The node check above is keyed on `ITransaction.transactionId`, which ONLY the
// success path ever writes - so on a row that failed before any completion handler
// ran it is inert (`verifySendLanded` short-circuits to 'unknown') and the retry
// would re-broadcast a send whose original submit may already be on chain. These
// cover the guard that closes it: for a rebuilt-request type, "this row executed"
// is enough to refuse, whatever the failure said.
describe('requeueFailedTransaction - ambiguous post-submit failures are not replayable', () => {
  // Reasons written by the routes that kill a row from OUTSIDE its own write
  // pipeline. They are no longer an INPUT to the guard - the point of listing them
  // is that each must still be refused, and so must anything else.
  const AMBIGUOUS = [
    TRANSACTION_STUCK_ERROR,
    TRANSACTION_INTERRUPTED_ON_STARTUP,
    TRANSACTION_INTERRUPTED_ERROR,
    TRANSACTION_FORCE_CANCELLED_ERROR,
    USER_CANCELLED_TRANSACTION_REASON,
    'OperationAbortedError: Offscreen operation op-7 aborted (deadline)'
  ];

  it.each(AMBIGUOUS)('refuses to requeue a send failed with %s', async reason => {
    // No transactionId - exactly what every one of these routes leaves behind.
    const row = failedRow({ type: 'send', transactionId: undefined, error: reason, rawError: undefined });
    wireRow(row);

    await expect(requeueFailedTransaction('tx-1')).rejects.toThrow(UnverifiableSendRetryError);
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  describe('a send that ended on a stale proof (#2060)', () => {
    const staleSend = (overrides: Partial<ITransaction> = {}) =>
      failedRow({ type: 'send', stage: 'proving', transactionId: undefined, error: STALE_PROOF_ERROR, ...overrides });

    it('requeues with no acknowledgement, because nothing was sent', async () => {
      const row = staleSend();
      wireRow(row);
      await requeueFailedTransaction('tx-1');
      expect(row.status).toBe(ITransactionStatus.Queued);
    });

    it('requeues past an earlier attempt retired before its submit', async () => {
      const row = staleSend({
        submitEvidence: [{ attemptId: 'a0', capturedAt: 900, source: 'pin', preSubmitEnd: true }]
      });
      wireRow(row);
      await requeueFailedTransaction('tx-1');
      expect(row.status).toBe(ITransactionStatus.Queued);
    });

    it.each([
      [
        'an earlier attempt may have crossed',
        { submitEvidence: [{ attemptId: 'a0', capturedAt: 900, source: 'stage' }] }
      ],
      ['a crossing is recorded', { mayHaveSubmitted: true }]
    ] satisfies [string, Partial<ITransaction>][])('still asks while %s', async (_case, overrides) => {
      const row = staleSend(overrides);
      wireRow(row);
      await expect(requeueFailedTransaction('tx-1')).rejects.toThrow(UnverifiableSendRetryError);
      expect(row.status).toBe(ITransactionStatus.Failed);
    });
  });

  describe('a send that failed on a confirmed pre-submit kill (#2325)', () => {
    const killedPreSubmitSend = (overrides: Partial<ITransaction & { preSubmitKill?: true }> = {}) =>
      failedRow({
        type: 'send',
        stage: 'proving',
        transactionId: undefined,
        error: TRANSACTION_ENGINE_RECOVERED_PRE_WRITE_ERROR,
        preSubmitKill: true,
        ...overrides
      } as Partial<ITransaction>);

    it('requeues with no acknowledgement and clears preSubmitKill', async () => {
      const row = killedPreSubmitSend({ requestBytes: new Uint8Array([9, 9]) });
      wireRow(row);
      await requeueFailedTransaction('tx-1');
      expect(row.status).toBe(ITransactionStatus.Queued);
      expect(row.requestBytes).toBeUndefined();
      expect((row as ITransaction & { preSubmitKill?: true }).preSubmitKill).toBeUndefined();
    });

    it('still refuses when an unresolved submitEvidence entry remains alongside preSubmitKill', async () => {
      const row = killedPreSubmitSend({
        submitEvidence: [{ attemptId: 'a0', capturedAt: 900, source: 'stage' }]
      });
      wireRow(row);
      await expect(requeueFailedTransaction('tx-1')).rejects.toThrow(UnverifiableSendRetryError);
      expect(row.status).toBe(ITransactionStatus.Failed);
    });
  });

  // Where the refusal lives, and why it moved. It used to be the PREDICATE, so
  // the Retry button simply never rendered for one of these rows. That is a dead
  // end: nothing on the row ever changes, so the button never comes back, and a
  // user who can see from their own balance that the send did not go through has
  // no way to say so - they re-send by hand, which is the double payment the
  // guard exists to prevent. So the predicate now answers only "is this a failed
  // row of a retryable type", the button always renders, and the refusal happens
  // at the requeue, where it can be acknowledged.
  it('keeps the Retry affordance for an executed send, and refuses at the requeue instead', async () => {
    expect(isRequeueableTransaction({ status: ITransactionStatus.Failed, type: 'send' })).toBe(true);

    const row = failedRow({ type: 'send', transactionId: undefined, requestBytes: undefined });
    wireRow(row);

    await expect(requeueFailedTransaction('tx-1')).rejects.toThrow(UnverifiableSendRetryError);
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  it('offers Retry on an Unconfirmed row: it is the exit while no verdict exists (#1081)', () => {
    expect(isRequeueableTransaction({ status: ITransactionStatus.Unconfirmed, type: 'send' })).toBe(true);
    expect(
      isRequeueableTransaction({ status: ITransactionStatus.Unconfirmed, type: 'send', restoredFromBackup: true })
    ).toBe(false);
  });

  it('hides UI Retry on Sepolia burns only once nothing remains to reconcile', () => {
    const { isDefinitivelyUnretryableSepoliaBurn } =
      jest.requireActual<typeof import('./uncertain-burn')>('./uncertain-burn');
    const sepolia = {
      status: ITransactionStatus.Failed,
      type: 'bridged-send' as const,
      extraInputs: { provider: 'usdcx' as const, destinationNetwork: 11155111 }
    };
    expect(isDefinitivelyUnretryableSepoliaBurn({ ...sepolia, neverCommittedAt: 1 } as never)).toBe(true);
    expect(isDefinitivelyUnretryableSepoliaBurn({ ...sepolia, preSubmitKill: true } as never)).toBe(true);
    expect(
      isDefinitivelyUnretryableSepoliaBurn({ ...sepolia, processingStartedAt: 100, preSubmitStop: true } as never)
    ).toBe(true);
    expect(
      isDefinitivelyUnretryableSepoliaBurn({
        ...sepolia,
        processingStartedAt: 100,
        preSubmitStop: true,
        submitEvidence: [{ attemptId: 'a1', capturedAt: 100, source: 'stage', preSubmitEnd: true }]
      } as never)
    ).toBe(true);
    expect(
      isDefinitivelyUnretryableSepoliaBurn({
        ...sepolia,
        processingStartedAt: 100,
        preSubmitStop: true,
        submitEvidence: [{ attemptId: 'a1', capturedAt: 100, source: 'stage' }]
      } as never)
    ).toBe(false);
    expect(isDefinitivelyUnretryableSepoliaBurn({ ...sepolia, mayHaveSubmitted: true } as never)).toBe(false);
  });

  // A retry would execute the same request and be refused again (#2147).
  it('withholds Retry from a claim or custom transaction whose proposal signing refused, and refuses its requeue', async () => {
    for (const type of ['consume', 'execute'] as const) {
      expect(isRequeueableTransaction({ status: ITransactionStatus.Failed, type })).toBe(true);
      expect(isRequeueableTransaction({ status: ITransactionStatus.Failed, type, proposalEffectRefused: true })).toBe(
        false
      );
    }
    const row = failedRow({ type: 'consume', stage: 'creating-proposal', proposalEffectRefused: true });
    wireRow(row);
    await expect(requeueFailedTransaction(row.id)).rejects.toThrow();
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  it('requeues an Unconfirmed row whose stage still matches (#1081)', async () => {
    const row = failedRow({ type: 'consume', status: ITransactionStatus.Unconfirmed, stage: 'sending' });
    wireRow(row);
    await requeueFailedTransaction(row.id);
    expect(row.status).toBe(ITransactionStatus.Queued);
  });

  it('applies the same guard to a swap (its PSWAP order would be created twice)', async () => {
    const row = failedRow({ type: 'swap', transactionId: undefined, requestBytes: undefined });
    wireRow(row);

    await expect(requeueFailedTransaction('tx-1')).rejects.toThrow(UnverifiableSendRetryError);
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  it('lets the user through once they acknowledge the send did not land', async () => {
    // The only exit from the refusal, and the reason it is not final: the wallet
    // cannot tell "failed before submitting" from "submitted and lost the reply",
    // but the user can read their own balance.
    const row = failedRow({ type: 'send', transactionId: undefined, requestBytes: undefined });
    wireRow(row);

    await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } });

    expect(row.status).toBe(ITransactionStatus.Queued);
    // Retracted, not stepped over: a later failure on this row is judged on its
    // own evidence rather than on a crossing the user has just ruled out.
    expect(row.mayHaveSubmitted).toBeUndefined();
  });

  it('still allows the retry when the row never left the queue (no processingStartedAt)', async () => {
    // `cancelStaleQueuedTransactions` / a Cancel pressed while still Queued: the
    // row never executed, so nothing could have been submitted.
    const row = failedRow({ type: 'send', transactionId: undefined, processingStartedAt: undefined });
    wireRow(row);

    await requeueFailedTransaction('tx-1');

    expect(row.status).toBe(ITransactionStatus.Queued);
  });

  // FUNDS-1: the guard used to be a CLOSED LIST of failure reasons, so a write
  // that failed from INSIDE its own pipeline after submit() had already landed
  // (an arbitrary error string matching no entry) left Retry enabled on a send
  // that was already on chain. The reason is no longer an input at all.
  it('refuses to requeue a send whose offscreen reply was lost after the write landed', async () => {
    // Chrome/SW shape: the offscreen document completed execute→prove→submit→apply
    // and then went away, so `chrome.runtime.sendMessage` rejected. `finishOpError`
    // used to surface that as a bare Error, and `cancelTransaction` persisted its
    // text verbatim with no `transactionId` ever stamped.
    const row = failedRow({
      type: 'send',
      transactionId: undefined,
      error: 'Error: The message channel closed before a response was received.',
      rawError: undefined
    });
    wireRow(row);

    await expect(requeueFailedTransaction('tx-1')).rejects.toThrow(UnverifiableSendRetryError);
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  it('refuses to requeue a send that failed with an ordinary pipeline error once it left the queue', async () => {
    // Deliberately conservative: nothing durable on the row distinguishes a
    // provably pre-submit execute failure from a submit whose reply was lost, so
    // the wallet declines the one-tap replay and the user re-initiates instead.
    const row = failedRow({ type: 'send', transactionId: undefined, error: 'Error: insufficient funds' });
    wireRow(row);

    await expect(requeueFailedTransaction('tx-1')).rejects.toThrow(UnverifiableSendRetryError);
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  it('still allows the retry for a swap that never left the queue', async () => {
    const row = failedRow({
      type: 'swap',
      transactionId: undefined,
      processingStartedAt: undefined,
      error: 'Error: insufficient funds'
    });
    wireRow(row);

    await requeueFailedTransaction('tx-1');

    expect(row.status).toBe(ITransactionStatus.Queued);
  });

  it('leaves Agglayer bridged-send and execute retryable (they replay persisted requestBytes)', () => {
    expect(
      isRequeueableTransaction({
        status: ITransactionStatus.Failed,
        type: 'bridged-send',
        bridgeProvider: 'agglayer'
      })
    ).toBe(true);
    expect(
      isRequeueableTransaction({
        status: ITransactionStatus.Failed,
        type: 'execute'
      })
    ).toBe(true);
  });

  it('refuses to requeue a legacy send row carrying outbound NEAR Intents tracking', async () => {
    const legacyNearIntents = failedRow({
      type: 'send',
      extraInputs: { oneClick: paymentTracking({ direction: 'miden-to-evm' }) }
    });
    wireRow(legacyNearIntents);

    const refusal = await requeueFailedTransaction('tx-1').catch(error => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(snapshotPendingRetry(refusal)).toBe('not_retryable');
  });

  it('refuses at the model layer even when a transactionId exists but the node has no record', async () => {
    // The affordance IS shown for a row that carries an id (the node check can
    // still reconcile it to Completed), so the resubmit path needs its own
    // backstop for the 'unknown' verdict.
    const row = failedRow({ type: 'send', transactionId: '0xabc', error: TRANSACTION_INTERRUPTED_ON_STARTUP });
    wireRow(row);
    mockVerifySendLanded.mockResolvedValue('unknown');

    const refusal = await requeueFailedTransaction('tx-1').catch(error => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.message).toBe(TRANSACTION_RETRY_UNSAFE_ERROR);
    expect(snapshotPendingRetry(refusal)).toBe('unsafe_retry');
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  it('still reconciles to Completed when the node reports that same row landed', async () => {
    const row = failedRow({ type: 'send', transactionId: '0xabc', error: TRANSACTION_INTERRUPTED_ON_STARTUP });
    wireRow(row);
    mockVerifySendLanded.mockResolvedValue('landed');

    await requeueFailedTransaction('tx-1');

    expect(row.status).toBe(ITransactionStatus.Completed);
  });
});

// The node rejects a replayed note only while the first copy is in flight, so a row's pinned `requestBytes` exempt
// it from none of the refusals a rebuilt send meets.
describe('requeueFailedTransaction - a pinned-bytes send, swap or bridge send that may have submitted', () => {
  const PINNED: [string, Partial<ITransaction>, string][] = [
    ['send', { type: 'send' }, RETRY_REFUSAL_COPY.sendStopped],
    ['Guardian swap', { type: 'swap' }, RETRY_REFUSAL_COPY.swapStopped],
    [
      'Agglayer bridged-send',
      { type: 'bridged-send', extraInputs: { provider: 'agglayer' } },
      RETRY_REFUSAL_COPY.sendStopped
    ],
    ['USDCx bridged-send', { type: 'bridged-send', extraInputs: { provider: 'usdcx' } }, RETRY_REFUSAL_COPY.sendStopped]
  ];
  const pinned = (overrides: Partial<ITransaction>) =>
    failedRow({ transactionId: undefined, requestBytes: new Uint8Array([7, 7, 7]), ...overrides });

  it.each(PINNED)(
    'a %s with pinned request bytes that left the queue is refused until acknowledged, then replays the same bytes',
    async (_label, overrides, copy) => {
      const row = pinned(overrides);
      const kept = row.requestBytes;
      wireRow(row);

      const refusal = await requeueFailedTransaction('tx-1').catch(error => error);
      expect(refusal).toBeInstanceOf(UnverifiableSendRetryError);
      expect(refusal.message).toBe(copy);
      expect(acknowledgementOf(refusal)).toEqual({ attemptId: 'a1' });
      expect(row.status).toBe(ITransactionStatus.Failed);

      await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } });
      expect(row.status).toBe(ITransactionStatus.Queued);
      expect(row.requestBytes).toBe(kept);
    }
  );

  it.each(PINNED)(
    'a pinned-bytes %s with a transactionId the node cannot place is refused outright',
    async (_label, overrides) => {
      const row = pinned({ ...overrides, transactionId: '0xabc' });
      wireRow(row);

      const refusal = await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } }).catch(
        error => error
      );
      expect(refusal.message).toBe(TRANSACTION_RETRY_UNSAFE_ERROR);
      expect(snapshotPendingRetry(refusal)).toBe('unsafe_retry');
      expect(row.status).toBe(ITransactionStatus.Failed);
    }
  );

  it.each(PINNED)(
    'a pinned-bytes %s that provably ended before its submit requeues with no refusal',
    async (_label, overrides) => {
      for (const error of [STALE_PROOF_ERROR, PROOF_FRESHNESS_UNKNOWN_ERROR]) {
        const row = pinned({ ...overrides, stage: 'proving', error });
        wireRow(row);

        await requeueFailedTransaction('tx-1');

        expect(row.status).toBe(ITransactionStatus.Queued);
      }
    }
  );

  it('clears requestBytes and keeps mayHaveSubmitted unset when an offscreen recallable send ends unsent at sending or submitting (#2325)', async () => {
    for (const stage of ['sending', 'submitting'] as const) {
      for (const error of [STALE_PROOF_ERROR, PROOF_FRESHNESS_UNKNOWN_ERROR]) {
        const row = pinned({
          type: 'send',
          stage,
          error,
          mayHaveSubmitted: undefined,
          submitEvidence: [{ attemptId: 'a1', capturedAt: 1000, source: 'pin', raisedFlag: true, preSubmitEnd: true }]
        });
        wireRow(row);

        await requeueFailedTransaction('tx-1');

        expect(row.status).toBe(ITransactionStatus.Queued);
        expect(row.requestBytes).toBeUndefined();
        expect(row.mayHaveSubmitted).toBeUndefined();
      }
    }
  });

  it('a consume and a nullifier-listing execute still requeue with no refusal', async () => {
    const consume = failedRow({ type: 'consume' });
    wireRow(consume);
    await requeueFailedTransaction('tx-1');
    expect(consume.status).toBe(ITransactionStatus.Queued);

    const execute = failedRow({
      type: 'execute',
      requestBytes: new Uint8Array([7]),
      submitEvidence: [
        { attemptId: 'a1', capturedAt: 1150, source: 'stage', nullifiers: ['0x01'], verdict: 'unresolvable' }
      ]
    });
    wireRow(execute);
    await requeueFailedTransaction('tx-1');
    expect(execute.status).toBe(ITransactionStatus.Queued);
  });
});

describe('isCancellableTransaction', () => {
  it('offers Cancel on any pending value transfer', () => {
    for (const status of [ITransactionStatus.Queued, ITransactionStatus.GeneratingTransaction]) {
      expect(isCancellableTransaction({ status, type: 'send' })).toBe(true);
    }
  });

  it('never offers Cancel on a terminal row', () => {
    for (const status of [ITransactionStatus.Completed, ITransactionStatus.Failed]) {
      expect(isCancellableTransaction({ status, type: 'send' })).toBe(false);
    }
    expect(isCancellableTransaction({ status: undefined, type: 'send' })).toBe(false);
  });

  // A structural op is cancellable only up to pickup. Past that its tail runs
  // beyond the on-chain write - the direct guardian switch can spend minutes in
  // post-commit registration retries - so failing the row stops nothing, cannot
  // be retried, and only replaces a rotation that DID land with a row claiming
  // it failed.
  it('withdraws Cancel from a structural op once it has been picked up', () => {
    for (const type of ['switch-guardian', 'replace-hot-key', 'update-procedure-threshold'] as const) {
      expect(isCancellableTransaction({ status: ITransactionStatus.Queued, type })).toBe(true);
      expect(isCancellableTransaction({ status: ITransactionStatus.GeneratingTransaction, type })).toBe(false);
    }
  });
});

describe('isRequeueableTransaction', () => {
  it('accepts failed rows of re-queueable types only', () => {
    for (const type of ['send', 'consume', 'swap', 'bridged-send', 'execute'] as const) {
      expect(isRequeueableTransaction({ status: ITransactionStatus.Failed, type })).toBe(true);
    }
    for (const type of ['switch-guardian', 'replace-hot-key', 'update-procedure-threshold'] as const) {
      expect(isRequeueableTransaction({ status: ITransactionStatus.Failed, type })).toBe(false);
    }
  });

  it('excludes earn-deposit: the surrounding Epoch intent is already abandoned', () => {
    // Re-running only the Miden leg would mint a fresh P2IDE collateral note to
    // the allocator with no quote and no intent behind it, locking the user's
    // funds until the note's reclaim height. The user re-initiates from the Earn
    // flow instead. (The locked-wallet Queued path and
    // ApplyTransactionAfterSubmitFailed still include earn-deposit - the intent
    // is still live in both of those.)
    expect(isRequeueableTransaction({ status: ITransactionStatus.Failed, type: 'earn-deposit' })).toBe(false);
  });

  it('excludes an Epoch (Fast) bridged-send for the same reason as earn-deposit', () => {
    // The Epoch row is a recallable P2IDE collateral note sent to the allocator;
    // its meaning lives in an out-of-band Epoch intent that is already abandoned
    // by the time the row fails. Re-queueing would mint a SECOND collateral note
    // with no quote and no intent, then report "Bridged to EVM".
    expect(
      isRequeueableTransaction({ status: ITransactionStatus.Failed, type: 'bridged-send', bridgeProvider: 'epoch' })
    ).toBe(false);
  });

  it('excludes a NEAR Intents bridged-send, Failed or Unconfirmed: its quote is bound to the old attempt', () => {
    for (const status of [ITransactionStatus.Failed, ITransactionStatus.Unconfirmed]) {
      expect(isRequeueableTransaction({ status, type: 'bridged-send', bridgeProvider: 'near-intents' })).toBe(false);
    }
  });

  it('excludes a legacy send row carrying outbound NEAR Intents tracking, Failed or Unconfirmed', () => {
    const oneClick = paymentTracking({ direction: 'miden-to-evm' });
    for (const status of [ITransactionStatus.Failed, ITransactionStatus.Unconfirmed]) {
      expect(isRequeueableTransaction({ status, type: 'send', extraInputs: { oneClick } })).toBe(false);
    }
  });

  it('excludes a market deposit bridged-send row, Failed or Unconfirmed, even on USDCx CCTP', () => {
    const marketDeposit = {
      venue: 'perps' as const,
      transferId: 'perps-cctp-dep-1',
      burnerIndex: 0,
      burnerAddress: '0x1111111111111111111111111111111111111111',
      rail: 'usdcx-cctp' as const,
      amountUsd: '50'
    };
    for (const status of [ITransactionStatus.Failed, ITransactionStatus.Unconfirmed]) {
      expect(
        isRequeueableTransaction({
          status,
          type: 'bridged-send',
          bridgeProvider: 'usdcx',
          extraInputs: { provider: 'usdcx', marketDeposit }
        })
      ).toBe(false);
    }
  });

  it('keeps an Agglayer (Slow) bridged-send retryable', () => {
    // Agglayer rows carry a pre-built, self-contained B2AGG `requestBytes`, so a
    // replay re-runs the same request and is meaningful.
    expect(
      isRequeueableTransaction({ status: ITransactionStatus.Failed, type: 'bridged-send', bridgeProvider: 'agglayer' })
    ).toBe(true);
  });

  it('rejects non-failed rows regardless of type', () => {
    expect(isRequeueableTransaction({ status: ITransactionStatus.Completed, type: 'send' })).toBe(false);
    expect(isRequeueableTransaction({ status: ITransactionStatus.Queued, type: 'send' })).toBe(false);
    expect(isRequeueableTransaction({ status: undefined, type: 'send' })).toBe(false);
  });

  it('rejects a row restored from a backup, whatever its type', () => {
    // Requeueing re-signs the row's own recipient and amount with no
    // confirmation, and for an imported row those came from whoever authored
    // the file - the type being retryable is exactly what makes it dangerous.
    for (const type of ['send', 'consume', 'swap', 'bridged-send', 'execute'] as const) {
      expect(isRequeueableTransaction({ status: ITransactionStatus.Failed, type, restoredFromBackup: true })).toBe(
        false
      );
    }
  });
});

// The predicate is only advisory - what must actually hold is that the write
// path refuses. Asserting the predicate alone passes even if `requeueFailedTransaction`
// stops consulting it, which is the regression that would re-open the hole.
describe('requeueFailedTransaction - imported rows', () => {
  it('refuses to queue a row restored from a backup', async () => {
    const row = { ...failedRow(), restoredFromBackup: true };
    wireRow(row);

    await expect(requeueFailedTransaction('tx-1')).rejects.toThrow(/not retryable/i);
    expect(row.status).toBe(ITransactionStatus.Failed);
  });
});

describe('requeueFailedTransaction', () => {
  // The queue's order moves to the retry, but the time the row was first queued stays: a claim's first queue time is
  // when its note was first claimed, which the USDCx deposit pairing orders notes by.
  it('keeps the first queue time of a row across every retry', async () => {
    const row = failedRow({ type: 'consume' });
    wireRow(row);

    await requeueFailedTransaction('tx-1');
    expect(row.firstInitiatedAt).toBe(1000);
    expect(row.initiatedAt).toBeGreaterThan(1000);

    Object.assign(row, { status: ITransactionStatus.Failed, initiatedAt: 5000 });
    await requeueFailedTransaction('tx-1');
    expect(row.firstInitiatedAt).toBe(1000);
  });

  it('resets the row to Queued and clears every failure/backoff field', async () => {
    // `execute` rather than the default `send`: this asserts the field clearing on
    // a row that DID execute, and only the rebuilt-request types (send/swap) are
    // barred from replaying in that state.
    const row = failedRow({ type: 'execute' });
    wireRow(row);
    const before = Math.floor(Date.now() / 1000);

    await requeueFailedTransaction('tx-1');

    expect(row.status).toBe(ITransactionStatus.Queued);
    expect(row.initiatedAt).toBeGreaterThanOrEqual(before);
    // Re-stamped alongside the timestamp. `initiatedAt` is whole seconds, so the
    // processing loop breaks ties on `queuedSeq` - keeping the original (smaller)
    // sequence would sort this requeue AHEAD of anything queued in the same
    // second, inverting the FIFO order the tie-break exists to impose.
    expect(row.queuedSeq).toBeGreaterThan(1);
    expect(row.processingStartedAt).toBeUndefined();
    expect(row.attemptId).toBeUndefined();
    expect(row.completedAt).toBeUndefined();
    expect(row.stage).toBeUndefined();
    // Stale requeue-backoff must not delay an explicit user retry.
    expect(row.nextEligibleAt).toBeUndefined();
    // Nor may a spent unauthorized-retry budget be inherited: the row would get
    // one automatic attempt at most before the arm concluded it had already run
    // out of time, on a retry the user asked for minutes or days later.
    expect(row.unauthorizedRetryUntil).toBeUndefined();
    // Or the guardian backoff the failed attempts built (#1223).
    expect(row.requeueStreak).toBeUndefined();
    expect(row.lastDeferral).toBeUndefined();
    expect(row.backpressureReason).toBeUndefined();
    expect(row.candidateAbandonOutcome).toBeUndefined();
    // Or the Guardian-busy mark, so the retried row does not open on a wait it is not in (#312).
    expect(row.guardianBusy).toBeUndefined();
    expect(row.error).toBeUndefined();
    expect(row.rawError).toBeUndefined();
    expect(row.displayMessage).toBeUndefined();
    expect(row.displayIcon).toBe('DEFAULT');
  });

  it('clears the failed attempt’s stage stamps so the retry times its own steps', async () => {
    // `setTransactionStage` is first-entry-wins (#524): carrying the failed
    // attempt's boundaries over would make the retried attempt's steps render
    // the FAILED attempt's durations, with only `complete` re-stamped.
    const row = failedRow({ type: 'execute' });
    row.stageTimestamps = { executing: 1_000, proving: 2_000, submitting: 5_000 };
    wireRow(row);

    await requeueFailedTransaction('tx-1');

    expect(row.stageTimestamps).toBeUndefined();
  });

  it('restores the pre-failure display icon per type', async () => {
    const cases: Array<[ITransaction['type'], ITransaction['displayIcon']]> = [
      ['consume', 'RECEIVE'],
      ['swap', 'SWAP'],
      ['bridged-send', 'SEND'],
      ['execute', 'DEFAULT']
    ];
    for (const [type, icon] of cases) {
      // Never left the queue, so `swap` is retryable here too (see the
      // double-send guard tests above for the executed case).
      const row = failedRow({ type, processingStartedAt: undefined });
      wireRow(row);
      // eslint-disable-next-line no-await-in-loop
      await requeueFailedTransaction('tx-1');
      expect(row.displayIcon).toBe(icon);
    }
  });

  it('throws for a missing row', async () => {
    wireRow(undefined);
    await expect(requeueFailedTransaction('gone')).rejects.toThrow('not found');
  });

  it('throws for a non-retryable type and leaves the row untouched', async () => {
    const row = failedRow({ type: 'replace-hot-key' });
    wireRow(row);
    const refusal = await requeueFailedTransaction('tx-1').catch(error => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.message).toContain('not retryable');
    expect(snapshotPendingRetry(refusal)).toBe('not_retryable');
    expect(row.status).toBe(ITransactionStatus.Failed);
  });

  it('throws for a failed Epoch bridged-send and leaves the row untouched', async () => {
    // Guards the backend entry point, not just the Retry button: a second
    // collateral note would be locked to the allocator until its reclaim height.
    const row = failedRow({ type: 'bridged-send', extraInputs: { provider: 'epoch' } });
    wireRow(row);
    const refusal = await requeueFailedTransaction('tx-1').catch(error => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.message).toContain('not retryable');
    expect(snapshotPendingRetry(refusal)).toBe('not_retryable');
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(mockVerifySendLanded).not.toHaveBeenCalled();
  });

  it('throws for a failed NEAR Intents bridged-send and leaves the row untouched', async () => {
    // A replay would send to the deposit address of an old quote: after its deadline the deadline check fails it,
    // and before it the rebuilt note could pay the address twice. The user starts a new send with a new quote.
    const row = failedRow({ type: 'bridged-send', extraInputs: { provider: 'near-intents' } });
    wireRow(row);
    const refusal = await requeueFailedTransaction('tx-1').catch(error => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.message).toContain('not retryable');
    expect(snapshotPendingRetry(refusal)).toBe('not_retryable');
    expect(row.status).toBe(ITransactionStatus.Failed);
    expect(mockVerifySendLanded).not.toHaveBeenCalled();
  });

  it('requeues a failed Agglayer bridged-send that left the queue once the user acknowledges it', async () => {
    const row = failedRow({ type: 'bridged-send', extraInputs: { provider: 'agglayer' } });
    wireRow(row);
    await retryAfterAsking();
    expect(row.status).toBe(ITransactionStatus.Queued);
  });

  it('throws for a completed row (never downgrades a landed tx)', async () => {
    const row = failedRow({ status: ITransactionStatus.Completed });
    wireRow(row);
    const refusal = await requeueFailedTransaction('tx-1').catch(error => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.message).toContain('not retryable');
    expect(snapshotPendingRetry(refusal)).toBe('not_retryable');
    expect(row.status).toBe(ITransactionStatus.Completed);
  });
});

// A guardian recallable send is the only `send` row with cached bytes. Those
// bytes freeze an absolute reclaim height AND the outgoing asset's vault key, so
// a retry has to rebuild them - but they also pin the note id, which the node
// rejects as a duplicate while the first copy is in flight. Hence the stage gate:
// rebuild only when the last attempt provably never submitted. Each of these rows
// left the queue, so its Retry asks first.
describe('requeueFailedTransaction - cached requestBytes', () => {
  const bytes = () => new Uint8Array([1, 2, 3]);

  // `signing-locally` belongs in this set for the same reason the rest do: the
  // offline rotation signs hot+cold BEFORE it executes anything, so a row that
  // failed there provably never submitted. Left out, it would fall to the
  // conservative "may have submitted" side and keep stale bytes.
  it.each(['syncing', 'creating-proposal', 'signing-proposal', 'signing-locally', 'executing', 'proving'] as const)(
    "drops a send's bytes when it failed pre-submit at %s",
    async stage => {
      const row = failedRow({ type: 'send', stage, requestBytes: bytes() });
      wireRow(row);

      await retryAfterAsking();

      expect(row.requestBytes).toBeUndefined();
    }
  );

  // A missing stage looks like "never ran" and is the opposite. Bytes only
  // exist once the row got past the 'syncing'/'sending' stamps, so a row that
  // has them AND no stage was reset by an earlier requeue - and what it was
  // reset from is precisely what is unknown. Rows written by an older build
  // reach this with no `mayHaveSubmitted` to fall back on.
  it("KEEPS a send's bytes when the stage is missing but bytes exist", async () => {
    const kept = bytes();
    const row = failedRow({ type: 'send', stage: undefined, requestBytes: kept });
    wireRow(row);

    await retryAfterAsking();

    expect(row.requestBytes).toBe(kept);
    expect(row.mayHaveSubmitted).toBe(true);
  });

  // 'sending' is the one that looks safe and is not. It is stamped before the
  // guardian leaf, and only the INLINE leaf then advances it - the offscreen
  // leaf (`dispatchGuardianPipeline`, the default build) takes no stage callback,
  // so a row that executed, proved, SUBMITTED and then lost its realm is still
  // sitting at 'sending'. Clearing there would let Retry mint a fresh note
  // serial for a transfer that already landed.
  it("KEEPS a send's bytes at 'sending', which the offscreen leaf never advances", async () => {
    const kept = bytes();
    const row = failedRow({ type: 'send', stage: 'sending', requestBytes: kept });
    wireRow(row);

    await retryAfterAsking();

    expect(row.requestBytes).toBe(kept);
    expect(row.status).toBe(ITransactionStatus.Queued);
  });

  // 'submitting' is stamped immediately BEFORE provenTx.submit(), so the submit
  // may have reached the node. Reusing the bytes re-emits the same note id, which
  // the node rejects while the first copy is in flight; rebuilding would draw a
  // fresh serial number that it never rejects.
  it.each(['submitting', 'confirming', 'guardian-syncing'] as const)(
    "KEEPS a send's bytes when the failure at %s could have submitted",
    async stage => {
      const kept = bytes();
      const row = failedRow({ type: 'send', stage, requestBytes: kept });
      wireRow(row);

      await retryAfterAsking();

      expect(row.requestBytes).toBe(kept);
      expect(row.status).toBe(ITransactionStatus.Queued);
    }
  );

  it("never drops a swap's bytes - the PSWAP flow requires byte-identical reuse", async () => {
    const kept = bytes();
    const row = failedRow({ type: 'swap', stage: 'executing', requestBytes: kept });
    wireRow(row);

    await retryAfterAsking();

    expect(row.requestBytes).toBe(kept);
  });

  // The pre-built bridge note carries the mandate-binding attachment this
  // builder cannot reproduce.
  it("never drops a bridged-send's bytes", async () => {
    const kept = bytes();
    const row = failedRow({ type: 'bridged-send', stage: 'executing', requestBytes: kept });
    wireRow(row);

    await retryAfterAsking();

    expect(row.requestBytes).toBe(kept);
  });

  // `verifySendLanded` makes a network round trip between the row read and the
  // write, so a concurrent retry can requeue the row and the loop can advance the
  // new attempt in that window. Writing blind would reset a live transaction and
  // clear the NEW attempt's bytes on the strength of the OLD attempt's stage.
  it('leaves the row alone when it moved on during the landed-check round trip', async () => {
    const kept = bytes();
    const row = failedRow({ type: 'send', stage: 'executing', requestBytes: kept });
    wireRow(row);
    mockVerifySendLanded.mockImplementation(async () => {
      // A concurrent retry already requeued it and the loop picked it back up.
      row.status = ITransactionStatus.GeneratingTransaction;
      row.stage = 'submitting';
      return 'unknown';
    });

    // Acknowledged on the first tap, so the plan reaches the write this case is about.
    await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a1' } });

    expect(row.status).toBe(ITransactionStatus.GeneratingTransaction);
    expect(row.stage).toBe('submitting');
    expect(row.requestBytes).toBe(kept);
  });
});

// The stage gate alone is amnesiac: requeueing resets `stage` to undefined, so
// the "this attempt may have submitted" signal survived exactly one retry and
// the NEXT failure - at an early, genuinely pre-submit stage - cleared the very
// bytes the previous retry protected. `mayHaveSubmitted` is the sticky record
// that makes the guard hold across requeues, and an acknowledgement keeps it on a
// send that holds bytes, so the acknowledged Retry replays them.
describe('requeueFailedTransaction - mayHaveSubmitted is sticky', () => {
  const bytes = () => new Uint8Array([1, 2, 3]);

  it('stamps the row when it keeps bytes for a possibly-submitted send', async () => {
    const row = failedRow({ type: 'send', stage: 'submitting', requestBytes: bytes() });
    wireRow(row);

    await retryAfterAsking();

    expect(row.mayHaveSubmitted).toBe(true);
    // The stage that justified it is gone - which is exactly why it is persisted.
    expect(row.stage).toBeUndefined();
  });

  it('does not stamp a send that provably never submitted', async () => {
    const row = failedRow({ type: 'send', stage: 'proving', requestBytes: bytes() });
    wireRow(row);

    await retryAfterAsking();

    expect(row.mayHaveSubmitted).toBeUndefined();
    expect(row.requestBytes).toBeUndefined();
  });

  // The regression: attempt A dies at 'submitting' (bytes kept, flag set),
  // the retry is picked up and attempt B dies at 'syncing'. Stage-only, that
  // second failure reads as pre-submit and rebuilds the note id that lets the
  // node reject attempt A's transfer while it is in flight.
  it('keeps bytes on a LATER pre-submit failure once the flag is set', async () => {
    const kept = bytes();
    const row = failedRow({ type: 'send', stage: 'syncing', requestBytes: kept, mayHaveSubmitted: true });
    wireRow(row);

    await retryAfterAsking();

    expect(row.requestBytes).toBe(kept);
    expect(row.mayHaveSubmitted).toBe(true);
  });

  // Same hole, reached without a second user Retry: the requeued row sits
  // Queued with no stage until `cancelStaleQueuedTransactions` fails it, and
  // `cancelTransaction` writes no stage - so a missing stage plus live bytes is
  // reachable and must NOT be read as proof of never having submitted.
  it('keeps bytes when the flag is set and the stage is missing entirely', async () => {
    const kept = bytes();
    const row = failedRow({ type: 'send', stage: undefined, requestBytes: kept, mayHaveSubmitted: true });
    wireRow(row);

    await retryAfterAsking();

    expect(row.requestBytes).toBe(kept);
  });

  // Asserted through its consequence, not the field: a test that only checked
  // `mayHaveSubmitted` were still true would pass even with the sticky half of
  // the gate deleted, since nothing ever writes `false`.
  it('never unsets the flag, so the bytes stay protected on a pre-submit failure', async () => {
    const kept = bytes();
    const row = failedRow({ type: 'send', stage: 'executing', requestBytes: kept, mayHaveSubmitted: true });
    wireRow(row);

    await retryAfterAsking();

    expect(row.requestBytes).toBe(kept);
    expect(row.mayHaveSubmitted).toBe(true);
  });

  // The cancelled-mid-flight sequence, from the row's point of view. A cancel
  // (Cancel button, or the stale-queued reaper) fails the row while the leaf is
  // still proving; nothing aborts the leaf, so it goes on to stamp the flag and
  // submit, but `setTransactionStage` refuses to advance a terminal row and the
  // stage stays 'proving' forever. Reading the stage alone therefore says
  // "never broadcast" about a transfer that landed - clearing the bytes here
  // would rebuild the serial and pay the recipient a second time.
  it('keeps bytes when the stage says pre-submit but the leaf recorded a crossing', async () => {
    const kept = bytes();
    const row = failedRow({ type: 'send', stage: 'proving', requestBytes: kept, mayHaveSubmitted: true });
    wireRow(row);

    await retryAfterAsking();

    expect(row.requestBytes).toBe(kept);
  });

  // `send` is the only type whose bytes this gate can drop, so stamping the flag
  // on a swap would persist a signal nothing reads and imply a guard swaps don't
  // have (their bytes are unconditionally reused).
  it('does not stamp a non-send row, whose bytes are never cleared anyway', async () => {
    const kept = bytes();
    const row = failedRow({ type: 'swap', stage: 'submitting', requestBytes: kept });
    wireRow(row);

    await retryAfterAsking();

    expect(row.mayHaveSubmitted).toBeUndefined();
    expect(row.requestBytes).toBe(kept);
  });
});

it('retains the actual missing-row refusal without replacing its Error or adding a read', async () => {
  const first = jest.fn(async () => undefined);
  mockTransactionsWhere.mockReturnValueOnce({ first });
  const error = await requeueFailedTransaction('private-missing').catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(snapshotPendingRetry(error)).toBe('row_missing');
  expect(first).toHaveBeenCalledTimes(1);
});

describe('requeueFailedTransaction - C-7 raisedFlag ownership across retries (F11)', () => {
  it('strips stale raisedFlag when proven requeue clears mayHaveSubmitted so a retried attempt can retract pre-submit', async () => {
    const row = failedRow({
      id: 'tx-1',
      type: 'send',
      stage: 'proving',
      attemptId: 'a0',
      error: 'Something broke',
      mayHaveSubmitted: true,
      neverCommittedAt: 1000,
      requestBytes: new Uint8Array([1, 2, 3]),
      submitEvidence: [
        {
          attemptId: 'a0',
          capturedAt: 950,
          source: 'pin',
          guardianProposalNonce: 1,
          verdict: 'never-committed',
          raisedFlag: true
        }
      ]
    });
    wireRow(row);

    await requeueFailedTransaction('tx-1');
    expect(row.mayHaveSubmitted).toBeUndefined();
    expect(row.submitEvidence?.[0]).not.toHaveProperty('raisedFlag');
    expect(row.submitEvidence?.[0]).toMatchObject({ attemptId: 'a0', verdict: 'never-committed' });

    row.status = ITransactionStatus.GeneratingTransaction;
    row.attemptId = 'a1';
    await pinGuardianCrossing('tx-1', { attemptId: 'a1', fromExecute: false, guardianProposalNonce: 2 });
    expect(row.mayHaveSubmitted).toBe(true);

    await markAttemptPreSubmitEnd('tx-1', 'a1');
    await retractSubmitCrossing('tx-1', 'a1', 'proving');
    expect(row.mayHaveSubmitted).toBeUndefined();

    row.status = ITransactionStatus.Failed;
    row.error = STALE_PROOF_ERROR;
    row.stage = 'proving';

    await expect(requeueFailedTransaction('tx-1')).resolves.toBeUndefined();
    expect(row.status).toBe(ITransactionStatus.Queued);
  });

  it('strips stale raisedFlag on acknowledged plain-send requeue while preserving prior evidence fields', async () => {
    const row = failedRow({
      id: 'tx-1',
      type: 'send',
      stage: 'sending',
      attemptId: 'a0',
      error: 'Network timeout',
      mayHaveSubmitted: true,
      requestBytes: undefined,
      submitEvidence: [
        {
          attemptId: 'a0',
          capturedAt: 950,
          source: 'stage',
          transactionId: '0x01',
          endedBy: 'out-of-band',
          endedAt: 980,
          raisedFlag: true
        }
      ]
    });
    wireRow(row);

    await requeueFailedTransaction('tx-1', { acknowledged: { attemptId: 'a0' } });
    expect(row.mayHaveSubmitted).toBeUndefined();
    expect(row.submitEvidence?.[0]).not.toHaveProperty('raisedFlag');
    expect(row.submitEvidence?.[0]).toMatchObject({
      attemptId: 'a0',
      transactionId: '0x01',
      endedBy: 'out-of-band',
      endedAt: 980
    });

    row.status = ITransactionStatus.GeneratingTransaction;
    row.attemptId = 'a1';
    await recordSubmitCrossing('tx-1', undefined, { attemptId: 'a1', fromExecute: false });
    expect(row.mayHaveSubmitted).toBe(true);

    await markAttemptPreSubmitEnd('tx-1', 'a1');
    expect(row.mayHaveSubmitted).toBeUndefined();
  });
});
