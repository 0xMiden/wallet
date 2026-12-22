/** @jest-environment node */
import { type BridgeConfigSnapshot, getBridgeConfigSnapshot, initBridgeConfig } from 'lib/remote-config/runtime';
import { testBridgeSnapshot } from 'lib/remote-config/testing/fixture';

import {
  DEFAULT_RETRY_AFTER_SECONDS,
  fetchOrdersOpen,
  parseRetryAfter,
  postOrderNote,
  SOLVER_ORDER_MAX_BYTES,
  SOLVER_ORDERS_TIMEOUT_MS,
  type SolverOrderState,
  solverOrdersUrl
} from './solver-orders';

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: jest.fn(),
  initBridgeConfig: jest.fn()
}));

const ETA_URL = 'https://api.forkchoice.xyz/some/path';
const ORDERS_URL = 'https://api.forkchoice.xyz/v1/orders';
const NOTE = new Uint8Array([1, 2, 3, 4]);

function snapshotWith(etaUrl: string | undefined): BridgeConfigSnapshot {
  const base = testBridgeSnapshot();
  if (!base.config) throw new Error('The test configuration is invalid');
  return {
    ...base,
    config: {
      ...base.config,
      swap: etaUrl === undefined ? {} : { etaUrl }
    }
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>();
let previousFetch: PropertyDescriptor | undefined;

beforeAll(() => {
  previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: fetchMock });
});

afterAll(() => {
  if (previousFetch) Object.defineProperty(globalThis, 'fetch', previousFetch);
});

beforeEach(() => {
  fetchMock.mockReset();
  jest.mocked(initBridgeConfig).mockReset();
  jest.mocked(getBridgeConfigSnapshot).mockReturnValue(snapshotWith(ETA_URL));
});

describe('solverOrdersUrl', () => {
  it('is /v1/orders on the origin of swap.etaUrl', () => {
    expect(solverOrdersUrl()).toBe(ORDERS_URL);
  });

  it('is null while the document names no solver', () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(snapshotWith(undefined));
    expect(solverOrdersUrl()).toBeNull();
  });
});

describe('parseRetryAfter', () => {
  const NOW = Date.parse('2026-12-10T12:00:00Z');

  it.each<[string | null, number | null]>([
    ['5', 5],
    [' 30 ', 30],
    ['0', 0],
    ['999999', 3600],
    [null, null],
    ['', null],
    ['soon', null],
    ['-3', null],
    ['Thu, 10 Dec 2026 12:00:07 GMT', 7],
    ['Thu, 10 Dec 2026 11:59:00 GMT', 0]
  ])('reads %p as %p', (header, seconds) => {
    expect(parseRetryAfter(header, NOW)).toBe(seconds);
  });
});

