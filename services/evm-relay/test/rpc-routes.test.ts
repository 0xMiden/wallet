/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  BASE_URL,
  CALIBUR_ADDRESS,
  CALIBUR_PIN,
  TARGET,
  TEST_EXECUTOR,
  TEST_RPC_URL,
  USDC,
  bodyOf,
  chainEntry,
  createHarness,
  relayConfigOf,
  send,
  type Harness
} from './harness';
import { batchNonceOf, batchTypedData, type BatchCall, type BatchEnvelope } from '../../../src/lib/evm-relay/batch';
import { CONTROL_CACHE_MS } from '../src/admin/contract';
import { deductProblemOf } from '../src/gas-mode';
import { handleRequest } from '../src/index';
import { envInEffect } from '../src/rpc-settings';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const USER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const EVM: Hex = `0x${USER.address.slice(2).toLowerCase()}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;
const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };
const OPERATOR = 'operator@miden.team';
/** Optimism (10) has no secret: only the dashboard can serve it. Base (8453) has its secret. */
const DASH_CHAIN = 10;
const DASH_URL = 'https://dash.example/v2/dash-secret-key';
const CONFIG = relayConfigOf({ '8453': chainEntry(), '10': chainEntry() });
const CALLS: BatchCall[] = [
  { to: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 5n] }) },
  { to: TARGET, value: 0n, data: '0xcafe0001' }
];

function wire(calls: readonly BatchCall[]): Record<string, string>[] {
  return calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data }));
}

/** A sponsor relay body of the chain, signed over CALLS. */
async function relayBody(chainId: number): Promise<Record<string, unknown>> {
  const envelope: BatchEnvelope = {
    chainId,
    evmAddress: EVM,
    executor: TEST_EXECUTOR,
    batchNonce: batchNonceOf(7n),
    salt: SALT,
    deadline: BigInt(NOW_S + 600)
  };
  const signature = await USER.signTypedData(batchTypedData(CALIBUR_PIN, envelope, CALLS));
  return {
    chainId,
    evmAddress: EVM,
    calls: wire(CALLS),
    batchNonce: envelope.batchNonce.toString(),
    salt: SALT,
    deadline: NOW_S + 600,
    signature
  };
}

function quoteBody(chainId: number): Record<string, unknown> {
  return { chainId, evmAddress: EVM, calls: wire(CALLS), feeToken: USDC };
}

function harnessFor(gasMode: 'sponsor' | 'deduct' = 'sponsor'): Harness {
  return createHarness({ gasMode, relayConfig: CONFIG, chains: [8453] });
}

/** Set a dashboard endpoint in the settings only: the cache of the harness reads it on the next request. */
function setEndpoint(harness: Harness, chainId: number, url: string | null): void {
  harness.senders.settingsStore.setRpc({ chainId, url, operator: OPERATOR, deployHost: null });
}

function post(harness: Harness, path: string, body: unknown): Promise<Response> {
  return send(harness, path, { method: 'POST', body: JSON.stringify(body), headers: CALLER });
}

function account(harness: Harness, chainId: number): Promise<Response> {
  return send(harness, `/v1/account?chainId=${chainId}&address=${EVM}`, { headers: CALLER });
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the public routes on a chain that only the dashboard serves', () => {
  it('serves no such chain before the setting', async () => {
    const harness = harnessFor();
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ chains: [8453] });
    expect((await bodyOf(await account(harness, DASH_CHAIN))).error).toBe('unsupported_chain');
  });

  it('lists the chain and reads it on GET /v1/chains and GET /v1/account', async () => {
    const harness = harnessFor();
    setEndpoint(harness, DASH_CHAIN, DASH_URL);
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toEqual({
      mode: 'sponsor',
      executor: TEST_EXECUTOR,
      chains: [DASH_CHAIN, 8453]
    });
    expect((await account(harness, DASH_CHAIN)).status).toBe(200);
    expect(harness.reader.calls.map(call => call.chainId)).toEqual([DASH_CHAIN]);
    // One settings read serves both requests.
    expect(harness.senders.settingsReads).toBe(1);
  });

  it.each(['/v1/quote', '/v1/estimate'])('answers %s in deduct mode', async path => {
    const harness = harnessFor('deduct');
    setEndpoint(harness, DASH_CHAIN, DASH_URL);
    const response = await post(harness, path, quoteBody(DASH_CHAIN));
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toMatchObject({ chainId: DASH_CHAIN, token: USDC });
    expect(harness.reader.quoteCalls.map(call => call.chainId)).toEqual([DASH_CHAIN]);
  });

  it('takes a relay on POST /v1/relay and finds it on GET /v1/relay/{id}', async () => {
    const harness = harnessFor();
    setEndpoint(harness, DASH_CHAIN, DASH_URL);
    const relayed = await post(harness, '/v1/relay', await relayBody(DASH_CHAIN));
    expect(relayed.status).toBe(200);
    const job = await bodyOf(relayed);
    expect(harness.senders.rows(DASH_CHAIN)).toHaveLength(1);
    expect(harness.senders.broadcasts.map(broadcast => broadcast.chainId)).toEqual([DASH_CHAIN]);
    const id = String(job.id);
    await expect(bodyOf(await send(harness, `/v1/relay/${id}`, { headers: CALLER }))).resolves.toEqual(job);
    const scoped = await send(harness, `/v1/relay/${id}?chainId=${DASH_CHAIN}`, { headers: CALLER });
    await expect(bodyOf(scoped)).resolves.toEqual(job);
  });

  it('stops the chain once the endpoint is removed, at the latest when the cache expires', async () => {
    const harness = harnessFor();
    setEndpoint(harness, DASH_CHAIN, DASH_URL);
    expect((await account(harness, DASH_CHAIN)).status).toBe(200);
    setEndpoint(harness, DASH_CHAIN, null);
    harness.clock.now += CONTROL_CACHE_MS;
    expect((await bodyOf(await account(harness, DASH_CHAIN))).error).toBe('unsupported_chain');
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ chains: [8453] });
  });

  it('answers 503 with no settings and no earlier value, and /healthz makes no settings read', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor();
    harness.senders.settingsError = new Error('The Durable Object does not answer.');
    for (const path of ['/v1/chains', `/v1/account?chainId=8453&address=${EVM}`, `/v1/relay/0x${'ab'.repeat(32)}`]) {
      const response = await send(harness, path, { headers: CALLER });
      expect(response.status).toBe(503);
      await expect(bodyOf(response)).resolves.toMatchObject({ error: 'service_unavailable' });
    }
    const reads = harness.senders.settingsReads;
    expect((await send(harness, '/healthz')).status).toBe(200);
    expect(harness.senders.settingsReads).toBe(reads);
  });
});

describe('the endpoint that each public route uses', () => {
  /** Send a request with the RPC reader of the Worker (no fake reader) and record the URL of each fetch. */
  async function sendLive(harness: Harness, path: string, init: RequestInit = {}): Promise<Response> {
    const request = new Request(`${BASE_URL}${path}`, { ...init, headers: { ...CALLER, ...init.headers } });
    return handleRequest(
      request,
      harness.env,
      null,
      harness.senders.directory,
      harness.prices,
      {},
      harness.controls,
      harness.senders.settings
    );
  }

  function recordFetches(): string[] {
    const urls: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      urls.push(input instanceof Request ? input.url : String(input));
      // A node that fails: the route answers an RPC error, and the test sees only the URL that it used.
      return new Response('node down', { status: 500 });
    });
    return urls;
  }

  async function expectNoUrl(response: Response): Promise<void> {
    const text = await response.text();
    expect(text).not.toContain('secret-key');
    expect(text).not.toContain('dash.example');
    expect(text).not.toContain('rpc.example');
  }

  // A quote and an estimate read the chain only in deduct mode; a sponsor relay reads it at once.
  it.each<[string, 'sponsor' | 'deduct', (harness: Harness, chainId: number) => Promise<Response>]>([
    [
      'GET /v1/account',
      'sponsor',
      (harness, chainId) => sendLive(harness, `/v1/account?chainId=${chainId}&address=${EVM}`)
    ],
    [
      'POST /v1/quote',
      'deduct',
      (harness, chainId) => sendLive(harness, '/v1/quote', { method: 'POST', body: JSON.stringify(quoteBody(chainId)) })
    ],
    [
      'POST /v1/estimate',
      'deduct',
      (harness, chainId) =>
        sendLive(harness, '/v1/estimate', { method: 'POST', body: JSON.stringify(quoteBody(chainId)) })
    ],
    [
      'POST /v1/relay',
      'sponsor',
      async (harness, chainId) =>
        sendLive(harness, '/v1/relay', { method: 'POST', body: JSON.stringify(await relayBody(chainId)) })
    ]
  ])('%s reads the dashboard endpoint of a dashboard chain and of a replaced secret', async (_name, mode, request) => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const urls = recordFetches();
    const harness = harnessFor(mode);
    setEndpoint(harness, DASH_CHAIN, DASH_URL);
    setEndpoint(harness, 8453, `${DASH_URL}-base`);
    const onDashboardChain = await request(harness, DASH_CHAIN);
    expect(onDashboardChain.status).toBeGreaterThanOrEqual(400);
    await expectNoUrl(onDashboardChain);
    const onReplacedChain = await request(harness, 8453);
    await expectNoUrl(onReplacedChain);
    expect(urls.length).toBeGreaterThan(0);
    expect(new Set(urls)).toEqual(new Set([DASH_URL, `${DASH_URL}-base`]));
    expect(urls).not.toContain(TEST_RPC_URL);
  });

  it('reads the secret again after the removal of the dashboard endpoint', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const urls = recordFetches();
    const harness = harnessFor();
    setEndpoint(harness, 8453, DASH_URL);
    await sendLive(harness, `/v1/account?chainId=8453&address=${EVM}`);
    setEndpoint(harness, 8453, null);
    harness.clock.now += CONTROL_CACHE_MS;
    const before = urls.length;
    await sendLive(harness, `/v1/account?chainId=8453&address=${EVM}`);
    expect(urls.slice(0, before).every(url => url === DASH_URL)).toBe(true);
    expect(urls.slice(before).every(url => url === TEST_RPC_URL)).toBe(true);
    expect(urls.length).toBeGreaterThan(before);
  });
});

describe('deductProblemOf with the dashboard chains', () => {
  it('names a dashboard chain that has no native price, and no URL', () => {
    const harness = createHarness({ relayConfig: relayConfigOf({ '8453': chainEntry() }), chains: [8453] });
    expect(deductProblemOf(harness.env)).toBeNull();
    const env = envInEffect(harness.env, [{ chainId: 999, url: DASH_URL, change: { by: OPERATOR, at: 1 } }]);
    const problem = deductProblemOf(env);
    expect(problem).toBe(
      'The deploy config does not have the values that deduct mode needs: ' +
        'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct.'
    );
    expect(problem).not.toContain('dash');
  });
});
