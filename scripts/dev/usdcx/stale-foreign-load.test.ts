/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const preload = join(__dirname, 'stale-foreign-load-sdk-preload.mjs');
const script = join(__dirname, 'stale-foreign-load.mjs');

function runDiagnostic(overrides: Record<string, string>, bootstrap?: string) {
  const home = mkdtempSync(join(tmpdir(), 'wallet-stale-foreign-load-'));
  const traceFile = join(home, 'sdk-trace');
  const storesDir = join(home, '.miden', 'stores');

  try {
    const nodeArgs: string[] = [];
    if (bootstrap) {
      const bootstrapPath = join(home, 'bootstrap.cjs');
      writeFileSync(bootstrapPath, bootstrap);
      nodeArgs.push('--require', bootstrapPath);
    }
    const result = spawnSync(process.execPath, [...nodeArgs, '--import', preload, script], {
      env: {
        ...overrides,
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        STALE_FOREIGN_LOAD_TRACE: traceFile
      },
      encoding: 'utf8',
      timeout: 5000
    });

    if (result.error) throw result.error;
    return {
      stderr: result.stderr,
      stdout: result.stdout,
      status: result.status,
      trace: existsSync(traceFile) ? readFileSync(traceFile, 'utf8') : '',
      stores: existsSync(storesDir) ? readdirSync(storesDir) : []
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

it('boots the fake SDK when the synchronous module hook is unavailable', () => {
  const result = runDiagnostic({ STALE_FOREIGN_LOAD_FAKE: 'complete' }, `
    const moduleApi = require('node:module');
    if (typeof moduleApi.registerHooks === 'function') {
      moduleApi.registerHooks = undefined;
      moduleApi.syncBuiltinESMExports();
    }
  `);

  expect(result).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('RESULT: each step gave the expected result'),
    stderr: expect.not.stringMatching(/registerHooks is not a function|does not provide an export named 'registerHooks'/),
    trace: expect.stringContaining('MidenClient.create')
  });
});

it('rejects a non-finite STALE_BLOCKS before creating the Miden client', () => {
  const { trace, status, stderr } = runDiagnostic({ STALE_BLOCKS: 'nope' });

  expect(trace).not.toContain('MidenClient.create');
  expect(trace).not.toContain('RpcClient');
  expect(status).toBe(1);
  expect(stderr).toContain('STALE_BLOCKS must be a finite number');
  expect(stderr).not.toContain('nope');
});

it('does not write the raw custom RPC URL to stdout', () => {
  const rpc = 'https://user:secret@rpc.example/db?token=abc#frag';
  const { stdout, status } = runDiagnostic({ RPC: rpc, STALE_FOREIGN_LOAD_FAKE: 'complete' });

  expect(stdout).not.toContain(rpc);
  expect(stdout).not.toContain('user:secret');
  expect(stdout).not.toContain('token=abc');
  expect(stdout).toContain('https://rpc.example');
  expect(status).toBe(0);
});

it('removes an owned scratch store when sync rejects and keeps an explicit STORE', () => {
  const owned = runDiagnostic({ STALE_BLOCKS: '55' });
  const explicit = runDiagnostic({ STALE_BLOCKS: '55', STORE: 'kept-store' });

  const ownedLeft = owned.stores.filter(name => name.startsWith('stale-foreign-load-'));
  const explicitRemains = explicit.stores.includes('kept-store');
  expect({ ownedLeft, explicitRemains }).toEqual({ ownedLeft: [], explicitRemains: true });
  expect(owned.status).toBe(1);
  expect(explicit.status).toBe(1);
  expect(owned.stderr).toContain('sync refused');
  expect(explicit.stderr).toContain('sync refused');
});
