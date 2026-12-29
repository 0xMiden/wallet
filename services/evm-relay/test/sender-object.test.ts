/**
 * @jest-environment node
 */
// The real Durable Object class over node:sqlite. Only the Workers runtime has `cloudflare:workers`, so a small mock
// gives its base class. The fakes of the bindings have only the methods that the source uses.
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';

import { TEST_RELAYER_KEY, TEST_RPC_URL } from './harness';
import { OPERATOR, SUBMIT_JOB } from './relay-fakes';
import { memoryDatabase } from './sqlite';
import { durableSettings } from '../src/gas-mode';
import { ChainPausedError, durableSenders, type SqlValue } from '../src/sender';
import type { Env } from '../src/types';

class DurableObject {
  constructor(
    readonly ctx: unknown,
    readonly env: unknown
  ) {}
}
jest.mock('cloudflare:workers', () => ({ DurableObject }), { virtual: true });

/** The `ctx` of an object with its own storage. */
function stateOf() {
  const database = memoryDatabase();
  const exec = (query: string, ...values: SqlValue[]) => ({ toArray: () => database.run(query, ...values) });
  const getAlarm = async () => null;
  const setAlarm = async () => undefined;
  return { storage: { sql: { exec }, transactionSync: database.transaction, getAlarm, setAlarm } };
}

/** The stub of an object. As in the runtime, a value crosses as a copy, and an error loses its class. */
function stubOf(object: object): object {
  const call = async (name: string | symbol, values: unknown[]): Promise<unknown> => {
    const method: unknown = Reflect.get(object, name);
    if (typeof method !== 'function') throw new Error(`The object has no method ${String(name)}.`);
    try {
      return structuredClone(await Reflect.apply(method, object, structuredClone(values)));
    } catch (error) {
      throw new Error(String(error));
    }
  };
  return new Proxy(object, {
    get:
      (_object, name) =>
      (...values: unknown[]) =>
        call(name, values)
  });
}

/** An env that serves chain 8453 with the deploy endpoint TEST_RPC_URL, and has one object for each name. */
async function envWithObjects(): Promise<Env> {
  // Jest does not hoist the mock above a static import, so the import of the class is here.
  const { RelaySenderObject } = await import('../src/sender-object');
  const env: Env = { RELAYER_PRIVATE_KEY: TEST_RELAYER_KEY };
  const stubs = new Map<string, object>();
  const get = (name: string): object => {
    const stub = stubs.get(name) ?? stubOf(Reflect.construct(RelaySenderObject, [stateOf(), env]));
    stubs.set(name, stub);
    return stub;
  };
  Reflect.set(env, 'RPC_URL_8453', TEST_RPC_URL);
  Reflect.set(env, 'RELAY_SENDER', { idFromName: (name: string) => name, get });
  return env;
}

/** The URL of each RPC request of the test. */
const urls: string[] = [];

beforeEach(() => {
  urls.length = 0;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Response.json([{ jsonrpc: '2.0', id: 0, result: `0x${'12'.repeat(32)}` }]);
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('gives the `paused` answer of the object as a ChainPausedError', async () => {
  const sender = durableSenders(await envWithObjects())(8453);
  await sender.setPaused(true, OPERATOR);
  await expect(sender.submit(SUBMIT_JOB)).rejects.toBeInstanceOf(ChainPausedError);
  expect(urls).toEqual([]);
});

it('sends the broadcast of the Sender to the endpoint in effect', async () => {
  const env = await envWithObjects();
  await durableSettings(env).setRpc({
    chainId: 8453,
    url: 'https://dash.example/',
    operator: OPERATOR,
    deployHost: null
  });
  await expect(durableSenders(env)(8453).submit(SUBMIT_JOB)).resolves.toMatchObject({ status: 'job' });
  expect(urls).toEqual(['https://dash.example/']);
});
