// Light mocks so importing cancel.ts doesn't pull in Dexie / the WASM client proxy.
import { OperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { GuardianSwitchDiscardedError, GuardianWriteDiscardedError } from 'lib/miden/guardian/direct-switch';
import { ProofFreshnessUnknownError, StaleProofError } from 'lib/miden/guardian/proof-freshness';
import { ApplyAfterSubmitError } from 'lib/miden/sdk/sdk-error-code';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import {
  __resetBackgroundTimeForTest,
  hiddenSecondsSince,
  initBackgroundTimeTracking
} from 'lib/mobile/background-time';
import { captureDiagnosticLog } from 'lib/telemetry/crash';
import { _resetDiagnosticLogLimitsForTest } from 'lib/telemetry/diagnostic-log';
import { annotateStateConflictReport } from 'lib/telemetry/state-conflict-diagnostics';

import {
  cancelTransaction,
  cancelTransactionAfterPipelineStopped,
  cancelStuckTransactions,
  queueHiddenBucket,
  SESSION_STARTED_AT,
  isTransactionStuck
} from './cancel';
import {
  CLAIM_VAULT_SHORTFALL_ERROR,
  PROOF_FRESHNESS_UNKNOWN_ERROR,
  TRANSACTION_INTERRUPTED_ON_STARTUP,
  TRANSACTION_STUCK_ERROR,
  TRANSACTION_VAULT_SHORTFALL_ERROR,
  USER_CANCELLED_TRANSACTION_REASON
} from './constants';
import { clearCancelledInFlight, markCancelledInFlight, markMayHaveSubmitted, recordKillEnd } from './helper';
import {
  notifyBackgroundTransactionFailed,
  notifyBackgroundTransactionNotConfirmed
} from '../back/background-notification';
import { ConsumeTransaction, ITransaction, ITransactionStatus, Transaction } from '../db/types';
import { NoteTypeEnum } from '../types';

// A table of rows keyed by id, enough for cancelTransaction's read and its guarded modify.
const mockRows = new Map<string, Record<string, unknown>>();
// Set by the race test only: swaps in a brand-new row object the first time first() is
// called for that id, simulating a write that commits between the read and the modify
// below. A new object, never a mutation of the one first() already returned - mutating in
// place would change what that earlier read sees too, since first() returns the stored
// object itself.
let mockRaceRow: { id: string; row: Record<string, unknown> } | undefined;
jest.mock('lib/miden/repo', () => ({
  transactions: {
    toArray: async () => Array.from(mockRows.values()),
    where: ({ id }: { id: string }) => ({
      first: async () => {
        const row = mockRows.get(id);
        if (mockRaceRow?.id === id) {
          mockRows.set(id, mockRaceRow.row);
          mockRaceRow = undefined;
        }
        return row;
      },
      modify: async (fn: (row: Record<string, unknown>) => unknown) => {
        const row = mockRows.get(id);
        if (!row) return;
        const draft = { ...row };
        if (fn(draft) !== false) mockRows.set(id, draft);
      }
    })
  }
}));
jest.mock('lib/miden/back/miden-client-proxy', () => ({ midenClientProxy: {} }));
jest.mock('lib/telemetry/crash', () => ({
  ...jest.requireActual('lib/telemetry/crash'),
  captureDiagnosticLog: jest.fn()
}));
jest.mock('../back/background-notification', () => ({
  notifyBackgroundTransactionFailed: jest.fn(),
  notifyBackgroundTransactionNotConfirmed: jest.fn(),
  showBackgroundNotification: jest.fn()
}));
jest.mock('lib/telemetry/transaction-failure', () => ({
  reportTransactionFailure: jest.fn(),
  submitRejectedNodeError: jest.requireActual('lib/telemetry/transaction-failure').submitRejectedNodeError
}));
jest.mock('lib/telemetry/report-operation', () => ({ reportOperation: jest.fn() }));
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isMobile: jest.fn(() => true) }));
jest.mock('lib/mobile/background-time', () => ({
  ...jest.requireActual('lib/mobile/background-time'),
  hiddenSecondsSince: jest.fn(() => 0)
}));
jest.mock('./get', () => ({ getTransactionsInProgress: jest.fn(async () => []) }));
jest.mock('./helper', () => ({
  updateTransactionStatus: jest.fn(),
  markMayHaveSubmitted: jest.fn(),
  markCancelledInFlight: jest.fn(),
  clearCancelledInFlight: jest.fn(),
  recordKillEnd: jest.fn(async () => {}),
  recordOutOfBandEnd: jest.fn(async () => {})
}));
jest.mock('../sdk/miden-client', () => ({ withWasmClientLock: jest.fn() }));

describe('isTransactionStuck', () => {
  const MAX = 120; // 2 min (mobile) in seconds

  it('treats a tx with no processingStartedAt as stuck (crashed mid-transition)', () => {
    expect(isTransactionStuck(undefined, 1000, 0, MAX)).toBe(true);
  });

  it('is NOT stuck when active (foreground) elapsed is under the threshold', () => {
    // wall-clock elapsed = 100s, hidden = 0 → active 100s < 120s
    expect(isTransactionStuck(1000, 1100, 0, MAX)).toBe(false);
  });

  it('is stuck when active elapsed exceeds the threshold', () => {
    // wall-clock elapsed = 200s, hidden = 0 → active 200s > 120s
    expect(isTransactionStuck(1000, 1200, 0, MAX)).toBe(true);
  });

  it('does NOT reap when most of the elapsed time was spent backgrounded (#473)', () => {
    // wall-clock elapsed = 300s but 250s of it was hidden → active 50s < 120s.
    // The old wall-clock-only check reaped this as a false REMOTE_PROVER_TIMEOUT.
    expect(isTransactionStuck(1000, 1300, 250, MAX)).toBe(false);
  });

  it('still reaps when active foreground time alone exceeds the threshold', () => {
    // wall-clock elapsed = 400s, hidden = 100s → active 300s > 120s
    expect(isTransactionStuck(1000, 1400, 100, MAX)).toBe(true);
  });

  it('is NOT stuck however far in the future the stamp lies (the clock moved backwards)', () => {
    // A row this realm is still driving can carry a future stamp after a clock step back (#1202).
    expect(isTransactionStuck(1000, 1000 - MAX - 1, 0, MAX)).toBe(false);
  });
});

