/**
 * @jest-environment node
 */
import { describe, expect, it, jest } from '@jest/globals';

import { body, epochBody, ID, KEY_A, order, WORD } from './harness';
import { MAX_BODY_BYTES } from '../src/http';
import { handleRequest, type ReleaseClient } from '../src/index';
import { fundingDeadlineOf, proverUrlOf } from '../src/local';
import { toOutcome } from '../src/release';
import { FUNDING_DEADLINE_MS } from '../src/state';
import type { Env, ReleaseView } from '../src/types';

const ORIGIN = 'chrome-extension://wallet';
const HOURS_72 = 72 * 3_600_000;

function setup(changes: Partial<Pick<Env, 'ALLOWED_ORIGINS' | 'PAYLOAD_KEY'>> = {}, allowed = true) {
  const charged: string[] = [];
  const limit = (name: string) => ({
    limit: async ({ key }: { key: string }) => {
      charged.push(`${name} ${key}`);
      return { success: allowed };
    }
  });
  const unused = (): never => {
    throw new Error('The test gives its own releases');
  };
  const namespace = { idFromName: unused, get: unused };
  const view: ReleaseView = { status: 'scheduled', releaseAt: 5 };
  const release = {
    put: jest.fn<ReleaseClient['put']>(async () => ({ ok: true, value: { created: true, view } })),
    get: jest.fn<ReleaseClient['get']>(async () => ({ ok: true, value: view })),
    cancel: jest.fn<ReleaseClient['cancel']>(async () => ({ ok: true, value: { ...view, status: 'cancelled' } }))
  };
  const names: string[] = [];
  const env = {
    ALLOWED_ORIGINS: JSON.stringify([ORIGIN]),
    PAYLOAD_KEY: KEY_A,
    READ_RATE_LIMIT: limit('read'),
    WRITE_RATE_LIMIT: limit('write'),
    RELEASE: namespace,
    RELEASER: namespace,
    ...changes
  };
  const send = async (method: string, path: string, given?: unknown, headers: Record<string, string> = {}) => {
    const response = await handleRequest(
      new Request(`https://bridge.test${path}`, {
        method,
        headers,
        ...(given === undefined ? {} : { body: typeof given === 'string' ? given : JSON.stringify(given) })
      }),
      // @ts-expect-error The Durable Object bindings are not used in this test.
      env,
      id => {
        names.push(id);
        return release;
      }
    );
    const answer: unknown = response.status === 204 ? null : await response.json();
    return { status: response.status, headers: response.headers, answer };
  };
  return { send, release, names, charged };
}

const path = `/v1/releases/${ID}`;

