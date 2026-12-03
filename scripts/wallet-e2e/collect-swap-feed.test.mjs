import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { collectSwapFeed } from './collect-swap-feed.mjs';
import fixtures from './fixtures/generate.cjs';
import { validateDetail, validateIndex } from './swap-feed-snapshot.mjs';

const sample = { ...fixtures.recoveryFixture(), fixture: false };
const repository = { id: 853430876, full_name: '0xMiden/wallet', default_branch: 'main' };
const when = '2026-11-18T05:30:00Z';
const now = new Date('2026-12-03T08:17:00Z');
function run(changes = {}) {
  return {
    id: Number(sample.runId),
    run_number: Number(sample.runNumber),
    run_attempt: 1,
    repository,
    head_repository: repository,
    head_branch: 'main',
    head_sha: sample.sourceSha,
    event: 'schedule',
    workflow_id: 391951744,
    path: sample.workflowPath,
    status: 'completed',
    conclusion: 'failure',
    created_at: when,
    run_started_at: when,
    ...changes
  };
}
function job(row, changes = {}) {
  return {
    id: row.id + row.run_attempt,
    name: 'Chrome mainnet round trip',
    run_id: row.id,
    run_attempt: row.run_attempt,
    head_branch: 'main',
    head_sha: row.head_sha,
    status: row.status,
    conclusion: row.conclusion,
    started_at: when,
    completed_at: '2026-11-18T05:45:17Z',
    steps: [
      { name: 'Find prior swap checkpoint', status: 'completed', conclusion: 'failure' },
      { name: 'Run SECRET_DYNAMIC_STEP', status: 'completed', conclusion: 'failure' }
    ],
    ...changes
  };
}
function zip(report, extra = false) {
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-S',
      '-c',
      `
import io, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED) as z:
    z.writestr('wallet-e2e-report-v1.json', sys.stdin.buffer.read())
    if len(sys.argv) > 1: z.writestr('private.log', b'secret sentinel')
sys.stdout.buffer.write(out.getvalue())`,
      ...(extra ? ['extra'] : [])
    ],
    { input: Buffer.isBuffer(report) ? report : JSON.stringify(report) }
  );
  assert.equal(result.status, 0);
  return result.stdout;
}
const archive = zip(sample);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function artifact(row, bytes = archive) {
  return {
    id: 742,
    name: `wallet-e2e-v1-${row.id}-${row.run_attempt}-mainnet`,
    size_in_bytes: bytes.length,
    expired: false,
    digest: `sha256:${hash(bytes)}`,
    workflow_run: {
      id: row.id,
      head_branch: 'main',
      head_sha: row.head_sha,
      repository_id: repository.id,
      head_repository_id: repository.id
    }
  };
}
const page = (key, values) => Response.json({ total_count: values.length, [key]: values });
function api({
  runs = [run()],
  jobs = row => [job(row)],
  artifacts = row => [artifact(row)],
  bytes = archive,
  storage = 'https://storage.blob.core.windows.net/signed?secret=test',
  intercept
} = {}) {
  const paths = [];
  async function fetcher(target, options) {
    const url = new URL(target);
    paths.push(url.pathname);
    assert.equal(options.redirect, 'manual');
    if (url.hostname !== 'api.github.com') {
      assert.deepEqual(options.headers, {});
      assert.equal(url.href, storage);
      return new Response(bytes);
    }
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    const path = url.pathname.replace('/repos/0xMiden/wallet', '');
    const override = intercept?.(path, url);
    if (override) return override;
    if (path === '') return Response.json(repository);
    if (path === '/actions/workflows/391951744/runs') {
      assert.equal(url.searchParams.get('branch'), 'main');
      const matching = runs.filter(row => row.event === url.searchParams.get('event'));
      const offset = (Number(url.searchParams.get('page')) - 1) * 100;
      return Response.json({ total_count: matching.length, workflow_runs: matching.slice(offset, offset + 100) });
    }
    if (path === '/actions/artifacts/742/zip')
      return new Response(null, { status: 302, headers: { Location: storage } });
    const match = /^\/actions\/runs\/(\d+)\/(?:attempts\/(\d+)(\/jobs)?|(artifacts))$/.exec(path);
    assert.ok(match, path);
    const row = { ...runs.find(item => item.id === Number(match[1])) };
    if (match[4]) {
      row.run_attempt = Number(/^wallet-e2e-v1-\d+-(\d+)-mainnet$/.exec(url.searchParams.get('name'))[1]);
      return page('artifacts', artifacts(row));
    }
    row.run_attempt = Number(match[2]);
    return match[3] ? page('jobs', jobs(row)) : Response.json(row);
  }
  return { fetcher, paths };
}
async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wallet-feed-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return async (options = {}, name = 'output', previous = 'previous') => {
    const { fetcher, paths } = api(options);
    const folder = join(dir, name);
    const index = await collectSwapFeed(join(dir, previous), folder, { token: 'fixture', now, fetcher });
    const details = await Promise.all(
      index.runs.map(async row => {
        const bytes = await readFile(join(folder, row.detailPath));
        assert.equal(hash(bytes), row.detailSha256);
        return validateDetail(JSON.parse(bytes), row);
      })
    );
    return { index, details, paths, folder };
  };
}

