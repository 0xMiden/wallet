import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('./publish-swap-feed.mjs', import.meta.url));
const branch = 'wallet-e2e-feed';
const prefix = 'wallet-e2e/v1';
const detail = id => `details/${id}-1-${createHash('sha256').update(id).digest('hex')}.json`;

test('publishes sanitized deltas from a clean checkout and rejects a stale base or unsafe file', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'wallet-feed-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const options = {
    cwd: temp,
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  };
  const run = (binary, args) => execFileSync(binary, args, options).trim();
  const git = (...args) => run('git', args);
  git('init', '--bare', 'remote.git');
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', join(temp, 'remote.git'));
  writeFileSync(join(temp, 'main-only.txt'), 'private source');
  git('add', 'main-only.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'main');
  git('push', 'origin', 'main');

  const snapshot = join(temp, 'snapshot');
  mkdirSync(snapshot);
  const index = (...paths) => {
    const runs = paths.map(detailPath => ({ detailPath }));
    writeFileSync(join(snapshot, 'index.json'), JSON.stringify({ runs }));
  };
  let n = 0;
  const checkout = () => join(temp, 'checkout-' + n++);
  const previous = () => run(process.execPath, [cli, 'previous', checkout()]);
  const publish = (base, destination = checkout()) =>
    run(process.execPath, [cli, 'publish', destination, snapshot, base]);
  const published = (...args) => git('--git-dir=remote.git', ...args);

  assert.equal(previous(), 'absent');
  index(null); // The artifact downloader produces just index.json when no reports are available.
  publish('absent');
  const bootstrap = previous();
  assert.equal(published('ls-tree', '-r', '--name-only', bootstrap), prefix + '/index.json');
  assert.equal(published('show', '-s', '--format=%P', bootstrap), '');

  mkdirSync(join(snapshot, 'details'));
  index(null, detail('1'));
  writeFileSync(join(snapshot, detail('1')), '1');
  writeFileSync(join(snapshot, 'trace.zip'), 'unrelated artifact');
  publish(bootstrap);
  const first = previous();
  assert.equal(published('show', '-s', '--format=%P', first), bootstrap);
  assert.throws(() => publish('absent'), /Feed branch changed/);

  rmSync(join(snapshot, detail('1')));
  index(detail('1'), detail('2'));
  writeFileSync(join(snapshot, detail('2')), '2');
  publish(first);
  const second = previous();
  assert.equal(published('show', '-s', '--format=%P', second), first);
  assert.throws(() => publish(first), /Feed branch changed/);
  index(detail('2')); // An old cached index can still resolve detail 1 after the active window moves on.
  const rollingCheckout = checkout();
  publish(second, rollingCheckout);
  const third = previous();
  assert.deepEqual(published('ls-tree', '-r', '--name-only', third).split('\n'), [
    prefix + '/' + detail('1'),
    prefix + '/' + detail('2'),
    prefix + '/index.json'
  ]);
  assert.equal(published('show', third + ':' + prefix + '/' + detail('1')), '1');
  assert.equal(existsSync(join(rollingCheckout, prefix, detail('1'))), false, 'expired detail was checked out');
  assert.equal(existsSync(join(rollingCheckout, prefix, detail('2'))), true);
  publish(third);
  assert.equal(previous(), third);

  index('../outside');
  assert.throws(() => publish(third), /Invalid public detail path/);
  index(detail('3'));
  writeFileSync(join(snapshot, detail('3')), 'corrupt');
  assert.throws(() => publish(third), /Detail digest mismatch/);
  rmSync(join(snapshot, detail('3')));
  symlinkSync(join(temp, 'main-only.txt'), join(snapshot, detail('3')));
  assert.throws(() => publish(third), /Expected a regular detail/);
  assert.equal(previous(), third);
  index(detail('1'));
  const rival = join(temp, 'rival');
  mkdirSync(rival);
  writeFileSync(join(rival, 'index.json'), '{"runs":[]}');
  const results = await Promise.allSettled(
    [snapshot, rival].map(candidate =>
      promisify(execFile)(process.execPath, [cli, 'publish', checkout(), candidate, third], options)
    )
  );
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(published('show', '-s', '--format=%P', branch), third);
  assert.equal(published('rev-parse', 'main'), git('rev-parse', 'main'));
  published('update-ref', 'refs/heads/' + branch, 'main');
  assert.throws(previous, /Unexpected file on the feed branch/);
});
