import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { collectAttempt, collectSwapFeed } from './collect-swap-feed.mjs';
import fixtures from './fixtures/generate.cjs';

const report = { ...fixtures.recoveryFixture(), fixture: false };
const repository = { id: 853430876, full_name: '0xMiden/wallet' };
const run = {
  id: Number(report.runId),
  run_number: Number(report.runNumber),
  run_attempt: 1,
  event: report.event,
  head_branch: 'main',
  head_sha: report.sourceSha,
  repository,
  head_repository: repository,
  path: report.workflowPath,
  workflow_id: 391951744,
  created_at: '2026-11-18T05:30:00Z',
  run_started_at: '2026-11-18T05:30:07Z',
  status: 'completed',
  conclusion: 'failure'
};
const job = {
  id: 12,
  name: 'Chrome mainnet round trip',
  run_id: run.id,
  run_attempt: 1,
  head_sha: run.head_sha,
  head_branch: 'main',
  status: 'completed',
  conclusion: 'success',
  completed_at: '2026-11-18T05:40:00Z'
};
const zip = (data, ...members) =>
  execFileSync(
    'python3',
    [
      '-I',
      '-c',
      `
import io, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED) as z:
    z.writestr('wallet-e2e-report-v1.json', sys.stdin.buffer.read())
    for member in sys.argv[1:]: z.writestr(member, b'extra entry')
sys.stdout.buffer.write(out.getvalue())`,
      ...members
    ],
    { input: data }
  );
const archive = zip(JSON.stringify(report));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const missing = () => ({ total_count: 0, artifacts: [] });
function source(bytes = archive, artifactFields = {}) {
  return {
    runs: () => [run],
    jobs: () => [job, { ...job, id: 13, name: 'Other job', completed_at: '2026-11-18T06:00:00Z' }],
    artifacts(id, name) {
      assert.equal(id, report.runId);
      assert.equal(name, `wallet-e2e-v1-${report.runId}-1-mainnet`);
      return {
        total_count: 1,
        artifacts: [
          {
            id: 99,
            name,
            size_in_bytes: bytes.length,
            expired: false,
            digest: `sha256:${hash(bytes)}`,
            workflow_run: {
              id: run.id,
              head_branch: 'main',
              head_sha: run.head_sha,
              repository_id: repository.id,
              head_repository_id: repository.id
            },
            ...artifactFields
          }
        ]
      };
    },
    archive(id) {
      assert.equal(id, 99);
      return bytes;
    }
  };
}
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-feed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function collect(from, to, source, completedRunId = '') {
    return collectSwapFeed(join(dir, from), join(dir, to), {
      source,
      completedRunId,
      now: new Date('2026-12-03T08:17:00Z')
    });
  }
  return { dir, collect };
}

test('publishes the swap report with independent workflow and swap outcomes, retaining verified details', t => {
  const { dir, collect } = workspace(t);
  const {
    runs: [row]
  } = collect('absent', 'initial', source());
  const bytes = readFileSync(join(dir, 'initial', row.detailPath));
  assert.equal(row.detailPath, `details/${run.id}-1-${hash(bytes)}.json`);
  assert.equal(row.conclusion, 'failure');
  assert.equal(row.completedAt, '2026-11-18T06:00:00.000Z');
  assert.equal(row.swap.reason, 'blocked_by_recovery');
  assert.equal(JSON.parse(bytes).jobs[0].jobId, '12');
  assert.deepEqual(collect('initial', 'next', { runs: () => [run] }).runs, [row]);
  assert.deepEqual(readdirSync(join(dir, 'next/details')), []);
});

