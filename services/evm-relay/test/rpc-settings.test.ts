/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { TEST_RPC_URL } from './harness';
import { memoryDatabase } from './sqlite';
import { CONTROL_CACHE_MS, MAX_DASHBOARD_RPC, MAX_RPC_URL_LENGTH } from '../src/admin/contract';
import { broadcastTransaction } from '../src/chain';
import { servedChainIds } from '../src/config';
import { ControlCache } from '../src/control';
import { SettingsStore, type SettingsClient, type SettingsRecord } from '../src/gas-mode';
import {
  SenderEndpoints,
  checkRpcChainId,
  checkRpcUrl,
  envInEffect,
  rpcHostOf,
  rpcViewOf,
  type CheckFetcher,
  type RpcSetting
} from '../src/rpc-settings';
import type { Env } from '../src/types';

const NOW_MS = 1_700_000_000_000;
const OPERATOR = 'operator@miden.team';
/** A dashboard endpoint whose path holds a key, as a real one does. No answer and no log may hold the key. */
const DASH_URL = 'https://dash.example/v2/dash-secret-key?token=dash-query-key';
const DASH_KEYS = ['dash-secret-key', 'dash-query-key', '/v2/'];
const CHANGE = { by: OPERATOR, at: NOW_MS };
const DEPLOY_ENV: Env = { ALLOWED_ORIGINS: '[]' };
Reflect.set(DEPLOY_ENV, 'RPC_URL_8453', TEST_RPC_URL);

afterEach(() => {
  jest.restoreAllMocks();
});

function setting(chainId: number, url: string | null): RpcSetting {
  return { chainId, url, change: CHANGE };
}

function expectNoUrl(text: string): void {
  for (const key of DASH_KEYS) expect(text).not.toContain(key);
  expect(text).not.toContain('secret-key');
}

describe('checkRpcUrl', () => {
  it.each([
    'https://rpc.example.com/v2/abc',
    'https://base-mainnet.g.alchemy.com/v2/key?x=1',
    'https://rpc.example.com:8545/',
    'https://RPC.Example.COM/path',
    'https://xn--80ak6aa92e.com/'
  ])('accepts %s and returns it as given', url => {
    expect(checkRpcUrl(url)).toBe(url);
  });

  it.each<[string, unknown, string]>([
    ['a number', 7, 'url must be null or a non-empty string.'],
    ['an empty text', '', 'url must be null or a non-empty string.'],
    ['a text that is not a URL', 'rpc.example.com', 'url must be a valid URL.'],
    ['http', 'http://rpc.example.com/', 'url must be an https: URL.'],
    ['a WebSocket URL', 'wss://rpc.example.com/', 'url must be an https: URL.'],
    ['a user name', 'https://user@rpc.example.com/', 'url must not have a user name or a password.'],
    ['a password', 'https://user:pass@rpc.example.com/', 'url must not have a user name or a password.'],
    ['a fragment', 'https://rpc.example.com/#x', 'url must not have a fragment.'],
    ['an empty fragment', 'https://rpc.example.com/#', 'url must not have a fragment.'],
    ['an IPv4 host', 'https://10.0.0.1/', 'url must have a host name, not an IP address.'],
    ['an IPv4 host in hex', 'https://0x7f.1/', 'url must have a host name, not an IP address.'],
    ['an IPv4 host with a trailing dot', 'https://127.0.0.1./', 'url must have a host name, not an IP address.'],
    ['an IPv6 host', 'https://[::1]/', 'url must have a host name, not an IP address.'],
    ['an IPv6 mapped IPv4 host', 'https://[::ffff:10.0.0.1]/', 'url must have a host name, not an IP address.'],
    ['a host with no dot', 'https://rpcnode/', 'url must have a DNS host name with a dot.'],
    ['localhost', 'https://localhost/', 'url must have a DNS host name with a dot.'],
    ['a host with an underscore', 'https://rpc_node.example.com/', 'url must have a DNS host name with a dot.'],
    ['a .localhost name', 'https://rpc.localhost/', 'url must not have a local host name.'],
    ['a .local name', 'https://node.local/', 'url must not have a local host name.'],
    ['a .internal name', 'https://rpc.cluster.internal/', 'url must not have a local host name.'],
    ['a .local name with a trailing dot', 'https://node.local./', 'url must not have a local host name.']
  ])('refuses %s with a message that names the rule and not the value', (_name, value, message) => {
    let thrown: unknown;
    try {
      checkRpcUrl(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ status: 400, code: 'invalid_request', message });
  });

  it(`refuses a URL longer than ${MAX_RPC_URL_LENGTH} characters, and accepts one of that length`, () => {
    const base = 'https://rpc.example.com/';
    const exact = `${base}${'a'.repeat(MAX_RPC_URL_LENGTH - base.length)}`;
    expect(checkRpcUrl(exact)).toBe(exact);
    expect(() => checkRpcUrl(`${exact}a`)).toThrow(
      expect.objectContaining({ message: `url must be at most ${MAX_RPC_URL_LENGTH} characters.` })
    );
  });
});

