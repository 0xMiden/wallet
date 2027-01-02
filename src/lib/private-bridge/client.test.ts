import { initBridgeConfig } from 'lib/remote-config/runtime';
import { getPrivateBridgeConfig } from 'lib/remote-config/values';

import {
  cancelRelease,
  getRelease,
  MAX_RELEASE_RESPONSE_BYTES,
  putRelease,
  RELEASE_TIMEOUT_MS,
  type ReleaseFetch,
  type ReleaseRequestInit,
  type ReleaseResponse
} from './client';
import { canRetryRelease, ReleaseApiError, ReleaseUnavailableError } from './errors';
import { BODY, CONFIG, RELEASE_AT, RELEASE_ID } from './testing/fixtures';

jest.mock('lib/remote-config/runtime', () => ({ initBridgeConfig: jest.fn() }));
jest.mock('lib/remote-config/values', () => ({ getPrivateBridgeConfig: jest.fn() }));

const URL = `${CONFIG.baseUrl}/v1/releases/${RELEASE_ID}`;
const VIEW = { status: 'scheduled', releaseAt: RELEASE_AT };
let calls: { url: string; init: ReleaseRequestInit }[] = [];

/** A string body is sent as it is; any other body as JSON. */
function respond(status: number, body: string | object, headers: Record<string, string> = {}): ReleaseFetch {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const response: ReleaseResponse = {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[name] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text)
  };
  return async (url, init) => {
    calls.push({ url, init });
    return response;
  };
}

/** A request that ends only when its signal aborts. */
const hang: ReleaseFetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error(`aborted ${URL}`)));
  });

beforeEach(() => {
  calls = [];
  jest.mocked(initBridgeConfig).mockReset();
  jest.mocked(getPrivateBridgeConfig).mockReset().mockReturnValue(CONFIG);
});
afterEach(() => jest.useRealTimers());

describe('the requests', () => {
  it('puts the body, with no token and no cookies', async () => {
    await expect(putRelease(RELEASE_ID, BODY, { fetch: respond(201, VIEW) })).resolves.toEqual(VIEW);
    expect(initBridgeConfig).toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL);
    expect(calls[0]?.init).toEqual({
      method: 'PUT',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: expect.any(AbortSignal)
    });
  });

  it('accepts the answer to a repeated put, which is the state of now', async () => {
    const released = { status: 'released', releaseAt: RELEASE_AT };
    await expect(putRelease(RELEASE_ID, BODY, { fetch: respond(200, released) })).resolves.toEqual(released);
    await putRelease(RELEASE_ID, BODY, { fetch: respond(200, released) });
    expect(calls[1]?.init.body).toBe(calls[0]?.init.body);
  });

  it('gets and cancels with no body', async () => {
    const failed = { status: 'failed', releaseAt: RELEASE_AT, failure: 'note_not_found' };
    await expect(getRelease(RELEASE_ID, { fetch: respond(200, failed) })).resolves.toEqual(failed);
    await expect(cancelRelease(RELEASE_ID, { fetch: respond(200, { status: 'cancelled' }) })).resolves.toBeUndefined();
    expect(calls.map(({ init }) => [init.method, init.body, init.headers])).toEqual([
      ['GET', undefined, { Accept: 'application/json' }],
      ['DELETE', undefined, { Accept: 'application/json' }]
    ]);
  });

  it('uses the stored service, also when the switch is off', async () => {
    jest.mocked(getPrivateBridgeConfig).mockReturnValue(null);
    await getRelease(RELEASE_ID, { fetch: respond(200, VIEW), baseUrl: 'https://old.example.org' });
    expect(calls[0]?.url).toBe(`https://old.example.org/v1/releases/${RELEASE_ID}`);
  });

  it('sends nothing while the feature is off, or for an ID that is not valid', async () => {
    const fetch = respond(200, VIEW);
    await expect(getRelease('../v1/other', { fetch })).rejects.toThrow(TypeError);
    jest.mocked(getPrivateBridgeConfig).mockReturnValue(null);
    await expect(getRelease(RELEASE_ID, { fetch })).rejects.toMatchObject({ reason: 'not_configured' });
    expect(calls).toHaveLength(0);
  });
});

