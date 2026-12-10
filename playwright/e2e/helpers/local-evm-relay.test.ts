/**
 * @jest-environment node
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  type LocalEvmRelayOptions,
  caliburPinOf,
  childEnv,
  pinnedWranglerVersion,
  readWranglerConfig,
  redact,
  servesChain,
  stopperOf,
  workerFiles
} from './local-evm-relay';

/** Anvil's first dev key: public, and funded on no real network. */
const PUBLIC_TEST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const RPC_URL = 'https://sepolia.rpc.example/v2/abcdef0123456789';
const SERVICE_DIR = path.resolve(__dirname, '../../../services/evm-relay');

const OPTIONS: LocalEvmRelayOptions = {
  rpcUrl: RPC_URL,
  chainId: 11155111,
  gasMode: 'deduct',
  allowedOrigins: ['chrome-extension://abc'],
  relayerPrivateKey: PUBLIC_TEST_KEY
};

describe('the committed service files', () => {
  it('reads the Calibur pin from the committed wrangler.jsonc', () => {
    const pin = caliburPinOf(readWranglerConfig());
    expect(pin.address).toMatch(/^0x[0-9a-f]{40}$/);
    expect(pin.runtimeHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(pin.domainName).toBe('Calibur');
  });

  it('reads the Wrangler version that the service pins', () => {
    expect(pinnedWranglerVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('refuses a config without a valid pin', () => {
    expect(() => caliburPinOf({ vars: {} })).toThrow('no vars.RELAY_CONFIG');
    expect(() => caliburPinOf({ vars: { RELAY_CONFIG: '{}' } })).toThrow('no calibur pin');
    const pin = { address: '0x12', runtimeHash: `0x${'ab'.repeat(32)}`, domainName: 'C', domainVersion: '1' };
    expect(() => caliburPinOf({ vars: { RELAY_CONFIG: JSON.stringify({ calibur: pin }) } })).toThrow('address');
  });
});

describe('the generated Worker files', () => {
  const committed = readWranglerConfig();
  const committedVars = committed.vars;
  const relayConfig =
    typeof committedVars === 'object' && committedVars !== null && 'RELAY_CONFIG' in committedVars
      ? committedVars.RELAY_CONFIG
      : undefined;

  it('sets the local variables, keeps the committed RELAY_CONFIG and bindings, and puts the secrets in .dev.vars', () => {
    const files = workerFiles({ committed, options: OPTIONS });
    expect(files.vars).toEqual({
      ALLOWED_ORIGINS: '["chrome-extension://abc"]',
      DEPLOYMENT_REVISION: 'local-e2e',
      GAS_MODE: 'deduct',
      RELAY_CONFIG: relayConfig
    });
    expect(files.devVars).toBe(`RELAYER_PRIVATE_KEY=${PUBLIC_TEST_KEY}\nRPC_URL_11155111=${RPC_URL}\n`);
    expect(files.config.main).toBe(path.join(SERVICE_DIR, 'src/worker.ts'));
    expect(files.config.vars).toEqual(files.vars);
    expect(files.config.ratelimits).toEqual(committed.ratelimits);
    expect(files.config.durable_objects).toEqual(committed.durable_objects);
    expect(files.config.migrations).toEqual(committed.migrations);
    const config = JSON.stringify(files.config);
    expect(config).not.toContain(PUBLIC_TEST_KEY.slice(2));
    expect(config).not.toContain(RPC_URL);
  });

  const refused: [string, Partial<LocalEvmRelayOptions>, string][] = [
    ['an RPC URL with a fragment', { rpcUrl: `${RPC_URL}#x` }, 'RPC_URL_11155111'],
    ['an empty RPC URL', { rpcUrl: '' }, 'RPC_URL_11155111'],
    ['a key with white space', { relayerPrivateKey: `${PUBLIC_TEST_KEY} ` }, 'RELAYER_PRIVATE_KEY']
  ];

  it.each(refused)('refuses %s, and the error names only the variable', (_name, change, variable) => {
    const options = { ...OPTIONS, ...change };
    let message = '';
    try {
      workerFiles({ committed, options });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(variable);
    expect(message).not.toContain(PUBLIC_TEST_KEY.slice(2));
    expect(message).not.toContain('abcdef0123456789');
  });
});

describe('secret handling', () => {
  it('replaces the key, with and without 0x, and the RPC URL in a log text', () => {
    const text = `key ${PUBLIC_TEST_KEY} bare ${PUBLIC_TEST_KEY.slice(2)} url ${RPC_URL}/x`;
    const result = redact(text, [PUBLIC_TEST_KEY, RPC_URL]);
    expect(result).toBe('key [redacted] bare [redacted] url [redacted]/x');
  });

  it('leaves out of the Worker environment each entry that holds a secret', () => {
    const env = childEnv(
      { PATH: '/bin', RELAY_KEY: PUBLIC_TEST_KEY, BARE: PUBLIC_TEST_KEY.slice(2), RPC: RPC_URL, OTHER: 'x' },
      [PUBLIC_TEST_KEY, RPC_URL],
      { NO_COLOR: '1' }
    );
    expect(env).toEqual({ PATH: '/bin', OTHER: 'x', NO_COLOR: '1' });
  });

  it('matches a hex key in any letter case', () => {
    // The fixture passes the key in lower case; the environment can hold it as the secret store has it.
    const upper = `0x${PUBLIC_TEST_KEY.slice(2).toUpperCase()}`;
    const env = childEnv({ PATH: '/bin', RELAY_KEY: upper, BARE: upper.slice(2) }, [PUBLIC_TEST_KEY], {});
    expect(env).toEqual({ PATH: '/bin' });
    expect(redact(`key ${upper} bare ${upper.slice(2)}`, [PUBLIC_TEST_KEY])).toBe('key [redacted] bare [redacted]');
  });
});

describe('stop', () => {
  function sleeper(): ChildProcess {
    return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  }

  it('ends the process group and removes the folder, and is safe to call twice', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'local-evm-relay-test-'));
    const child = sleeper();
    await new Promise<void>(resolve => child.once('spawn', () => resolve()));
    const stop = stopperOf({ child: () => child, tempDir });
    const first = stop();
    const second = stop();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    await stop();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(existsSync(tempDir)).toBe(false);
  });

  it('stops with no Worker process', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'local-evm-relay-test-'));
    const stop = stopperOf({ child: () => null, tempDir });
    await stop();
    await stop();
    expect(existsSync(tempDir)).toBe(false);
  });
});

describe('servesChain', () => {
  const executor = '0x1111111111111111111111111111111111111111';

  it('reads /v1/chains with the wallet parser', () => {
    expect(servesChain({ mode: 'deduct', executor, chains: [1, 11155111] }, 11155111)).toBe(true);
    expect(servesChain({ mode: 'deduct', executor, chains: [1] }, 11155111)).toBe(false);
  });

  it('is not ready on an answer the wallet refuses', () => {
    // The wallet refuses a chain list that is not strictly ascending, so the suite must not start on it.
    expect(servesChain({ mode: 'deduct', executor, chains: [11155111, 1] }, 11155111)).toBe(false);
    expect(servesChain({ chains: [11155111] }, 11155111)).toBe(false);
  });
});
