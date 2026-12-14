import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fetchPublished } from './fetch-published.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PAGES_WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/pages.yml');

function extractWorkflowStepRun(workflowText, stepName) {
  const lines = workflowText.split('\n');
  const stepHeader = `- name: ${stepName}`;
  const stepIndex = lines.findIndex(line => line.trim() === stepHeader);
  assert.notEqual(stepIndex, -1, `missing workflow step: ${stepName}`);
  let runLineIndex = -1;
  for (let i = stepIndex + 1; i < lines.length; i++) {
    if (/^\s*- name:\s/.test(lines[i])) break;
    if (/^\s*run:\s*\|/.test(lines[i])) {
      runLineIndex = i;
      break;
    }
  }
  assert.notEqual(runLineIndex, -1, `missing multiline run block for step: ${stepName}`);
  const runIndent = lines[runLineIndex].match(/^(\s*)/)[1].length;
  const body = [];
  for (let i = runLineIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= runIndent) break;
    body.push(line.slice(runIndent + 2));
  }
  return body.join('\n');
}

function setupWorkflowWorkspace(dir, { mockFetchStatus = '200' } = {}) {
  cpSync(resolve(REPO_ROOT, 'tools/ci-funds/static'), join(dir, 'tools/ci-funds/static'), { recursive: true });
  mkdirSync(join(dir, 'scripts/ci-funds'), { recursive: true });
  mkdirSync(join(dir, '_ci_funds/runs'), { recursive: true });
  writeFileSync(
    join(dir, 'scripts/ci-funds/build-data.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const out = process.argv[process.argv.indexOf('--out') + 1];
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, '{"schema":1}');
`
  );
  const realFetchUrl = pathToFileURL(resolve(REPO_ROOT, 'scripts/ci-funds/fetch-published.mjs')).href;
  writeFileSync(
    join(dir, 'scripts/ci-funds/fetch-published.mjs'),
    `import { fetchPublished } from ${JSON.stringify(realFetchUrl)};
const out = process.argv[process.argv.indexOf('--out') + 1];
const url = process.argv[process.argv.indexOf('--url') + 1];
const status = Number(${JSON.stringify(mockFetchStatus)});
const body = status === 200 ? '{"schema":1}' : 'error';
await fetchPublished({
  url,
  out,
  attempts: 1,
  retryDelayMs: 0,
  log: () => {},
  fetchImpl: async () => new Response(body, { status })
});
`
  );
}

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

  it('does not create the output parent directory on HTTP 404', async () => {
    const dir = makeTempDir();
    try {
      const parent = join(dir, 'missing-parent');
      const out = join(parent, 'data.json');
      const result = await fetchPublished({
        out,
        fetchImpl: async () => new Response('Not Found', { status: 404 }),
        retryDelayMs: 0,
        log: () => {}
      });
      assert.deepEqual(result, { status: 404, written: false });
      assert.equal(existsSync(parent), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('pages.yml ci-funds publishing', () => {
  it('excludes test files from Build the page output', () => {
    const pagesYml = readFileSync(PAGES_WORKFLOW_PATH, 'utf8');
    const script = extractWorkflowStepRun(pagesYml, 'Build the page');
    const dir = makeTempDir();
    try {
      setupWorkflowWorkspace(dir);
      execFileSync('bash', ['-euo', 'pipefail', '-c', script], { cwd: dir });
      assert.equal(existsSync(join(dir, '_ci_funds/site/index.html')), true);
      assert.equal(existsSync(join(dir, '_ci_funds/site/app.js')), true);
      assert.equal(existsSync(join(dir, '_ci_funds/site/style.css')), true);
      assert.equal(existsSync(join(dir, '_ci_funds/site/data.json')), true);
      assert.equal(existsSync(join(dir, '_ci_funds/site/app.test.mjs')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gates build-and-deploy fallback _site/ci-funds on data.json and excludes test files', () => {
    const pagesYml = readFileSync(PAGES_WORKFLOW_PATH, 'utf8');
    assert.doesNotMatch(pagesYml, /with no \/ci-funds\/ this time/);
    assert.match(pagesYml, /keeps previously published \/ci-funds\/ data if available/);
    assert.match(
      pagesYml,
      /build-and-deploy:\n\s+needs:\s*ci-funds(?:\n\s+#[^\n]*)*\n\s+if:\s*\$\{\{\s*always\(\)\s*&&\s*!cancelled\(\)\s*&&/
    );

    const script = extractWorkflowStepRun(pagesYml, 'Keep the published CI funds data when ci-funds did not run');

    const dir404 = makeTempDir();
    try {
      setupWorkflowWorkspace(dir404, { mockFetchStatus: '404' });
      execFileSync('bash', ['-euo', 'pipefail', '-c', script], { cwd: dir404 });
      assert.equal(existsSync(join(dir404, '_site/ci-funds')), false);
      assert.equal(existsSync(join(dir404, '_ci_funds_published')), false);
    } finally {
      rmSync(dir404, { recursive: true, force: true });
    }

    const dir200 = makeTempDir();
    try {
      setupWorkflowWorkspace(dir200, { mockFetchStatus: '200' });
      execFileSync('bash', ['-euo', 'pipefail', '-c', script], { cwd: dir200 });
      assert.equal(existsSync(join(dir200, '_site/ci-funds/index.html')), true);
      assert.equal(existsSync(join(dir200, '_site/ci-funds/app.js')), true);
      assert.equal(existsSync(join(dir200, '_site/ci-funds/style.css')), true);
      assert.equal(readFileSync(join(dir200, '_site/ci-funds/data.json'), 'utf8'), '{"schema":1}');
      assert.equal(existsSync(join(dir200, '_site/ci-funds/app.test.mjs')), false);
      assert.equal(existsSync(join(dir200, '_ci_funds_published')), false);
    } finally {
      rmSync(dir200, { recursive: true, force: true });
    }

    const dir503 = makeTempDir();
    try {
      setupWorkflowWorkspace(dir503, { mockFetchStatus: '503' });
      assert.throws(() => execFileSync('bash', ['-euo', 'pipefail', '-c', script], { cwd: dir503, stdio: 'pipe' }));
      assert.equal(existsSync(join(dir503, '_site/ci-funds')), false);
    } finally {
      rmSync(dir503, { recursive: true, force: true });
    }
  });
});
