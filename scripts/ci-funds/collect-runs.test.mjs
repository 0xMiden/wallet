import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SPENDING_WORKFLOWS, collectRuns, needsRead } from './collect-runs.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('SPENDING_WORKFLOWS matches workflows instrumented with ci-funds-snapshot', () => {
  assert.deepEqual(SPENDING_WORKFLOWS, ['e2e-usdcx-live.yml', 'e2e-usdcx.yml']);
  for (const workflow of SPENDING_WORKFLOWS) {
    const content = readFileSync(join(REPO_ROOT, '.github', 'workflows', workflow), 'utf8');
    assert.match(content, /ci-funds-snapshot/);
  }
});

test('needsRead picks completed main-branch runs not yet in processed', () => {
  const processed = new Set(['10/1']);
  assert.equal(needsRead({ databaseId: 10, attempt: 1, status: 'completed', headBranch: 'main' }, processed), false);
  assert.equal(needsRead({ databaseId: 10, attempt: 2, status: 'completed', headBranch: 'main' }, processed), true);
  assert.equal(needsRead({ databaseId: 11, attempt: 1, status: 'in_progress', headBranch: 'main' }, processed), false);
  assert.equal(needsRead({ databaseId: 12, attempt: 1, status: 'completed', headBranch: 'feature' }, processed), false);
});

test('runs without ci-funds artifacts do not exhaust maxDownloads for later workflows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-funds-collect-'));
  try {
    const calls = [];
    const read = collectRuns({
      repo: '0xMiden/wallet',
      dir,
      processed: new Set(),
      workflows: ['empty-wf.yml', 'spending-wf.yml', 'after-cap.yml'],
      maxDownloads: 1,
      log: () => {},
      ghExec: args => {
        calls.push(args);
        if (args[0] === 'run' && args[1] === 'list') {
          const wf = args[args.indexOf('--workflow') + 1];
          assert.equal(args[args.indexOf('--branch') + 1], 'main');
          if (wf === 'empty-wf.yml') {
            return JSON.stringify([
              { databaseId: 1, attempt: 1, status: 'completed', headBranch: 'main' },
              { databaseId: 2, attempt: 1, status: 'completed', headBranch: 'main' },
              { databaseId: 99, attempt: 1, status: 'completed', headBranch: 'unmerged-pr' }
            ]);
          }
          if (wf === 'spending-wf.yml') {
            return JSON.stringify([
              { databaseId: 3, attempt: 1, status: 'completed', headBranch: 'main' },
              { databaseId: 4, attempt: 1, status: 'completed', headBranch: 'main' }
            ]);
          }
          return JSON.stringify([{ databaseId: 5, attempt: 1, status: 'completed', headBranch: 'main' }]);
        }
        if (args[0] === 'run' && args[1] === 'download') {
          const id = args[2];
          if (id === '1' || id === '2') {
            const error = new Error('no matching artifacts');
            error.stderr = 'no artifact matches any of the names or patterns provided';
            throw error;
          }
          return '';
        }
        throw new Error(`unexpected gh args: ${args.join(' ')}`);
      }
    });

    assert.deepEqual(read, ['1/1', '2/1', '3/1']);
    assert.equal(
      calls.some(args => args[1] === 'download' && args[2] === '99'),
      false
    );
    assert.equal(existsSync(join(dir, '1-1')), false);
    assert.equal(existsSync(join(dir, '2-1')), false);
    assert.equal(existsSync(join(dir, '3-1')), true);
    assert.equal(
      calls.some(args => args.includes('after-cap.yml')),
      false
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transient download failures are omitted from read so the next build retries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-funds-retry-'));
  try {
    const read = collectRuns({
      repo: '0xMiden/wallet',
      dir,
      processed: new Set(),
      workflows: ['spending-wf.yml'],
      log: () => {},
      ghExec: args => {
        if (args[1] === 'list') {
          return JSON.stringify([{ databaseId: 9, attempt: 1, status: 'completed', headBranch: 'main' }]);
        }
        const error = new Error('502 Bad Gateway');
        error.stderr = 'HTTP 502: Bad Gateway';
        throw error;
      }
    });
    assert.deepEqual(read, []);
    assert.equal(existsSync(join(dir, '9-1')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
