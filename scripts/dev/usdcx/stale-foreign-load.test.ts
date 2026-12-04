/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const driver = join(__dirname, 'stale-foreign-load-driver.mjs');

function runDiagnostic(overrides: Record<string, string>, sharedHome?: string) {
  const home = sharedHome ?? mkdtempSync(join(tmpdir(), 'wallet-stale-foreign-load-'));
  const traceFile = join(home, 'sdk-trace');
  const storesDir = join(home, '.miden', 'stores');

  try {
    const result = spawnSync(process.execPath, [driver], {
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

it('gives independent invocations distinct UUID-backed scratch store names', () => {
  const home = mkdtempSync(join(tmpdir(), 'wallet-stale-foreign-load-'));

  try {
    const first = runDiagnostic({}, home);
    const second = runDiagnostic({}, home);
    expect(first).toMatchObject({ status: 1, stderr: expect.stringContaining('sync refused'), stores: [] });
    expect(second).toMatchObject({ status: 1, stderr: expect.stringContaining('sync refused'), stores: [] });

    const uuidName = /^store:stale-foreign-load-\d+-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
    const names = second.trace.split('\n').filter(line => line.startsWith('store:'));
    expect(names).toHaveLength(2);
    expect(names[0]).toMatch(uuidName);
    expect(names[1]).toMatch(uuidName);
    expect(names[0]).not.toBe(names[1]);

    const explicit = runDiagnostic({ STORE: 'kept-store' }, home);
    expect(explicit.trace).toContain('store:kept-store');
    expect(explicit.stores).toEqual(['kept-store']);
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