// The background notice follows the same rule as every other reader of a failed row (#1250):
// a row whose outcome is unknown is announced as not confirmed, never as failed.
describe('cancelTransaction background notification', () => {
  const inFlight = (id: string, fields: Record<string, unknown> = {}): Transaction => {
    const row = {
      id,
      type: 'send',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'proving',
      initiatedAt: 0,
      displayIcon: 'SEND',
      ...fields
    };
    mockRows.set(id, row);
    return row as unknown as Transaction;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRows.clear();
    mockRaceRow = undefined;
  });

  it('announces a row whose write races the read - a submit stamp landing between them - as not confirmed', async () => {
    const tx = inFlight('tx-1'); // no mayHaveSubmitted, stage 'proving'
    mockRaceRow = { id: 'tx-1', row: { ...mockRows.get('tx-1'), mayHaveSubmitted: true } };

    await expect(cancelTransaction(tx, new Error('prover returned 503'))).resolves.toBe(true);

    expect(mockRows.get('tx-1')?.status).toBe(ITransactionStatus.Failed);
    expect(notifyBackgroundTransactionNotConfirmed).toHaveBeenCalledTimes(1);
    expect(notifyBackgroundTransactionFailed).not.toHaveBeenCalled();
  });

  it('leaves a row that turned Unconfirmed between the read and the write, announcing nothing (#1081)', async () => {
    // The read saw it in flight; a cancel, reaper or verifier holding no loop lock must not settle the unknown outcome.
    const tx = inFlight('tx-1');
    mockRaceRow = { id: 'tx-1', row: { ...mockRows.get('tx-1'), status: ITransactionStatus.Unconfirmed } };

    await expect(cancelTransaction(tx, new Error('x'))).resolves.toBe(false);

    expect(mockRows.get('tx-1')?.status).toBe(ITransactionStatus.Unconfirmed);
    expect(notifyBackgroundTransactionFailed).not.toHaveBeenCalled();
    expect(notifyBackgroundTransactionNotConfirmed).not.toHaveBeenCalled();
  });

  it.each([
    ['a row that may have been submitted', { mayHaveSubmitted: true }, new Error('prover returned 503')],
    ['a row the reaper failed', {}, TRANSACTION_STUCK_ERROR]
  ])('announces %s as not confirmed', async (_label, fields, error) => {
    await expect(cancelTransaction(inFlight('tx-1', fields), error)).resolves.toBe(true);

    expect(mockRows.get('tx-1')?.status).toBe(ITransactionStatus.Failed);
    expect(notifyBackgroundTransactionNotConfirmed).toHaveBeenCalledTimes(1);
    expect(notifyBackgroundTransactionFailed).not.toHaveBeenCalled();
  });

  it('announces a definite failure as failed', async () => {
    await cancelTransaction(inFlight('tx-1'), new Error('prover returned 503'));

    expect(notifyBackgroundTransactionFailed).toHaveBeenCalledTimes(1);
    expect(notifyBackgroundTransactionNotConfirmed).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'a rotation',
      fields: { type: 'replace-hot-key', mayHaveSubmitted: true, extraInputs: { newHotPublicKey: 'hot-pub' } },
      error: new GuardianWriteDiscardedError('Guardian replace-hot-key 0xabc did not land: the node discarded it.')
    },
    {
      label: 'a switch',
      fields: {
        type: 'switch-guardian',
        mayHaveSubmitted: true,
        extraInputs: { newGuardianEndpoint: 'https://new.guardian' }
      },
      error: new GuardianSwitchDiscardedError('0xabc')
    }
  ])(
    'announces $label the node discarded as failed, recording the verdict in the write that fails it (#1233)',
    async ({ fields, error }) => {
      await expect(cancelTransaction(inFlight('tx-1', fields), error)).resolves.toBe(true);

      const row = mockRows.get('tx-1');
      expect(row?.status).toBe(ITransactionStatus.Failed);
      expect(row?.extraInputs).toEqual({ ...fields.extraInputs, nodeDiscarded: true });
      expect(notifyBackgroundTransactionFailed).toHaveBeenCalledTimes(1);
      expect(notifyBackgroundTransactionNotConfirmed).not.toHaveBeenCalled();
    }
  );

  it('never reads a discard from message text (#1233)', async () => {
    const tx = inFlight('tx-1', { type: 'replace-hot-key', mayHaveSubmitted: true });

    await cancelTransaction(tx, new Error('Guardian replace-hot-key 0xabc did not land: the node discarded it.'));

    expect(mockRows.get('tx-1')?.extraInputs).toBeUndefined();
    expect(notifyBackgroundTransactionNotConfirmed).toHaveBeenCalledTimes(1);
  });

  it('announces nothing for a user cancel', async () => {
    await cancelTransaction(inFlight('tx-1'), USER_CANCELLED_TRANSACTION_REASON);

    expect(notifyBackgroundTransactionFailed).not.toHaveBeenCalled();
    expect(notifyBackgroundTransactionNotConfirmed).not.toHaveBeenCalled();
  });
});

// A kill wrapped in another error is still a kill: the pipeline may still submit (#1313).
describe('the end of a swap, recorded when its row fails (#1660)', () => {
  const swapRow = (id: string): Transaction => {
    const row = {
      id,
      type: 'swap',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'creating-proposal',
      initiatedAt: Math.floor(Date.now() / 1000) - 3,
      displayIcon: 'SWAP'
    };
    mockRows.set(id, row);
    return row as unknown as Transaction;
  };
  const ends = () => jest.mocked(captureDiagnosticLog).mock.calls.map(([event, attributes]) => [event, attributes]);

  beforeEach(() => {
    jest.clearAllMocks();
    mockRows.clear();
    _resetDiagnosticLogLimitsForTest();
  });

  it.each([
    ['a user cancel', USER_CANCELLED_TRANSACTION_REASON, 'cancelled'],
    ['the stuck reaper', TRANSACTION_STUCK_ERROR, 'timeout'],
    ['the startup sweep', TRANSACTION_INTERRUPTED_ON_STARTUP, 'interrupted'],
    ['a proof that kept going stale', new StaleProofError(), 'timeout'],
    ['an unreadable chain tip', new ProofFreshnessUnknownError(), 'timeout'],
    ['a failure that timed out', new Error('guardian request timed out'), 'timeout'],
    ['any other failure', new Error('mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe refused'), 'failed']
  ])('names %s as %s', async (_label, error, outcome) => {
    await cancelTransaction(swapRow('swap-1'), error);
    expect(ends()).toEqual([['operation_end', { operation: 'swap', outcome, duration: '1_to_5s' }]]);
  });

  it('preserves rawError with a network TypeError cause on ProofFreshnessUnknownError', async () => {
    const error = new ProofFreshnessUnknownError('Could not establish proof freshness: TypeError: Failed to fetch', {
      cause: new TypeError('Failed to fetch')
    });
    await cancelTransaction(swapRow('swap-freshness-cause'), error);
    const row = mockRows.get('swap-freshness-cause');
    expect(row?.error).toBe(PROOF_FRESHNESS_UNKNOWN_ERROR);
    expect(row?.rawError).toContain('ProofFreshnessUnknownError:');
    expect(row?.rawError).toContain('TypeError: Failed to fetch');
    expect(ends()).toEqual([['operation_end', { operation: 'swap', outcome: 'timeout', duration: '1_to_5s' }]]);
  });

  it('records nothing for a row that was not failed', async () => {
    const row = swapRow('swap-2');
    mockRows.set('swap-2', { ...row, status: ITransactionStatus.Completed });
    await cancelTransaction(row, new Error('late'));
    expect(captureDiagnosticLog).not.toHaveBeenCalled();
  });

  it('records nothing for a transaction other than a swap', async () => {
    const row = swapRow('send-1');
    mockRows.set('send-1', { ...row, type: 'send' });
    await cancelTransaction(row, new Error('failed'));
    expect(captureDiagnosticLog).not.toHaveBeenCalled();
  });
});