test('publishes the designated report, a safe failed setup step and independent workflow outcome', async t => {
  const collect = await workspace(t);
  const { index, details, paths } = await collect({
    artifacts: row => [artifact(row), { id: 888, name: `mainnet-swap-final-${row.id}` }]
  });
  const [row] = index.runs;
  assert.equal(row.conclusion, 'failure');
  assert.equal(row.reportAvailability, 'available');
  assert.equal(row.swap.started, 0);
  assert.equal(row.swap.reason, 'blocked_by_recovery');
  assert.equal(details[0].jobs[0].steps[0].key, 'find_prior_swap_checkpoint');
  assert.ok(!JSON.stringify(details).includes('SECRET_DYNAMIC_STEP'));
  assert.ok(!paths.some(path => path.includes('888')));
  assert.throws(() => validateDetail({ ...details[0], log: 'secret' }, row));
  assert.throws(() => validateIndex({ ...index, headers: {} }));
});

test('reconciles both events, same-SHA runs and numbered attempts, with pending and missing evidence', async t => {
  const collect = await workspace(t);
  const runs = [
    run({ run_attempt: 2 }),
    run({ id: 122, event: 'workflow_dispatch', status: 'in_progress', conclusion: null }),
    run({ id: 777, event: 'workflow_dispatch', head_repository: { ...repository, id: 7 } })
  ];
  const { index } = await collect({ runs, artifacts: () => [] });
  assert.deepEqual(
    index.runs.map(row => [row.runId, row.runAttempt, row.reportAvailability]),
    [
      [sample.runId, '2', 'missing'],
      [sample.runId, '1', 'missing'],
      ['122', '1', 'unknown']
    ]
  );
  assert.deepEqual(index.latestScheduledRun, { runId: sample.runId, runAttempt: '2' });
  assert.ok(index.runs.every(row => row.swap === null));
});

test('preserves verified evidence after expiry, discovers late evidence and refuses corrupt previous details', async t => {
  const collect = await workspace(t);
  const { index } = await collect({ artifacts: () => [] }, 'first');
  assert.equal(index.runs[0].reportAvailability, 'missing');
  const { index: recovered, folder } = await collect({}, 'second', 'first');
  const { index: retained, paths } = await collect({ artifacts: () => [] }, 'third', 'second');
  assert.deepEqual(retained.runs, recovered.runs);
  assert.ok(!paths.some(path => path.endsWith('artifacts')));
  await writeFile(join(folder, recovered.runs[0].detailPath), '{}');
  await assert.rejects(collect({}, 'corrupted', 'second'), /digest/);
});

