import { captureCrash } from './crash';
import { annotateCrash, snapshotCrashDiagnostics } from './crash-diagnostics';
import { annotateSpentElsewhereActor, SPENT_ELSEWHERE_ACTORS } from './spent-elsewhere-diagnostics';
import { reportTransactionFailure, type TransactionFailure } from './transaction-failure';

jest.mock('./crash', () => ({ captureCrash: jest.fn() }));

const SYNTHETIC_NOTE = `0x${'ab'.repeat(32)}`;
const SYNTHETIC_ACCOUNT = 'mtst1syntheticaccount0000000000000';
const SYNTHETIC_AMOUNT = '987654321';

const input = (overrides: Partial<TransactionFailure> = {}): TransactionFailure => ({
  type: 'consume',
  entryPoint: 'arcade_gc_purchase',
  point: 'node_verdict',
  reason: 'never_committed',
  neverCommittedRule: 'spent_elsewhere',
  error: 'shared-never-committed-string',
  ...overrides
});

const reported = () => jest.mocked(captureCrash).mock.calls[0]?.[0];

beforeEach(() => jest.clearAllMocks());

it.each(SPENT_ELSEWHERE_ACTORS)(
  'transfers only trusted input-root %s without changing the closed message or grouping',
  actor => {
    const failure = input();
    reportTransactionFailure(failure);
    const original = reported();
    jest.clearAllMocks();

    annotateSpentElsewhereActor(failure, actor);
    reportTransactionFailure(failure);

    expect(captureCrash).toHaveBeenCalledTimes(1);
    expect(reported()).toMatchObject({ message: original instanceof Error ? original.message : undefined });
    expect(snapshotCrashDiagnostics(reported())).toHaveProperty('spentElsewhereActor', actor);
    const message = reported() instanceof Error ? (reported() as Error).message : '';
    expect(message).not.toContain('spentElsewhereActor');
    expect(message).not.toContain(actor);
  }
);

it.each<Partial<TransactionFailure>>([
  { point: undefined },
  { point: 'pipeline' },
  { point: 'guardian_node_verdict' },
  { reason: undefined },
  { reason: 'user_cancelled' },
  { reason: 'queued_expired' },
  { neverCommittedRule: undefined },
  { neverCommittedRule: 'expired' },
  { neverCommittedRule: 'superseded' },
  { neverCommittedRule: 'mixed' }
])('omits spentElsewhereActor after an effective scope override %p', overrides => {
  const failure = input(overrides);
  annotateSpentElsewhereActor(failure, 'self_canonical_history');
  reportTransactionFailure(failure);
  expect(captureCrash).toHaveBeenCalledTimes(1);
  expect(snapshotCrashDiagnostics(reported())).not.toHaveProperty('spentElsewhereActor');
});

it('ignores causes, prior errors, generic annotations, forged fields, and synthetic secrets', () => {
  const source = new Error(`synthetic cause ${SYNTHETIC_NOTE} ${SYNTHETIC_ACCOUNT} ${SYNTHETIC_AMOUNT}`);
  annotateSpentElsewhereActor(source, 'self_canonical_history');
  const error = Object.assign(new Error('synthetic wrapper', { cause: source }), {
    spentElsewhereActor: 'self_canonical_history'
  });
  expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('spentElsewhereActor');

  annotateCrash(error, { spentElsewhereActor: 'self_canonical_history' });
  const failure = Object.assign(input({ error, priorError: source }), {
    spentElsewhereActor: 'self_canonical_history'
  });
  Object.defineProperty(failure, 'diagnostics', {
    value: { spentElsewhereActor: 'self_canonical_history' }
  });
  reportTransactionFailure(failure);
  expect(snapshotCrashDiagnostics(reported())).not.toHaveProperty('spentElsewhereActor');

  jest.clearAllMocks();
  reportTransactionFailure(input({ error: source }));
  expect(snapshotCrashDiagnostics(reported())).not.toHaveProperty('spentElsewhereActor');

  jest.clearAllMocks();
  const forged = input();
  for (const invalid of [
    SYNTHETIC_NOTE,
    SYNTHETIC_ACCOUNT,
    SYNTHETIC_AMOUNT,
    'other',
    'unknown',
    '__proto__',
    'constructor',
    ''
  ]) {
    annotateSpentElsewhereActor(forged, invalid);
    reportTransactionFailure(forged);
    const snapshot = snapshotCrashDiagnostics(reported());
    expect(snapshot).not.toHaveProperty('spentElsewhereActor');
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(SYNTHETIC_NOTE);
    expect(serialized).not.toContain(SYNTHETIC_ACCOUNT);
    expect(serialized).not.toContain(SYNTHETIC_AMOUNT);
    jest.clearAllMocks();
  }
});

it('does not carry an older input observation through changed scope or invalid reuse', () => {
  const failure = input();
  annotateSpentElsewhereActor(failure, 'external_or_unlisted');
  reportTransactionFailure(failure);
  expect(snapshotCrashDiagnostics(reported())).toHaveProperty('spentElsewhereActor', 'external_or_unlisted');

  jest.clearAllMocks();
  failure.reason = 'user_cancelled';
  reportTransactionFailure(failure);
  expect(snapshotCrashDiagnostics(reported())).not.toHaveProperty('spentElsewhereActor');

  jest.clearAllMocks();
  failure.reason = 'never_committed';
  annotateSpentElsewhereActor(failure, 'forged-invalid');
  reportTransactionFailure(failure);
  expect(snapshotCrashDiagnostics(reported())).not.toHaveProperty('spentElsewhereActor');
});

it('uses the rendered rule without adding getter reads', () => {
  for (const spentElsewhere of [true, false]) {
    jest.clearAllMocks();
    const failure = input();
    let pointReads = 0;
    let reasonReads = 0;
    let ruleReads = 0;
    Object.defineProperties(failure, {
      point: {
        enumerable: true,
        get() {
          pointReads++;
          return 'node_verdict';
        }
      },
      reason: {
        enumerable: true,
        get() {
          reasonReads++;
          return 'never_committed';
        }
      },
      neverCommittedRule: {
        enumerable: true,
        get() {
          ruleReads++;
          return !spentElsewhere && ruleReads === 2 ? 'superseded' : 'spent_elsewhere';
        }
      }
    });
    annotateSpentElsewhereActor(failure, 'read_failed');
    reportTransactionFailure(failure);
    expect(pointReads).toBe(1);
    expect(reasonReads).toBe(2);
    expect(ruleReads).toBe(4);
    expect(reported()).toMatchObject({
      message: expect.stringContaining(spentElsewhere ? 'rule spent_elsewhere' : 'rule superseded')
    });
    expect(snapshotCrashDiagnostics(reported()).spentElsewhereActor).toBe(spentElsewhere ? 'read_failed' : undefined);
  }
});
