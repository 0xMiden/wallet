/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { TEST_RPC_URL } from './harness';
import { memoryDatabase } from './sqlite';
import { CONTROL_CACHE_MS, MAX_DASHBOARD_RPC } from '../src/admin/contract';
import { servedChainIds } from '../src/config';
import { ApiError } from '../src/errors';
import { SettingsStore } from '../src/gas-mode';
import {
  SenderEndpoints,
  checkRpcChainId,
  checkRpcUrl,
  envInEffect,
  type CheckFetcher,
  type RpcSetting
} from '../src/rpc-settings';
import type { Env } from '../src/types';

const NOW_MS = 1_700_000_000_000;
const OPERATOR = 'operator@miden.team';
/** A dashboard endpoint whose path and query hold keys, as a real one does. No answer and no log may hold them. */
const DASH_URL = 'https://dash.example/v2/dash-secret-key?token=dash-query-key';
const OTHER_URL = 'https://other.example/key';
/** The deploy env: chain 8453 has its secret. */
const DEPLOY_ENV: Env = { ALLOWED_ORIGINS: '[]' };
Reflect.set(DEPLOY_ENV, 'RPC_URL_8453', TEST_RPC_URL);

afterEach(() => {
  jest.restoreAllMocks();
});

function setting(chainId: number, url: string | null, at = NOW_MS): RpcSetting {
  return { chainId, url, change: { by: OPERATOR, at } };
}

describe('checkRpcUrl', () => {
  it.each([
    ['http', 'http://rpc.example.com/', 'url must be an https: URL.'],
    ['a password', 'https://user:pass@rpc.example.com/', 'url must not have a user name or a password.'],
    ['an empty fragment', 'https://rpc.example.com/#', 'url must not have a fragment.'],
    ['an IPv4 host', 'https://10.0.0.1/', 'url must have a host name, not an IP address.'],
    ['an IPv4 host in hex', 'https://0x7f.1/', 'url must have a host name, not an IP address.'],
    ['an IPv6 host', 'https://[::1]/', 'url must have a host name, not an IP address.'],
    ['localhost', 'https://localhost/', 'url must have a DNS host name with a dot.'],
    ['a .internal name', 'https://rpc.cluster.internal/', 'url must not have a local host name.'],
    ['a .local name with a trailing dot', 'https://node.local./', 'url must not have a local host name.']
  ])('refuses %s with a message that names the rule and not the value', (_name, value, message) => {
    expect(() => checkRpcUrl(value)).toThrow(
      expect.objectContaining({ status: 400, code: 'invalid_request', message })
    );
  });
});

describe('checkRpcChainId', () => {
  const ANSWER = JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x2105' });

  it('sends eth_chainId with no redirect and a time limit, and passes on the same chain', async () => {
    const fetcher = jest.fn<CheckFetcher>(async () => new Response(ANSWER));
    await expect(checkRpcChainId(DASH_URL, 8453, fetcher)).resolves.toBeUndefined();
    expect(fetcher.mock.calls).toEqual([
      [
        DASH_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
          redirect: 'manual',
          signal: expect.any(AbortSignal)
        }
      ]
    ]);
  });

  it.each<[string, CheckFetcher]>([
    // The body is a good answer: the status alone must refuse it.
    ['a redirect', async () => new Response(ANSWER, { status: 302, headers: { Location: 'https://x.test/' } })],
    ['a body that is not JSON', async () => new Response(`<html>${DASH_URL}</html>`)],
    [
      'a network failure',
      async () => {
        throw new TypeError(`fetch failed: ${DASH_URL}`);
      }
    ]
  ])('answers 502 rpc_unavailable for %s, with no URL and no node text', async (_name, fetcher) => {
    // The equality includes the message, which is a fixed text.
    await expect(checkRpcChainId(DASH_URL, 8453, fetcher)).rejects.toEqual(
      new ApiError(502, 'rpc_unavailable', 'The endpoint did not answer.')
    );
  });
});

describe('envInEffect', () => {
  it('puts each dashboard endpoint on a copy of the deploy env, and leaves the deploy env as it is', () => {
    const env = envInEffect(DEPLOY_ENV, [setting(10, DASH_URL), setting(8453, DASH_URL), setting(42161, null)]);
    expect(env).toEqual({ ALLOWED_ORIGINS: '[]', RPC_URL_10: DASH_URL, RPC_URL_8453: DASH_URL });
    expect(servedChainIds(env)).toEqual([10, 8453]);
    expect(DEPLOY_ENV).toEqual({ ALLOWED_ORIGINS: '[]', RPC_URL_8453: TEST_RPC_URL });
  });
});

