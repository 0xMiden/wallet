import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./publish-swap-feed.mjs', import.meta.url));
const ref = 'refs/heads/wallet-e2e-feed';
const iso = (days = 0) => new Date(Date.now() - days * 86_400_000).toISOString();
const encode = value => JSON.stringify(value) + '\n';

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'publish-wallet-feed-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cwd = join(temp, 'work');
  mkdirSync(cwd);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (binary, args, extraEnv) =>
    execFileSync(binary, args, {
      cwd,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
      stdio: 'pipe'
    }).trim();
  const git = (...args) => run('git', args);
  git('init', '--bare', join(temp, 'remote'));
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', join(temp, 'remote'));
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'main');
  git('push', 'origin', 'main');
  return {
    temp,
    git,
    previous: dir => run(process.execPath, [cli, 'previous', dir]),
    check: dir => run(process.execPath, [cli, 'check', dir]),
    prepare: (dir, base, daysAgo = 0) =>
      run(process.execPath, [cli, 'prepare', dir, base], { GIT_COMMITTER_DATE: iso(daysAgo) }),
    push: (commit, base) =>
      git('push', `--force-with-lease=${ref}:${base === 'absent' ? '' : base}`, 'origin', `${commit}:${ref}`)
  };
}

function snapshot(temp, id) {
  const dir = join(temp, `candidate-${id}`);
  mkdirSync(join(dir, 'details'), { recursive: true });
  const generatedAt = iso();
  const createdAt = iso(1);
  const run = {
    runId: id,
    runAttempt: '1',
    runNumber: id,
    event: 'schedule',
    sourceSha: 'b'.repeat(40),
    sourceRef: 'refs/heads/main',
    trustedSource: true,
    status: 'completed',
    conclusion: 'failure',
    createdAt,
    startedAt: createdAt,
    completedAt: createdAt,
    reportAvailability: 'missing'
  };
  const detail = encode({ schemaVersion: 'wallet-e2e-detail/v1', run, jobs: [] });
  const detailSha256 = createHash('sha256').update(detail).digest('hex');
  const path = `details/${id}-1-${detailSha256}.json`;
  writeFileSync(join(dir, path), detail);
  const reference = { runId: id, runAttempt: '1' };
  writeFileSync(
    join(dir, 'index.json'),
    encode({
      schemaVersion: 'wallet-e2e-index/v1',
      generatedAt,
      lastSuccessfulGithubCheckAt: generatedAt,
      collectorStatus: 'ok',
      collectorError: null,
      coverage: {
        startAt: new Date(Date.parse(generatedAt) - 30 * 86_400_000).toISOString(),
        endAt: generatedAt,
        truncated: false
      },
      expectedSchedule: { startUtc: '05:30', startGraceMinutes: 120 },
      latestScheduledRun: reference,
      lastCompletedRun: reference,
      runs: [{ ...run, detailPath: path, detailSha256, swap: null }]
    })
  );
  return { dir, path };
}

test('orphan creation, fast-forwards and cache grace across a multi-day publication gap', t => {
  const f = fixture(t);
  const empty = join(f.temp, 'empty');
  assert.equal(f.previous(empty), 'absent');
  assert.deepEqual(readdirSync(empty), []);
  let tip = 'absent';
  const emitted = [];
  for (const [i, age] of [10, 3, 1, 0].entries()) {
    const next = snapshot(f.temp, String(i + 1));
    emitted.push(next);
    const commit = f.prepare(next.dir, tip, age);
    assert.equal(f.git('show', '-s', '--format=%P', commit), tip === 'absent' ? '' : tip);
    f.push(commit, tip);
    tip = commit;
    const published = f.git('ls-remote', '--heads', 'origin', ref).split('\t')[0];
    assert.equal(published, tip);
    const paths = f.git('ls-tree', '-r', '--name-only', published).split('\n');
    // By the third update the first detail has been unreferenced for three days.
    const expected = i < 2 ? emitted : emitted.slice(1);
    assert.deepEqual(
      paths.sort(),
      ['wallet-e2e/v1/index.json', ...expected.map(e => `wallet-e2e/v1/${e.path}`)].sort()
    );
  }
  const exportDir = join(f.temp, 'previous');
  assert.equal(f.previous(exportDir), tip);
  assert.deepEqual(readdirSync(join(exportDir, 'details')), [emitted.at(-1).path.split('/')[1]]);
  assert.equal(f.prepare(exportDir, tip), tip);
  assert.equal(f.git('rev-parse', 'main'), f.git('ls-remote', 'origin', 'main').split('\t')[0]);
});

test('a concurrent write wins once and the losing reconciliation must read its tip', t => {
  const f = fixture(t);
  const a = snapshot(f.temp, '1');
  const b = snapshot(f.temp, '2');
  const first = f.prepare(a.dir, 'absent');
  const second = f.prepare(b.dir, 'absent');
  f.push(first, 'absent');
  assert.throws(() => f.push(second, 'absent'));
  assert.throws(() => f.prepare(b.dir, 'absent'), /Feed branch changed/);
  const base = f.previous(join(f.temp, 'winner'));
  assert.equal(base, first);
  f.push(f.prepare(b.dir, base), base);
  f.git('remote', 'set-url', 'origin', join(f.temp, 'nonexistent'));
  assert.throws(() => f.previous(join(f.temp, 'unreachable')), /Could not read the public feed ref/);
});

test('rejects unreferenced files, symlinks, duplicate keys and corrupted details before upload or publication', t => {
  const f = fixture(t);
  const { dir, path } = snapshot(f.temp, '1');
  f.check(dir);
  const index = join(dir, 'index.json');
  const bytes = readFileSync(index, 'utf8');
  writeFileSync(index, bytes.replace('{"schemaVersion":', '{"schemaVersion":"unvalidated","schemaVersion":'));
  assert.throws(() => f.prepare(dir, 'absent'), /Noncanonical public JSON/);
  writeFileSync(index, bytes);
  writeFileSync(join(dir, 'trace.json'), '{}');
  assert.throws(() => f.check(dir), /Unexpected snapshot entry/);
  rmSync(join(dir, 'trace.json'));
  writeFileSync(join(dir, path), '{}\n');
  assert.throws(() => f.check(dir), /digest mismatch/);
  rmSync(join(dir, path));
  symlinkSync(index, join(dir, path));
  assert.throws(() => f.check(dir), /Unreferenced snapshot file/);
  rmSync(join(dir, path));
  assert.throws(() => f.check(dir), /Missing snapshot detail/);
  assert.equal(f.git('ls-remote', 'origin', ref), '');
});
