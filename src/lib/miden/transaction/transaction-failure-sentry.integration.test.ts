import { Capacitor, registerPlugin } from '@capacitor/core';
import { APIError } from '@epoch-protocol/epoch-intents-sdk';
import Dexie from 'dexie';

import { ProofFreshnessUnknownError, StaleProofError } from 'lib/miden/guardian/proof-freshness';
import * as Repo from 'lib/miden/repo';
import { captureCrash } from 'lib/telemetry/crash';
import { snapshotCrashDiagnostics } from 'lib/telemetry/crash-diagnostics';
import { reportTransactionFailure } from 'lib/telemetry/transaction-failure';
import { NativeReown, type ReownPlugin } from 'lib/walletconnect/native';
import { readReownNativeFailure, type ReownNativeFailure } from 'lib/walletconnect/native-request-failure';

import {
  cancelStaleQueuedTransactions,
  cancelStuckTransactions,
  cancelTransaction,
  failInterruptedTransactions,
  markStartedInThisRealm,
  markTransactionUnconfirmed,
  MAX_QUEUED_AGE,
  MAX_WAIT_BEFORE_CANCEL,
  resolveExpiredInProgressBlocker,
  SESSION_STARTED_AT,
  verifyStuckTransactionsFromNode
} from './cancel';
import {
  markBridgedSendFailed,
  resolveUnconfirmedSwitch,
  updateBridgedReceivePhase,
  updateEarnWithdrawPhase
} from './complete';
import {
  INVALID_NOTE_ERROR,
  ProposalEffectRefusedError,
  ROTATION_FUNDING_NON_NATIVE_ERROR,
  ROTATION_FUNDING_NOTE_UNAVAILABLE_ERROR,
  ROTATION_PENDING_CONSUME_ERROR,
  RotationGateConsumeRefusal,
  TRANSACTION_EXPIRED_ERROR,
  TRANSACTION_FORCE_CANCELLED_ERROR,
  TRANSACTION_INTERRUPTED_ERROR,
  TRANSACTION_INTERRUPTED_ON_STARTUP,
  TRANSACTION_STUCK_ERROR,
  UNCONFIRMED_FAILURE_REASONS,
  USER_CANCELLED_TRANSACTION_REASON,
  WALLET_FAILURE_REASONS
} from './constants';
import { updateTransactionStatus } from './helper';
import { generateTransactionsLoop, safeGenerateTransactionsLoop } from './index';
import {
  recordQueueAdmission,
  consumeQueueAdmission,
  peekHeadOfLineBlockerKey,
  peekQueueLoopIdleReason,
  pruneQueueAdmission,
  recordQueueLoopIdleReason
} from './queue-admission-diagnostics';
import { requeueFailedTransaction } from './retry';
import { ITransaction, ITransactionStatus } from '../db/types';

jest.mock('lib/telemetry/transaction-failure', () => ({
  reportTransactionFailure: jest.fn(),
  submitRejectedNodeError: jest.requireActual('lib/telemetry/transaction-failure').submitRejectedNodeError
}));
jest.mock('lib/telemetry/crash', () => ({ captureCrash: jest.fn() }));
jest.mock('lib/telemetry/report-operation', () => ({ reportOperation: jest.fn() }));
jest.mock('../back/background-notification', () => ({
  notifyBackgroundTransactionFailed: jest.fn(),
  notifyBackgroundTransactionNotConfirmed: jest.fn()
}));
const mockNoteDetails = jest.fn(async (): Promise<unknown[]> => []);
const mockSyncState = jest.fn<Promise<void>, []>(async () => {
  throw new Error('sync not stubbed');
});
const mockGetWalletStorageFailure = jest.fn<Promise<string | undefined>, []>(async () => undefined);
jest.mock('../storage-health', () => ({
  ...jest.requireActual('../storage-health'),
  getWalletStorageFailure: () => mockGetWalletStorageFailure()
}));
jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: {
    getInputNoteDetails: () => mockNoteDetails(),
    syncState: () => mockSyncState()
  }
}));
jest.mock('../sdk/miden-client', () => ({
  ...jest.requireActual('../sdk/miden-client'),
  withWasmClientLock: async (fn: (hold: object) => unknown) => fn({}),
  assertWasmHoldCurrent: () => {}
}));
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isMobile: () => false }));
const importQueuedNotes = () =>
  jest.requireActual<typeof import('../activity/notes')>('../activity/notes').importAllNotes();
const mockImportAllNotes = jest.fn(importQueuedNotes);
jest.mock(
  '../activity/notes',
  () =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === '__esModule') return true;
          if (key === 'importAllNotes') return () => mockImportAllNotes();
          return Reflect.get(jest.requireActual<typeof import('../activity/notes')>('../activity/notes'), key);
        }
      }
    )
);
jest.mock('@capacitor/core', () => {
  const actual = jest.requireActual<typeof import('@capacitor/core')>('@capacitor/core');
  const reown = { sendTransaction: jest.fn() };
  return {
    ...actual,
    Capacitor: { ...actual.Capacitor, getPlatform: jest.fn(actual.Capacitor.getPlatform) },
    registerPlugin: jest.fn((name: string, implementations?: Parameters<typeof actual.registerPlugin>[1]) =>
      name === 'Reown' ? reown : actual.registerPlugin(name, implementations)
    )
  };
});

const rawReown = registerPlugin<ReownPlugin>('Reown');
const { Capacitor: actualCapacitor } = jest.requireActual<typeof import('@capacitor/core')>('@capacitor/core');
const report = jest.mocked(reportTransactionFailure);
const row = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'tx',
  type: 'execute',
  accountId: 'private-account',
  status: ITransactionStatus.GeneratingTransaction,
  initiatedAt: 1000,
  displayIcon: 'DEFAULT',
  stage: 'proving',
  delegateTransaction: true,
  ...overrides
});
const phased = (type: 'earn-withdraw' | 'bridged-receive', phase: string): ITransaction =>
  row({ type, status: ITransactionStatus.Completed, extraInputs: { phase } });

beforeEach(async () => {
  jest.clearAllMocks();
  mockImportAllNotes.mockReset().mockImplementation(importQueuedNotes);
  jest.mocked(Capacitor.getPlatform).mockImplementation(actualCapacitor.getPlatform);
  jest.mocked(rawReown.sendTransaction).mockReset();
  await Repo.transactions.clear();
});