test('rejects invalid archives, ambiguous jobs, mismatched identities and unsafe redirects', async t => {
  const collect = await workspace(t);
  // Both would pass a last-value-wins JSON parser, including the duplicate nested coverage field.
  const raw = JSON.stringify(sample);
  const duplicates = [
    raw.replace('{', '{"fixture":true,'),
    raw.replace('"coverage":{', '"coverage":{"freshSwapsStarted":null,')
  ];
  for (const payload of duplicates) assert.deepEqual(JSON.parse(payload), sample);
  const cases = [
    { artifacts: row => [artifact(row), artifact(row)] },
    { artifacts: row => [{ ...artifact(row), digest: undefined }] },
    { artifacts: row => [{ ...artifact(row), digest: 'sha256:' + '0'.repeat(64) }] },
    { artifacts: row => [{ ...artifact(row), size_in_bytes: 590000 }] },
    {
      artifacts: row => [{ ...artifact(row), workflow_run: { ...artifact(row).workflow_run, head_repository_id: 7 } }]
    },
    { jobs: row => [job(row), job(row, { id: 111 })] },
    ...[
      ...duplicates.map(payload => zip(Buffer.from(payload))),
      zip(sample, true),
      zip({ ...sample, runAttempt: '2' }),
      zip({ ...sample, fixture: true })
    ].map(bytes => ({
      bytes,
      artifacts: row => [artifact(row, bytes)]
    }))
  ];
  for (const [i, options] of cases.entries()) {
    const { index } = await collect(options, `rejected-${i}`);
    assert.equal(index.runs[0].reportAvailability, 'rejected');
    assert.equal(index.runs[0].swap, null);
  }
  await assert.rejects(collect({ storage: 'https://github.com.invalid/zip' }, 'redirect'), /redirect/);
  await assert.rejects(collect({ jobs: row => [job(row, { run_attempt: 6 })] }, 'job-id'), /identity/);
});

test('API errors and incomplete inventories abort before a replacement index is produced', async t => {
  const collect = await workspace(t);
  const { folder, index } = await collect({}, 'original');
  for (const [i, response] of [
    new Response(null, { status: 403 }),
    Response.json({ jobs: [], total_count: 7 })
  ].entries()) {
    await assert.rejects(collect({ intercept: path => path.endsWith('/jobs') && response }, `failed-${i}`, 'original'));
    await assert.rejects(readFile(join(folder, '..', `failed-${i}`, 'index.json')), { code: 'ENOENT' });
  }
  await assert.rejects(collect({ runs: [] }, 'omitted', 'original'), /absent/);
  assert.deepEqual(JSON.parse(await readFile(join(folder, 'index.json'))), index);
});

test('paginates complete run inventories and preserves expired, partial and version information', async t => {
  const collect = await workspace(t);
  const runs = Array.from({ length: 101 }, (_, i) => run({ id: 100 + i }));
  const many = await collect({ runs, jobs: () => [] }, 'many');
  assert.equal(many.index.runs.length, 101);
  assert.equal(many.index.runs.at(-1).runId, '100');
  const expired = await collect({ artifacts: row => [{ ...artifact(row), expired: true }] }, 'expired');
  assert.equal(expired.index.runs[0].reportAvailability, 'expired');
  for (const [expected, document] of [
    ['unsupported_version', { schemaVersion: 'wallet-e2e/v2' }],
    ['partial', { ...sample, availability: 'partial' }]
  ]) {
    const bytes = zip(document);
    const { index } = await collect({ bytes, artifacts: row => [artifact(row, bytes)] }, expected);
    assert.equal(index.runs[0].reportAvailability, expected);
  }
  const upgraded = await collect({}, 'upgraded', 'partial');
  assert.equal(upgraded.index.runs[0].reportAvailability, 'available');
});
