import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as collectRunsModule from './collect-runs.mjs';
import { SPENDING_WORKFLOWS, collectRuns, needsRead } from './collect-runs.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('collect-runs module exports only the public runner surface', () => {
  assert.deepEqual(Object.keys(collectRunsModule).sort(), ['SPENDING_WORKFLOWS', 'collectRuns', 'needsRead']);
});

test('SPENDING_WORKFLOWS matches workflows instrumented with ci-funds-snapshot', () => {
  assert.deepEqual(SPENDING_WORKFLOWS, ['e2e-usdcx-live.yml', 'e2e-usdcx.yml']);
  for (const workflow of SPENDING_WORKFLOWS) {
    const content = readFileSync(join(REPO_ROOT, '.github', 'workflows', workflow), 'utf8');
    assert.match(content, /ci-funds-snapshot/);
  }
});

test('needsRead picks completed upstream non-PR main-branch runs not yet in processed', () => {
  const processed = new Set(['10/1']);
  const upstreamMain = {
    status: 'completed',
    conclusion: 'success',
    head_branch: 'main',
    head_repository: { full_name: '0xMiden/wallet' },
    event: 'schedule'
  };
  assert.equal(needsRead({ ...upstreamMain, id: 10, run_attempt: 1 }, processed), false);
  assert.equal(needsRead({ ...upstreamMain, id: 10, run_attempt: 2 }, processed), true);
  assert.equal(needsRead({ ...upstreamMain, id: 11, run_attempt: 1, status: 'in_progress' }, processed), false);
  assert.equal(needsRead({ ...upstreamMain, id: 12, run_attempt: 1, head_branch: 'feature' }, processed), false);
  assert.equal(
    needsRead({ ...upstreamMain, id: 13, run_attempt: 1, head_repository: { full_name: 'fork/wallet' } }, processed),
    false
  );
  assert.equal(needsRead({ ...upstreamMain, id: 14, run_attempt: 1, event: 'pull_request' }, processed), false);
  assert.equal(needsRead({ ...upstreamMain, id: 15, run_attempt: 1, event: 'pull_request_target' }, processed), false);
  assert.equal(needsRead({ ...upstreamMain, id: 16, run_attempt: 1, event: undefined }, processed), false);
  assert.equal(
    needsRead(
      {
        status: 'completed',
        headBranch: 'main',
        head_repository: { full_name: '0xMiden/wallet' },
        event: 'schedule',
        databaseId: 17,
        attempt: 1
      },
      processed
    ),
    false
  );
  assert.equal(needsRead({ ...upstreamMain, id: 18, run_attempt: 1 }, processed, ''), false);
  assert.throws(() => collectRuns({ repo: '', dir: '/tmp/unused', processed }), /--repo is required/);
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
        if (args[0] === 'api') {
          const path = args[1];
          assert.match(path, /branch=main/);
          const ok = {
            status: 'completed',
            conclusion: 'success',
            head_branch: 'main',
            head_repository: { full_name: '0xMiden/wallet' },
            event: 'schedule'
          };
          if (path.includes('empty-wf.yml')) {
            return JSON.stringify({
              workflow_runs: [
                { ...ok, id: 1, run_attempt: 1 },
                { ...ok, id: 2, run_attempt: 1 },
                { ...ok, id: 98, run_attempt: 1, head_repository: { full_name: 'attacker/wallet' } },
                { ...ok, id: 97, run_attempt: 1, event: 'pull_request' },
                { ...ok, id: 99, run_attempt: 1, head_branch: 'unmerged-pr' }
              ]
            });
          }
          if (path.includes('spending-wf.yml')) {
            return JSON.stringify({
              workflow_runs: [
                { ...ok, id: 3, run_attempt: 1 },
                { ...ok, id: 4, run_attempt: 1 }
              ]
            });
          }
          return JSON.stringify({ workflow_runs: [{ ...ok, id: 5, run_attempt: 1 }] });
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
      calls.some(args => args[1] === 'download' && ['97', '98', '99'].includes(args[2])),
      false
    );
    assert.equal(existsSync(join(dir, '1-1')), false);
    assert.equal(existsSync(join(dir, '2-1')), false);
    assert.equal(existsSync(join(dir, '3-1')), true);
    assert.equal(
      calls.some(args => args.some(part => part.includes('after-cap.yml'))),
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
        if (args[0] === 'api') {
          return JSON.stringify({
            workflow_runs: [
              {
                id: 9,
                run_attempt: 1,
                status: 'completed',
                conclusion: 'failure',
                head_branch: 'main',
                head_repository: { full_name: '0xMiden/wallet' },
                event: 'push'
              }
            ]
          });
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