describe('committed terminal transaction failure reports', () => {
  it('uses the persisted operation, stage and proving route rather than stale caller fields', async () => {
    const error = new Error('assertion failed');
    await Repo.transactions.put(row());

    await cancelTransaction(row({ type: 'send', stage: 'syncing', delegateTransaction: false }), error);

    expect((await Repo.transactions.get('tx'))?.status).toBe(ITransactionStatus.Failed);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({
      approvalExpiredContext: {
        preSubmitDominantPhase: 'unavailable',
        preSubmitElapsed: 'unavailable',
        preSubmitHidden: 'not_measured',
        proofWindow: 'unavailable'
      },
      point: 'pipeline',
      type: 'execute',
      stage: 'proving',
      delegateTransaction: true,
      diagnostics: undefined,
      error,
      submitCrossing: 'unavailable'
    });
  });

  it('forwards only the stored request diagnostics alongside the closed transaction fields', async () => {
    const diagnostics = { authPreparation: 'wallet_enriched', authLayout: 'fee', commitmentMatch: 'fee' } as const;
    await Repo.transactions.put(row({ failureDiagnostics: diagnostics }));
    await cancelTransaction(row(), 'failed');
    expect(report).toHaveBeenCalledWith({
      approvalExpiredContext: {
        preSubmitDominantPhase: 'unavailable',
        preSubmitElapsed: 'unavailable',
        preSubmitHidden: 'not_measured',
        proofWindow: 'unavailable'
      },
      point: 'pipeline',
      type: 'execute',
      stage: 'proving',
      delegateTransaction: true,
      diagnostics,
      error: 'failed',
      submitCrossing: 'unavailable'
    });
  });

  it.each([USER_CANCELLED_TRANSACTION_REASON, TRANSACTION_INTERRUPTED_ON_STARTUP])(
    'reports the actual Failed transition for %s too',
    async error => {
      await Repo.transactions.put(row());
      await cancelTransaction(row(), error);
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ error }));
    }
  );

  it.each([
    ['a user cancel', USER_CANCELLED_TRANSACTION_REASON, 'user_cancelled'],
    ['the startup sweep', TRANSACTION_INTERRUPTED_ON_STARTUP, 'interrupted_on_startup'],
    ['the queue expiry', TRANSACTION_EXPIRED_ERROR, 'queued_expired'],
    ['the node check of an unconsumed note', TRANSACTION_INTERRUPTED_ERROR, 'consume_not_landed'],
    ['the node check of an invalid note', INVALID_NOTE_ERROR, 'note_invalid'],
    ['a proof that kept going stale', new StaleProofError(), 'stale_proof'],
    ['an unreadable chain tip', new ProofFreshnessUnknownError(), 'proof_freshness_unknown'],
    ['the rotation gate', new RotationGateConsumeRefusal(ROTATION_PENDING_CONSUME_ERROR), 'rotation_key_pending'],
    [
      'the rotation claim of a vanished note',
      new RotationGateConsumeRefusal(ROTATION_FUNDING_NOTE_UNAVAILABLE_ERROR),
      'rotation_funding_note_unavailable'
    ],
    [
      'the rotation claim of a note it cannot prove native',
      new RotationGateConsumeRefusal(ROTATION_FUNDING_NON_NATIVE_ERROR),
      'rotation_funding_not_native'
    ],
    ['any other rotation gate refusal', new RotationGateConsumeRefusal('refused'), 'rotation_gate_refusal'],
    [
      'the signing-time effect check',
      new ProposalEffectRefusedError('consume', '500 of fA leaves (approved 0)', 'refused'),
      'proposal_effect_refused'
    ]
  ] as const)('names %s as the reason a claim failed at its signing proposal', async (_name, error, reason) => {
    const claim = row({ type: 'consume', stage: 'signing-proposal' });
    await Repo.transactions.put(claim);
    await cancelTransaction(claim, error);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ point: 'pipeline', type: 'consume', stage: 'signing-proposal', reason, error })
    );
  });

  it('names the stuck reaper as the reason a claim failed at its signing proposal', async () => {
    const actual = jest.requireActual<typeof import('lib/telemetry/transaction-failure')>(
      'lib/telemetry/transaction-failure'
    );
    report.mockImplementationOnce(actual.reportTransactionFailure);
    const claim = row({ type: 'consume', stage: 'signing-proposal' });
    await Repo.transactions.put(claim);

    await cancelStuckTransactions();

    expect((await Repo.transactions.get(claim.id))?.status).toBe(ITransactionStatus.Failed);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        point: 'pipeline',
        type: 'consume',
        stage: 'signing-proposal',
        reason: 'stuck_reaped',
        error: TRANSACTION_STUCK_ERROR
      })
    );
    expect(captureCrash).toHaveBeenCalledTimes(1);
    expect(captureCrash).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'WalletTransactionFailure',
        message: expect.stringContaining(
          '; reap age missing_start; reaped attempt not_started_here; submit crossing unavailable; point pipeline; stuck_reaped'
        )
      }),
      'manual',
      expect.anything()
    );
  });

  it('forwards proposalEffectRefusalReason through cancelTransaction and reportTransactionFailure', async () => {
    const actual = jest.requireActual<typeof import('lib/telemetry/transaction-failure')>(
      'lib/telemetry/transaction-failure'
    );
    report.mockImplementationOnce(actual.reportTransactionFailure);
    const send = row({ type: 'send', stage: 'creating-proposal' });
    await Repo.transactions.put(send);

    await cancelTransaction(
      send,
      new ProposalEffectRefusedError('send', 'the proposal carries no transaction summary', 'refused', {
        reason: 'missing_summary'
      })
    );

    expect(captureCrash).toHaveBeenCalledTimes(1);
    const reported = jest.mocked(captureCrash).mock.calls[0]?.[0];
    expect(snapshotCrashDiagnostics(reported)).toEqual({ proposalEffectRefusalReason: 'missing_summary' });
  });

  describe('the startup sweep', () => {
    const accountId = `0x${'ab'.repeat(15)}`;
    const noteId = `0x${'cd'.repeat(32)}`;
    const startupRow = (overrides: Partial<ITransaction>): ITransaction =>
      row({
        id: `tx-${'ef'.repeat(16)}`,
        type: 'consume',
        accountId,
        noteId,
        noteIds: [noteId],
        stage: 'signing-proposal',
        ...overrides
      });

    it.each([
      [
        'a row with no recorded start',
        { processingStartedAt: undefined, stageTimestamps: undefined },
        'missing_start',
        'unavailable',
        'no_submit_recorded'
      ],
      [
        'a row started before this session that recorded a submit',
        {
          processingStartedAt: SESSION_STARTED_AT - 600,
          stageTimestamps: { 'signing-proposal': Date.now() - 5 * 60_000 },
          mayHaveSubmitted: true
        },
        'before_session',
        'under_10m',
        'submit_recorded'
      ],
      [
        'a row stamped further ahead than the clock can explain',
        {
          processingStartedAt: Math.floor(Date.now() / 1000) + MAX_WAIT_BEFORE_CANCEL + 3600,
          stageTimestamps: { 'signing-proposal': Date.now() - 3 * 86_400_000 }
        },
        'future_stamp',
        'over_1d',
        'no_submit_recorded'
      ]
    ] as const)(
      'reports %s with its startup facts and nothing the row holds',
      async (_name, overrides, selection, age, submit) => {
        const actual = jest.requireActual<typeof import('lib/telemetry/transaction-failure')>(
          'lib/telemetry/transaction-failure'
        );
        report.mockImplementationOnce(actual.reportTransactionFailure);
        const claim = startupRow(overrides);
        await Repo.transactions.put(claim);

        await failInterruptedTransactions();

        expect((await Repo.transactions.get(claim.id))?.status).toBe(ITransactionStatus.Failed);
        expect(report).toHaveBeenCalledTimes(1);
        expect(report).toHaveBeenCalledWith(
          expect.objectContaining({
            reason: 'interrupted_on_startup',
            // The row's own facts reach the reporter as read; only the message renders an unknown age as `unavailable`.
            startup: { selection, stageAge: age === 'unavailable' ? undefined : age, submit }
          })
        );
        expect(captureCrash).toHaveBeenCalledTimes(1);
        const [captured] = jest.mocked(captureCrash).mock.calls[0] ?? [];
        const message = captured instanceof Error ? captured.message : '';
        expect(message).toContain(
          `; startup selection ${selection}; stored stage age ${age}; submit ${submit}; submit crossing unavailable; point pipeline; interrupted_on_startup.`
        );
        for (const leak of [accountId, noteId, claim.id, 'abab', 'cdcd', 'efef']) expect(message).not.toContain(leak);
      }
    );

    it('spares a row this realm started and reports nothing for it', async () => {
      const claim = startupRow({ processingStartedAt: undefined });
      await Repo.transactions.put(claim);
      markStartedInThisRealm(claim.id);

      await failInterruptedTransactions();

      expect((await Repo.transactions.get(claim.id))?.status).toBe(ITransactionStatus.GeneratingTransaction);
      expect(report).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['an unconsumed note', 'Committed', 'consume_not_landed'],
    ['a note consumed by a transaction not provably ours', 'ConsumedExternal', 'consume_landed_external']
  ] as const)(
    'names the node check of %s by its own reason and keeps the stored text',
    async (_name, state, reason) => {
      mockNoteDetails.mockResolvedValueOnce([{ state }]);
      const claim = row({
        type: 'consume',
        stage: 'sending',
        noteId: 'n1',
        noteIds: ['n1'],
        processingStartedAt: Math.floor(Date.now() / 1000) - 120
      });
      await Repo.transactions.put(claim);
      await verifyStuckTransactionsFromNode();
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'consume', reason, error: TRANSACTION_INTERRUPTED_ERROR })
      );
      expect(await Repo.transactions.get('tx')).toMatchObject({
        status: ITransactionStatus.Failed,
        error: TRANSACTION_INTERRUPTED_ERROR
      });
    }
  );

  // The debug force-cancel is excluded: no production code calls it.
  it.each(
    [...WALLET_FAILURE_REASONS, ...UNCONFIRMED_FAILURE_REASONS].filter(
      text => text !== TRANSACTION_FORCE_CANCELLED_ERROR
    )
  )('gives the wallet reason "%s" a reported name', async text => {
    await Repo.transactions.put(row());
    await cancelTransaction(row(), text);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![0].reason).toEqual(expect.any(String));
  });

  it.each([
    ['cancel', (tx: ITransaction) => cancelTransaction(tx, 'assertion failed')],
    ['status', (tx: ITransaction) => updateTransactionStatus(tx.id, ITransactionStatus.Failed, { error: 'failed' })],
    ['unconfirmed', (tx: ITransaction) => markTransactionUnconfirmed(tx, 'indefinite outcome')]
  ] as const)('forwards what queued a claim from its stored row through %s', async (_name, fail) => {
    await Repo.transactions.put(row({ type: 'consume', consumeEntryPoint: 'claim_all' }));
    await fail(row({ type: 'consume' }));
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ type: 'consume', entryPoint: 'claim_all' }));
  });

  it('gives a failure the wallet did not decide no reason', async () => {
    await Repo.transactions.put(row());
    await cancelTransaction(row(), new Error('GUARDIAN HTTP error 409: Conflict'));
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![0].reason).toBeUndefined();
  });

  it('ignores duplicate cancellation, a status-guard decline and missing rows', async () => {
    await Repo.transactions.put(row());
    await cancelTransaction(row(), 'declined', 'Failed', ITransactionStatus.Queued);
    expect(report).not.toHaveBeenCalled();
    await cancelTransaction(row(), 'first failure');
    await cancelTransaction(row(), 'duplicate');
    await cancelTransaction(row({ id: 'missing' }), 'missing');
    expect(report).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'status'] as const)('does not report when completion races the %s guarded write', async writer => {
    const picked = row();
    await Repo.transactions.put(picked);
    const read = jest.spyOn(Repo.transactions, 'where').mockReturnValueOnce({
      first: async () => {
        await Repo.transactions.update('tx', { status: ITransactionStatus.Completed });
        return picked;
      }
    } as never);
    try {
      const result =
        writer === 'cancel'
          ? await cancelTransaction(picked, 'late failure')
          : await updateTransactionStatus('tx', ITransactionStatus.Failed, {}).catch(error => error.message);
      expect(result).toBe(writer === 'cancel' ? false : 'Transaction already in a finalized state');
      expect((await Repo.transactions.get('tx'))?.status).toBe(ITransactionStatus.Completed);
      expect(report).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('reports the status writer failure once, preferring its raw cause', async () => {
    await Repo.transactions.put(row());
    await updateTransactionStatus('tx', ITransactionStatus.Failed, { error: 'display', rawError: 'raw cause' });
    await expect(updateTransactionStatus('tx', ITransactionStatus.Failed, {})).rejects.toThrow('finalized');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({
      point: 'pipeline',
      type: 'execute',
      stage: 'proving',
      delegateTransaction: true,
      diagnostics: undefined,
      error: 'raw cause'
    });
  });

  it('emits nothing when the guarded DB write rolls back', async () => {
    await Repo.transactions.put(row());
    const rejectWrite = () => {
      throw new Error('IndexedDB write failed');
    };
    Repo.transactions.hook('updating', rejectWrite);
    try {
      await expect(cancelTransaction(row(), 'execution failed')).rejects.toThrow('IndexedDB write failed');
      expect((await Repo.transactions.get('tx'))?.status).toBe(ITransactionStatus.GeneratingTransaction);
      expect(report).not.toHaveBeenCalled();
    } finally {
      Repo.transactions.hook('updating').unsubscribe(rejectWrite);
    }
  });

  it.each([ITransactionStatus.Queued, ITransactionStatus.GeneratingTransaction])(
    'deletes auth diagnostics on an explicitly requested attempt reset to %s',
    async status => {
      const diagnostics = { authPreparation: 'provided', authLayout: 'fee', commitmentMatch: 'neither' } as const;
      await Repo.transactions.put(row({ failureDiagnostics: diagnostics }));
      await updateTransactionStatus('tx', status, { failureDiagnostics: undefined });
      expect(await Repo.transactions.get('tx')).not.toHaveProperty('failureDiagnostics');
      expect(report).not.toHaveBeenCalled();
    }
  );

  it('keeps auth diagnostics when a finalized row declines an attempt reset', async () => {
    const diagnostics = { authPreparation: 'provided', authLayout: 'fee', commitmentMatch: 'neither' } as const;
    await Repo.transactions.put(row({ status: ITransactionStatus.Failed, failureDiagnostics: diagnostics }));
    await expect(
      updateTransactionStatus('tx', ITransactionStatus.Queued, { failureDiagnostics: undefined })
    ).rejects.toThrow('finalized');
    expect((await Repo.transactions.get('tx'))?.failureDiagnostics).toEqual(diagnostics);
  });

  it('keeps auth diagnostics when completion races a requested attempt reset', async () => {
    const diagnostics = { authPreparation: 'provided', authLayout: 'fee', commitmentMatch: 'neither' } as const;
    const picked = row({ failureDiagnostics: diagnostics });
    await Repo.transactions.put(picked);
    const read = jest.spyOn(Repo.transactions, 'where').mockReturnValueOnce({
      first: async () => {
        await Repo.transactions.update('tx', { status: ITransactionStatus.Completed });
        return picked;
      }
    } as never);
    try {
      await expect(
        updateTransactionStatus('tx', ITransactionStatus.Queued, { failureDiagnostics: undefined })
      ).rejects.toThrow('finalized');
      expect((await Repo.transactions.get('tx'))?.failureDiagnostics).toEqual(diagnostics);
      expect(report).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('reports the first unconfirmed transition separately without repeating on evidence updates', async () => {
    const error = new Error('indefinite outcome');
    await Repo.transactions.put(row());
    await markTransactionUnconfirmed(row({ type: 'send', delegateTransaction: false }), error);
    await markTransactionUnconfirmed(row(), error);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({
      point: 'pipeline',
      type: 'execute',
      stage: 'proving',
      delegateTransaction: true,
      diagnostics: undefined,
      error,
      outcome: 'unconfirmed'
    });
  });

  it.each(['earn-withdraw', 'bridged-receive'] as const)('reports failed %s phases once', async type => {
    await Repo.transactions.put(phased(type, 'delivering'));
    const advance = type === 'earn-withdraw' ? updateEarnWithdrawPhase : updateBridgedReceivePhase;
    await advance('tx', 'failed', { error: 'relay timeout' });
    await advance('tx', 'failed', { error: 'duplicate timeout' });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({
      point: type === 'earn-withdraw' ? 'earn_settlement' : 'bridge_receive_settlement',
      type,
      stage: 'proving',
      delegateTransaction: true,
      diagnostics: undefined,
      error: 'relay timeout',
      ...(type === 'earn-withdraw'
        ? {
            earnSettlement: {
              earnSettlementFromPhase: 'delivering',
              earnSettlementSubmissionState: 'absent',
              earnSettlementStep: 'unrecorded',
              earnSettlementErrorClass: 'timeout'
            }
          }
        : {}),
      ...(type === 'bridged-receive'
        ? { bridgeReceive: { route: undefined, step: undefined, cause: undefined, sourceNetwork: 'unrecorded' } }
        : {})
    });
  });

  it('classifies non-persisted earn settlement failure cause without storing it on the row', async () => {
    await Repo.transactions.put({
      ...phased('earn-withdraw', 'redeeming'),
      extraInputs: { phase: 'redeeming', submissionState: 'prepared' }
    });
    const cause = new APIError('HTTP 503 for 0x1111222233334444555566667777888899990000 amount 987654', 503);
    await updateEarnWithdrawPhase('tx', 'failed', {
      error: 'upstream error',
      failure: { step: 'retry_allocation_solve', cause }
    });
    const stored = await Repo.transactions.get('tx');
    expect(stored?.extraInputs).not.toHaveProperty('failure');
    expect(stored?.extraInputs).not.toHaveProperty('cause');
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        point: 'earn_settlement',
        type: 'earn-withdraw',
        earnSettlement: {
          earnSettlementFromPhase: 'redeeming',
          earnSettlementSubmissionState: 'prepared',
          earnSettlementStep: 'retry_allocation_solve',
          earnSettlementErrorClass: 'http_5xx'
        }
      })
    );
  });

  it('reports an inbound bridge becoming failed after ready', async () => {
    await Repo.transactions.put(phased('bridged-receive', 'ready'));
    await updateBridgedReceivePhase('tx', 'failed', { error: 'claim failed' });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("hands an inbound bridge's report its route, the step that failed it and the cause", async () => {
    const cause = new Error('User rejected the request.');
    await Repo.transactions.put(
      row({
        type: 'bridged-receive',
        status: ITransactionStatus.Completed,
        extraInputs: { phase: 'submitting', provider: 'epoch' }
      })
    );

    await updateBridgedReceivePhase('tx', 'failed', {
      error: 'User rejected the request.',
      failure: { step: 'epoch_execute', cause }
    });

    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        point: 'bridge_receive_settlement',
        error: 'User rejected the request.',
        bridgeReceive: { route: 'epoch', step: 'epoch_execute', cause, sourceNetwork: 'unrecorded' }
      })
    );
  });

  it("hands an inbound bridge's report its balance check, orphan check and recorded USDCx route", async () => {
    await Repo.transactions.put(
      row({
        type: 'bridged-receive',
        status: ITransactionStatus.Completed,
        extraInputs: { phase: 'submitting', provider: 'usdcx' }
      })
    );

    await updateBridgedReceivePhase('tx', 'failed', {
      error: 'Bridge submission was interrupted before a transaction hash was recorded.',
      failure: {
        step: 'submission_interrupted',
        balanceCheck: 'read_failed',
        orphanCheck: 'origin_lock',
        sourceRoute: 'cctp_executor'
      }
    });

    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        bridgeReceive: {
          route: 'usdcx',
          step: 'submission_interrupted',
          balanceCheck: 'read_failed',
          orphanCheck: 'origin_lock',
          sourceRoute: 'cctp_executor',
          sourceNetwork: 'unrecorded'
        }
      })
    );
  });

  it.each([
    ['maps usdcxSource.chain.id to base', 'usdcx', { sourceChainId: 1, usdcxSource: { chain: { id: 8453 } } }, 'base'],
    ['falls back to sourceChainId for ethereum', 'usdcx', { sourceChainId: 1 }, 'ethereum'],
    [
      'maps agglayerRoute.chainId to optimism when sourceChainId is absent',
      'agglayer',
      { agglayerRoute: { chainId: 10 } },
      'optimism'
    ],
    [
      'prefers agglayerRoute.chainId over sourceChainId on agglayer rows',
      'agglayer',
      { sourceChainId: 1, agglayerRoute: { chainId: 137 } },
      'polygon'
    ],
    [
      'ignores stray usdcxSource.chain.id on non-usdcx rows',
      'epoch',
      { sourceChainId: 1, usdcxSource: { chain: { id: 8453 } } },
      'ethereum'
    ],
    ['maps unknown chain ids to other', 'usdcx', { sourceChainId: 999999 }, 'other'],
    ['maps missing chain ids to unrecorded', 'usdcx', {}, 'unrecorded']
  ] as const)('%s on terminal bridge failure reports', async (_name, provider, extra, expectedNetwork) => {
    await Repo.transactions.put({
      ...row({
        type: 'bridged-receive',
        status: ITransactionStatus.Completed,
        extraInputs: { phase: 'submitting', provider, ...extra }
      })
    });

    await updateBridgedReceivePhase('tx', 'failed', {
      error: 'Wallet deposit request failed',
      failure: { step: 'wallet_deposit', requestClient: 'relay', origin: 'deposit_screen' }
    });

    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        bridgeReceive: expect.objectContaining({
          sourceNetwork: expectedNetwork,
          origin: 'deposit_screen'
        })
      })
    );
  });

  it.each([
    ['falls back to the stored xReserve route', 'usdcx', 'xreserve', undefined, 'xreserve'],
    ['falls back to the stored CCTP route', 'usdcx', 'cctp-executor', undefined, 'cctp_executor'],
    ['preserves an explicit route over the stored route', 'usdcx', 'xreserve', 'unrecorded', 'unrecorded'],
    ['omits a missing stored route', 'usdcx', undefined, undefined, undefined],
    ['omits an unknown stored route', 'usdcx', 'unknown-route', undefined, undefined],
    ['ignores the stored USDCx route for another provider', 'epoch', 'xreserve', undefined, undefined]
  ] as const)(
    '%s in terminal bridge failure reports',
    async (_name, provider, storedRoute, reportedRoute, expected) => {
      const error = 'Wallet deposit request failed';
      const cause = new Error('RPC request failed');
      const usdcxSource = storedRoute
        ? { route: storedRoute, attestationApi: 'https://private-source.invalid' }
        : undefined;
      await Repo.transactions.put({
        ...phased('bridged-receive', 'submitting'),
        extraInputs: { phase: 'submitting', provider, usdcxSource, sourceAddress: 'private-source-address' }
      });

      await updateBridgedReceivePhase('tx', 'failed', {
        error,
        failure: {
          step: 'wallet_deposit',
          requestClient: 'wagmi',
          cause,
          ...(reportedRoute === undefined ? {} : { sourceRoute: reportedRoute })
        }
      });

      expect(report).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0]?.[0]).toStrictEqual({
        point: 'bridge_receive_settlement',
        type: 'bridged-receive',
        stage: 'proving',
        delegateTransaction: true,
        diagnostics: undefined,
        lastDeferral: undefined,
        error,
        bridgeReceive: {
          route: provider,
          step: 'wallet_deposit',
          requestClient: 'wagmi',
          cause,
          ...(expected === undefined ? {} : { sourceRoute: expected }),
          sourceNetwork: 'unrecorded'
        }
      });
    }
  );

  describe('ephemeral native request failures', () => {
    const expectedSnapshot: ReownNativeFailure = {
      nativeOrigin: 'wallet_error',
      walletResponseCode: 'internal_error',
      requestAge: '120_to_300s',
      published: 'confirmed',
      backgrounded: 'yes'
    };

    async function nativeApprovalRejection(): Promise<unknown> {
      jest.mocked(Capacitor.getPlatform).mockReturnValue('android');
      const rawError = Object.assign(new Error('Request expired'), {
        code: `REOWN_NATIVE_REQUEST_FAILURE:${JSON.stringify(expectedSnapshot)}`
      });
      jest.mocked(rawReown.sendTransaction).mockRejectedValueOnce(rawError);
      let caught: unknown;
      try {
        await NativeReown.sendTransaction({ chainId: 1, to: `0x${'a1'.repeat(20)}` });
      } catch (rejection) {
        caught = rejection;
      }
      expect(rawReown.sendTransaction).toHaveBeenCalledTimes(1);
      expect(caught).toBe(rawError);
      expect(readReownNativeFailure(caught)).toEqual(expectedSnapshot);
      return caught;
    }

    function expectNoPersistedNativeFailure(value: unknown): void {
      if (typeof value !== 'object' || value === null) return;
      expect(readReownNativeFailure(value)).toBeUndefined();
      expect(Object.getOwnPropertySymbols(value)).toEqual([]);
      for (const [key, nested] of Object.entries(value)) {
        expect([
          'failure',
          'cause',
          ...Object.keys(expectedSnapshot),
          'reownNativeOrigin',
          'reownWalletResponseCode',
          'reownRequestAge',
          'reownPublished',
          'reownBackgrounded'
        ]).not.toContain(key);
        if (typeof nested === 'string') expect(nested).not.toContain('REOWN_NATIVE_REQUEST_FAILURE:');
        expectNoPersistedNativeFailure(nested);
      }
    }

    it('reports the actual marked approval cause once without persisting its snapshot', async () => {
      const caught = await nativeApprovalRejection();
      await Repo.transactions.put(
        row({
          type: 'bridged-receive',
          status: ITransactionStatus.Completed,
          extraInputs: { phase: 'submitting', provider: 'usdcx' }
        })
      );
      const failure = {
        error: 'Request expired',
        failure: { step: 'wallet_approve', cause: caught }
      } satisfies NonNullable<Parameters<typeof updateBridgedReceivePhase>[2]>;
      await updateBridgedReceivePhase('tx', 'failed', failure);
      await updateBridgedReceivePhase('tx', 'failed', failure);

      expect(report).toHaveBeenCalledTimes(1);
      const reported = report.mock.calls[0]?.[0];
      expect(reported).toMatchObject({
        point: 'bridge_receive_settlement',
        type: 'bridged-receive',
        error: 'Request expired',
        bridgeReceive: { route: 'usdcx', step: 'wallet_approve' }
      });
      expect(reported?.bridgeReceive?.cause).toBe(caught);
      expect(readReownNativeFailure(reported?.bridgeReceive?.cause)).toEqual(expectedSnapshot);
      const persisted = await Repo.transactions.get('tx');
      expect(persisted).toMatchObject({
        status: ITransactionStatus.Completed,
        error: 'Request expired',
        extraInputs: { phase: 'failed', provider: 'usdcx', error: 'Request expired' }
      });
      if (persisted === undefined) throw new Error('Expected a persisted inbound bridge');
      expect(persisted.extraInputs).not.toHaveProperty('failure');
      expect(persisted.extraInputs).not.toHaveProperty('cause');
      expect(persisted.extraInputs).not.toHaveProperty('reownNativeOrigin');
      expectNoPersistedNativeFailure(persisted);
    });

    // A restored row is a receipt of another device or an earlier wallet. `updateBridgedReceivePhase` refuses it,
    // so a failure this device sees neither changes the receipt nor reaches a crash report.
    it('does not report a marked failure on a restored inbound bridge and leaves its receipt as restored', async () => {
      const caught = await nativeApprovalRejection();
      const restored = row({
        type: 'bridged-receive',
        status: ITransactionStatus.Completed,
        restoredFromBackup: true,
        extraInputs: { phase: 'submitting', provider: 'usdcx' }
      });
      await Repo.transactions.put(restored);
      const failure = {
        error: 'Request expired',
        failure: { step: 'wallet_approve', cause: caught }
      } satisfies NonNullable<Parameters<typeof updateBridgedReceivePhase>[2]>;
      await updateBridgedReceivePhase('tx', 'failed', failure);
      await updateBridgedReceivePhase('tx', 'failed', failure);

      const persisted = await Repo.transactions.get('tx');
      expect(persisted).toEqual(restored);
      if (persisted === undefined) throw new Error('Expected a persisted restored inbound bridge');
      expectNoPersistedNativeFailure(persisted);
      expect(report).not.toHaveBeenCalled();
    });
  });

  it('leaves a restored inbound bridge the reconciler cannot verify as restored, without a report', async () => {
    const restored = row({
      type: 'bridged-receive',
      status: ITransactionStatus.Completed,
      restoredFromBackup: true,
      extraInputs: { phase: 'submitting', provider: 'usdcx' }
    });
    await Repo.transactions.put(restored);

    await updateBridgedReceivePhase('tx', 'failed', { error: 'delivery could not be verified' });

    expect(await Repo.transactions.get('tx')).toEqual(restored);
    expect(report).not.toHaveBeenCalled();
  });

  it('reports outbound bridge demotion once even after the note completed', async () => {
    await Repo.transactions.put(row({ type: 'bridged-send', status: ITransactionStatus.Completed }));
    await markBridgedSendFailed('tx', 'no route liquidity');
    await markBridgedSendFailed('tx', 'duplicate');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({
      point: 'bridge_send_settlement',
      type: 'bridged-send',
      stage: 'proving',
      delegateTransaction: true,
      diagnostics: undefined,
      error: 'no route liquidity'
    });
  });

  it.each([
    [
      'a discarded Guardian switch',
      () =>
        row({
          type: 'switch-guardian',
          status: ITransactionStatus.Completed,
          extraInputs: { commitUnconfirmed: true },
          lastDeferral: 'guardian_unreachable'
        }),
      () => resolveUnconfirmedSwitch('tx', false)
    ],
    [
      'a demoted outbound bridge',
      () => row({ type: 'bridged-send', status: ITransactionStatus.Completed, lastDeferral: 'guardian_unreachable' }),
      () => markBridgedSendFailed('tx', 'no route liquidity')
    ],
    [
      'a failed Earn withdrawal',
      () => ({ ...phased('earn-withdraw', 'delivering'), lastDeferral: 'guardian_unreachable' as const }),
      () => updateEarnWithdrawPhase('tx', 'failed', { error: 'relay timeout' })
    ],
    [
      'a failed inbound bridge',
      () => ({ ...phased('bridged-receive', 'delivering'), lastDeferral: 'guardian_unreachable' as const }),
      () => updateBridgedReceivePhase('tx', 'failed', { error: 'relay timeout' })
    ]
  ])("forwards the row's recorded last deferral when reporting %s", async (_name, stored, fail) => {
    await Repo.transactions.put(stored());
    await fail();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ lastDeferral: 'guardian_unreachable' }));
  });

  it('reports a discarded Guardian switch once, but never a landed switch', async () => {
    await Repo.transactions.put(
      row({ type: 'switch-guardian', status: ITransactionStatus.Completed, extraInputs: { commitUnconfirmed: true } })
    );
    await resolveUnconfirmedSwitch('tx', false);
    await resolveUnconfirmedSwitch('tx', false);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        point: 'guardian_node_verdict',
        type: 'switch-guardian',
        reason: 'never_committed',
        error: 'The node discarded this guardian switch after submission.'
      })
    );
    report.mockClear();
    await resolveUnconfirmedSwitch('tx', true);
    expect(report).not.toHaveBeenCalled();
  });

  it.each([
    {
      type: 'switch-guardian' as const,
      status: ITransactionStatus.Completed,
      extraInputs: { commitUnconfirmed: false }
    },
    {
      type: 'switch-guardian' as const,
      status: ITransactionStatus.GeneratingTransaction,
      extraInputs: { commitUnconfirmed: true }
    },
    { type: 'send' as const, status: ITransactionStatus.Completed, extraInputs: { commitUnconfirmed: true } }
  ])('does not demote a Guardian resolution outside the pending switch state: %j', async overrides => {
    const tx = row(overrides);
    await Repo.transactions.put(tx);
    await resolveUnconfirmedSwitch('tx', false);
    expect(await Repo.transactions.get('tx')).toEqual(tx);
    expect(report).not.toHaveBeenCalled();
  });

  it.each([
    ['cancel', (tx: ITransaction) => cancelTransaction(tx, 'historical')],
    [
      'status',
      (tx: ITransaction) => updateTransactionStatus(tx.id, ITransactionStatus.Failed, { error: 'historical' })
    ],
    ['unconfirmed', (tx: ITransaction) => markTransactionUnconfirmed(tx, 'historical')],
    ['withdraw', (tx: ITransaction) => updateEarnWithdrawPhase(tx.id, 'failed', { error: 'historical' })],
    ['inbound bridge', (tx: ITransaction) => updateBridgedReceivePhase(tx.id, 'failed', { error: 'historical' })],
    ['outbound bridge', (tx: ITransaction) => markBridgedSendFailed(tx.id, 'historical')],
    ['Guardian switch', (tx: ITransaction) => resolveUnconfirmedSwitch(tx.id, false)]
  ] as const)('does not replay imported backup failures through %s', async (_name, fail) => {
    const tx = row({ restoredFromBackup: true, extraInputs: { phase: 'delivering' } });
    await Repo.transactions.put(tx);
    await fail(tx);
    expect(report).not.toHaveBeenCalled();
  });

  it('never reports imported backup failures or successful transitions', async () => {
    await Repo.transactions.put(row({ restoredFromBackup: true }));
    await cancelTransaction(row(), 'historical failure');
    await Repo.transactions.put(phased('earn-withdraw', 'delivering'));
    await updateEarnWithdrawPhase('tx', 'received');
    expect(report).not.toHaveBeenCalled();
  });
});