describe('SettingsStore and the RPC endpoints', () => {
  const write = (chainId: number, url: string | null) => ({ chainId, url, operator: OPERATOR, deployHost: null });

  it('sets, replaces and removes an endpoint, and keeps the change of the removal', () => {
    let now = NOW_MS;
    const settings = new SettingsStore(memoryDatabase(), () => now);
    expect(settings.setRpc(write(10, DASH_URL))).toEqual({
      status: 'ok',
      record: { gasMode: { mode: null, change: null }, rpc: [setting(10, DASH_URL)] }
    });
    now += 1;
    settings.setRpc(write(10, OTHER_URL));
    expect(settings.rpc()).toEqual([setting(10, OTHER_URL, NOW_MS + 1)]);
    now += 1;
    settings.setRpc({ ...write(10, null), operator: 'other@miden.team' });
    const change = { by: 'other@miden.team', at: NOW_MS + 2 };
    expect(settings.rpc()).toEqual([{ chainId: 10, url: null, change }]);
  });

  it(`refuses a new endpoint past ${MAX_DASHBOARD_RPC}, and still replaces a set one`, () => {
    const settings = new SettingsStore(memoryDatabase(), () => NOW_MS);
    for (let chainId = 1; chainId <= MAX_DASHBOARD_RPC; chainId += 1) {
      expect(settings.setRpc(write(chainId, DASH_URL)).status).toBe('ok');
    }
    expect(settings.setRpc(write(1000, DASH_URL))).toEqual({ status: 'limit' });
    expect(settings.setRpc(write(1, OTHER_URL)).status).toBe('ok');
    // A removed endpoint frees a place.
    settings.setRpc(write(2, null));
    expect(settings.setRpc(write(1000, DASH_URL)).status).toBe('ok');
  });

  it('keeps the endpoints across a new store on the same storage, as after a restart', () => {
    const database = memoryDatabase();
    new SettingsStore(database, () => NOW_MS).setRpc(write(10, DASH_URL));
    expect(new SettingsStore(database, () => NOW_MS).rpc()).toEqual([setting(10, DASH_URL)]);
  });
});

describe('SenderEndpoints', () => {
  /** The endpoints of a Sender over a read that answers `source.rpc`, or fails when it is null. */
  function setup(rpc: RpcSetting[] | null) {
    const source = { rpc, reads: 0, now: NOW_MS };
    const read = async (): Promise<RpcSetting[]> => {
      source.reads += 1;
      if (source.rpc === null) throw new Error(`no answer from ${DASH_URL}`);
      return source.rpc;
    };
    const endpoints = new SenderEndpoints(DEPLOY_ENV, read, () => source.now, CONTROL_CACHE_MS);
    /** The endpoint in effect of chain 8453. */
    const url = async (): Promise<unknown> => Reflect.get(await endpoints.env(), 'RPC_URL_8453');
    return { source, url };
  }

  it('gives the env in effect, and reads the settings once in its time, then again', async () => {
    const { source, url } = setup([setting(8453, DASH_URL)]);
    await expect(url()).resolves.toBe(DASH_URL);
    source.rpc = [];
    source.now += CONTROL_CACHE_MS - 1;
    await expect(url()).resolves.toBe(DASH_URL);
    expect(source.reads).toBe(1);
    source.now += 1;
    // The removal shows: the secret applies again.
    await expect(url()).resolves.toBe(TEST_RPC_URL);
    expect(source.reads).toBe(2);
  });

  it('keeps the last value when a read fails, never the secret in its place', async () => {
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { source, url } = setup([setting(8453, DASH_URL)]);
    await url();
    source.rpc = null;
    source.now += 10 * CONTROL_CACHE_MS;
    await expect(url()).resolves.toBe(DASH_URL);
    expect(warned.mock.calls).toEqual([
      ['evm-relay: the Sender could not read the RPC settings; the last known value applies.']
    ]);
  });

  it('fails with no earlier value, with a fixed log line, so the tick fails and the alarm runs again', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { url } = setup(null);
    await expect(url()).rejects.toThrow('The RPC settings are not available.');
    expect(logged.mock.calls).toEqual([['evm-relay: the Sender could not read the RPC settings.']]);
  });
});
