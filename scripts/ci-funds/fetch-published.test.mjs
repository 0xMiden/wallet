import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { fetchPublished } from './fetch-published.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'ci-funds-fetch-'));
}

describe('fetchPublished', () => {
  it('writes the output file on HTTP 200 with a valid JSON object', async () => {
    const dir = makeTempDir();
    try {
      const out = join(dir, 'nested', 'data.json');
      const body = '{"schema":1,"runs":[]}';
      const result = await fetchPublished({
        out,
        fetchImpl: async () => new Response(body, { status: 200 }),
        retryDelayMs: 0
      });
      assert.deepEqual(result, { status: 200, written: true });
      assert.equal(readFileSync(out, 'utf8'), body);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects without writing on HTTP 200 with invalid or non-object JSON', async () => {
    const dir = makeTempDir();
    try {
      const out = join(dir, 'data.json');
      await assert.rejects(
        () =>
          fetchPublished({
            out,
            fetchImpl: async () => new Response('{broken', { status: 200 }),
            retryDelayMs: 0
          }),
        /not valid JSON/
      );
      await assert.rejects(
        () =>
          fetchPublished({
            out,
            fetchImpl: async () => new Response('[]', { status: 200 }),
            retryDelayMs: 0
          }),
        /must be a JSON object/
      );
      assert.equal(existsSync(out), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows explicit HTTP 404 without writing an output file', async () => {
    const dir = makeTempDir();
    try {
      const out = join(dir, 'data.json');
      const logs = [];
      const result = await fetchPublished({
        out,
        fetchImpl: async () => new Response('Not Found', { status: 404 }),
        retryDelayMs: 0,
        log: line => logs.push(line)
      });
      assert.deepEqual(result, { status: 404, written: false });
      assert.equal(existsSync(out), false);
      assert.match(logs[0], /No published CI funds data yet/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries transient HTTP 5xx and rejects after exhausted attempts without writing', async () => {
    const dir = makeTempDir();
    try {
      const out = join(dir, 'data.json');
      let calls = 0;
      const result = await fetchPublished({
        out,
        attempts: 2,
        retryDelayMs: 0,
        fetchImpl: async () => {
          calls++;
          return calls === 1 ? new Response('down', { status: 503 }) : new Response('{"schema":1}', { status: 200 });
        }
      });
      assert.equal(calls, 2);
      assert.deepEqual(result, { status: 200, written: true });

      const outFail = join(dir, 'fail.json');
      await assert.rejects(
        () =>
          fetchPublished({
            out: outFail,
            attempts: 2,
            retryDelayMs: 0,
            fetchImpl: async () => new Response('down', { status: 503 })
          }),
        /HTTP 503/
      );
      assert.equal(existsSync(outFail), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts stalled requests via AbortController on timeout and rejects', async () => {
    const dir = makeTempDir();
    try {
      const out = join(dir, 'data.json');
      let aborted = false;
      await assert.rejects(
        () =>
          fetchPublished({
            out,
            timeoutMs: 20,
            attempts: 1,
            retryDelayMs: 0,
            fetchImpl: (_url, init) =>
              new Promise((_, reject) => {
                init?.signal?.addEventListener('abort', () => {
                  aborted = true;
                  reject(init.signal.reason);
                });
              })
          }),
        /Timed out after 20 ms/
      );
      assert.equal(aborted, true);
      assert.equal(existsSync(out), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