describe('closed queue facts without failure text', () => {
  const accountId = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const commitment = `0x${'ab'.repeat(32)}`;
  const amount = '1234567';
  const privateText = [accountId, commitment, amount];
  const error = new Error(`Claim failed for account ${accountId}, commitment ${commitment}, amount ${amount}`);

  const useRealReporterWithPrivateError = () => {
    const actual = jest.requireActual<typeof import('lib/telemetry/transaction-failure')>(
      'lib/telemetry/transaction-failure'
    );
    report.mockImplementationOnce(failure => actual.reportTransactionFailure({ ...failure, error }));
  };

  const capturedFailure = () => {
    const calls = jest.mocked(captureCrash).mock.calls;
    expect(calls).toHaveLength(1);
    const failure = calls[0]![0];
    if (!(failure instanceof Error)) throw new Error('Expected a transaction failure Error');
    expect(failure.name).toBe('WalletTransactionFailure');
    const strings = JSON.stringify(calls, (_key: string, value: unknown): unknown =>
      value instanceof Error
        ? { ...value, name: value.name, message: value.message, stack: value.stack, cause: value.cause }
        : value
    );
    return { message: failure.message, strings };
  };

  it("sends the claim's fixed queue facts and none of the failure's text", async () => {
    useRealReporterWithPrivateError();
    const claim = row({
      id: 'queue-facts-expired-claim',
      type: 'consume',
      accountId,
      status: ITransactionStatus.Queued,
      initiatedAt: SESSION_STARTED_AT - MAX_QUEUED_AGE - 60,
      stage: 'syncing',
      consumeEntryPoint: undefined,
      lastDeferral: 'wallet_locked',
      feeAdmission: 'balance_unknown'
    });
    await Repo.transactions.put(claim);

    await cancelStaleQueuedTransactions();

    expect((await Repo.transactions.get(claim.id))?.status).toBe(ITransactionStatus.Failed);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'consume',
        reason: 'queued_expired',
        queueAge: '30m_to_1h',
        queueSighting: 'never',
        preflightSync: 'not_entered',
        queueHidden: 'not_measured',
        error: TRANSACTION_EXPIRED_ERROR
      })
    );
    const { message, strings } = capturedFailure();
    expect(message).toContain(
      '; queued by unrecorded; last deferral wallet_locked; claim fee admission balance_unknown; queue age 30m_to_1h; queue sighting never; sync attempt not_entered; queue hidden not_measured; submit crossing unavailable; point pipeline;'
    );
    expect(message).toContain('; point pipeline; queued_expired.');
    expect(message).toContain(
      '; queue age 30m_to_1h; queue sighting never; sync attempt not_entered; queue hidden not_measured; submit crossing unavailable; point pipeline; queued_expired.'
    );
    for (const text of privateText) {
      expect(message).not.toContain(text);
      expect(strings).not.toContain(text);
    }
    expect(message).not.toContain(String(claim.initiatedAt));
    expect(strings).not.toContain(String(claim.initiatedAt));
  });

  it('does not expire a row at exactly the queue TTL', async () => {
    const nowMs = Math.floor(Date.now() / 1000) * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(nowMs);
    try {
      const claim = row({
        id: 'queue-facts-exact-ttl',
        type: 'consume',
        status: ITransactionStatus.Queued,
        initiatedAt: Math.floor(nowMs / 1000) - MAX_QUEUED_AGE
      });
      await Repo.transactions.put(claim);

      await cancelStaleQueuedTransactions();

      expect((await Repo.transactions.get(claim.id))?.status).toBe(ITransactionStatus.Queued);
      expect(report).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['just past the 30-minute TTL', MAX_QUEUED_AGE + 1, '30m_to_1h'],
    ['just below one hour', 60 * 60 - 1, '30m_to_1h'],
    ['at one hour', 60 * 60, '1h_to_6h'],
    ['just below six hours', 6 * 60 * 60 - 1, '1h_to_6h'],
    ['at six hours', 6 * 60 * 60, '6h_to_24h'],
    ['just below one day', 24 * 60 * 60 - 1, '6h_to_24h'],
    ['at one day', 24 * 60 * 60, 'over_24h']
  ] as const)('buckets an expired row %s', async (_label, ageSeconds, expectedAge) => {
    const nowMs = Math.floor(Date.now() / 1000) * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(nowMs);
    useRealReporterWithPrivateError();
    try {
      const claim = row({
        id: `queue-facts-${expectedAge}`,
        type: 'consume',
        status: ITransactionStatus.Queued,
        initiatedAt: Math.floor(nowMs / 1000) - ageSeconds
      });
      await Repo.transactions.put(claim);

      await cancelStaleQueuedTransactions();

      expect((await Repo.transactions.get(claim.id))?.status).toBe(ITransactionStatus.Failed);
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ reason: 'queued_expired', queueAge: expectedAge }));
      const { message } = capturedFailure();
      expect(message).toContain(
        `; queue age ${expectedAge}; queue sighting never; sync attempt not_entered; queue hidden not_measured; submit crossing unavailable; point pipeline; queued_expired.`
      );
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['missing', () => undefined],
    ['NaN', () => Number.NaN],
    ['infinite', () => Number.POSITIVE_INFINITY],
    ['negative', () => -1],
    ['in the future', (nowSeconds: number) => nowSeconds + 1]
  ] as const)('reports an unavailable queue age for a %s start time', async (_label, makeInitiatedAt) => {
    const nowMs = Math.floor(Date.now() / 1000) * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(nowMs);
    useRealReporterWithPrivateError();
    try {
      const claim = row({
        id: `queue-facts-invalid-${_label}`,
        type: 'consume',
        status: ITransactionStatus.Queued,
        initiatedAt: makeInitiatedAt(Math.floor(nowMs / 1000)) as number
      });
      await Repo.transactions.put(claim);

      await cancelTransaction(claim, TRANSACTION_EXPIRED_ERROR);

      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'queued_expired', queueAge: 'unavailable' })
      );
      const { message, strings } = capturedFailure();
      expect(message).toContain(
        '; queue age unavailable; queue sighting never; sync attempt not_entered; queue hidden not_measured; submit crossing unavailable; point pipeline; queued_expired.'
      );
      expect(message).not.toContain(String(claim.id));
      expect(strings).not.toContain(String(claim.id));
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['stage marker', { source: 'stage' }, 'crossed'],
    ['captured submit evidence after a pre-dispatch pin', { source: 'pin', refBlock: 9 }, 'crossed'],
    ['explicit pre-submit end', { source: 'pin', preSubmitEnd: true }, 'not_crossed'],
    ['ambiguous pin', { source: 'pin' }, 'unavailable'],
    ['missing current attempt', undefined, 'unavailable']
  ] as const)(
    'reports the matching attempt submit crossing from %s',
    async (_label, currentEntry, expectedCrossing) => {
      useRealReporterWithPrivateError();
      const priorAttemptId = 'private-prior-attempt-id';
      const currentAttemptId = currentEntry === undefined ? 'private-missing-attempt-id' : 'private-current-attempt-id';
      const transactionId = `0x${'cd'.repeat(32)}`;
      const capturedAt = 1_790_000_000;
      const claim = row({
        id: 'private-transaction-row-id',
        attemptId: currentAttemptId,
        submitEvidence: [
          { attemptId: priorAttemptId, capturedAt, source: 'stage', transactionId },
          ...(currentEntry === undefined
            ? []
            : [{ attemptId: 'private-current-attempt-id', capturedAt, ...currentEntry }])
        ]
      });
      await Repo.transactions.put(claim);

      await cancelTransaction(claim, error);

      expect(report).toHaveBeenCalledWith(expect.objectContaining({ submitCrossing: expectedCrossing }));
      const { message, strings } = capturedFailure();
      expect(message).toContain(`; submit crossing ${expectedCrossing}; point pipeline;`);
      for (const text of [
        ...privateText,
        claim.id,
        priorAttemptId,
        currentAttemptId,
        transactionId,
        String(capturedAt),
        error.message
      ]) {
        expect(message).not.toContain(text);
        expect(strings).not.toContain(text);
      }
    }
  );

  it("sends the stuck claim's fixed reap facts and none of the failure's text", async () => {
    useRealReporterWithPrivateError();
    const claim = row({
      id: 'queue-facts-stuck-claim',
      type: 'consume',
      accountId,
      stage: 'signing-proposal',
      processingStartedAt: SESSION_STARTED_AT,
      consumeEntryPoint: undefined,
      lastDeferral: 'wallet_locked',
      feeAdmission: 'balance_unknown'
    });
    await Repo.transactions.put(claim);
    markStartedInThisRealm(claim.id);
    const clock = jest.spyOn(Date, 'now').mockReturnValue((SESSION_STARTED_AT + MAX_WAIT_BEFORE_CANCEL + 1) * 1000);
    try {
      await cancelStuckTransactions();

      expect((await Repo.transactions.get(claim.id))?.status).toBe(ITransactionStatus.Failed);
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'consume',
          reason: 'stuck_reaped',
          reap: {
            age: 'past_limit',
            attempt: 'started_here',
            startRelation: 'at_or_after_realm_cutoff',
            trigger: 'unavailable',
            ageBucket: '30m_to_1h',
            furthestStage: 'none',
            guardianCandidate: 'absent',
            mayHaveSubmitted: 'no'
          },
          error: TRANSACTION_STUCK_ERROR
        })
      );
      const { message, strings } = capturedFailure();
      expect(message).toContain(
        '; queued by unrecorded; last deferral wallet_locked; claim fee admission balance_unknown; reap age'
      );
      expect(message).toContain(
        '; reap age past_limit; reaped attempt started_here; submit crossing unavailable; point pipeline; stuck_reaped.'
      );
      for (const text of privateText) {
        expect(message).not.toContain(text);
        expect(strings).not.toContain(text);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('sends closed stuck-reap diagnostics on the Sentry event without leaking attempt ids or endpoints', async () => {
    useRealReporterWithPrivateError();
    const attemptId = `attempt-${'ab'.repeat(16)}`;
    const endpoint = 'https://guardian.private.invalid';
    const claim = row({
      type: 'consume',
      accountId,
      attemptId,
      stage: 'sending',
      processingStartedAt: SESSION_STARTED_AT - 4000,
      stageTimestamps: { syncing: 1, 'creating-proposal': 2, 'signing-proposal': 3, sending: 4, proving: 5 },
      guardianCandidate: { endpoint, nonce: 11, proposedAt: 2, attemptId },
      mayHaveSubmitted: true
    });
    await Repo.transactions.put(claim);
    const clock = jest.spyOn(Date, 'now').mockReturnValue((SESSION_STARTED_AT + 100) * 1000);
    try {
      await cancelStuckTransactions('alarm_heal');
    } finally {
      clock.mockRestore();
    }
    expect(captureCrash).toHaveBeenCalledTimes(1);
    const { message, strings } = capturedFailure();
    const reportable = jest.mocked(captureCrash).mock.calls[0]?.[0];
    const { snapshotCrashDiagnostics } = jest.requireActual<typeof import('lib/telemetry/crash-diagnostics')>(
      'lib/telemetry/crash-diagnostics'
    );
    const diagnostics = snapshotCrashDiagnostics(reportable);
    const diagnosticsJson = JSON.stringify(diagnostics);
    for (const secret of [attemptId, endpoint]) {
      expect(message).not.toContain(secret);
      expect(strings).not.toContain(secret);
      expect(diagnosticsJson).not.toContain(secret);
    }
    expect(diagnostics).toEqual(
      expect.objectContaining({
        reapStartRelation: 'before_realm_cutoff',
        reapTrigger: 'alarm_heal',
        reapAgeBucket: '1h_to_6h',
        reapFurthestStage: 'proving',
        reapGuardianCandidate: 'same_attempt',
        reapMayHaveSubmitted: 'yes'
      })
    );
  });
});