describe('cancelTransactionAfterPipelineStopped with a kill wrapped in another error', () => {
  const sendRow = (fields: Record<string, unknown> = {}): Transaction => {
    const row = {
      id: 'tx-1',
      type: 'send',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'sending',
      processingStartedAt: 1,
      initiatedAt: 0,
      ...fields
    };
    mockRows.set('tx-1', row);
    return row as unknown as Transaction;
  };
  const wrap = (cause: Error) => new Error('send failed', { cause });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRows.clear();
    mockRaceRow = undefined;
  });

  it('records that a send may have submitted when a deadline kill is the cause', async () => {
    await cancelTransactionAfterPipelineStopped(sendRow(), wrap(new OperationAbortedError('op-1', 'deadline')));

    expect(markMayHaveSubmitted).toHaveBeenCalledWith('tx-1');
    expect(markCancelledInFlight).not.toHaveBeenCalled();
    expect(mockRows.get('tx-1')?.status).toBe(ITransactionStatus.Failed);
  });

  it('also records the pipeline as still in flight when an eviction is the cause', async () => {
    await cancelTransactionAfterPipelineStopped(sendRow(), wrap(new WasmClientPoisonedError('watchdog')));

    expect(markMayHaveSubmitted).toHaveBeenCalledWith('tx-1');
    expect(markCancelledInFlight).toHaveBeenCalledWith('tx-1');
  });

  it('records that a send may have submitted when a terminated client is the cause, as for an abort', async () => {
    await cancelTransactionAfterPipelineStopped(sendRow(), wrap(new Error('WebClient terminated')));

    expect(recordKillEnd).toHaveBeenCalledWith('tx-1', undefined);
    expect(markMayHaveSubmitted).toHaveBeenCalledWith('tx-1');
    expect(markCancelledInFlight).not.toHaveBeenCalled();
  });

  it('keeps a landed write out of the kill route when a terminated client failed its local apply', async () => {
    await cancelTransactionAfterPipelineStopped(sendRow(), new ApplyAfterSubmitError(new Error('Client terminated')));

    expect(recordKillEnd).not.toHaveBeenCalled();
    expect(markMayHaveSubmitted).not.toHaveBeenCalled();
  });

  it('records no crossing for a wrapped kill of a row that never built a write', async () => {
    const preWrite = sendRow({ status: ITransactionStatus.Queued, stage: 'syncing', processingStartedAt: undefined });

    await cancelTransactionAfterPipelineStopped(preWrite, wrap(new WasmClientPoisonedError('watchdog')));

    expect(markMayHaveSubmitted).not.toHaveBeenCalled();
    expect(markCancelledInFlight).not.toHaveBeenCalled();
    expect(clearCancelledInFlight).toHaveBeenCalledWith('tx-1');
  });
});

// A claim has no amount sent, so its shortfall stores the claim copy whatever scripts its notes run.
describe('cancelTransactionAfterPipelineStopped storing a vault shortfall', () => {
  const shortfall = new Error('assertion failed with error code: 644413868907058392');
  const failingRow = (fields: Record<string, unknown>): Transaction => {
    const row = {
      ...fields,
      id: 'tx-1',
      accountId: 'acc-1',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'creating-proposal',
      processingStartedAt: 1,
      initiatedAt: 0
    };
    mockRows.set('tx-1', row);
    return row as unknown as Transaction;
  };
  const standardPayment = {
    id: 'note-1',
    faucetId: 'faucet-1',
    amount: '10',
    senderAddress: 'sender-1',
    isBeingClaimed: false,
    type: NoteTypeEnum.Public,
    standardPayment: true
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockRows.clear();
    mockRaceRow = undefined;
  });

  it.each([
    ['queued by id or by a dApp, which carries no note verdicts', () => ({ type: 'consume' })],
    ['of standard payments', () => ({ ...new ConsumeTransaction('acc-1', [standardPayment]) })]
  ])('stores the claim copy on a claim %s', async (_label, fields) => {
    await cancelTransactionAfterPipelineStopped(failingRow(fields()), shortfall);

    const row = mockRows.get('tx-1');
    expect(row?.error).not.toContain('amount sent');
    expect(row?.error).toBe(CLAIM_VAULT_SHORTFALL_ERROR);
    expect(row?.rawError).toBe(`Error: ${shortfall.message}`);
    expect(row?.status).toBe(ITransactionStatus.Failed);
    expect(notifyBackgroundTransactionFailed).toHaveBeenCalledTimes(1);
    expect(notifyBackgroundTransactionNotConfirmed).not.toHaveBeenCalled();
  });

  it('keeps the generic copy on a send, which withdraws the amount sent as well as the fee', async () => {
    await cancelTransactionAfterPipelineStopped(failingRow({ type: 'send' }), shortfall);

    expect(mockRows.get('tx-1')?.error).toBe(TRANSACTION_VAULT_SHORTFALL_ERROR);
  });
});