describe('checkRpcChainId', () => {
  /** A fetcher that answers each request with `answer`, and records the URL and the request. */
  function fetcherOf(answer: (init: RequestInit) => Promise<Response>) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher: CheckFetcher = async (url, init) => {
      calls.push({ url, init });
      return answer(init);
    };
    return { fetcher, calls };
  }

  const jsonAnswer = (body: unknown): Promise<Response> => Promise.resolve(Response.json(body));

  it('sends eth_chainId with no redirect and a time limit, and passes on the same chain', async () => {
    const { fetcher, calls } = fetcherOf(() => jsonAnswer({ jsonrpc: '2.0', id: 1, result: '0x2105' }));
    await expect(checkRpcChainId(DASH_URL, 8453, fetcher)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(DASH_URL);
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('manual');
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(call?.init.body))).toEqual({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
  });

  it('refuses another chain with 400 and both chain ids, and no URL', async () => {
    const { fetcher } = fetcherOf(() => jsonAnswer({ jsonrpc: '2.0', id: 1, result: '0xa' }));
    await expect(checkRpcChainId(DASH_URL, 8453, fetcher)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'The endpoint answers for chain 10, not 8453.'
    });
  });

  const UNAVAILABLE = { status: 502, code: 'rpc_unavailable', message: 'The endpoint did not answer.' };

  it.each<[string, () => Promise<Response>]>([
    [
      'a redirect',
      () => Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://x.test/' } }))
    ],
    ['an HTTP error', () => Promise.resolve(new Response('internal error at https://dash.example/', { status: 500 }))],
    ['a body that is not JSON', () => Promise.resolve(new Response('<html>dash-secret-key</html>'))],
    ['a JSON-RPC error', () => jsonAnswer({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no method' } })],
    ['a result that is not a hex quantity', () => jsonAnswer({ jsonrpc: '2.0', id: 1, result: 8453 })],
    ['a result that is a decimal text', () => jsonAnswer({ jsonrpc: '2.0', id: 1, result: '8453' })],
    ['an array', () => jsonAnswer([{ jsonrpc: '2.0', id: 1, result: '0x2105' }])],
    [
      'a body longer than 16 KiB',
      () => jsonAnswer({ jsonrpc: '2.0', id: 1, result: '0x2105', pad: 'x'.repeat(17 * 1024) })
    ],
    ['a network failure', () => Promise.reject(new TypeError(`fetch failed: ${DASH_URL}`))]
  ])('answers 502 rpc_unavailable for %s, with no URL and no node text', async (_name, answer) => {
    const { fetcher } = fetcherOf(answer);
    let thrown: unknown;
    try {
      await checkRpcChainId(DASH_URL, 8453, fetcher);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject(UNAVAILABLE);
    expectNoUrl(JSON.stringify(thrown) + String(thrown));
  });

  it('answers 502 rpc_unavailable when the endpoint does not answer in time', async () => {
    const { fetcher } = fetcherOf(
      init =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    await expect(checkRpcChainId(DASH_URL, 8453, fetcher, 20)).rejects.toMatchObject(UNAVAILABLE);
  });
});

describe('envInEffect and the views of an endpoint', () => {
  it('puts each dashboard endpoint on a copy of the deploy env, and leaves the deploy env as it is', () => {
    const env = envInEffect(DEPLOY_ENV, [setting(10, DASH_URL), setting(8453, DASH_URL), setting(42161, null)]);
    expect(Reflect.get(env, 'RPC_URL_10')).toBe(DASH_URL);
    expect(Reflect.get(env, 'RPC_URL_8453')).toBe(DASH_URL);
    expect(Reflect.get(env, 'RPC_URL_42161')).toBeUndefined();
    expect(servedChainIds(env)).toEqual([10, 8453]);
    expect(Object.keys(env)).toEqual(expect.arrayContaining(['ALLOWED_ORIGINS', 'RPC_URL_10']));
    expect(Object.keys(DEPLOY_ENV)).toEqual(['ALLOWED_ORIGINS', 'RPC_URL_8453']);
    expect(Reflect.get(DEPLOY_ENV, 'RPC_URL_8453')).toBe(TEST_RPC_URL);
  });

  it('gives the host only, lower case', () => {
    expect(rpcHostOf('https://RPC.Example.COM:8545/v2/key?x=1')).toBe('rpc.example.com');
    expect(rpcHostOf('not a url')).toBe('unknown');
  });

  it('gives the view of each case', () => {
    // The secret only.
    expect(rpcViewOf(DEPLOY_ENV, [], 8453)).toEqual({
      host: 'rpc.example',
      source: 'deploy',
      hasDeploy: true,
      change: null
    });
    // A dashboard endpoint in place of the secret.
    expect(rpcViewOf(DEPLOY_ENV, [setting(8453, DASH_URL)], 8453)).toEqual({
      host: 'dash.example',
      source: 'dashboard',
      hasDeploy: true,
      change: CHANGE
    });
    // A dashboard endpoint of a chain with no secret.
    expect(rpcViewOf(DEPLOY_ENV, [setting(10, DASH_URL)], 10)).toEqual({
      host: 'dash.example',
      source: 'dashboard',
      hasDeploy: false,
      change: CHANGE
    });
    // A removed endpoint: the secret again, with the change of the removal.
    expect(rpcViewOf(DEPLOY_ENV, [setting(8453, null)], 8453)).toEqual({
      host: 'rpc.example',
      source: 'deploy',
      hasDeploy: true,
      change: CHANGE
    });
    // A removed endpoint of a chain with no secret: not served.
    expect(rpcViewOf(DEPLOY_ENV, [setting(10, null)], 10)).toBeNull();
    expect(rpcViewOf(DEPLOY_ENV, [], 10)).toBeNull();
  });
});

describe('SettingsStore and the RPC endpoints', () => {
  function store(now = () => NOW_MS): SettingsStore {
    return new SettingsStore(memoryDatabase(), now);
  }

  const write = (chainId: number, url: string | null, deployHost: string | null = null) => ({
    chainId,
    url,
    operator: OPERATOR,
    deployHost
  });

  it('gives the gas mode and the endpoints from one read', () => {
    const settings = store();
    settings.setGasMode('deduct', OPERATOR, 'sponsor');
    settings.setRpc(write(10, DASH_URL));
    expect(settings.record()).toEqual({
      gasMode: { mode: 'deduct', change: CHANGE },
      rpc: [setting(10, DASH_URL)]
    });
  });

  it('sets, replaces and removes an endpoint, and keeps the change of the removal', () => {
    let now = NOW_MS;
    const settings = store(() => now);
    expect(settings.setRpc(write(10, DASH_URL))).toEqual({
      status: 'ok',
      record: { gasMode: { mode: null, change: null }, rpc: [setting(10, DASH_URL)] }
    });
    now += 1;
    const other = 'https://other.example/key';
    settings.setRpc(write(10, other));
    expect(settings.rpc()).toEqual([{ chainId: 10, url: other, change: { by: OPERATOR, at: NOW_MS + 1 } }]);
    now += 1;
    settings.setRpc(write(10, null));
    expect(settings.rpc()).toEqual([{ chainId: 10, url: null, change: { by: OPERATOR, at: NOW_MS + 2 } }]);
  });

  it('refuses the removal of an endpoint that is not set, and changes nothing', () => {
    const settings = store();
    expect(settings.setRpc(write(10, null))).toEqual({ status: 'not_found' });
    settings.setRpc(write(10, DASH_URL));
    settings.setRpc(write(10, null));
    expect(settings.setRpc(write(10, null))).toEqual({ status: 'not_found' });
    expect(settings.auditPage({ limit: 10, before: null }).entries).toHaveLength(2);
  });

  it(`refuses a new endpoint past ${MAX_DASHBOARD_RPC}, and still replaces a set one`, () => {
    const settings = store();
    for (let chainId = 1; chainId <= MAX_DASHBOARD_RPC; chainId += 1) {
      expect(settings.setRpc(write(chainId, DASH_URL)).status).toBe('ok');
    }
    expect(settings.setRpc(write(1000, DASH_URL))).toEqual({ status: 'limit' });
    expect(settings.setRpc(write(1, 'https://other.example/')).status).toBe('ok');
    // A removed endpoint frees a place.
    settings.setRpc(write(2, null));
    expect(settings.setRpc(write(1000, DASH_URL)).status).toBe('ok');
    expect(settings.rpc().filter(entry => entry.url !== null)).toHaveLength(MAX_DASHBOARD_RPC);
  });

  it('keeps the endpoints across a new store on the same storage, as after a restart', () => {
    const database = memoryDatabase();
    new SettingsStore(database, () => NOW_MS).setRpc(write(10, DASH_URL));
    expect(new SettingsStore(database, () => NOW_MS).rpc()).toEqual([setting(10, DASH_URL)]);
  });

  it.each([
    ['a chain id of 0', "INSERT INTO rpc_endpoints VALUES (0, 'https://a.example/', 'a', 1)"],
    // The TEXT column keeps a blob as a blob.
    ['a URL that is not text', "INSERT INTO rpc_endpoints VALUES (10, X'00', 'a', 1)"],
    ['a time that is not an integer', "INSERT INTO rpc_endpoints VALUES (10, 'https://a.example/', 'a', 1.5)"]
  ])('throws on a stored endpoint that is not valid: %s', (_name, statement) => {
    const database = memoryDatabase();
    const settings = new SettingsStore(database, () => NOW_MS);
    database.run(statement);
    expect(() => settings.rpc()).toThrow('The stored setting has a bad value.');
  });
});

/** Settings whose read answers the record of the test, or fails. */
class RecordSettings implements SettingsClient {
  reads = 0;
  answer: SettingsRecord | Error = { gasMode: { mode: null, change: null }, rpc: [] };

  async read(): Promise<SettingsRecord> {
    this.reads += 1;
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  }

  async setGasMode(): Promise<SettingsRecord> {
    throw new Error('No write.');
  }

  async setRpc(): Promise<never> {
    throw new Error('No write.');
  }

  async appendAudit(): Promise<void> {
    throw new Error('No write.');
  }

  async auditPage(): Promise<never> {
    throw new Error('No read.');
  }
}

describe('ControlCache and the settings', () => {
  it('reads the gas mode and the endpoints with one call, and keeps both for CONTROL_CACHE_MS', async () => {
    let now = NOW_MS;
    const cache = new ControlCache(() => now);
    const settings = new RecordSettings();
    const first: SettingsRecord = { gasMode: { mode: 'deduct', change: CHANGE }, rpc: [setting(10, DASH_URL)] };
    settings.answer = first;
    await expect(cache.settings(settings)).resolves.toEqual(first);
    await expect(cache.gasMode(settings)).resolves.toEqual(first.gasMode);
    expect(settings.reads).toBe(1);
    now += CONTROL_CACHE_MS;
    settings.answer = { gasMode: { mode: null, change: null }, rpc: [] };
    await expect(cache.settings(settings)).resolves.toEqual(settings.answer);
    expect(settings.reads).toBe(2);
  });

  it('uses the last record when a read fails, and answers 503 with none', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let now = NOW_MS;
    const settings = new RecordSettings();
    settings.answer = new Error('The Durable Object does not answer.');
    await expect(new ControlCache(() => now).settings(settings)).rejects.toMatchObject({
      status: 503,
      code: 'service_unavailable'
    });
    const cache = new ControlCache(() => now);
    const known: SettingsRecord = { gasMode: { mode: null, change: null }, rpc: [setting(10, DASH_URL)] };
    cache.storeSettings(known);
    now += 10 * CONTROL_CACHE_MS;
    await expect(cache.settings(settings)).resolves.toEqual(known);
    await expect(cache.freshSettings(settings)).resolves.toEqual(known);
  });
});

describe('SenderEndpoints', () => {
  it('gives the env in effect, and reads the settings once in its time, then again', async () => {
    let now = NOW_MS;
    let rpc: RpcSetting[] = [setting(8453, DASH_URL)];
    let reads = 0;
    const endpoints = new SenderEndpoints(
      DEPLOY_ENV,
      async () => {
        reads += 1;
        return rpc;
      },
      () => now,
      CONTROL_CACHE_MS
    );
    expect(Reflect.get(await endpoints.env(), 'RPC_URL_8453')).toBe(DASH_URL);
    rpc = [];
    now += CONTROL_CACHE_MS - 1;
    expect(Reflect.get(await endpoints.env(), 'RPC_URL_8453')).toBe(DASH_URL);
    expect(reads).toBe(1);
    now += 1;
    // The removal shows: the secret applies again.
    expect(Reflect.get(await endpoints.env(), 'RPC_URL_8453')).toBe(TEST_RPC_URL);
    expect(reads).toBe(2);
  });

  it('keeps the last value when a read fails, never the secret in its place', async () => {
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = NOW_MS;
    let fail = false;
    const endpoints = new SenderEndpoints(
      DEPLOY_ENV,
      async () => {
        if (fail) throw new Error(`no answer from ${DASH_URL}`);
        return [setting(8453, DASH_URL)];
      },
      () => now,
      CONTROL_CACHE_MS
    );
    await endpoints.env();
    fail = true;
    now += 10 * CONTROL_CACHE_MS;
    expect(Reflect.get(await endpoints.env(), 'RPC_URL_8453')).toBe(DASH_URL);
    expect(warned).toHaveBeenCalledWith(
      'evm-relay: the Sender could not read the RPC settings; the last known value applies.'
    );
  });

  it('fails with no earlier value, with a fixed log line, so the tick fails and the alarm runs again', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const endpoints = new SenderEndpoints(
      DEPLOY_ENV,
      async () => {
        throw new Error(`no answer from ${DASH_URL}`);
      },
      () => NOW_MS,
      CONTROL_CACHE_MS
    );
    await expect(endpoints.env()).rejects.toThrow('The RPC settings are not available.');
    expect(logged).toHaveBeenCalledWith('evm-relay: the Sender could not read the RPC settings.');
    expectNoUrl(JSON.stringify(logged.mock.calls));
  });

  it('sends the broadcast of the Sender to the endpoint in effect', async () => {
    const urls: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      urls.push(input instanceof Request ? input.url : String(input));
      return Response.json([{ jsonrpc: '2.0', id: 0, result: `0x${'12'.repeat(32)}` }]);
    });
    const endpoints = new SenderEndpoints(
      DEPLOY_ENV,
      async () => [setting(10, DASH_URL)],
      () => NOW_MS,
      1
    );
    // As sender-object.ts wires it: the env of each call comes from `endpoints.env()`.
    await broadcastTransaction(await endpoints.env(), 10, '0x02');
    expect(urls).toEqual([DASH_URL]);
  });
});
