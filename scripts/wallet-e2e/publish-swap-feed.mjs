import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [command, checkout, snapshot, expected] = process.argv.slice(2);
const branch = 'wallet-e2e-feed';
const ref = 'refs/heads/' + branch;
const prefix = 'wallet-e2e/v1';
const detailPath = /^details\/[1-9]\d{0,19}-[1-9]\d{0,19}-([a-f0-9]{64})\.json$/;
const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trimEnd();

async function checkoutFeed(paths) {
  // A fresh data checkout also gives the first publication its own root commit.
  const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  mkdirSync(checkout);
  git('init', '--quiet', '-b', branch);
  git('remote', 'add', 'origin', remote);
  const tip = spawnSync('git', ['ls-remote', '--exit-code', 'origin', ref], { cwd: checkout });
  if (tip.status === 2) return 'absent';
  assert.equal(tip.status, 0, 'Could not read the public feed ref');
  const patterns = ['index.json', ...paths].map(path => '/' + prefix + '/' + path);
  execFileSync('git', ['sparse-checkout', 'set', '--no-cone', '--stdin'], {
    cwd: checkout,
    input: patterns.join('\n') + '\n'
  });
  git('fetch', '--quiet', '--no-tags', '--depth=1', '--filter=blob:none', 'origin', ref);
  // Immutable details accumulate. Stream branch paths and check modes before materializing any files.
  const tree = spawn('git', ['ls-tree', '-r', '--format=%(objectmode) %(path)', 'FETCH_HEAD'], { cwd: checkout });
  const finished = once(tree, 'close');
  const start = '100644 ' + prefix + '/';
  let hasIndex = false;
  for await (const entry of createInterface({ input: tree.stdout })) {
    if (entry === start + 'index.json') hasIndex = true;
    else {
      assert(
        entry.startsWith(start) && detailPath.test(entry.slice(start.length)),
        'Unexpected file on the feed branch'
      );
    }
  }
  assert.equal((await finished)[0], 0, 'Could not list the feed branch');
  assert(hasIndex, 'Missing published index');
  git('checkout', '--quiet', '-B', branch, 'FETCH_HEAD');
  return git('rev-parse', 'HEAD');
}

function readSnapshot() {
  const index = join(snapshot, 'index.json');
  assert(lstatSync(index).isFile(), 'Expected a regular index');
  const bytes = readFileSync(index);
  const directory = join(snapshot, 'details');
  if (existsSync(directory)) assert(lstatSync(directory).isDirectory(), 'Expected a details directory');
  const details = JSON.parse(bytes).runs.flatMap(({ detailPath: path }) => {
    if (path === null) return []; // Metadata-only runs have no report.
    const match = detailPath.exec(path);
    assert(match && match[0] === path, 'Invalid public detail path');
    return [{ path, digest: match[1] }];
  });
  return { bytes, details };
}

function publish({ bytes, details }) {
  const dest = join(checkout, prefix);
  mkdirSync(join(dest, 'details'), { recursive: true });
  for (const { path, digest } of details) {
    const target = join(dest, path);
    const existing = existsSync(target);
    const source = existing ? target : join(snapshot, path);
    assert(lstatSync(source).isFile(), 'Expected a regular detail');
    const data = readFileSync(source);
    assert.equal(createHash('sha256').update(data).digest('hex'), digest, 'Detail digest mismatch');
    if (!existing) writeFileSync(target, data, { flag: 'wx' });
  }
  // The index defines the 30-day view. Cached indexes can still resolve older immutable details.
  writeFileSync(join(dest, 'index.json'), bytes);
  git('add', '--', prefix);
  if (!git('diff', '--cached', '--name-only').length) return;
  git('config', 'user.name', 'github-actions[bot]');
  git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  git('commit', '--quiet', '-m', 'Publish wallet swap results');
  git('-c', 'credential.https://github.com.helper=!gh auth git-credential', 'push', 'origin', 'HEAD:' + ref);
}

assert(command === 'previous' || command === 'publish', 'Expected previous CHECKOUT or publish CHECKOUT SNAPSHOT BASE');
const publication = command === 'publish' ? readSnapshot() : null;
const base = await checkoutFeed(publication?.details.map(({ path }) => path) ?? []);
if (publication === null) console.log(base);
else {
  assert.equal(base, expected, 'Feed branch changed during collection. Reconcile from its new tip.');
  publish(publication);
}
