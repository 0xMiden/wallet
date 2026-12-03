/**
 * @jest-environment node
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { keccak256 } from 'viem';

import {
  type CaliburPin,
  type LocalEvmRelayOptions,
  caliburPinOf,
  caliburRuntime,
  installCalibur,
  pinnedWranglerVersion,
  priceAnswer,
  readWranglerConfig,
  startPriceFixture,
  stopperOf,
  workerFiles
} from './local-evm-relay';

/** Anvil's first dev key: public, and funded only on a local Anvil. */
const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const FEE_RECIPIENT = '0x00000000000000000000000000000000000fee01';
const SERVICE_DIR = path.resolve(__dirname, '../../../services/evm-relay');

const OPTIONS: LocalEvmRelayOptions = {
  rpcUrl: 'http://127.0.0.1:8545',
  chainId: 31337,
  gasMode: 'deduct',
  allowedOrigins: ['chrome-extension://abc'],
  relayerPrivateKey: ANVIL_KEY
};

/** A JSON-RPC stand-in: records each call and answers `eth_getCode` with `code`. */
async function fakeRpc(
  code: string
): Promise<{ url: string; calls: { method: string; params: unknown }[]; close(): Promise<void> }> {
  const calls: { method: string; params: unknown }[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let text = '';
    request.on('data', chunk => {
      text += String(chunk);
    });
    request.on('end', () => {
      const body: unknown = JSON.parse(text);
      const method = typeof body === 'object' && body !== null && 'method' in body ? String(body.method) : '';
      const params = typeof body === 'object' && body !== null && 'params' in body ? body.params : null;
      calls.push({ method, params });
      const result = method === 'eth_getCode' ? code : null;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address: string | AddressInfo | null = server.address();
  const port = address !== null && typeof address !== 'string' ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

describe('the Calibur pin and code', () => {
  it('reads the pin from the committed wrangler.jsonc, and the fixture code has the pinned hash', () => {
    const pin = caliburPinOf(readWranglerConfig());
    expect(pin.address).toMatch(/^0x[0-9a-f]{40}$/);
    expect(pin.domainName).toBe('Calibur');
    expect(keccak256(caliburRuntime())).toBe(pin.runtimeHash);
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

  it('refuses to install code that is not the pinned code, before any RPC request', async () => {
    const rpc = await fakeRpc('0x00');
    try {
      const pin: CaliburPin = { ...caliburPinOf(readWranglerConfig()), runtimeHash: `0x${'00'.repeat(32)}` };
      await expect(installCalibur(rpc.url, pin)).rejects.toThrow('not the pinned runtimeHash');
      expect(rpc.calls).toEqual([]);
    } finally {
      await rpc.close();
    }
  });

  it('installs the code with anvil_setCode and refuses a chain that then holds other code', async () => {
    const pin = caliburPinOf(readWranglerConfig());
    const good = await fakeRpc(caliburRuntime());
    try {
      await installCalibur(good.url, pin);
      expect(good.calls.map(call => call.method)).toEqual(['anvil_setCode', 'eth_getCode']);
      expect(good.calls[0]?.params).toEqual([pin.address, caliburRuntime()]);
    } finally {
      await good.close();
    }
    const other = await fakeRpc('0x6080');
    try {
      await expect(installCalibur(other.url, pin)).rejects.toThrow(`The code at ${pin.address}`);
    } finally {
      await other.close();
    }
  });
});

describe('the generated Worker files', () => {
  const pin = caliburPinOf(readWranglerConfig());
  const committed = readWranglerConfig();

  it('sets the local variables, keeps the bindings and puts only the secrets in .dev.vars', () => {
    const files = workerFiles({ committed, pin, options: OPTIONS, priceFixtureUrl: 'http://127.0.0.1:9100/' });
    expect(files.vars).toEqual({
      ALLOWED_ORIGINS: '["chrome-extension://abc"]',
      DEPLOYMENT_REVISION: 'local-e2e',
      GAS_MODE: 'deduct',
      RELAY_CONFIG: JSON.stringify({ calibur: pin, chains: { '31337': { nativePrice: 'ETHUSDT' } } }),
      PRICE_FIXTURE_URL: 'http://127.0.0.1:9100/'
    });
    expect(files.devVars).toBe(`RELAYER_PRIVATE_KEY=${ANVIL_KEY}\nRPC_URL_31337=http://127.0.0.1:8545\n`);
    expect(files.config.main).toBe(path.join(SERVICE_DIR, 'src/worker.ts'));
    expect(files.config.vars).toEqual(files.vars);
    expect(files.config.ratelimits).toEqual(committed.ratelimits);
    expect(files.config.durable_objects).toEqual(committed.durable_objects);
    expect(files.config.migrations).toEqual(committed.migrations);
    expect(JSON.stringify(files.config)).not.toContain(ANVIL_KEY.slice(2));
  });

  it('names the fee recipient and the chain entry when they are given', () => {
    const token = '0x00000000000000000000000000000000000c0ffe';
    const options: LocalEvmRelayOptions = {
      ...OPTIONS,
      feeRecipient: FEE_RECIPIENT,
      chainEntry: { feeTokens: { [token]: 'USDCUSDT' } }
    };
    const files = workerFiles({ committed, pin, options, priceFixtureUrl: 'http://127.0.0.1:9100/' });
    expect(JSON.parse(files.vars.RELAY_CONFIG ?? '')).toEqual({
      calibur: pin,
      feeRecipient: FEE_RECIPIENT,
      chains: { '31337': { nativePrice: 'ETHUSDT', feeTokens: { [token]: 'USDCUSDT' } } }
    });
  });

  it('refuses a secret that .dev.vars cannot hold as written', () => {
    const options: LocalEvmRelayOptions = { ...OPTIONS, rpcUrl: 'http://127.0.0.1:8545/#x' };
    expect(() => workerFiles({ committed, pin, options, priceFixtureUrl: 'http://127.0.0.1:9100/' })).toThrow(
      'RPC_URL_31337'
    );
  });
});

describe('the price fixture', () => {
  it('answers a symbol by its own entry or by its base asset, and leaves out the rest', () => {
    expect(priceAnswer({ ETH: '3000', BTCUSDT: '90000' }, ['ETHUSDT', 'BTCUSDT', 'USDCUSDT', 'ETHUSDC'])).toEqual([
      { symbol: 'ETHUSDT', price: '3000' },
      { symbol: 'BTCUSDT', price: '90000' },
      { symbol: 'ETHUSDC', price: '3000' }
    ]);
  });

  it('serves the Binance ticker form, takes new prices and refuses a request without symbols', async () => {
    const fixture = await startPriceFixture({ ETH: '3000', USDC: '1' });
    try {
      expect(fixture.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      const query = `?symbols=${encodeURIComponent('["ETHUSDT","USDCUSDT","FOOUSDT"]')}`;
      const first = await fetch(`${fixture.url}${query}`);
      expect(first.status).toBe(200);
      await expect(first.json()).resolves.toEqual([
        { symbol: 'ETHUSDT', price: '3000' },
        { symbol: 'USDCUSDT', price: '1' }
      ]);
      fixture.setPrices({ ETH: '2500' });
      await expect((await fetch(`${fixture.url}${query}`)).json()).resolves.toEqual([
        { symbol: 'ETHUSDT', price: '2500' }
      ]);
      fixture.setPrices({});
      await expect((await fetch(`${fixture.url}${query}`)).json()).resolves.toEqual([]);
      expect((await fetch(fixture.url)).status).toBe(400);
      expect((await fetch(`${fixture.url}?symbols=ETHUSDT`)).status).toBe(400);
      expect(fixture.requests).toHaveLength(5);
    } finally {
      await fixture.close();
    }
  });
});

describe('stop', () => {
  function sleeper(): ChildProcess {
    return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  }

  it('ends the process group, closes the fixture and removes the folder, and is safe to call twice', async () => {
    const fixture = await startPriceFixture();
    const tempDir = mkdtempSync(path.join(tmpdir(), 'local-evm-relay-test-'));
    const child = sleeper();
    await new Promise<void>(resolve => child.once('spawn', () => resolve()));
    const stop = stopperOf({ child: () => child, fixture, tempDir });
    const first = stop();
    const second = stop();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    await stop();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(existsSync(tempDir)).toBe(false);
    await expect(fetch(fixture.url)).rejects.toThrow();
  });

  it('stops with no Worker process', async () => {
    const fixture = await startPriceFixture();
    const tempDir = mkdtempSync(path.join(tmpdir(), 'local-evm-relay-test-'));
    const stop = stopperOf({ child: () => null, fixture, tempDir });
    await stop();
    await stop();
    expect(existsSync(tempDir)).toBe(false);
  });
});