test('keeps missing and active attempts unknown, isolates reruns and picks up late evidence', t => {
  const { collect } = workspace(t);
  const latest = { ...run, run_attempt: 2, status: 'in_progress', conclusion: null };
  const inventory = {
    ...source(),
    runs: () => [latest, { ...run, id: 15, head_branch: 'other' }],
    attempt: () => run,
    artifacts: missing
  };
  const { runs } = collect('absent', 'initial', inventory);
  assert.deepEqual(
    runs.map(r => [r.runAttempt, r.reportAvailability, r.swap]),
    [
      ['2', 'unknown', null],
      ['1', 'missing', null]
    ]
  );
  assert.ok(runs.every(row => row.detailPath === null));
  const duringOtherCompletion = { ...inventory, attempt: assert.fail, artifacts: assert.fail };
  assert.deepEqual(collect('initial', 'unrelated', duringOtherCompletion, '15').runs, runs);
  const repaired = collect('unrelated', 'repaired', { ...source(), runs: () => [latest], attempt: () => run });
  assert.equal(repaired.runs[1].reportAvailability, 'available');
});

test('discovers and retains a recent retry after its original run ages out of the 30-day history', t => {
  const { collect } = workspace(t);
  const original = { ...run, created_at: '2026-10-30T05:30:00Z', run_started_at: '2026-10-30T05:31:00Z' };
  const retry = { ...original, run_attempt: 2, run_started_at: '2026-11-28T05:31:00Z' };
  const input = {
    runs(since) {
      assert.ok(Date.parse(since) <= Date.parse(original.created_at));
      return [retry, { ...original, id: 45 }];
    },
    attempt: () => original,
    artifacts(id, name) {
      assert.equal(name, `wallet-e2e-v1-${run.id}-2-mainnet`);
      return missing();
    },
    jobs: () => []
  };
  const { runs } = collect('absent', 'initial', input);
  assert.deepEqual(
    runs.map(row => [row.runId, row.runAttempt]),
    [[report.runId, '2']]
  );
  assert.deepEqual(collect('initial', 'next', { runs: () => [] }).runs, runs);
});

test('keeps prior history when GitHub deletes a run and leaves the index untouched on source failure', t => {
  const { dir, collect } = workspace(t);
  const [row] = collect('absent', 'initial', source()).runs;
  const newRun = { ...run, id: 123, event: 'workflow_dispatch', status: 'queued' };
  const next = collect('initial', 'next', { runs: () => [newRun] });
  assert.equal(next.runs.length, 2);
  assert.deepEqual(
    next.runs.find(r => r.runId === report.runId),
    row
  );
  assert.deepEqual(next.latestScheduledRun, { runId: row.runId, runAttempt: '1' });
  assert.throws(
    () =>
      collect('next', 'failed', {
        runs() {
          throw new Error('API unavailable');
        }
      }),
    /API unavailable/
  );
  assert.ok(!existsSync(join(dir, 'failed/index.json')));
});

test('rejects invalid archives, duplicate JSON and wrong identities, with distinct expired and unsupported states', () => {
  const duplicateFixture = '{"fixture":true,' + JSON.stringify(report).slice(1);
  assert.deepEqual(JSON.parse(duplicateFixture), report); // A last-value-wins parser would accept this report.
  const invalid = [
    source(archive, { digest: 'sha256:' + '0'.repeat(64) }),
    source(archive, { workflow_run: null }),
    { ...source(archive, { name: 'checkpoint' }), archive: assert.fail },
    source(zip(JSON.stringify(report), 'private.log')),
    source(zip(duplicateFixture)),
    source(zip(JSON.stringify({ ...report, runAttempt: '2' }))),
    { ...source(), jobs: () => [job, job] }
  ];
  for (const input of invalid) {
    const { row } = collectAttempt(input, run);
    assert.equal(row.reportAvailability, 'rejected');
    assert.equal(row.swap, null);
  }
  const expired = { ...source(archive, { expired: true }), archive: assert.fail };
  assert.equal(collectAttempt(expired, run).row.reportAvailability, 'expired');
  assert.equal(
    collectAttempt(source(zip('{"schemaVersion":"wallet-e2e/v2"}')), run).row.reportAvailability,
    'unsupported_version'
  );
  const partial = collectAttempt(source(zip(JSON.stringify({ ...report, availability: 'partial' }))), run).row;
  assert.equal(partial.reportAvailability, 'partial');
  assert.deepEqual(collectAttempt(expired, run, partial).row, partial);
});
