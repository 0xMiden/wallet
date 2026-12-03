import assert from 'node:assert/strict';
import test from 'node:test';

import fixtures from './fixtures/generate.cjs';
import invocations from './invocations.cjs';
import producer from './report.cjs';
import { projectReport, summarizeSwap, validateProjectedReport } from './swap-feed-projection.mjs';

const { createOperation, createStage, errorFor, known, testId, unknown } = producer;
const job = { jobKey: 'mainnet', jobId: '123456' };

function example() {
  const report = structuredClone(fixtures.recoveryFixture());
  report.fixture = false;
  const { sourceSha, sourceRef, event, runId, runNumber, runAttempt } = report;
  const row = { sourceSha, sourceRef, event, runId, runNumber, runAttempt, trustedSource: true };
  return { report, row };
}

function solverLeg(template, direction, status, startAt) {
  const inv = structuredClone(template);
  const id = 'swap-' + direction;
  const received = { asset: direction === 'forward' ? 'USDCx' : 'MIDEN', decimals: 6, baseUnits: '1234567' };
  const op = createOperation({
    key: id,
    kind: 'swap',
    surface: 'wallet_ui_and_helper',
    outcome: status === 'passed' ? 'usable_receipt' : 'unknown',
    received: status === 'passed' ? received : undefined
  });
  const session = createStage({ key: 'wallet_session', origin: 'wallet_ui', status: 'passed' });
  op.stages.push(session);
  if (status === 'passed') op.stages.push(createStage({ key: 'usable_receipt', origin: 'wallet_assertion', status }));
  Object.assign(inv, {
    id,
    mode: direction,
    status,
    startAt: known(startAt),
    endAt: unknown(),
    playwrightOutcome: known(status === 'skipped' ? 'passed' : status)
  });
  const [test] = inv.tests;
  test.status = status;
  test.outcome = status === 'passed' ? 'expected' : 'unexpected';
  Object.assign(test.attempts[0], {
    status,
    error: status === 'failed' ? errorFor('test_failed') : null,
    operations: [op]
  });
  return inv;
}

function bridgeInvocation(template) {
  const inv = structuredClone(template);
  const definition = invocations.INVOCATIONS.get('epoch-recover');
  const { id, mode, suite, spec } = definition;
  const title = invocations.TITLES.get(suite)[0];
  Object.assign(inv, { id, mode, suite, spec });
  Object.assign(inv.tests[0], { id: testId(spec, title), title });
  inv.tests[0].attempts[0].operations = [
    createOperation({ key: 'epoch-recovery', kind: 'recovery', provider: 'Epoch' })
  ];
  return inv;
}

test('publishes the swap gate and prior authorized recovery separately from a fresh start', () => {
  const { report, row } = example();
  report.invocations.push(bridgeInvocation(report.invocations[0]));
  const projected = projectReport(report, row, job);
  assert.deepEqual(summarizeSwap(projected), {
    selection: 'selected',
    status: 'not_started',
    reason: 'blocked_by_recovery',
    started: 0,
    testedAt: null,
    recovery: true
  });
  assert.equal(projected.stages[0].error.code, 'recovery_gate_failed');
  assert.deepEqual(
    projected.invocations.map(inv => inv.id),
    ['swap-recover']
  );
  assert.equal(projected.invocations[0].tests[0].attempts[0].operations[0].sourceRunId.value, '900001');
  const published = JSON.stringify(projected);
  assert.doesNotMatch(
    published,
    /bridge|Epoch|epoch-|extensionSha256|endpointLabels|"worker"|"provider"|"sourceNetwork"/
  );
  assert.deepEqual(validateProjectedReport(JSON.parse(published), row, job), projected);
});

test('preserves both fresh legs, recorded receipts, and the last observed stage when the return fails', () => {
  const { report, row } = example();
  const status = 'failed';
  report.coverage.swap = { selection: 'selected', status, reason: null };
  report.coverage.freshSwapsStarted = known(1);
  const [template] = report.invocations;
  const first = '2026-11-18T05:42:00.000Z';
  report.invocations = [
    solverLeg(template, 'reverse', status, '2026-11-18T05:50:00.000Z'),
    solverLeg(template, 'forward', 'passed', first)
  ];
  const projected = projectReport(report, row, job);
  assert.deepEqual(summarizeSwap(projected), {
    selection: 'selected',
    status,
    reason: null,
    started: 1,
    testedAt: first,
    recovery: false
  });
  const [back, out] = projected.invocations.map(inv => inv.tests[0].attempts[0]);
  assert.equal(back.error.code, 'test_failed');
  assert.equal(back.operations[0].stages.at(-1).key, 'wallet_session');
  assert.equal(out.operations[0].outcome, 'usable_receipt');
  assert.equal(out.operations[0].received.value.asset, 'USDCx');
});

