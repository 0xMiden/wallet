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

  it('retries retryable 5xx responses and honors Retry-After bounds', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    await expect(
      readMainnetJson('https://example.test/data', { fetchImpl, label: 'fixture', timeoutMs: 1_000, delays: [5] })
    ).resolves.toEqual({ ok: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const throttled = jest.fn(async () => new Response('slow down', { status: 429, headers: { 'retry-after': '60' } }));
    await expect(
      readMainnetJson('https://example.test/data', {
        fetchImpl: throttled,
        label: 'fixture',
        timeoutMs: 1_000,
        delays: [5]
      })
    ).rejects.toThrow('HTTP 429');
    expect(throttled).toHaveBeenCalledTimes(1);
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
