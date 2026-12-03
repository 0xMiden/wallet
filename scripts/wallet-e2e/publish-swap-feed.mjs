import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { check, MAX_DETAIL, MAX_INDEX, validateDetail, validateIndex } from './swap-feed-snapshot.mjs';

const ref = 'refs/heads/wallet-e2e-feed';
const prefix = 'wallet-e2e/v1/';
const graceSeconds = 48 * 60 * 60;
const historyDepth = 128;
const maxTreeBytes = 64 * 1024 * 1024;
const detailName = /^details\/[1-9]\d{0,19}-[1-9]\d{0,19}-[a-f0-9]{64}\.json$/;

function git(args, input, maxBuffer = 4 * 1024 * 1024) {
  return execFileSync('git', args, { input, maxBuffer });
}

function fetchTip(depth) {
  const { status } = spawnSync('git', ['ls-remote', '--exit-code', '--heads', 'origin', ref]);
  if (status === 2) return 'absent';
  check(status === 0, 'Could not read the public feed ref');
  git(['fetch', '--no-tags', `--depth=${depth}`, 'origin', ref]);
  return git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']).toString().trim();
}

// Inspect object modes and paths without checking out anything from the data branch.
function publicTree(tip) {
  const files = new Map();
  let total = 0;
  const listing = git(['ls-tree', '-r', '-l', '-z', tip]).toString().split('\0');
  for (const entry of listing.slice(0, -1)) {
    const match = /^100644 blob ([0-9a-f]{40}) +([1-9]\d*)\twallet-e2e\/v1\/(.+)$/.exec(entry);
    check(match, 'Unexpected entry on the feed branch');
    const [, oid, size, path] = match;
    check(path === 'index.json' || detailName.test(path), 'Unexpected public filename');
    check(Number(size) <= (path === 'index.json' ? MAX_INDEX : MAX_DETAIL), 'Oversized public file');
    total += Number(size);
    files.set(path, oid);
  }
  check(files.has('index.json') && total <= maxTreeBytes, 'Invalid public feed tree');
  return files;
}

function publicJson(bytes) {
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Invalid public JSON');
  }
  // Re-serializing also rejects duplicate or escaped keys carrying unvalidated bytes.
  check(bytes.equals(Buffer.from(JSON.stringify(value) + '\n')), 'Noncanonical public JSON');
  return value;
}

function checkDetail(bytes, row) {
  check(createHash('sha256').update(bytes).digest('hex') === row.detailSha256, 'Detail digest mismatch');
  validateDetail(publicJson(bytes), row);
}

function previous(directory) {
  const tip = fetchTip(1);
  mkdirSync(directory);
  if (tip === 'absent') return tip;
  const files = publicTree(tip);
  const bytes = git(['cat-file', 'blob', files.get('index.json')]);
  const index = validateIndex(publicJson(bytes));
  mkdirSync(join(directory, 'details'));
  for (const row of index.runs) {
    check(files.has(row.detailPath), 'Published index points to a missing detail');
    const detail = git(['cat-file', 'blob', files.get(row.detailPath)]);
    checkDetail(detail, row);
    writeFileSync(join(directory, row.detailPath), detail);
  }
  writeFileSync(join(directory, 'index.json'), bytes);
  return tip;
}

function readBounded(path, limit) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size > 0 && stat.size <= limit, 'Invalid snapshot file');
  return readFileSync(path);
}

function hashBlob(bytes) {
  return git(['hash-object', '-w', '--stdin'], bytes).toString().trim();
}

