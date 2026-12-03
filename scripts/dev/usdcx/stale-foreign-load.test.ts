/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const preload = join(__dirname, 'stale-foreign-load-sdk-preload.mjs');
const script = join(__dirname, 'stale-foreign-load.mjs');

function runDiagnostic(overrides: Record<string, string>, bootstrap?: string, sharedHome?: string) {
  const home = sharedHome ?? mkdtempSync(join(tmpdir(), 'wallet-stale-foreign-load-'));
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
    if (!sharedHome) rmSync(home, { recursive: true, force: true });
  }
}

it('boots the fake SDK when the synchronous module hook is unavailable', () => {
  const result = runDiagnostic(
    { STALE_FOREIGN_LOAD_FAKE: 'complete' },
    `
    const moduleApi = require('node:module');
    if (typeof moduleApi.registerHooks === 'function') {
      moduleApi.registerHooks = undefined;
      moduleApi.syncBuiltinESMExports();
    }
  `
  );

  expect(result).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('RESULT: each step gave the expected result'),
    stderr: expect.not.stringMatching(
      /registerHooks is not a function|does not provide an export named 'registerHooks'/
    ),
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

it('gives independent invocations at one mocked time different owned store names', () => {
  const home = mkdtempSync(join(tmpdir(), 'wallet-stale-foreign-load-'));
  const removedStores = join(home, 'removed-stores');
  const bootstrap = `
    Date.now = () => 1700000000000;
    const fs = require('node:fs');
    const { basename } = require('node:path');
    const remove = fs.rmSync;
    fs.rmSync = (path, options) => {
      remove(path, options);
      fs.appendFileSync(process.env.STALE_FOREIGN_LOAD_RM_TRACE, basename(path) + '\\n');
    };
    require('node:module').syncBuiltinESMExports();
  `;

  try {
    const overrides = { STALE_FOREIGN_LOAD_RM_TRACE: removedStores };
    const first = runDiagnostic(overrides, bootstrap, home);
    const second = runDiagnostic(overrides, bootstrap, home);
    expect(first).toMatchObject({ status: 1, stderr: expect.stringContaining('sync refused'), stores: [] });
    expect(second).toMatchObject({ status: 1, stderr: expect.stringContaining('sync refused'), stores: [] });

    const names = readFileSync(removedStores, 'utf8').trimEnd().split('\n');
    expect(names).toHaveLength(2);
    expect(names[0]).not.toBe(names[1]);

    const explicit = runDiagnostic({ ...overrides, STORE: 'kept-store' }, bootstrap, home);
    expect(explicit.stores).toEqual(['kept-store']);
    expect(readFileSync(removedStores, 'utf8').trimEnd().split('\n')).toEqual(names);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('accepts a pruned stale call at measured lag 55 when the request was 45', () => {
  const result = runDiagnostic({ STALE_BLOCKS: '45', STALE_FOREIGN_LOAD_FAKE: 'complete' });

  expect(result).toMatchObject({
    status: 0,
    stdout: expect.stringContaining('RESULT: each step gave the expected result')
  });
});

it.each<[string, string, string, number, string]>([
  ['keeps a measured lag of 45 as a passing stale call', '45', '1', 0, '45 blocks behind the tip'],
  ['accepts a pruned stale call at measured lag 49 when the request was 45', '49', '0', 0, 'the cause is a block'],
  ['reports measured lag 46 as inconclusive when the call passes', '46', '1', 1, 'inconclusive: measured lag 46'],
  ['reports measured lag 48 as inconclusive when the call is pruned', '48', '0', 1, 'inconclusive: measured lag 48']
])('%s', (_name, behind, stalePasses, status, message) => {
  const result = runDiagnostic({
    STALE_BLOCKS: '45',
    STALE_FOREIGN_LOAD_FAKE: 'complete',
    STALE_FOREIGN_LOAD_BEHIND: behind,
    STALE_FOREIGN_LOAD_STALE_PASSES: stalePasses
  });

  expect(result).toMatchObject({ status, stdout: expect.stringContaining(message) });
});