describe('fetchOrdersOpen', () => {
  it('reads an open solver', async () => {
    fetchMock.mockResolvedValue(json(200, { open: true }));
    await expect(fetchOrdersOpen()).resolves.toEqual({ open: true });
    expect(initBridgeConfig).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(ORDERS_URL, expect.objectContaining({ method: 'GET' }));
  });

  it('reads a closed solver with its reason', async () => {
    fetchMock.mockResolvedValue(json(200, { open: false, reason: 'maintenance' }));
    await expect(fetchOrdersOpen()).resolves.toEqual({ open: false, reason: 'maintenance' });
  });

  it.each<[string, () => Promise<Response>]>([
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a body that is not JSON', () => Promise.resolve(new Response('<html>', { status: 200 }))],
    ['a body that is not the API answer', () => Promise.resolve(json(200, { open: 'yes' }))],
    ['a closed answer with no reason', () => Promise.resolve(json(200, { open: false }))],
    ['a status other than 200', () => Promise.resolve(json(503, { error: 'unavailable' }))]
  ])('reads %s as unreachable', async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    await expect(fetchOrdersOpen()).resolves.toEqual({ open: false, reason: 'unreachable' });
  });

  it('reads disabled with no request while the solver is not named', async () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(snapshotWith(undefined));
    await expect(fetchOrdersOpen()).resolves.toEqual({ open: false, reason: 'disabled' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('postOrderNote', () => {
  it('posts the note bytes as an octet stream', async () => {
    fetchMock.mockResolvedValue(json(200, { noteId: '0xabc', state: 'live' }));
    await postOrderNote(NOTE);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(ORDERS_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/octet-stream' });
    expect(init.body).toEqual(NOTE);
    expect(initBridgeConfig).toHaveBeenCalled();
  });

  it.each<SolverOrderState>(['live', 'settling', 'done'])('reads a 200 with state %s as accepted', async state => {
    fetchMock.mockResolvedValue(json(200, { noteId: '0xabc', state }));
    await expect(postOrderNote(NOTE)).resolves.toEqual({ kind: 'accepted', noteId: '0xabc', state });
  });

  it.each<[string, Response]>([
    ['an unknown state', json(200, { noteId: '0xabc', state: 'filled' })],
    ['no note id', json(200, { state: 'live' })],
    ['a body that is not JSON', new Response('not json', { status: 200 })]
  ])('reads a 200 with %s as a retry', async (_name, response) => {
    fetchMock.mockResolvedValue(response);
    await expect(postOrderNote(NOTE)).resolves.toEqual({
      kind: 'retry',
      status: 200,
      reason: 'bad_answer',
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
      ...(_name === 'an unknown state' ? { noteId: '0xabc' } : {})
    });
  });

  it.each<[number, Record<string, string | null>, string]>([
    [409, { noteId: '0xabc', error: 'not_in_block' }, 'not_in_block'],
    [429, { error: 'busy' }, 'busy'],
    [503, { error: 'unavailable', reason: 'node down' }, 'unavailable']
  ])('reads a %i as a retry after its Retry-After', async (status, body, reason) => {
    fetchMock.mockResolvedValue(json(status, body, { 'Retry-After': '7' }));
    const answer = await postOrderNote(NOTE);
    expect(answer).toMatchObject({ kind: 'retry', status, reason, retryAfterSeconds: 7 });
  });

  it.each([403, 408, 502, 504, 404, 500])('reads a %i from the CDN as a retry after 2 s', async status => {
    fetchMock.mockResolvedValue(new Response('<html>error</html>', { status }));
    await expect(postOrderNote(NOTE)).resolves.toEqual({
      kind: 'retry',
      status,
      reason: `http_${status}`,
      retryAfterSeconds: 2
    });
  });

  it.each<[number, Record<string, string | null>, string, string]>([
    [400, { noteId: '0xabc', error: 'invalid', reason: 'unfillable' }, 'invalid', 'unfillable'],
    [400, { noteId: null, error: 'invalid', reason: 'not_a_note' }, 'invalid', 'not_a_note'],
    [413, { error: 'too_large' }, 'too_large', 'too_large'],
    [
      415,
      { error: 'content_type', reason: 'expected application/octet-stream' },
      'content_type',
      'expected application/octet-stream'
    ],
    [422, { noteId: '0xabc', error: 'pair_not_traded' }, 'pair_not_traded', 'pair_not_traded']
  ])('reads a %i as rejected', async (status, body, error, reason) => {
    fetchMock.mockResolvedValue(json(status, body, { 'Retry-After': '5' }));
    await expect(postOrderNote(NOTE)).resolves.toMatchObject({ kind: 'rejected', status, error, reason });
  });

  // A proxy, a CDN or a firewall in front of the solver can answer with these codes too. Only the API's own error
  // body is a refusal; any other body is a retry, so a private order is not cancelled for it.
  it.each<[number, () => Response]>([
    [400, () => new Response('<html>Bad Request</html>', { status: 400, headers: { 'Content-Type': 'text/html' } })],
    [413, () => new Response('', { status: 413 })],
    [415, () => json(415, { error: 'busy' })],
    [422, () => json(422, { reason: 'x' })],
    [422, () => new Response('<html>blocked</html>', { status: 422, headers: { 'Content-Type': 'text/html' } })]
  ])("reads a %i without the API's error body as a retry", async (status, response) => {
    fetchMock.mockResolvedValue(response());
    await expect(postOrderNote(NOTE)).resolves.toEqual({
      kind: 'retry',
      status,
      reason: `http_${status}`,
      retryAfterSeconds: 2
    });
  });

  it("obeys Retry-After on a refusal status without the API's error body", async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 413, headers: { 'Retry-After': '9' } }));
    await expect(postOrderNote(NOTE)).resolves.toMatchObject({ kind: 'retry', status: 413, retryAfterSeconds: 9 });
  });

  it('reads a network failure as a retry', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(postOrderNote(NOTE)).resolves.toEqual({
      kind: 'retry',
      status: null,
      reason: 'network',
      retryAfterSeconds: 2
    });
  });

  it('ends a request that does not answer in time and reads it as a retry', async () => {
    jest.useFakeTimers();
    try {
      fetchMock.mockImplementation(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          })
      );
      const answer = postOrderNote(NOTE);
      await jest.advanceTimersByTimeAsync(SOLVER_ORDERS_TIMEOUT_MS);
      await expect(answer).resolves.toEqual({ kind: 'retry', status: null, reason: 'timeout', retryAfterSeconds: 2 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses a note over the size limit with no request', async () => {
    await expect(postOrderNote(new Uint8Array(SOLVER_ORDER_MAX_BYTES + 1))).resolves.toMatchObject({
      kind: 'rejected',
      error: 'too_large'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks for a retry with no request while the document names no solver', async () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue(snapshotWith(undefined));
    await expect(postOrderNote(NOTE)).resolves.toMatchObject({ kind: 'retry', reason: 'no_service' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
