/** @jest-environment node */
import { readMainnetJson } from './mainnet-read-json.mjs';

describe('readMainnetJson', () => {
  it('returns parsed JSON body and optional server date header', async () => {
    const dateHeader = 'Thu, 01 Jan 2026 00:00:00 GMT';
    const fetchImpl = jest.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json', date: dateHeader }
        })
    );
    await expect(
      readMainnetJson('https://example.test/data', { fetchImpl, label: 'fixture', timeoutMs: 1_000, delays: [1] })
    ).resolves.toEqual({ ok: true });
    await expect(
      readMainnetJson('https://example.test/data', {
        fetchImpl,
        label: 'fixture',
        timeoutMs: 1_000,
        delays: [1],
        withDate: true
      })
    ).resolves.toEqual({ body: { ok: true }, date: Date.parse(dateHeader) });
  });

  it('rejects missing server date when withDate is requested and invalid JSON immediately', async () => {
    const noDate = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await expect(
      readMainnetJson('https://example.test/data', {
        fetchImpl: noDate,
        label: 'fixture',
        timeoutMs: 1_000,
        delays: [1],
        withDate: true
      })
    ).rejects.toThrow('no server date');

    const badJson = jest.fn(async () => ({
      ok: true,
      headers: new Headers(),
      json: async () => {
        throw new SyntaxError('bad json');
      }
    }));
    await expect(
      readMainnetJson('https://example.test/data', {
        fetchImpl: badJson,
        label: 'fixture',
        timeoutMs: 1_000,
        delays: [1]
      })
    ).rejects.toThrow('invalid JSON');
    expect(badJson).toHaveBeenCalledTimes(1);
  });

  it('honors Retry-After overrides and x-ratelimit-reset bounds instead of status defaults', async () => {
    // 503 normally defaults to immediate retry (0ms); retry-after: 60 exceeds delays: [5] so it must stop after 1 call.
    const slow503 = jest.fn(async () => new Response('busy', { status: 503, headers: { 'retry-after': '60' } }));
    await expect(
      readMainnetJson('https://example.test/data', {
        fetchImpl: slow503,
        label: 'fixture',
        timeoutMs: 1_000,
        delays: [5]
      })
    ).rejects.toThrow('HTTP 503');
    expect(slow503).toHaveBeenCalledTimes(1);

    // 429 normally defaults to 60_000ms (> delays: [5]); retry-after: 0 overrides it so retry succeeds.
    const fast429 = jest
      .fn()
      .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    await expect(
      readMainnetJson('https://example.test/data', {
        fetchImpl: fast429,
        label: 'fixture',
        timeoutMs: 1_000,
        delays: [5]
      })
    ).resolves.toEqual({ ok: 1 });
    expect(fast429).toHaveBeenCalledTimes(2);

    // HTTP-date Retry-After relative to the Date header.
    const dateNow = 'Thu, 01 Jan 2026 00:00:00 GMT';
    const retryLater = 'Thu, 01 Jan 2026 00:01:00 GMT';
    const dateHeader503 = jest.fn(
      async () => new Response('busy', { status: 503, headers: { date: dateNow, 'retry-after': retryLater } })
    );
    await expect(
      readMainnetJson('https://example.test/data', {
        fetchImpl: dateHeader503,
        label: 'fixture',
        timeoutMs: 1_000,
        delays: [5]
      })
    ).rejects.toThrow('HTTP 503');
    expect(dateHeader503).toHaveBeenCalledTimes(1);

    // x-ratelimit-remaining: 0 with future reset exceeds largestDelay and stops immediately.
    const nowSec = Math.floor(Date.parse(dateNow) / 1000);
    const rateLimited = jest.fn(
      async () =>
        new Response('limited', {
          status: 403,
          headers: { date: dateNow, 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(nowSec + 120) }
        })
    );
    await expect(
      readMainnetJson('https://example.test/data', {
        fetchImpl: rateLimited,
        label: 'fixture',
        timeoutMs: 1_000,
        delays: [5]
      })
    ).rejects.toThrow('HTTP 403');
    expect(rateLimited).toHaveBeenCalledTimes(1);
  });

  it('wraps exhausted transport errors', async () => {
    const fetchImpl = jest.fn(async () => {
      throw new TypeError('network down');
    });
    await expect(
      readMainnetJson('https://example.test/data', { fetchImpl, label: 'fixture', timeoutMs: 1_000, delays: [1] })
    ).rejects.toThrow('transport failed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