describe('selected-to-committed reaper evidence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRows.clear();
    mockRaceRow = undefined;
  });
  const selected = (id: string, start = SESSION_STARTED_AT - 3600) => ({
    id,
    type: 'execute',
    accountId: 'private',
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'proving',
    initiatedAt: 1,
    processingStartedAt: start,
    displayIcon: 'DEFAULT'
  });
  it.each(['processingStartedAt', 'id', 'attemptId'])(
    'reports unavailable for changed committed %s without changing cancellation',
    async changed => {
      const tx = { ...selected('race'), attemptId: 'attempt-1' };
      mockRows.set(tx.id, tx);
      mockRaceRow = {
        id: tx.id,
        row: {
          ...tx,
          ...(changed === 'id'
            ? { id: 'changed-id' }
            : changed === 'attemptId'
              ? { attemptId: 'attempt-2' }
              : { processingStartedAt: SESSION_STARTED_AT })
        }
      };
      const { getTransactionsInProgress } = jest.requireMock('./get');
      getTransactionsInProgress.mockResolvedValueOnce([tx]);
      await cancelStuckTransactions('alarm_heal');
      const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
      expect(getTransactionsInProgress).toHaveBeenCalledTimes(1);
      expect(reportTransactionFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'stuck_reaped',
          reap: expect.objectContaining({
            startRelation: 'unavailable',
            trigger: 'alarm_heal',
            ageBucket: 'unavailable',
            furthestStage: 'unavailable',
            guardianCandidate: 'unavailable',
            mayHaveSubmitted: 'unavailable'
          })
        })
      );
      expect(mockRows.get(tx.id)?.status).toBe(ITransactionStatus.Failed);
    }
  );
  it('reads furthest stage, guardian candidate match, and mayHaveSubmitted from the committed row', async () => {
    const tx = {
      ...selected('committed-facts', SESSION_STARTED_AT - 3600),
      attemptId: 'attempt-1',
      stageTimestamps: { syncing: 100 }
    };
    mockRows.set(tx.id, tx);
    mockRaceRow = {
      id: tx.id,
      row: {
        ...tx,
        stageTimestamps: { syncing: 100, 'creating-proposal': 110, sending: 120, executing: 130 },
        guardianCandidate: { endpoint: 'https://guardian.invalid', nonce: 7, proposedAt: 100, attemptId: 'attempt-1' },
        mayHaveSubmitted: true
      }
    };
    const { getTransactionsInProgress } = jest.requireMock('./get');
    getTransactionsInProgress.mockResolvedValueOnce([tx]);
    const clock = jest.spyOn(Date, 'now').mockReturnValue((SESSION_STARTED_AT + 1000) * 1000);
    try {
      await cancelStuckTransactions('setup_heal');
    } finally {
      clock.mockRestore();
    }
    const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
    expect(reportTransactionFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'stuck_reaped',
        reap: expect.objectContaining({
          startRelation: 'before_realm_cutoff',
          trigger: 'setup_heal',
          ageBucket: '1h_to_6h',
          furthestStage: 'executing',
          guardianCandidate: 'same_attempt',
          mayHaveSubmitted: 'yes'
        })
      })
    );
    const serialized = JSON.stringify(reportTransactionFailure.mock.calls);
    expect(serialized).not.toContain('attempt-1');
    expect(serialized).not.toContain('guardian.invalid');
  });
  it('does not report or consume queue evidence when cancellation is refused', async () => {
    const tx = selected('refused');
    mockRows.set(tx.id, tx);
    mockRaceRow = { id: tx.id, row: { ...tx, status: ITransactionStatus.Completed } };
    const { recordQueueAdmission, consumeQueueAdmission } = await import('./queue-admission-diagnostics');
    recordQueueAdmission(tx, 'selected');
    const { getTransactionsInProgress } = jest.requireMock('./get');
    getTransactionsInProgress.mockResolvedValueOnce([tx]);
    await cancelStuckTransactions();
    expect(jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure).not.toHaveBeenCalled();
    expect(consumeQueueAdmission(tx)).toBe('selected');
    expect(mockRows.get(tx.id)?.status).toBe(ITransactionStatus.Completed);
  });
});

it('keeps concurrent reaper timestamp observations local to each selected row', async () => {
  jest.clearAllMocks();
  mockRows.clear();
  mockRaceRow = undefined;
  const make = (id: string, type: string, start: number) => ({
    id,
    type,
    accountId: 'private',
    status: ITransactionStatus.GeneratingTransaction,
    stage: 'proving',
    initiatedAt: 1,
    processingStartedAt: start,
    displayIcon: 'DEFAULT'
  });
  const first = make('private-first', 'execute', SESSION_STARTED_AT - 3600),
    second = make('private-second', 'send', SESSION_STARTED_AT + 1);
  mockRows.set(first.id, first);
  mockRows.set(second.id, second);
  const { getTransactionsInProgress } = jest.requireMock('./get');
  getTransactionsInProgress.mockResolvedValueOnce([first, second]);
  const clock = jest.spyOn(Date, 'now').mockReturnValue((SESSION_STARTED_AT + 86400) * 1000);
  try {
    await cancelStuckTransactions();
  } finally {
    clock.mockRestore();
  }
  const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
  expect(getTransactionsInProgress).toHaveBeenCalledTimes(1);
  expect(reportTransactionFailure).toHaveBeenCalledTimes(2);
  expect(reportTransactionFailure).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'execute',
      reap: expect.objectContaining({ startRelation: 'before_realm_cutoff' })
    })
  );
  expect(reportTransactionFailure).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'send',
      reap: expect.objectContaining({ startRelation: 'at_or_after_realm_cutoff' })
    })
  );
  const serialized = JSON.stringify(reportTransactionFailure.mock.calls);
  expect(serialized).not.toContain('private-first');
  expect(serialized).not.toContain('private-second');
  expect(serialized).not.toContain(String(SESSION_STARTED_AT));
});

describe('queueHiddenBucket', () => {
  const row = { initiatedAt: 1_000 } as ITransaction;
  const nowMs = 4_600_000;
  afterEach(() => {
    __resetBackgroundTimeForTest();
    jest.mocked(hiddenSecondsSince).mockReset();
    jest.mocked(hiddenSecondsSince).mockImplementation(() => 0);
  });
  it('stays unobserved until this run is recording background time', () => {
    expect(queueHiddenBucket(row, nowMs)).toBe('unobserved');
    expect(queueHiddenBucket({ initiatedAt: Number.NaN } as ITransaction, nowMs)).toBe('unobserved');
  });
  it('reports unobserved when the queued wait began before visibility recording', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(2_000_000);
    initBackgroundTimeTracking();
    clock.mockRestore();
    expect(queueHiddenBucket(row, nowMs)).toBe('unobserved');
  });
  it('splits a recorded wait into none, under half and half or more', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(900_000);
    initBackgroundTimeTracking();
    clock.mockRestore();
    const hidden = jest.mocked(hiddenSecondsSince);
    hidden.mockReturnValue(0);
    expect(queueHiddenBucket(row, nowMs)).toBe('none');
    hidden.mockReturnValue(1_799);
    expect(queueHiddenBucket(row, nowMs)).toBe('under_half');
    hidden.mockReturnValue(1_800);
    expect(queueHiddenBucket(row, nowMs)).toBe('half_or_more');
    expect(queueHiddenBucket({ initiatedAt: Number.NaN } as ITransaction, nowMs)).toBe('unavailable');
  });
});