it('binds the selected stuck start to the committed cancellation report', async () => {
  await Repo.transactions.put(row({ processingStartedAt: SESSION_STARTED_AT - 3600 }));
  await cancelStuckTransactions();
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: 'stuck_reaped',
      reap: expect.objectContaining({ startRelation: 'before_realm_cutoff' })
    })
  );
});

it('publishes only the already queried surviving queue membership after reaping', async () => {
  const member = row({ status: ITransactionStatus.Queued, initiatedAt: Math.floor(Date.now() / 1000), queuedSeq: 7 });
  await Repo.transactions.put(member);
  const observed = jest.fn();
  await Reflect.apply(cancelStaleQueuedTransactions, undefined, [observed]);
  expect(observed).toHaveBeenCalledTimes(1);
  expect(observed).toHaveBeenCalledWith([
    expect.objectContaining({ id: member.id, initiatedAt: member.initiatedAt, queuedSeq: 7 })
  ]);
  expect(report).not.toHaveBeenCalled();
});

it.each([false, true])('uses only earlier exact gate membership at committed expiry (changed=%s)', async changed => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  const waiting = row({ id: 'queue-member', status: ITransactionStatus.Queued, initiatedAt: now, queuedSeq: 1 });
  await Repo.transactions.put(waiting);
  await Repo.transactions.put(row({ id: 'active', processingStartedAt: now }));
  const queries = jest.spyOn(Repo.transactions.core, 'openCursor');
  try {
    await generateTransactionsLoop(async () => new Uint8Array(), false, {
      getAccounts: async () => [],
      getPublicKeyForCommitment: async () => '',
      signWord: async () => ''
    });
    expect(consumeQueueAdmission({ ...waiting, id: 'missing-member' })).toBe('unavailable');
    if (changed) await Repo.transactions.update(waiting.id, { queuedSeq: 2 });
    const clock = jest.spyOn(Date, 'now').mockReturnValue((now + MAX_QUEUED_AGE + 1) * 1000);
    try {
      await cancelStaleQueuedTransactions();
    } finally {
      clock.mockRestore();
    }
    // 4 readTransactionIndexChunks status passes across the loop and reaper (1+1+1+1), plus 1 live
    // GeneratingTransaction lookup only when a stale row carries a blocked sighting.
    const statusReads = queries.mock.calls.filter(([req]) => req.query.index.name === 'status');
    expect(statusReads).toHaveLength(changed ? 4 : 5);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'queued_expired',
        queueAdmissionObservation: changed ? 'unavailable' : 'in_progress_gate',
        queueSighting: changed ? 'never' : 'in_progress_gate',
        preflightSync: 'not_entered',
        queueHidden: 'not_measured',
        ...(changed
          ? { queueLoopIdleReason: 'in_progress_gate' }
          : {
              headOfLine: {
                type: 'tx_dapp',
                status: 'generating',
                stage: 'proving',
                ageBucket: 'over_24h'
              }
            })
      })
    );
    expect(consumeQueueAdmission(changed ? { ...waiting, queuedSeq: 2 } : waiting)).toBe('unavailable');
  } finally {
    queries.mockRestore();
  }
});