describe('the refused answers', () => {
  it.each<[string, string | object]>([
    ['text that is not JSON', '<html>'],
    ['a state with no time', { status: 'scheduled' }],
    ['an unknown status', { status: 'other', releaseAt: RELEASE_AT }],
    ['more than the size limit', ' '.repeat(MAX_RELEASE_RESPONSE_BYTES + 1)]
  ])('refuses %s', async (_name, body) => {
    await expect(getRelease(RELEASE_ID, { fetch: respond(200, body) })).rejects.toBeInstanceOf(ReleaseUnavailableError);
  });

  it('refuses a put or a cancel with an answer for something else', async () => {
    const other = respond(200, { ...VIEW, releaseAt: RELEASE_AT + 1 });
    await expect(putRelease(RELEASE_ID, BODY, { fetch: other })).rejects.toMatchObject({ reason: 'bad_response' });
    await expect(cancelRelease(RELEASE_ID, { fetch: respond(200, VIEW) })).rejects.toMatchObject({
      reason: 'bad_response'
    });
  });

  it('gives the code of the service', async () => {
    await expect(putRelease(RELEASE_ID, BODY, { fetch: respond(409, { error: 'conflict' }) })).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
      retryAfter: undefined
    });
    await expect(getRelease(RELEASE_ID, { fetch: respond(502, '<html>') })).rejects.toMatchObject({
      code: 'unknown_error',
      status: 502
    });
  });

  it.each([
    ['60', 60],
    ['999999', 3600],
    ['Wed, 21 Oct 2026 07:28:00 GMT', undefined]
  ])('reads Retry-After %s', async (header, retryAfter) => {
    const fetch = respond(429, { error: 'rate_limited' }, { 'Retry-After': header });
    await expect(getRelease(RELEASE_ID, { fetch })).rejects.toMatchObject({ code: 'rate_limited', retryAfter });
  });
});

describe('the end of a wait', () => {
  it('stops at the time limit', async () => {
    jest.useFakeTimers();
    const result = getRelease(RELEASE_ID, { fetch: hang }).catch((error: Error) => error);
    await jest.advanceTimersByTimeAsync(RELEASE_TIMEOUT_MS);
    expect(await result).toMatchObject({ reason: 'timeout' });
  });

  it('stops when the caller aborts, before and during the request', async () => {
    const controller = new AbortController();
    const options = { fetch: hang, signal: controller.signal };
    const result = getRelease(RELEASE_ID, options).catch((error: Error) => error);
    // The request starts after some microtasks.
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.abort();
    expect(await result).toMatchObject({ name: 'AbortError' });
    const fetch = respond(200, VIEW);
    await expect(getRelease(RELEASE_ID, { fetch, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError'
    });
    expect(calls).toHaveLength(0);
  });

  it('does not put the secret ID in the error', async () => {
    const fetch: ReleaseFetch = async url => {
      throw new Error(`Failed to fetch ${url}`);
    };
    const error = await getRelease(RELEASE_ID, { fetch }).catch((caught: Error) => caught);
    expect(error).toMatchObject({ reason: 'network' });
    expect(`${error instanceof Error ? error.stack : ''}`).not.toContain(RELEASE_ID);
  });
});

it('repeats only a request that can succeed later', () => {
  expect(canRetryRelease(new ReleaseUnavailableError('timeout'))).toBe(true);
  expect(canRetryRelease(new ReleaseUnavailableError('not_configured'))).toBe(false);
  expect(canRetryRelease(new ReleaseApiError('rate_limited', 429, 60))).toBe(true);
  expect(canRetryRelease(new ReleaseApiError('service_unavailable', 503))).toBe(true);
  expect(canRetryRelease(new ReleaseApiError('conflict', 409))).toBe(false);
  expect(canRetryRelease(new Error('other'))).toBe(false);
});