describe('cancelTransaction state-conflict and preflight-sync diagnostics', () => {
  const conflictError = () =>
    new Error(
      'failed to submit proven transaction: grpc request failed for submit_proven_transaction: invalid request parameters (transaction conflicts with current state: note with nullifier 0xaa already spent)'
    );
  const authError = () =>
    new Error(
      'failed to submit proven transaction: grpc request failed for submit_proven_transaction: invalid request parameters (failed to authenticate transaction: rejected)'
    );

  beforeEach(() => {
    mockRows.clear();
    jest.mocked(jest.requireMock('lib/telemetry/transaction-failure').reportTransactionFailure).mockClear();
  });

  it('reports concurrentActiveTx and recentStateConflict for state_conflict followed by authentication_failed', async () => {
    const first = {
      id: 'gc-1',
      type: 'consume',
      accountId: 'mtst1qacct-a',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'submitting',
      initiatedAt: Math.floor(Date.now() / 1000) - 5,
      extraInputs: { gcPurchase: { saleNoteId: '0xsale-1' } }
    } as unknown as Transaction;
    const second = {
      id: 'gc-2',
      type: 'consume',
      accountId: 'mtst1qacct-a',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'submitting',
      initiatedAt: Math.floor(Date.now() / 1000) - 2,
      extraInputs: { gcPurchase: { saleNoteId: '0xsale-1' } }
    } as unknown as Transaction;
    mockRows.set(first.id, first as unknown as Record<string, unknown>);
    mockRows.set(second.id, second as unknown as Record<string, unknown>);

    await cancelTransaction(first, conflictError());
    const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        concurrentActiveTx: 'same_note',
        recentStateConflict: 'none',
        accountCommitmentRelation: 'unavailable'
      })
    );

    await cancelTransaction(second, authError());
    const authReport = reportTransactionFailure.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(authReport).toEqual(
      expect.objectContaining({
        concurrentActiveTx: 'none',
        recentStateConflict: 'same_note'
      })
    );
    expect(authReport).not.toHaveProperty('accountCommitmentRelation');
  });

  it('forwards annotated accountCommitmentRelation only on state_conflict and ignores raw forged values', async () => {
    const annotated = {
      id: 'sg-annotated',
      type: 'switch-guardian',
      accountId: 'mtst1qacct-rel',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'submitting',
      initiatedAt: Math.floor(Date.now() / 1000) - 5
    } as unknown as Transaction;
    mockRows.set(annotated.id, annotated as unknown as Record<string, unknown>);
    const err = conflictError();
    annotateStateConflictReport(err, { accountCommitmentRelation: 'local_behind_chain' });

    await cancelTransaction(annotated, err);
    const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accountCommitmentRelation: 'local_behind_chain'
      })
    );

    const forgedRow = { ...annotated, id: 'sg-forged' } as unknown as Transaction;
    mockRows.set(forgedRow.id, forgedRow as unknown as Record<string, unknown>);
    const forgedErr = conflictError();
    annotateStateConflictReport(forgedErr, { accountCommitmentRelation: `0x${'ab'.repeat(32)}` });
    await cancelTransaction(forgedRow, forgedErr);
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accountCommitmentRelation: 'unavailable'
      })
    );

    const authRow = { ...annotated, id: 'sg-auth-annotated' } as unknown as Transaction;
    mockRows.set(authRow.id, authRow as unknown as Record<string, unknown>);
    const annotatedAuthErr = authError();
    annotateStateConflictReport(annotatedAuthErr, { accountCommitmentRelation: 'local_behind_chain' });
    await cancelTransaction(authRow, annotatedAuthErr);
    expect(reportTransactionFailure.mock.calls.at(-1)?.[0]).not.toHaveProperty('accountCommitmentRelation');
  });

  it('excludes backup-restored active rows from concurrentActiveTx', async () => {
    const perf = jest.spyOn(performance, 'now').mockReturnValue(2_000_000);
    try {
      const target = {
        id: 'gc-live',
        type: 'consume',
        accountId: 'mtst1qacct-restored-test',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 5,
        extraInputs: { gcPurchase: { saleNoteId: '0xsale-restored' } }
      } as unknown as Transaction;
      const restored = {
        id: 'gc-restored',
        type: 'consume',
        accountId: 'mtst1qacct-restored-test',
        status: ITransactionStatus.Unconfirmed,
        stage: 'submitting',
        restoredFromBackup: true,
        initiatedAt: Math.floor(Date.now() / 1000) - 10,
        extraInputs: { gcPurchase: { saleNoteId: '0xsale-restored' } }
      } as unknown as Transaction;
      mockRows.set(target.id, target as unknown as Record<string, unknown>);
      mockRows.set(restored.id, restored as unknown as Record<string, unknown>);

      await cancelTransaction(target, conflictError());
      const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
      expect(reportTransactionFailure).toHaveBeenLastCalledWith(
        expect.objectContaining({
          concurrentActiveTx: 'none',
          recentStateConflict: 'none'
        })
      );
    } finally {
      perf.mockRestore();
    }
  });

  it('tracks recent state conflicts across accounts by note and keeps newest note timestamps', async () => {
    const perf = jest.spyOn(performance, 'now');
    try {
      const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
      const acctA = {
        id: 'xacct-a',
        type: 'consume',
        accountId: 'mtst1qacct-cross-a',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 5,
        extraInputs: { gcPurchase: { saleNoteId: '0xsale-cross' } }
      } as unknown as Transaction;
      const acctBSameNote = {
        id: 'xacct-b-same',
        type: 'consume',
        accountId: 'mtst1qacct-cross-b',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 4,
        extraInputs: { gcPurchase: { saleNoteId: '0xsale-cross' } }
      } as unknown as Transaction;
      const acctBOtherNote = {
        id: 'xacct-b-other',
        type: 'consume',
        accountId: 'mtst1qacct-cross-b',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 3,
        extraInputs: { gcPurchase: { saleNoteId: '0xsale-other' } }
      } as unknown as Transaction;
      mockRows.set(acctA.id, acctA as unknown as Record<string, unknown>);
      perf.mockReturnValue(2_050_000);
      await cancelTransaction(acctA, conflictError());

      mockRows.clear();
      mockRows.set(acctBSameNote.id, acctBSameNote as unknown as Record<string, unknown>);
      perf.mockReturnValue(2_054_000);
      await cancelTransaction(acctBSameNote, authError());
      expect(reportTransactionFailure).toHaveBeenLastCalledWith(
        expect.objectContaining({ recentStateConflict: 'same_note' })
      );

      mockRows.clear();
      mockRows.set(acctBOtherNote.id, acctBOtherNote as unknown as Record<string, unknown>);
      perf.mockReturnValue(2_055_000);
      await cancelTransaction(acctBOtherNote, authError());
      expect(reportTransactionFailure).toHaveBeenLastCalledWith(
        expect.objectContaining({ recentStateConflict: 'none' })
      );

      const noteKeep = {
        id: 'mono-keep',
        type: 'consume',
        accountId: 'mtst1qacct-mono-keep',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 5,
        extraInputs: { gcPurchase: { saleNoteId: '0xsale-mono' } }
      } as unknown as Transaction;
      const noteRegress = {
        id: 'mono-regress',
        type: 'consume',
        accountId: 'mtst1qacct-mono-keep',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 4,
        extraInputs: { gcPurchase: { saleNoteId: '0xsale-mono' } }
      } as unknown as Transaction;
      const noteFollow = {
        id: 'mono-follow',
        type: 'consume',
        accountId: 'mtst1qacct-mono-keep',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 3,
        extraInputs: { gcPurchase: { saleNoteId: '0xsale-mono' } }
      } as unknown as Transaction;
      mockRows.clear();
      mockRows.set(noteKeep.id, noteKeep as unknown as Record<string, unknown>);
      perf.mockReturnValue(2_120_000);
      await cancelTransaction(noteKeep, conflictError());

      mockRows.clear();
      mockRows.set(noteRegress.id, noteRegress as unknown as Record<string, unknown>);
      perf.mockReturnValue(2_100_000);
      await cancelTransaction(noteRegress, conflictError());

      // 12s after 2_120_000 (still inside the 15s window), even though >15s after 2_100_000.
      mockRows.clear();
      mockRows.set(noteFollow.id, noteFollow as unknown as Record<string, unknown>);
      perf.mockReturnValue(2_132_000);
      await cancelTransaction(noteFollow, authError());
      expect(reportTransactionFailure).toHaveBeenLastCalledWith(
        expect.objectContaining({ recentStateConflict: 'same_note' })
      );

      // Different hex prefix and case spell the same note ID.
      const mixedUpper = {
        id: 'norm-1',
        type: 'consume',
        accountId: 'mtst1qacct-norm-a',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 5,
        extraInputs: { gcPurchase: { saleNoteId: '0xAABBCC' } }
      } as unknown as Transaction;
      const mixedLower = {
        id: 'norm-2',
        type: 'consume',
        accountId: 'mtst1qacct-norm-b',
        status: ITransactionStatus.GeneratingTransaction,
        stage: 'submitting',
        initiatedAt: Math.floor(Date.now() / 1000) - 4,
        extraInputs: { gcPurchase: { saleNoteId: 'aabbcc' } }
      } as unknown as Transaction;
      mockRows.clear();
      mockRows.set(mixedUpper.id, mixedUpper as unknown as Record<string, unknown>);
      mockRows.set(mixedLower.id, mixedLower as unknown as Record<string, unknown>);
      perf.mockReturnValue(2_200_000);
      await cancelTransaction(mixedUpper, conflictError());
      expect(reportTransactionFailure).toHaveBeenLastCalledWith(
        expect.objectContaining({ concurrentActiveTx: 'same_note' })
      );
      mockRows.delete(mixedUpper.id);
      perf.mockReturnValue(2_204_000);
      await cancelTransaction(mixedLower, authError());
      expect(reportTransactionFailure).toHaveBeenLastCalledWith(
        expect.objectContaining({ concurrentActiveTx: 'none', recentStateConflict: 'same_note' })
      );
    } finally {
      perf.mockRestore();
    }
  });

  it('reports preflightSyncErrorClass only when preflightSync === threw on the matching incarnation, falling back to unavailable', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const expired = {
      id: 'sync-1',
      type: 'send',
      accountId: 'mtst1qacct-sync',
      status: ITransactionStatus.Queued,
      stage: 'syncing',
      initiatedAt: nowSec - 3600,
      queuedSeq: 4,
      preflightSync: 'threw',
      preflightSyncErrorClass: 'grpc',
      preflightSyncAt: nowSec - 3600,
      preflightSyncSeq: 4
    } as unknown as Transaction;
    mockRows.set(expired.id, expired as unknown as Record<string, unknown>);

    await cancelTransaction(expired, 'expired', 'Failed', undefined, 'queued_expired');
    const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'queued_expired',
        preflightSync: 'threw',
        preflightSyncErrorClass: 'grpc'
      })
    );

    const legacy = {
      ...expired,
      id: 'sync-legacy',
      preflightSyncErrorClass: undefined
    } as unknown as Transaction;
    mockRows.set(legacy.id, legacy as unknown as Record<string, unknown>);
    await cancelTransaction(legacy, 'expired', 'Failed', undefined, 'queued_expired');
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'queued_expired',
        preflightSync: 'threw',
        preflightSyncErrorClass: 'unavailable'
      })
    );

    const stale = {
      ...expired,
      id: 'sync-stale',
      preflightSyncSeq: 3
    } as unknown as Transaction;
    mockRows.set(stale.id, stale as unknown as Record<string, unknown>);
    await cancelTransaction(stale, 'expired', 'Failed', undefined, 'queued_expired');
    const staleCall = reportTransactionFailure.mock.calls.at(-1)?.[0];
    expect(staleCall.preflightSync).toBe('not_entered');
    expect(staleCall).not.toHaveProperty('preflightSyncErrorClass');
  });

  it('reports closed backpressureReason, bucketed deferralCount, cached headOfLine, and queueLoopIdleReason on queued_expired', async () => {
    const { recordQueueLoopIdleReason } = await import('./queue-admission-diagnostics');
    const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
    recordQueueLoopIdleReason('lock_held');
    const nowSec = Math.floor(Date.now() / 1000);

    const bpRow = {
      id: 'bp-1',
      type: 'execute',
      accountId: 'mtst1qacct-bp',
      status: ITransactionStatus.Queued,
      stage: 'creating-proposal',
      initiatedAt: nowSec - 7200,
      queuedSeq: 2,
      lastDeferral: 'guardian_backpressure',
      backpressureReason: 'conflict_pending_delta',
      candidateAbandonOutcome: 'abandon_failed',
      deferralCount: 5,
      deferralAt: nowSec - 7200,
      deferralSeq: 2,
      queueSighting: 'selected',
      queueSightingAt: nowSec - 7200,
      queueSightingSeq: 2
    } as unknown as Transaction;
    mockRows.set(bpRow.id, bpRow as unknown as Record<string, unknown>);
    await cancelTransaction(bpRow, 'expired', 'Failed', undefined, 'queued_expired');
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'queued_expired',
        backpressureReason: 'conflict_pending_delta',
        candidateAbandonOutcome: 'abandon_failed',
        deferralCount: '4_to_9',
        queueSighting: 'selected'
      })
    );
    expect(reportTransactionFailure.mock.calls.at(-1)?.[0]).not.toHaveProperty('headOfLine');
    expect(reportTransactionFailure.mock.calls.at(-1)?.[0]).not.toHaveProperty('queueLoopIdleReason');

    const bpMissingOutcome = {
      ...bpRow,
      id: 'bp-missing-outcome',
      candidateAbandonOutcome: '0xdeadbeef mtst1qfakeaddr 12345'
    } as unknown as Transaction;
    mockRows.set(bpMissingOutcome.id, bpMissingOutcome as unknown as Record<string, unknown>);
    await cancelTransaction(bpMissingOutcome, 'expired', 'Failed', undefined, 'queued_expired');
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        backpressureReason: 'conflict_pending_delta',
        candidateAbandonOutcome: 'unavailable'
      })
    );

    const bpProposal = {
      ...bpRow,
      id: 'bp-proposal',
      backpressureReason: 'conflict_pending_proposal',
      candidateAbandonOutcome: 'abandon_failed'
    } as unknown as Transaction;
    mockRows.set(bpProposal.id, bpProposal as unknown as Record<string, unknown>);
    await cancelTransaction(bpProposal, 'expired', 'Failed', undefined, 'queued_expired');
    expect(reportTransactionFailure.mock.calls.at(-1)?.[0]).not.toHaveProperty('candidateAbandonOutcome');

    const bpLegacy = {
      ...bpRow,
      id: 'bp-legacy',
      backpressureReason: undefined,
      candidateAbandonOutcome: 'abandon_failed',
      deferralSeq: 1
    } as unknown as Transaction;
    mockRows.set(bpLegacy.id, bpLegacy as unknown as Record<string, unknown>);
    await cancelTransaction(bpLegacy, 'expired', 'Failed', undefined, 'queued_expired');
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        backpressureReason: 'unavailable',
        deferralCount: 'unavailable'
      })
    );
    expect(reportTransactionFailure.mock.calls.at(-1)?.[0]).not.toHaveProperty('candidateAbandonOutcome');

    const lockedRow = {
      id: 'locked-1',
      type: 'send',
      accountId: 'mtst1qacct-locked',
      status: ITransactionStatus.Queued,
      initiatedAt: nowSec - 7200,
      queuedSeq: 9,
      lastDeferral: 'wallet_locked',
      backpressureReason: 'conflict_pending_delta',
      candidateAbandonOutcome: 'abandon_failed',
      deferralCount: 10,
      deferralAt: nowSec - 7200,
      deferralSeq: 9
    } as unknown as Transaction;
    mockRows.set(lockedRow.id, lockedRow as unknown as Record<string, unknown>);
    await cancelTransaction(lockedRow, 'expired', 'Failed', undefined, 'queued_expired');
    const lockedCall = reportTransactionFailure.mock.calls.at(-1)?.[0];
    expect(lockedCall).not.toHaveProperty('backpressureReason');
    expect(lockedCall).not.toHaveProperty('candidateAbandonOutcome');
    expect(lockedCall.deferralCount).toBe('10_or_more');
    expect(lockedCall.queueSighting).toBe('never');
    expect(lockedCall.queueLoopIdleReason).toBe('lock_held');

    const starvedRow = {
      id: 'starved-1',
      type: 'send',
      accountId: 'mtst1qacct-starved',
      status: ITransactionStatus.Queued,
      initiatedAt: nowSec - 90000,
      queuedSeq: 3,
      queueSighting: 'not_reached',
      queueSightingAt: nowSec - 90000,
      queueSightingSeq: 3,
      headOfLineType: 'tx_receive',
      headOfLineStatus: 'generating',
      headOfLineStage: 'creating_proposal'
    } as unknown as Transaction;
    mockRows.set(starvedRow.id, starvedRow as unknown as Record<string, unknown>);
    await cancelTransaction(starvedRow, 'expired', 'Failed', undefined, 'queued_expired');
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        queueSighting: 'not_reached',
        headOfLine: {
          type: 'tx_receive',
          status: 'generating',
          stage: 'creating_proposal',
          ageBucket: 'unavailable'
        }
      })
    );
    expect(reportTransactionFailure.mock.calls.at(-1)?.[0]).not.toHaveProperty('queueLoopIdleReason');

    const liveBlockerRow = { ...starvedRow, id: 'starved-live' } as unknown as Transaction;
    mockRows.set(liveBlockerRow.id, liveBlockerRow as unknown as Record<string, unknown>);
    await cancelTransaction(
      liveBlockerRow,
      'expired',
      'Failed',
      undefined,
      'queued_expired',
      undefined,
      undefined,
      undefined,
      {
        liveHeadOfLine: {
          type: 'tx_swap',
          status: 'queued',
          stage: 'syncing',
          ageBucket: 'over_24h'
        }
      }
    );
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headOfLine: {
          type: 'tx_swap',
          status: 'queued',
          stage: 'syncing',
          ageBucket: 'over_24h'
        }
      })
    );

    const noCachedBlocker = {
      id: 'starved-none',
      type: 'send',
      accountId: 'mtst1qacct-none',
      status: ITransactionStatus.Queued,
      initiatedAt: nowSec - 90000,
      queuedSeq: 4,
      queueSighting: 'in_progress_gate',
      queueSightingAt: nowSec - 90000,
      queueSightingSeq: 4
    } as unknown as Transaction;
    mockRows.set(noCachedBlocker.id, noCachedBlocker as unknown as Record<string, unknown>);
    await cancelTransaction(
      noCachedBlocker,
      'expired',
      'Failed',
      undefined,
      'queued_expired',
      undefined,
      undefined,
      undefined,
      { inProgressLookup: 'none', loopIdleReason: 'in_progress_gate' }
    );
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headOfLine: {
          type: 'none',
          status: 'none',
          stage: 'none',
          ageBucket: 'none'
        }
      })
    );

    const readFailCached = { ...starvedRow, id: 'starved-read-fail-cached' } as unknown as Transaction;
    mockRows.set(readFailCached.id, readFailCached as unknown as Record<string, unknown>);
    await cancelTransaction(
      readFailCached,
      'expired',
      'Failed',
      undefined,
      'queued_expired',
      undefined,
      undefined,
      undefined,
      { inProgressLookup: 'failed' }
    );
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headOfLine: {
          type: 'tx_receive',
          status: 'generating',
          stage: 'creating_proposal',
          ageBucket: 'unavailable'
        }
      })
    );

    const readFailUncached = { ...noCachedBlocker, id: 'starved-read-fail-uncached' } as unknown as Transaction;
    mockRows.set(readFailUncached.id, readFailUncached as unknown as Record<string, unknown>);
    await cancelTransaction(
      readFailUncached,
      'expired',
      'Failed',
      undefined,
      'queued_expired',
      undefined,
      undefined,
      undefined,
      { inProgressLookup: 'failed' }
    );
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        headOfLine: {
          type: 'unavailable',
          status: 'unavailable',
          stage: 'unavailable',
          ageBucket: 'unavailable'
        }
      })
    );

    recordQueueLoopIdleReason('no_prior_lap');
  });

  it('sets preSubmitStop only for Sepolia burns with a non-kill errorBeforeSubmit and no pending submit', async () => {
    const { markErrorBeforeSubmit, markKilledBeforeSubmit } =
      jest.requireActual<typeof import('../sdk/sdk-error-code')>('../sdk/sdk-error-code');
    const { WasmClientPoisonedError } =
      jest.requireActual<typeof import('../sdk/wasm-client-poison')>('../sdk/wasm-client-poison');
    const sepoliaBase = {
      type: 'bridged-send',
      accountId: 'mtst1qacct-sepolia',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'sending',
      initiatedAt: Math.floor(Date.now() / 1000) - 60,
      processingStartedAt: Math.floor(Date.now() / 1000) - 30,
      extraInputs: { provider: 'usdcx', destinationNetwork: 11155111 }
    };

    const stopped = {
      ...sepoliaBase,
      id: 'sepolia-pre-submit-stop',
      submitEvidence: [{ attemptId: 'a1', capturedAt: 1, source: 'stage', preSubmitEnd: true }]
    } as unknown as Transaction;
    mockRows.set(stopped.id, { ...stopped } as unknown as Record<string, unknown>);
    await cancelTransaction(stopped, markErrorBeforeSubmit(new Error('Circle withdrawal requires a new review')));
    expect(mockRows.get(stopped.id)?.preSubmitStop).toBe(true);
    expect(mockRows.get(stopped.id)?.preSubmitKill).toBeUndefined();

    const unresolved = {
      ...sepoliaBase,
      id: 'sepolia-unresolved-evidence',
      submitEvidence: [{ attemptId: 'a1', capturedAt: 1, source: 'stage' }]
    } as unknown as Transaction;
    mockRows.set(unresolved.id, { ...unresolved } as unknown as Record<string, unknown>);
    await cancelTransaction(unresolved, markErrorBeforeSubmit(new Error('post-open veto with failed retire')));
    expect(mockRows.get(unresolved.id)?.preSubmitStop).toBeUndefined();

    const uncertain = {
      ...sepoliaBase,
      id: 'sepolia-may-have-submitted',
      mayHaveSubmitted: true,
      submitEvidence: undefined
    } as unknown as Transaction;
    mockRows.set(uncertain.id, { ...uncertain } as unknown as Record<string, unknown>);
    await cancelTransaction(uncertain, markErrorBeforeSubmit(new Error('veto after flag')));
    expect(mockRows.get(uncertain.id)?.preSubmitStop).toBeUndefined();

    const killed = { ...sepoliaBase, id: 'sepolia-killed' } as unknown as Transaction;
    mockRows.set(killed.id, { ...killed } as unknown as Record<string, unknown>);
    const poisonErr = new WasmClientPoisonedError('watchdog');
    markKilledBeforeSubmit(poisonErr);
    await cancelTransaction(killed, poisonErr);
    expect(mockRows.get(killed.id)?.preSubmitStop).toBeUndefined();
    expect(mockRows.get(killed.id)?.preSubmitKill).toBe(true);

    const nonSepolia = {
      ...sepoliaBase,
      id: 'non-sepolia-stop',
      type: 'send',
      extraInputs: {}
    } as unknown as Transaction;
    mockRows.set(nonSepolia.id, { ...nonSepolia } as unknown as Record<string, unknown>);
    await cancelTransaction(nonSepolia, markErrorBeforeSubmit(new Error('ordinary pre-submit stop')));
    expect(mockRows.get(nonSepolia.id)?.preSubmitStop).toBeUndefined();
  });

  it('attaches closed approvalExpiredContext only when no wallet reason overrides the failure', async () => {
    const { reportTransactionFailure } = jest.requireMock('lib/telemetry/transaction-failure');
    const nowMs = Date.now();
    const swap = {
      id: 'swap-approval-expired',
      type: 'swap',
      accountId: 'mtst1qacct-swap',
      status: ITransactionStatus.GeneratingTransaction,
      stage: 'proving',
      attemptId: 'attempt-swap-1',
      initiatedAt: Math.floor(nowMs / 1000) - 600,
      stageTimestamps: {
        'creating-proposal': nowMs - 600_000,
        executing: nowMs - 550_000,
        proving: nowMs - 540_000
      },
      guardianCandidate: {
        endpoint: 'https://guardian.invalid',
        nonce: 42,
        proposedAt: nowMs - 600_000,
        attemptId: 'attempt-swap-1'
      }
    } as unknown as Transaction;
    mockRows.set(swap.id, { ...swap } as unknown as Record<string, unknown>);
    await cancelTransaction(swap, new Error('assertion failed with error code: 14711467048979633531'));
    expect(reportTransactionFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        approvalExpiredContext: {
          preSubmitElapsed: '9m_to_15m',
          preSubmitHidden: expect.any(String),
          preSubmitDominantPhase: 'executing_to_end',
          proofWindow: 'unavailable'
        }
      })
    );
    const serialized = JSON.stringify(reportTransactionFailure.mock.calls.at(-1));
    expect(serialized).not.toContain('attempt-swap-1');
    expect(serialized).not.toContain('guardian.invalid');

    const cancelled = { ...swap, id: 'swap-cancelled' } as unknown as Transaction;
    mockRows.set(cancelled.id, { ...cancelled } as unknown as Record<string, unknown>);
    await cancelTransaction(cancelled, USER_CANCELLED_TRANSACTION_REASON);
    expect(reportTransactionFailure.mock.calls.at(-1)?.[0]).not.toHaveProperty('approvalExpiredContext');
  });
});