it('does not persist a gate sighting captured before cancel and Retry restamped the queue row', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  const waiting = row({ id: 'retry-sighting', status: ITransactionStatus.Queued, initiatedAt: now - 1, queuedSeq: 1 });
  await Repo.transactions.put(waiting);
  await Repo.transactions.put(row({ id: 'active-sighting', processingStartedAt: now }));
  mockImportAllNotes.mockImplementationOnce(async () => {
    await cancelTransaction(waiting, USER_CANCELLED_TRANSACTION_REASON);
    const retryClock = jest.spyOn(Date, 'now').mockReturnValue((now + 1) * 1000);
    try {
      await requeueFailedTransaction(waiting.id);
    } finally {
      retryClock.mockRestore();
    }
    await importQueuedNotes();
  });
  const guardianProvider = {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  };
  await generateTransactionsLoop(async () => new Uint8Array(), false, guardianProvider);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  const retried = await Repo.transactions.get(waiting.id);
  expect(retried?.queueSighting).toBeUndefined();
  if (!retried) throw new Error('Retry did not retain the queued row');
  expect(retried?.status).toBe(ITransactionStatus.Queued);
  expect(retried.initiatedAt).toBe(now + 1);
  expect(retried?.queuedSeq).not.toBe(waiting.queuedSeq);
  report.mockClear();
  await generateTransactionsLoop(async () => new Uint8Array(), false, guardianProvider);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  pruneQueueAdmission([]);
  const clock = jest.spyOn(Date, 'now').mockReturnValue((retried.initiatedAt + MAX_QUEUED_AGE + 1) * 1000);
  try {
    await cancelStaleQueuedTransactions();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'queued_expired', queueSighting: 'in_progress_gate' })
    );
  } finally {
    clock.mockRestore();
  }
});