test('setup failures leave fresh test time unavailable and a partial report preserves an unknown count', () => {
  const { report, row } = example();
  report.coverage.swap = { selection: 'selected', status: 'not_started', reason: 'blocked_by_setup' };
  report.stages = [createStage({ key: 'setup', origin: 'workflow', status: 'failed', errorCode: 'setup_failed' })];
  report.invocations = [];
  const projected = projectReport(report, row, job);
  assert.equal(projected.stages[0].error.code, 'setup_failed');
  assert.deepEqual(summarizeSwap(projected), { ...report.coverage.swap, started: 0, testedAt: null, recovery: false });
  report.availability = 'partial';
  report.coverage.freshSwapsStarted = unknown();
  assert.equal(summarizeSwap(projectReport(report, row, job)).started, null);
});

test('a passing no-work recovery and a skipped fresh test do not imply recovery work or a test start', () => {
  const { report, row } = example();
  const [prior] = report.invocations;
  prior.status = prior.tests[0].status = 'passed';
  prior.tests[0].attempts[0].operations[0].recoveryEffect = 'no_work';
  report.invocations.push(solverLeg(prior, 'forward', 'skipped', '2026-11-18T05:43:00.000Z'));
  const summary = summarizeSwap(projectReport(report, row, job));
  assert.equal(summary.recovery, false);
  assert.equal(summary.testedAt, null);
});

test('validates the full source including discarded fields and binds reports to trusted GitHub identities', () => {
  const invalidSources = [
    r => {
      r.fixture = true;
    },
    r => {
      r.repository = 'other/wallet';
    },
    r => {
      r.jobId = known('124');
    },
    r => {
      r.invocations[0].mode = 'forward';
    },
    r => {
      r.invocations[0].tests[0].id = 'a'.repeat(24);
    },
    r => {
      r.invocations[0].tests[0].attempts[0].operations[0].key = 'epoch-recovery';
    },
    r => {
      r.coverage.bridge.secret = 'RAW_PAYLOAD';
    },
    r => {
      r.invocations[0].tests[0].attempts[0].error.explanation = 'RAW_ERROR';
    },
    r => {
      r.generatedAt = '2026-02-31T12:00:00Z';
    }
  ];
  for (const change of invalidSources) {
    const { report, row } = example();
    change(report);
    assert.throws(() => projectReport(report, row, job));
  }
  const { report, row } = example();
  for (const fields of [
    { trustedSource: false },
    { sourceSha: '0'.repeat(40) },
    { runAttempt: '2' },
    { runId: '888' }
  ]) {
    assert.throws(() => projectReport(report, { ...row, ...fields }, job));
  }
  assert.throws(() => projectReport(report, row, { ...job, jobKey: 'agglayer' }));
});

test('writer rejects extended data, bridge fields, invalid calendar times and duplicate child identities', () => {
  const { report, row } = example();
  const projected = projectReport(report, row, job);
  for (const change of [
    r => {
      r.build = { extensionSha256: 'a'.repeat(64) };
    },
    r => {
      r.coverage.bridge = r.coverage.swap;
    },
    r => {
      r.stages[0].key = 'bridge_finality';
    },
    r => {
      r.invocations[0].tests[0].attempts[0].operations[0].stages.push(
        createStage({ key: 'provider', origin: 'provider', status: 'passed' })
      );
    },
    r => {
      r.invocations[0].startAt.value = '2026-02-30T00:00:00Z';
    },
    r => {
      r.invocations[0].endAt.value = '2020-12-01T00:00:00Z';
    },
    r => {
      r.invocations.push(r.invocations[0]);
    },
    r => {
      r.invocations[0].tests[0].attempts.push(r.invocations[0].tests[0].attempts[0]);
    }
  ]) {
    const edited = structuredClone(projected);
    change(edited);
    assert.throws(() => validateProjectedReport(edited, row, job));
  }
});