function candidate(directory) {
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    check(
      (entry.name === 'index.json' && entry.isFile()) || (entry.name === 'details' && entry.isDirectory()),
      'Unexpected snapshot entry'
    );
  }
  const bytes = readBounded(join(directory, 'index.json'), MAX_INDEX);
  const index = validateIndex(publicJson(bytes));
  const rows = new Map(index.runs.map(row => [row.detailPath, row]));
  const details = new Map();
  let size = bytes.length;
  if (entries.some(entry => entry.name === 'details')) {
    for (const entry of readdirSync(join(directory, 'details'), { withFileTypes: true })) {
      const path = `details/${entry.name}`;
      const row = rows.get(path);
      check(entry.isFile() && detailName.test(path) && row, 'Unreferenced snapshot file');
      const detail = readBounded(join(directory, path), MAX_DETAIL);
      checkDetail(detail, row);
      size += detail.length;
      check(size <= maxTreeBytes, 'Oversized snapshot');
      details.set(path, hashBlob(detail));
    }
  }
  check(details.size === rows.size, 'Missing snapshot detail');
  return { index, indexOid: hashBlob(bytes), details, size };
}

function retainCachedDetails(tip, snapshot) {
  const files = publicTree(tip);
  const history = git(['log', '--first-parent', `--max-count=${historyDepth}`, '--format=%H %ct', tip])
    .toString()
    .trim()
    .split('\n');
  const cutoff = Date.now() / 1000 - graceSeconds;
  for (const [i, line] of history.entries()) {
    const [commit, timestamp] = line.split(' ');
    const bytes = git(['show', `${commit}:${prefix}index.json`], undefined, MAX_INDEX);
    const index = validateIndex(publicJson(bytes));
    check(
      i !== 0 || Date.parse(index.generatedAt) <= Date.parse(snapshot.index.generatedAt),
      'Snapshot is older than the branch'
    );
    for (const row of index.runs) {
      if (snapshot.details.has(row.detailPath)) continue;
      const oid = files.get(row.detailPath);
      check(oid, 'A cached index points to a missing detail');
      const detail = git(['cat-file', 'blob', oid]);
      checkDetail(detail, row);
      snapshot.size += detail.length;
      check(snapshot.size <= maxTreeBytes, 'Oversized public feed tree');
      snapshot.details.set(row.detailPath, oid);
    }
    // Include the index in effect at the cutoff even if it was published months earlier.
    if (Number(timestamp) <= cutoff) return;
  }
  check(history.length < historyDepth, 'Too many recent feed commits to establish cache grace');
}

function tree(entries) {
  return git(['mktree'], entries.join('\n') + '\n')
    .toString()
    .trim();
}

function prepare(directory, base) {
  const tip = fetchTip(historyDepth);
  check(tip === base, 'Feed branch changed during collection. Reconcile from its new tip.');
  const snapshot = candidate(directory);
  if (tip !== 'absent') retainCachedDetails(tip, snapshot);

  const entries = [`100644 blob ${snapshot.indexOid}\tindex.json`];
  if (snapshot.details.size) {
    const blobs = [...snapshot.details].map(([path, oid]) => `100644 blob ${oid}\t${path.slice('details/'.length)}`);
    entries.push(`040000 tree ${tree(blobs)}\tdetails`);
  }
  const version = tree([`040000 tree ${tree(entries)}\tv1`]);
  const root = tree([`040000 tree ${version}\twallet-e2e`]);
  if (
    tip !== 'absent' &&
    git(['rev-parse', `${tip}^{tree}`])
      .toString()
      .trim() === root
  )
    return tip;
  const parents = tip === 'absent' ? [] : ['-p', tip];
  return git([
    '-c',
    'user.name=github-actions[bot]',
    '-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit-tree',
    root,
    ...parents,
    '-m',
    'Publish wallet swap results'
  ])
    .toString()
    .trim();
}

const [command, directory, base] = process.argv.slice(2);
if (command === 'check' && directory && !base) candidate(directory);
else if (command === 'previous' && directory && !base) console.log(previous(directory));
else if (command === 'prepare' && directory && (base === 'absent' || /^[0-9a-f]{40}$/.test(base)))
  console.log(prepare(directory, base));
else throw new Error('Expected check DIRECTORY, previous DIRECTORY or prepare DIRECTORY BASE');