it('persists an equal-rank gate sighting when the stored label belongs to another incarnation', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  await Repo.transactions.put(
    row({
      id: 'unbound-sighting',
      status: ITransactionStatus.Queued,
      initiatedAt: now,
      queuedSeq: 2,
      queueSighting: 'in_progress_gate',
      queueSightingAt: now - 1,
      queueSightingSeq: 1
    })
  );
  await Repo.transactions.put(row({ id: 'active-sighting', processingStartedAt: now }));
  await generateTransactionsLoop(async () => new Uint8Array(), false, {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  });
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  pruneQueueAdmission([]);
  const clock = jest.spyOn(Date, 'now').mockReturnValue((now + MAX_QUEUED_AGE + 1) * 1000);
  try {
    await cancelStaleQueuedTransactions();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'queued_expired', queueSighting: 'in_progress_gate' })
    );
  } finally {
    clock.mockRestore();
  }
});

it('cleans restored terminal queue history without reporting it', async () => {
  const waiting = row({
    status: ITransactionStatus.Queued,
    initiatedAt: Math.floor(Date.now() / 1000) - MAX_QUEUED_AGE - 1,
    restoredFromBackup: true
  });
  recordQueueAdmission(waiting, 'selected');
  await Repo.transactions.put(waiting);
  await cancelStaleQueuedTransactions();
  expect(report).not.toHaveBeenCalled();
  expect(consumeQueueAdmission(waiting)).toBe('unavailable');
});

it('tags stuck reaps triggered by generateTransactionsLoop as tx_loop', async () => {
  const stuck = row({
    id: 'loop-reap-tx',
    type: 'consume',
    processingStartedAt: Math.floor(Date.now() / 1000) - MAX_WAIT_BEFORE_CANCEL - 60
  });
  await Repo.transactions.put(stuck);
  await generateTransactionsLoop(async () => new Uint8Array(), false, {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  });
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: 'stuck_reaped',
      reap: expect.objectContaining({ trigger: 'tx_loop' })
    })
  );
});

it('resets stale stageTimestamps when generateTransactionsLoop starts a new attempt', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const queued = row({
    id: 'stale-stamps-queued',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: nowSec,
    processingStartedAt: undefined,
    attemptId: undefined,
    stage: undefined,
    stageTimestamps: { syncing: 100, proving: 200 }
  });
  await Repo.transactions.put(queued);
  mockSyncState.mockResolvedValueOnce(undefined);
  await generateTransactionsLoop(async () => new Uint8Array(), false, {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  });
  const stored = await Repo.transactions.get(queued.id);
  expect(stored?.processingStartedAt).toBeDefined();
  expect(stored?.stageTimestamps?.proving).toBeUndefined();
  expect(typeof stored?.stageTimestamps?.syncing).toBe('number');
  expect(stored?.stageTimestamps?.syncing).toBeGreaterThan(200);
});

it('does not treat a row expiring in the same sweep as a live head-of-line blocker', async () => {
  const now = Math.floor(Date.now() / 1000);
  const coExpiring = row({
    id: 'hol-blocker-queued',
    type: 'swap',
    status: ITransactionStatus.Queued,
    stage: 'creating-proposal',
    initiatedAt: now - 90_000,
    queuedSeq: 1,
    queueSighting: 'selected',
    queueSightingAt: now - 90_000,
    queueSightingSeq: 1
  });
  const starvedWithCache = row({
    id: 'hol-starved-send',
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 89_000,
    queuedSeq: 2,
    queueSighting: 'not_reached',
    queueSightingAt: now - 89_000,
    queueSightingSeq: 2,
    headOfLineType: 'tx_dapp',
    headOfLineStatus: 'generating',
    headOfLineStage: 'proving'
  });
  const starvedWithoutCache = row({
    id: 'hol-starved-uncached',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 88_000,
    queuedSeq: 3,
    queueSighting: 'not_reached',
    queueSightingAt: now - 88_000,
    queueSightingSeq: 3
  });
  await Repo.transactions.bulkPut([coExpiring, starvedWithCache, starvedWithoutCache]);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    await cancelStaleQueuedTransactions();
    const cachedReport = report.mock.calls.find(([arg]) => arg.type === 'send')?.[0];
    const uncachedReport = report.mock.calls.find(([arg]) => arg.type === 'execute')?.[0];
    expect(cachedReport).toEqual(
      expect.objectContaining({
        reason: 'queued_expired',
        queueSighting: 'not_reached',
        headOfLine: {
          type: 'tx_dapp',
          status: 'generating',
          stage: 'proving',
          ageBucket: 'unavailable'
        }
      })
    );
    expect(uncachedReport?.headOfLine).toEqual({
      type: 'unavailable',
      status: 'unavailable',
      stage: 'unavailable',
      ageBucket: 'unavailable'
    });
    expect(JSON.stringify(cachedReport)).not.toContain('hol-blocker-queued');
    expect(JSON.stringify(cachedReport)).not.toContain('hol-starved-send');
  } finally {
    clock.mockRestore();
  }
});

it('keeps cached head-of-line blockers when no live in-progress blocker remains', async () => {
  const now = Math.floor(Date.now() / 1000);
  const notReachedWithCached = row({
    id: 'hol-not-reached-cached',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 90_000,
    queuedSeq: 2,
    queueSighting: 'not_reached',
    queueSightingAt: now - 90_000,
    queueSightingSeq: 2,
    headOfLineType: 'tx_guardian',
    headOfLineStatus: 'queued',
    headOfLineStage: 'creating_proposal'
  });
  const gatedWithCached = row({
    id: 'hol-gated-cached',
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 89_000,
    queuedSeq: 3,
    queueSighting: 'in_progress_gate',
    queueSightingAt: now - 89_000,
    queueSightingSeq: 3,
    headOfLineType: 'tx_receive',
    headOfLineStatus: 'generating',
    headOfLineStage: 'proving'
  });
  await Repo.transactions.bulkPut([gatedWithCached, notReachedWithCached]);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    await cancelStaleQueuedTransactions();
    const gatedReport = report.mock.calls.find(([arg]) => arg.type === 'send')?.[0];
    const notReachedReport = report.mock.calls.find(([arg]) => arg.type === 'execute')?.[0];
    expect(gatedReport?.headOfLine).toEqual({
      type: 'tx_receive',
      status: 'generating',
      stage: 'proving',
      ageBucket: 'unavailable'
    });
    expect(notReachedReport?.headOfLine).toEqual({
      type: 'tx_guardian',
      status: 'queued',
      stage: 'creating_proposal',
      ageBucket: 'unavailable'
    });
  } finally {
    clock.mockRestore();
  }
});

it('falls back to cached or unavailable head-of-line blocker when the live in-progress read throws', async () => {
  const now = Math.floor(Date.now() / 1000);
  const cached = row({
    id: 'hol-throw-cached',
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 90_000,
    queuedSeq: 1,
    queueSighting: 'not_reached',
    queueSightingAt: now - 90_000,
    queueSightingSeq: 1,
    headOfLineType: 'tx_swap',
    headOfLineStatus: 'generating',
    headOfLineStage: 'submitting'
  });
  const uncached = row({
    id: 'hol-throw-uncached',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 89_000,
    queuedSeq: 2,
    queueSighting: 'in_progress_gate',
    queueSightingAt: now - 89_000,
    queueSightingSeq: 2
  });
  await Repo.transactions.bulkPut([cached, uncached]);
  const origOpenCursor = Repo.transactions.core.openCursor.bind(Repo.transactions.core);
  const cursorSpy = jest.spyOn(Repo.transactions.core, 'openCursor').mockImplementation(req => {
    if (req.query.index.name === 'status' && req.query.range.lower === ITransactionStatus.GeneratingTransaction) {
      return Promise.reject(new Error('idb read failed'));
    }
    return origOpenCursor(req);
  });
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    await cancelStaleQueuedTransactions();
    const cachedReport = report.mock.calls.find(([arg]) => arg.type === 'send')?.[0];
    const uncachedReport = report.mock.calls.find(([arg]) => arg.type === 'execute')?.[0];
    expect(cachedReport?.headOfLine).toEqual({
      type: 'tx_swap',
      status: 'generating',
      stage: 'submitting',
      ageBucket: 'unavailable'
    });
    expect(uncachedReport?.headOfLine).toEqual({
      type: 'unavailable',
      status: 'unavailable',
      stage: 'unavailable',
      ageBucket: 'unavailable'
    });
  } finally {
    cursorSpy.mockRestore();
    clock.mockRestore();
  }
});

