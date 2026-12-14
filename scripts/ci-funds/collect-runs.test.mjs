import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { collectRuns, needsRead } from './collect-runs.mjs';

test('needsRead picks completed runs not yet in processed', () => {
  const processed = new Set(['10/1']);
  assert.equal(needsRead({ databaseId: 10, attempt: 1, status: 'completed' }, processed), false);
  assert.equal(needsRead({ databaseId: 10, attempt: 2, status: 'completed' }, processed), true);
  assert.equal(needsRead({ databaseId: 11, attempt: 1, status: 'in_progress' }, processed), false);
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
          if (wf === 'empty-wf.yml') {
            return JSON.stringify([
              { databaseId: 1, attempt: 1, status: 'completed' },
              { databaseId: 2, attempt: 1, status: 'completed' }
            ]);
          }
          if (wf === 'spending-wf.yml') {
            return JSON.stringify([
              { databaseId: 3, attempt: 1, status: 'completed' },
              { databaseId: 4, attempt: 1, status: 'completed' }
            ]);
          }
          return JSON.stringify([{ databaseId: 5, attempt: 1, status: 'completed' }]);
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
          return JSON.stringify([{ databaseId: 9, attempt: 1, status: 'completed' }]);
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
