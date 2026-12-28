import assert from 'node:assert/strict';
import test from 'node:test';

import fixtures from './fixtures/generate.cjs';
import producer from './report.cjs';
import { projectReport, summarizeSwap } from './swap-feed-projection.mjs';

const job = { jobKey: 'mainnet', jobId: '123456' };
const { createOperation, createStage, errorFor, known, unknown } = producer;

function example() {
  const report = structuredClone(fixtures.recoveryFixture());
  report.fixture = false;
  const { sourceSha, sourceRef, event, runId, runNumber, runAttempt } = report;
  const row = { sourceSha, sourceRef, event, runId, runNumber, runAttempt, trustedSource: true };
  return { report, row };
}

test('publishes the swap gate and prior recovery while excluding bridge and internal fields', () => {
  const { report, row } = example();
  const [recovery] = report.invocations;
  report.invocations.push({
    ...recovery,
    id: 'epoch-recover',
    suite: 'epoch',
    spec: 'mainnet-epoch-loop.spec.ts',
    tests: []
  });
  const published = projectReport(report, row, job);
  assert.deepEqual(summarizeSwap(published), { ...report.coverage.swap, started: 0, testedAt: null, recovery: true });
  assert.equal(published.stages[0].error.code, 'recovery_gate_failed');
  assert.equal(published.invocations[0].tests[0].attempts[0].operations[0].sourceRunId.value, '900001');
  assert.doesNotMatch(
    JSON.stringify(published),
    /bridge|Epoch|epoch-|extensionSha256|endpointLabels|"worker"|"provider"|"sourceNetwork"/
  );

  recovery.status = recovery.tests[0].status = 'passed';
  recovery.tests[0].attempts[0].operations[0].recoveryEffect = 'no_work';
  assert.equal(summarizeSwap(projectReport(report, row, job)).recovery, false);
});

test('preserves a stock recovery refusal inside the swap operation', () => {
  const { report, row } = example();
  const recovery = report.invocations[0].tests[0].attempts[0].operations[0];
  const errorCode = 'recovery_checkpoint_account_mismatch';
  recovery.stages.push(createStage({ key: 'recovery_gate', origin: 'wallet_assertion', status: 'failed', errorCode }));

  const published = projectReport(report, row, job);
  const stage = published.invocations[0].tests[0].attempts[0].operations[0].stages.at(-1);
  assert.equal(stage.key, 'recovery_gate');
  assert.deepEqual(stage.error, errorFor(errorCode));
});

test('a failed return preserves the forward receipt, fee and last observed return stage', () => {
  const { report, row } = example();
  const [template] = report.invocations;
  const fee = { asset: 'USDCx', decimals: 6, baseUnits: '266' };
  const received = { asset: 'USDT', decimals: 6, baseUnits: '1010859' };
  function leg(direction, status, startAt) {
    const inv = structuredClone(template);
    Object.assign(inv, { id: 'swap-' + direction, mode: direction, status, startAt: known(startAt), endAt: unknown() });
    const outcome = status === 'passed' ? 'usable_receipt' : 'unknown';
    const operation = createOperation({ key: inv.id, kind: 'swap', outcome });
    const stage = status === 'passed' ? 'usable_receipt' : 'wallet_session';
    operation.stages.push(createStage({ key: stage, status: 'passed', origin: 'wallet_assertion' }));
    if (status === 'passed') Object.assign(operation, { received: known(received), fee: known(fee) });
    inv.tests[0].status = status;
    const error = status === 'failed' ? errorFor('test_failed') : null;
    Object.assign(inv.tests[0].attempts[0], { status, error, operations: [operation] });
    return inv;
  }
  const first = '2026-11-18T05:42:00.000Z';
  report.invocations = [leg('reverse', 'failed', '2026-11-18T05:50:00.000Z'), leg('forward', 'passed', first)];
  report.coverage.swap = { selection: 'selected', status: 'failed', reason: null };
  report.coverage.freshSwapsStarted = known(1);
  const published = projectReport(report, row, job);
  assert.deepEqual(summarizeSwap(published), { ...report.coverage.swap, started: 1, testedAt: first, recovery: false });
  const [back, out] = published.invocations.map(inv => inv.tests[0].attempts[0]);
  assert.equal(back.error.code, 'test_failed');
  assert.deepEqual(
    back.operations[0].stages.map(stage => stage.key),
    ['wallet_session']
  );
  assert.equal(out.operations[0].stages[0].key, 'usable_receipt');
  assert.deepEqual(out.operations[0].received, known(received));
  assert.deepEqual(out.operations[0].fee, known(fee));
});