it('does not mutate a row cancelled without Retry during importAllNotes', async () => {
  const now = Math.floor(Date.now() / 1000);
  const waiting = row({
    id: 'cancelled-without-retry',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 1,
    queuedSeq: 1
  });
  await Repo.transactions.put(waiting);
  await Repo.transactions.put(row({ id: 'active-during-cancel', processingStartedAt: now }));
  mockImportAllNotes.mockImplementationOnce(async () => {
    await cancelTransaction(waiting, USER_CANCELLED_TRANSACTION_REASON);
  });
  await generateTransactionsLoop(async () => new Uint8Array(), false, {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  });
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  const cancelled = await Repo.transactions.get(waiting.id);
  expect(cancelled?.status).toBe(ITransactionStatus.Failed);
  expect(cancelled?.queueSighting).toBeUndefined();
  expect(cancelled?.headOfLineType).toBeUndefined();
});

it('ignores a queued row with a corrupt NaN initiatedAt during cancelStaleQueuedTransactions without disturbing cached snapshots', async () => {
  const now = Math.floor(Date.now() / 1000);
  const corruptRow = row({
    id: 'hol-corrupt-nan',
    type: 'switch-signature-scheme',
    status: ITransactionStatus.Queued,
    initiatedAt: Number.NaN,
    queuedSeq: 0
  });
  const starved = row({
    id: 'hol-starved-beside-nan',
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 90_000,
    queuedSeq: 2,
    queueSighting: 'not_reached',
    queueSightingAt: now - 90_000,
    queueSightingSeq: 2,
    headOfLineType: 'tx_swap',
    headOfLineStatus: 'generating',
    headOfLineStage: 'proving'
  });
  await Repo.transactions.bulkPut([corruptRow, starved]);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    await cancelStaleQueuedTransactions();
    const starvedReport = report.mock.calls.find(([arg]) => arg.type === 'send')?.[0];
    expect(starvedReport?.headOfLine).toEqual({
      type: 'tx_swap',
      status: 'generating',
      stage: 'proving',
      ageBucket: 'unavailable'
    });
  } finally {
    clock.mockRestore();
  }
});

it('ignores a lower-ranked stored head-of-line blocker when memory holds a stronger sighting', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  const mismatched = row({
    id: 'hol-sighting-mismatch',
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 90_000,
    queuedSeq: 1,
    queueSighting: 'not_reached',
    queueSightingAt: now - 90_000,
    queueSightingSeq: 1,
    headOfLineType: 'tx_swap',
    headOfLineStatus: 'queued',
    headOfLineStage: 'syncing'
  });
  await Repo.transactions.put(mismatched);
  recordQueueAdmission(mismatched, 'in_progress_gate');
  await cancelTransaction(
    mismatched,
    TRANSACTION_EXPIRED_ERROR,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { inProgressLookup: 'none', loopIdleReason: 'in_progress_gate' }
  );
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: 'queued_expired',
      queueSighting: 'in_progress_gate',
      headOfLine: {
        type: 'none',
        status: 'none',
        stage: 'none',
        ageBucket: 'none'
      }
    })
  );
  report.mockClear();
  const unprobed = row({
    id: 'hol-unprobed-loop-idle',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 90_000,
    queuedSeq: 2,
    queueSighting: 'in_progress_gate',
    queueSightingAt: now - 90_000,
    queueSightingSeq: 2
  });
  await Repo.transactions.put(unprobed);
  await cancelTransaction(
    unprobed,
    TRANSACTION_EXPIRED_ERROR,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { loopIdleReason: 'in_progress_gate' }
  );
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: 'queued_expired',
      queueSighting: 'in_progress_gate',
      headOfLine: {
        type: 'unavailable',
        status: 'unavailable',
        stage: 'unavailable',
        ageBucket: 'unavailable'
      }
    })
  );
});

it('keeps the last lap idle outcome when concurrent lock contention fires during cancelStuckTransactions', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  await Repo.transactions.put(
    row({
      id: 'unsighted-lock-held',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: now - 90_000,
      queuedSeq: 1
    })
  );
  mockGetWalletStorageFailure.mockResolvedValueOnce('failed').mockResolvedValue(undefined);
  let lockHeld = false;
  const origLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _opts: unknown, cb: (lock: object | null) => Promise<unknown>) => {
        if (lockHeld) return cb(null);
        lockHeld = true;
        try {
          return await cb({});
        } finally {
          lockHeld = false;
        }
      }
    }
  });
  const provider = {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  };
  let firedConcurrent = false;
  const origOpenCursor = Repo.transactions.core.openCursor.bind(Repo.transactions.core);
  const cursorSpy = jest.spyOn(Repo.transactions.core, 'openCursor').mockImplementation(req => {
    if (!firedConcurrent && req.query.index.name === 'status') {
      firedConcurrent = true;
      void safeGenerateTransactionsLoop(async () => new Uint8Array(), false, provider);
    }
    return origOpenCursor(req);
  });
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    await safeGenerateTransactionsLoop(async () => new Uint8Array(), false, provider);
    await safeGenerateTransactionsLoop(async () => new Uint8Array(), false, provider);
    const expiredReport = report.mock.calls.find(([arg]) => arg.type === 'send')?.[0];
    expect(firedConcurrent).toBe(true);
    expect(expiredReport?.queueLoopIdleReason).toBe('storage_unavailable');
    expect(peekQueueLoopIdleReason()).not.toBe('lock_held');
  } finally {
    clock.mockRestore();
    cursorSpy.mockRestore();
    mockGetWalletStorageFailure.mockReset();
    mockGetWalletStorageFailure.mockResolvedValue(undefined);
    if (origLocks) Object.defineProperty(navigator, 'locks', origLocks);
    else Reflect.deleteProperty(navigator, 'locks');
  }
});

it('does not expire a stale row retried during the blocker lookup', async () => {
  const now = Math.floor(Date.now() / 1000);
  const stale = row({
    id: 'retried-mid-expiry',
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 90_000,
    queuedSeq: 1,
    queueSighting: 'in_progress_gate',
    queueSightingAt: now - 90_000,
    queueSightingSeq: 1
  });
  await Repo.transactions.put(stale);
  const origOpenCursor = Repo.transactions.core.openCursor.bind(Repo.transactions.core);
  let replaced = false;
  const cursorSpy = jest.spyOn(Repo.transactions.core, 'openCursor').mockImplementation(async req => {
    const result = await origOpenCursor(req);
    if (
      !replaced &&
      req.query.index.name === 'status' &&
      req.query.range.lower === ITransactionStatus.GeneratingTransaction
    ) {
      replaced = true;
      await Dexie.ignoreTransaction(() =>
        Repo.transactions.where({ id: stale.id }).modify(stored => {
          stored.status = ITransactionStatus.Queued;
          stored.initiatedAt = now;
          stored.queuedSeq = 2;
        })
      );
    }
    return result;
  });
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    await cancelStaleQueuedTransactions();
    expect(replaced).toBe(true);
    const after = await Repo.transactions.get(stale.id);
    expect(after?.status).toBe(ITransactionStatus.Queued);
    expect(after?.initiatedAt).toBe(now);
    expect(after?.queuedSeq).toBe(2);
    expect(report).not.toHaveBeenCalled();
  } finally {
    cursorSpy.mockRestore();
    clock.mockRestore();
  }
});

it('refreshes cached headOfLineStage when a different blocker of the same type and status replaces the first', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  const waiting = row({
    id: 'hol-stage-replace-waiting',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 10,
    queuedSeq: 1
  });
  const firstBlocker = row({
    id: 'hol-stage-blocker-1',
    type: 'send',
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'creating-proposal',
    initiatedAt: now - 10,
    queuedSeq: 2,
    processingStartedAt: now - 10
  });
  const secondBlocker = row({
    id: 'hol-stage-blocker-2',
    type: 'send',
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'proving',
    initiatedAt: now - 5,
    queuedSeq: 3,
    processingStartedAt: now - 5
  });
  const provider = {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  };
  await Repo.transactions.bulkPut([waiting, firstBlocker]);
  const clock = jest.spyOn(Date, 'now').mockReturnValue((now + 10) * 1000);
  try {
    await generateTransactionsLoop(async () => new Uint8Array(), false, provider);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await Repo.transactions.delete(firstBlocker.id);
    await Repo.transactions.put(secondBlocker);
    await generateTransactionsLoop(async () => new Uint8Array(), false, provider);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await Repo.transactions.delete(secondBlocker.id);
    clock.mockReturnValue((now + MAX_QUEUED_AGE + 1) * 1000);
    await cancelStaleQueuedTransactions();
    const expiredReport = report.mock.calls.find(([arg]) => arg.type === 'execute')?.[0];
    expect(expiredReport?.headOfLine).toEqual({
      type: 'tx_send',
      status: 'generating',
      stage: 'proving',
      ageBucket: 'unavailable'
    });
  } finally {
    clock.mockRestore();
  }
});

it('skips IndexedDB writes when rotating in_progress_gate blockers share identical persisted fields', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  const waiting = row({
    id: 'hol-no-rewrite-waiting',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 10,
    queuedSeq: 1,
    queueSighting: 'in_progress_gate',
    queueSightingAt: now - 10,
    queueSightingSeq: 1,
    headOfLineType: 'tx_send',
    headOfLineStatus: 'generating',
    headOfLineStage: 'proving'
  });
  const blockerA = row({
    id: 'hol-rot-a',
    type: 'send',
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'proving',
    initiatedAt: now - 10,
    queuedSeq: 2,
    processingStartedAt: now - 10
  });
  const blockerB = row({
    id: 'hol-rot-b',
    type: 'send',
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'proving',
    initiatedAt: now - 5,
    queuedSeq: 3,
    processingStartedAt: now - 5
  });
  const provider = {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  };
  await Repo.transactions.bulkPut([waiting, blockerA]);
  const txSpy = jest.spyOn(Repo.db, 'transaction');
  const clock = jest.spyOn(Date, 'now').mockReturnValue((now + 10) * 1000);
  try {
    await generateTransactionsLoop(async () => new Uint8Array(), false, provider);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await Repo.transactions.delete(blockerA.id);
    await Repo.transactions.put(blockerB);
    await generateTransactionsLoop(async () => new Uint8Array(), false, provider);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(peekHeadOfLineBlockerKey(waiting, 'in_progress_gate')).toBe(
      `${blockerB.id}:${blockerB.initiatedAt}:${blockerB.queuedSeq}`
    );
    await Repo.transactions.where({ id: blockerB.id }).modify(stored => {
      stored.stage = 'submitting';
    });
    await generateTransactionsLoop(async () => new Uint8Array(), false, provider);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(txSpy).not.toHaveBeenCalled();
  } finally {
    txSpy.mockRestore();
    clock.mockRestore();
  }
});