describe('the front Worker', () => {
  it('answers healthz with no rate limit', async () => {
    const { send, charged } = setup();
    const { status, answer } = await send('GET', '/healthz');
    expect(status).toBe(200);
    expect(answer).toMatchObject({ status: 'ok', network: 'testnet' });
    expect(charged).toEqual([]);
  });

  it('answers the four routes', async () => {
    const { send, release, names } = setup();
    expect(await send('PUT', path, body())).toMatchObject({
      status: 201,
      answer: { status: 'scheduled', releaseAt: 5 }
    });
    release.put.mockResolvedValueOnce({
      ok: true,
      value: { created: false, view: { status: 'released', releaseAt: 5 } }
    });
    expect(await send('PUT', path, body())).toMatchObject({ status: 200, answer: { status: 'released' } });
    expect((await send('GET', path)).status).toBe(200);
    expect((await send('DELETE', path)).answer).toEqual({ status: 'cancelled' });
    expect(names).toEqual([ID, ID, ID, ID]);
  });

  it('gives an allowed origin its CORS headers, also with an error', async () => {
    const { send } = setup();
    for (const { status, headers } of [
      await send('GET', path, undefined, { Origin: ORIGIN }),
      await send('POST', path, {}, { Origin: ORIGIN })
    ]) {
      expect([200, 405]).toContain(status);
      expect(headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
      expect(headers.get('Access-Control-Expose-Headers')).toBe('Retry-After');
      expect(headers.get('Vary')).toBe('Origin');
    }
    const { status, headers } = await send('GET', path);
    expect(status).toBe(200);
    expect(headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('refuses another origin before it reads anything', async () => {
    const { send, names, charged } = setup();
    for (const Origin of ['https://other.test', `${ORIGIN}x`, 'null']) {
      for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
        const { status, headers, answer } = await send(method, path, undefined, { Origin });
        expect({ status, answer }).toMatchObject({ status: 403, answer: { error: 'origin_not_allowed' } });
        expect(headers.get('Access-Control-Allow-Origin')).toBeNull();
      }
    }
    expect([names, charged]).toEqual([[], []]);
  });

  it('answers a preflight for the methods and the header of the API only', async () => {
    const { send, charged } = setup();
    const ask = (method: string, asked = 'content-type') =>
      send('OPTIONS', path, undefined, {
        Origin: ORIGIN,
        'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': asked
      });
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const { status, headers } = await ask(method);
      expect(status).toBe(204);
      expect(headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
      expect(headers.get('Access-Control-Allow-Methods')).toBe('GET, PUT, DELETE');
      expect(headers.get('Access-Control-Allow-Headers')).toBe('content-type');
    }
    expect((await ask('POST')).status).toBe(403);
    expect((await ask('PUT', 'content-type, authorization')).status).toBe(403);
    expect(charged).toEqual([]);
  });

  it('answers 503 when the configuration is wrong', async () => {
    for (const ALLOWED_ORIGINS of ['', '{}', '["*"]', '["https://*.test"]', '[1]', '[""]']) {
      expect(await setup({ ALLOWED_ORIGINS }).send('GET', path)).toMatchObject({
        status: 503,
        answer: { error: 'service_unavailable' }
      });
    }
    expect((await setup({ PAYLOAD_KEY: 'short' }).send('PUT', path, body())).status).toBe(503);
  });

  it('counts reads, new releases and cancels of a caller IP apart', async () => {
    const { send, charged } = setup();
    const caller = { 'CF-Connecting-IP': '203.0.113.7' };
    await send('GET', path, undefined, caller);
    await send('PUT', path, body(), caller);
    await send('DELETE', path, undefined, caller);
    await send('GET', path);
    expect(charged).toEqual([
      'read read:203.0.113.7',
      'write put:203.0.113.7',
      'write cancel:203.0.113.7',
      'read read:unknown'
    ]);
  });

  it('maps the limits, the routes and the methods', async () => {
    const limited = await setup({}, false).send('GET', path);
    expect(limited).toMatchObject({ status: 429, answer: { error: 'rate_limited' } });
    expect(limited.headers.get('Retry-After')).toBe('60');
    const { send } = setup();
    for (const wrong of [
      '/',
      '/v1/releases',
      `/v1/releases/${ID.toUpperCase()}`,
      `/v1/releases/${ID}/x`,
      '/v1/releases/ab'
    ]) {
      expect((await send('GET', wrong)).status).toBe(404);
    }
    expect((await send('POST', path, {})).status).toBe(405);
    expect((await send('DELETE', '/healthz')).status).toBe(405);
  });

  it('hides the text of an unknown error', async () => {
    const { send, release } = setup();
    release.get.mockResolvedValueOnce(await toOutcome(Promise.reject(new Error(`note ${WORD}`))));
    const { status, answer } = await send('GET', path);
    expect(status).toBe(500);
    expect(answer).toEqual({ error: 'internal_error', message: 'The request failed.' });
    release.get.mockRejectedValueOnce(new Error(`note ${WORD}`));
    expect((await send('GET', path)).answer).toEqual(answer);
  });

  it('refuses a body with a wrong shape', async () => {
    const { send, release } = setup();
    const [first, second] = body().attachments;
    const wrong: unknown[] = [
      '{',
      '[]',
      { ...body(), extra: 1 },
      { ...body(), note: '' },
      { ...body(), note: '0xaa' },
      { ...body(), note: 'AA' },
      { ...body(), burn: 'abc' },
      { ...body(), sponsorship: 1 },
      { ...body(), attachments: [first] },
      { ...body(), attachments: [first, { ...second, commitment: '0x12' }] },
      { ...body(), attachments: [first, { ...second, felts: ['1', '2', '3'] }] },
      { ...body(), attachments: [first, { ...second, felts: ['1', '2', '3', '18446744069414584321'] }] },
      { ...body(), attachments: [first, { ...second, felts: ['1', '2', '3', '01'] }] },
      { ...body(), releaseAt: '5' },
      { ...body(), releaseAt: -1 },
      { ...body(), releaseAt: 1.5 },
      { ...body(), releaseAt: Date.now() + HOURS_72 + 60_000 }
    ];
    for (const value of wrong) {
      expect(await send('PUT', path, value)).toMatchObject({ status: 400, answer: { error: 'invalid_request' } });
    }
    expect((await send('PUT', path, ' '.repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect(release.put).not.toHaveBeenCalled();
    expect((await send('PUT', path, { ...body(), releaseAt: Date.now() + HOURS_72 - 60_000 })).status).toBe(201);
  });
});

describe('an Epoch body', () => {
  it('goes to the release with its route and its order', async () => {
    const { send, release } = setup();
    expect((await send('PUT', path, epochBody())).status).toBe(201);
    expect(release.put).toHaveBeenCalledWith(epochBody());
  });

  it('cannot have a wrong shape, and cannot mix the two routes', async () => {
    const { send, release } = setup();
    const { route, ...noRoute } = epochBody();
    const [attachment] = epochBody().attachments;
    const { collateral } = epochBody();
    const wrong: unknown[] = [
      noRoute,
      { ...epochBody(), route: 'circle' },
      { ...epochBody(), route: null },
      { ...epochBody(), burn: 'bb02' },
      { ...body(), route },
      { ...body(), collateral },
      { ...epochBody(), collateral: '0xdd' },
      { ...epochBody(), collateral: undefined },
      { ...epochBody(), attachments: [] },
      { ...epochBody(), attachments: [attachment, attachment] },
      { ...epochBody(), order: undefined },
      { ...epochBody(), order: { ...order, nonce: '1' } },
      { ...epochBody(), releaseAt: Date.now() + HOURS_72 + 60_000 }
    ];
    for (const value of wrong) {
      expect(await send('PUT', path, value)).toMatchObject({ status: 400, answer: { error: 'invalid_request' } });
    }
    expect(release.put).not.toHaveBeenCalled();
  });
});

it('sends the private note only to the real prover or to a loopback address', () => {
  const remote = 'https://prover.test';
  expect(proverUrlOf('http://127.0.0.1:8798', remote)).toBe('http://127.0.0.1:8798');
  for (const url of [undefined, '', 'https://evil.test', 'http://127.0.0.1.evil.test', 'https://localhost']) {
    expect(proverUrlOf(url, remote)).toBe(remote);
  }
});

it('takes a local funding deadline only when it is shorter', () => {
  expect(fundingDeadlineOf('20000')).toBe(20_000);
  for (const value of [undefined, '', 'x', '0', '-5', '1.5', String(FUNDING_DEADLINE_MS + 1)]) {
    expect(fundingDeadlineOf(value)).toBe(FUNDING_DEADLINE_MS);
  }
});
