/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { BASE_URL, bodyOf, chainEntry, createHarness, relayConfigOf, send, type Harness } from './harness';
import {
  CALLER,
  CALLS,
  EVM,
  NOW_MS,
  OPERATOR,
  UNSUPPORTED,
  accountOf,
  expectBody,
  post,
  quoteBody,
  relayBody
} from './relay-fakes';
import { CONTROL_CACHE_MS } from '../src/admin/contract';
import type { GasMode } from '../src/config';
import { handleRequest } from '../src/index';

/** Optimism has no secret: only the dashboard can serve it. Base (8453) has its secret. */
const DASH_CHAIN = 10;
const DASH_URL = 'https://dash.example/v2/dash-secret-key';

function harnessFor(gasMode: GasMode = 'sponsor'): Harness {
  const relayConfig = relayConfigOf({ '8453': chainEntry(), '10': chainEntry() });
  return createHarness({ gasMode, relayConfig, chains: [8453] });
}

/** Set a dashboard endpoint in the settings only: the cache of the harness reads it on the next request. */
function setEndpoint(harness: Harness, chainId: number, url: string | null): void {
  harness.senders.settingsStore.setRpc({ chainId, url, operator: OPERATOR, deployHost: null });
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the public routes on a chain that only the dashboard serves', () => {
  it('takes a relay on POST /v1/relay and finds it on GET /v1/relay/{id}', async () => {
    const harness = harnessFor();
    setEndpoint(harness, DASH_CHAIN, DASH_URL);
    const relayed = await post(harness, '/v1/relay', await relayBody(CALLS, DASH_CHAIN));
    expect(relayed.status).toBe(200);
    const job = await bodyOf(relayed);
    expect(harness.senders.broadcasts.map(broadcast => broadcast.chainId)).toEqual([DASH_CHAIN]);
    for (const query of ['', `?chainId=${DASH_CHAIN}`]) {
      await expectBody(await send(harness, `/v1/relay/${String(job.id)}${query}`, { headers: CALLER }), 200, job);
    }
  });

  it('stops the chain once the endpoint is removed, at the latest when the cache expires', async () => {
    const harness = harnessFor();
    setEndpoint(harness, DASH_CHAIN, DASH_URL);
    expect((await accountOf(harness, DASH_CHAIN)).status).toBe(200);
    setEndpoint(harness, DASH_CHAIN, null);
    harness.clock.now += CONTROL_CACHE_MS;
    await expectBody(await accountOf(harness, DASH_CHAIN), 400, UNSUPPORTED);
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ chains: [8453] });
  });
});

describe('the endpoint that each public route uses', () => {
  // A quote and an estimate read the chain only in deduct mode; a sponsor relay reads it at once.
  it.each<[string, GasMode, string, (chainId: number) => Promise<Record<string, unknown>> | null]>([
    ['GET /v1/account', 'sponsor', `/v1/account?address=${EVM}&chainId=`, () => null],
    ['POST /v1/quote', 'deduct', '/v1/quote', async chainId => quoteBody(chainId)],
    ['POST /v1/estimate', 'deduct', '/v1/estimate', async chainId => quoteBody(chainId)],
    ['POST /v1/relay', 'sponsor', '/v1/relay', chainId => relayBody(CALLS, chainId)]
  ])(
    '%s reads the dashboard endpoint of a dashboard chain and of a replaced secret',
    async (_name, mode, path, body) => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const urls = new Set<string>();
      jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
        urls.add(input instanceof Request ? input.url : String(input));
        // A node that fails: the route answers an RPC error, and the test sees only the URL that it used.
        return new Response('node down', { status: 500 });
      });
      const harness = harnessFor(mode);
      const { env, senders, prices, controls } = harness;

      /** Send the request with the RPC reader of the Worker, not the fake reader. Return the text of the answer. */
      const sendLive = async (chainId: number): Promise<string> => {
        const content = body(chainId);
        const request =
          content === null
            ? new Request(`${BASE_URL}${path}${chainId}`, { headers: CALLER })
            : new Request(`${BASE_URL}${path}`, {
                method: 'POST',
                headers: CALLER,
                body: JSON.stringify(await content)
              });
        const response = await handleRequest(
          request,
          env,
          null,
          senders.directory,
          prices,
          {},
          controls,
          senders.settings
        );
        expect(response.status).toBeGreaterThanOrEqual(400);
        return response.text();
      };

      setEndpoint(harness, DASH_CHAIN, DASH_URL);
      setEndpoint(harness, 8453, `${DASH_URL}-base`);
      const answers = `${await sendLive(DASH_CHAIN)}${await sendLive(8453)}`;
      expect(urls).toEqual(new Set([DASH_URL, `${DASH_URL}-base`]));
      for (const part of ['secret-key', 'dash.example', 'rpc.example']) expect(answers).not.toContain(part);
    }
  );
});