it('refreshes cached headOfLineStage when a not_reached queued blocker requeues onto a new stage', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  const blocker = row({
    id: 'hol-queued-requeue-blocker',
    type: 'swap',
    status: ITransactionStatus.Queued,
    stage: 'creating-proposal',
    initiatedAt: now - 10,
    queuedSeq: 1
  });
  const waiting = row({
    id: 'hol-not-reached-stage-refresh',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 9,
    queuedSeq: 2,
    queueSighting: 'not_reached',
    queueSightingAt: now - 9,
    queueSightingSeq: 2,
    headOfLineType: 'tx_swap',
    headOfLineStatus: 'queued',
    headOfLineStage: 'unknown'
  });
  const provider = {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  };
  await Repo.transactions.bulkPut([blocker, waiting]);
  const clock = jest.spyOn(Date, 'now').mockReturnValue((now + 10) * 1000);
  try {
    await generateTransactionsLoop(async () => new Uint8Array(), false, provider);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await Repo.transactions.delete(blocker.id);
    clock.mockReturnValue((now + MAX_QUEUED_AGE + 1) * 1000);
    await cancelStaleQueuedTransactions();
    const expiredReport = report.mock.calls.find(([arg]) => arg.type === 'execute')?.[0];
    expect(expiredReport?.headOfLine).toEqual({
      type: 'tx_swap',
      status: 'queued',
      stage: 'creating_proposal',
      ageBucket: 'unavailable'
    });
  } finally {
    clock.mockRestore();
  }
});

it('preserves prior lock_held contention captured before safeGenerateTransactionsLoop acquires the lock', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  await Repo.transactions.put(
    row({
      id: 'unsighted-prior-lock-held',
      type: 'send',
      status: ITransactionStatus.Queued,
      initiatedAt: now - 90_000,
      queuedSeq: 1
    })
  );
  recordQueueLoopIdleReason('lock_held');
  const origLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _opts: unknown, cb: (lock: object | null) => Promise<unknown>) => cb({})
    }
  });
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    await safeGenerateTransactionsLoop(async () => new Uint8Array(), false, {
      getAccounts: async () => [],
      getPublicKeyForCommitment: async () => '',
      signWord: async () => ''
    });
    const expiredReport = report.mock.calls.find(([arg]) => arg.type === 'send')?.[0];
    expect(expiredReport?.queueLoopIdleReason).toBe('lock_held');
  } finally {
    clock.mockRestore();
    if (origLocks) Object.defineProperty(navigator, 'locks', origLocks);
    else Reflect.deleteProperty(navigator, 'locks');
  }
});

it('prefers a valid live GeneratingTransaction blocker over a corrupt NaN row and survives prototype type keys', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  const corruptNan = row({
    id: 'hol-in-progress-nan',
    type: 'swap',
    status: ITransactionStatus.GeneratingTransaction,
    initiatedAt: Number.NaN,
    queuedSeq: undefined,
    processingStartedAt: now - 10
  });
  const validLive = row({
    id: 'hol-in-progress-valid',
    type: 'send',
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'proving',
    initiatedAt: now - 10,
    queuedSeq: 5,
    processingStartedAt: now - 10
  });
  await Repo.transactions.bulkPut([corruptNan, validLive]);
  const resolved = await resolveExpiredInProgressBlocker(now * 1000);
  expect(resolved).toEqual({
    inProgressLookup: 'found',
    liveHeadOfLine: {
      type: 'tx_send',
      status: 'generating',
      stage: 'proving',
      ageBucket: 'under_30m'
    }
  });

  await Repo.transactions.clear();
  const protoBlocker = row({
    id: 'hol-proto-blocker',
    type: 'constructor' as never,
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'proving',
    initiatedAt: now - 5,
    queuedSeq: 1,
    processingStartedAt: now - 5
  });
  const waiting = row({
    id: 'hol-proto-waiting',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 5,
    queuedSeq: 2
  });
  await Repo.transactions.bulkPut([protoBlocker, waiting]);
  await generateTransactionsLoop(async () => new Uint8Array(), false, {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  });
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  const persisted = await Repo.transactions.get(waiting.id);
  expect(persisted?.headOfLineType).toBe('tx_other');
});

it('expires a stale queued row whose queuedSeq is corrupt NaN', async () => {
  const now = Math.floor(Date.now() / 1000);
  const corrupt = row({
    id: 'stale-nan-queued-seq',
    type: 'send',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 90_000,
    queuedSeq: Number.NaN
  });
  await Repo.transactions.put(corrupt);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    await cancelStaleQueuedTransactions();
    const after = await Repo.transactions.get(corrupt.id);
    expect(after?.status).toBe(ITransactionStatus.Failed);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ reason: 'queued_expired' }));
  } finally {
    clock.mockRestore();
  }
});

it('skips persistQueueSightings Dexie transactions for Queued rows with non-finite initiatedAt or queuedSeq', async () => {
  pruneQueueAdmission([]);
  const now = Math.floor(Date.now() / 1000);
  const active = row({
    id: 'hol-active-for-nan',
    type: 'send',
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'proving',
    initiatedAt: now - 5,
    queuedSeq: 1,
    processingStartedAt: now - 5
  });
  const nanInitiated = row({
    id: 'hol-nan-init',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: Number.NaN,
    queuedSeq: 2
  });
  const nanSeq = row({
    id: 'hol-nan-seq',
    type: 'execute',
    status: ITransactionStatus.Queued,
    initiatedAt: now - 5,
    queuedSeq: Number.NaN
  });
  await Repo.transactions.bulkPut([active, nanInitiated, nanSeq]);
  const txSpy = jest.spyOn(Repo.db, 'transaction');
  const clock = jest.spyOn(Date, 'now').mockReturnValue((now + 5) * 1000);
  try {
    await generateTransactionsLoop(async () => new Uint8Array(), false, {
      getAccounts: async () => [],
      getPublicKeyForCommitment: async () => '',
      signWord: async () => ''
    });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(txSpy).not.toHaveBeenCalled();
  } finally {
    txSpy.mockRestore();
    clock.mockRestore();
  }
});

it.each<[string, ITransaction['extraInputs'], string]>([
  ['settle', { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }, 'settle'],
  ['reclaim', { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }, 'reclaim'],
  ['absent extraInputs', undefined, 'none'],
  ['absent swapSettleKind', { swapOrderTxId: 'swap-1' }, 'none'],
  ['unrecognized swapSettleKind', { swapSettleKind: 'other' as 'settle' }, 'unavailable']
])(
  'reports closed swapSettleKind (%s) on committed swap_settlement consume failures',
  async (_label, extraInputs, expected) => {
    const report = reportTransactionFailure as jest.Mock;
    report.mockClear();
    const tx = row({
      id: `swap-settle-${expected}-${Math.random()}`,
      type: 'consume',
      status: ITransactionStatus.GeneratingTransaction,
      consumeEntryPoint: 'swap_settlement',
      extraInputs
    });
    await Repo.transactions.put(tx);
    await cancelTransaction(tx, new Error('boom'));
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ swapSettleKind: expected }));
  }
);

it('omits swapSettleKind for non-swap_settlement and non-consume failures in cancelTransaction', async () => {
  const report = reportTransactionFailure as jest.Mock;
  for (const [id, overrides] of [
    [
      'auto-consume-no-settle-kind',
      {
        type: 'consume' as const,
        consumeEntryPoint: 'auto_consume' as const,
        extraInputs: { swapSettleKind: 'reclaim' as const }
      }
    ],
    [
      'send-swap-entry-no-settle-kind',
      {
        type: 'send' as const,
        consumeEntryPoint: 'swap_settlement' as const,
        extraInputs: { swapSettleKind: 'reclaim' as const }
      }
    ]
  ] as const) {
    report.mockClear();
    const tx = row({ id, status: ITransactionStatus.GeneratingTransaction, ...overrides });
    await Repo.transactions.put(tx);
    await cancelTransaction(tx, new Error('boom'));
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).not.toHaveProperty('swapSettleKind');
  }
});

it.each<[string, ITransaction['extraInputs'], string]>([
  ['settle', { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }, 'settle'],
  ['reclaim', { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }, 'reclaim'],
  ['absent extraInputs', undefined, 'none'],
  ['absent swapSettleKind', { swapOrderTxId: 'swap-1' }, 'none'],
  ['unrecognized swapSettleKind', { swapSettleKind: 'other' as 'settle' }, 'unavailable']
])(
  'reports closed swapSettleKind (%s) on updateTransactionStatus swap_settlement consume failures',
  async (_label, extraInputs, expected) => {
    const report = reportTransactionFailure as jest.Mock;
    report.mockClear();
    const id = `helper-swap-settle-${expected}-${Math.random()}`;
    await Repo.transactions.put(
      row({
        id,
        type: 'consume',
        status: ITransactionStatus.GeneratingTransaction,
        consumeEntryPoint: 'swap_settlement',
        extraInputs
      })
    );
    await updateTransactionStatus(id, ITransactionStatus.Failed, { error: 'boom' });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ swapSettleKind: expected }));
  }
);

it('omits swapSettleKind on updateTransactionStatus auto_consume and non-consume failures', async () => {
  const report = reportTransactionFailure as jest.Mock;
  for (const [id, overrides] of [
    [
      'helper-auto-consume-no-settle-kind',
      {
        type: 'consume' as const,
        consumeEntryPoint: 'auto_consume' as const,
        extraInputs: { swapSettleKind: 'reclaim' as const }
      }
    ],
    [
      'helper-send-swap-entry-no-settle-kind',
      {
        type: 'send' as const,
        consumeEntryPoint: 'swap_settlement' as const,
        extraInputs: { swapSettleKind: 'reclaim' as const }
      }
    ]
  ] as const) {
    report.mockClear();
    await Repo.transactions.put(row({ id, status: ITransactionStatus.GeneratingTransaction, ...overrides }));
    await updateTransactionStatus(id, ITransactionStatus.Failed, { error: 'boom' });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).not.toHaveProperty('swapSettleKind');
  }
});