test('setup and partial reports distinguish zero fresh starts from an unknown count', () => {
  const { report, row } = example();
  report.coverage.swap = { selection: 'selected', status: 'not_started', reason: 'blocked_by_setup' };
  report.stages = [createStage({ key: 'setup', origin: 'workflow', status: 'failed', errorCode: 'setup_failed' })];
  report.invocations = [];
  const published = projectReport(report, row, job);
  assert.deepEqual(summarizeSwap(published), { ...report.coverage.swap, started: 0, testedAt: null, recovery: false });
  assert.equal(published.stages[0].error.code, 'setup_failed');
  report.availability = 'partial';
  report.coverage.freshSwapsStarted = unknown();
  assert.equal(summarizeSwap(projectReport(report, row, job)).started, null);
});

test('rejects invalid producer data and reports from another run, attempt or job', () => {
  const { report, row } = example();
  const wrongRows = [{ trustedSource: false }, { sourceSha: '0'.repeat(40) }, { runId: '999' }, { runAttempt: '2' }];
  for (const changes of wrongRows) {
    assert.throws(() => projectReport(report, { ...row, ...changes }, job));
  }
  assert.throws(() => projectReport(report, row, { ...job, jobKey: 'agglayer' }));
  for (const changes of [{ fixture: true }, { jobId: known('999') }, { generatedAt: '2026-02-31T12:00:00Z' }]) {
    assert.throws(() => projectReport({ ...report, ...changes }, row, job));
  }
  const attempt = report.invocations[0].tests[0].attempts[0];
  attempt.operations[0].key = 'epoch-recovery';
  assert.throws(() => projectReport(report, row, job));
  attempt.operations = [];
  attempt.error.explanation = 'private error text';
  assert.throws(() => projectReport(report, row, job));
});

test('projects swap-nightly forward and reverse operations and counts testedAt', () => {
  const { report, row } = example();
  const [template] = report.invocations;
  const startedAt = '2026-12-25T05:42:00.000Z';
  const forward = createOperation({ key: 'swap-forward', kind: 'swap', outcome: 'usable_receipt' });
  forward.stages.push(createStage({ key: 'execution', status: 'in_progress', origin: 'wallet_ui' }));
  const reverse = createOperation({ key: 'swap-reverse', kind: 'swap', outcome: 'full_swap_asserted' });
  reverse.stages.push(createStage({ key: 'usable_receipt', status: 'passed', origin: 'wallet_assertion' }));
  const inv = structuredClone(template);
  const title = 'Guardian swaps USDCX to USDT and back through the wallet UI';
  Object.assign(inv, {
    id: 'swap-nightly',
    mode: 'round_trip',
    suite: 'solver',
    spec: 'mainnet-nightly-swap.spec.ts',
    status: 'passed',
    playwrightOutcome: known('passed'),
    startAt: known(startedAt),
    endAt: known('2026-12-25T05:52:00.000Z')
  });
  inv.tests[0].id = producer.testId(inv.spec, title);
  inv.tests[0].title = title;
  inv.tests[0].status = 'passed';
  inv.tests[0].outcome = 'expected';
  Object.assign(inv.tests[0].attempts[0], { status: 'passed', error: null, operations: [forward, reverse] });
  report.invocations = [inv];
  report.coverage.swap = { selection: 'selected', status: 'passed', reason: null };
  report.coverage.freshSwapsStarted = known(1);
  const published = projectReport(report, row, job);
  assert.deepEqual(summarizeSwap(published), {
    selection: 'selected',
    status: 'passed',
    reason: null,
    started: 1,
    testedAt: startedAt,
    recovery: false
  });
  assert.deepEqual(
    published.invocations[0].tests[0].attempts[0].operations.map(op => op.key),
    ['swap-forward', 'swap-reverse']
  );
});
