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

    // HTTP-date Retry-After and x-ratelimit-reset relative to the Date header with Date.now() skewed away from Date.
    const dateNow = 'Thu, 01 Jan 2026 00:00:00 GMT';
    const retryLater = 'Thu, 01 Jan 2026 00:01:00 GMT';
    const nowSec = Math.floor(Date.parse(dateNow) / 1000);
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(dateNow) + 120_000);
    try {
      // With Date.now() 2m ahead of headers.date, falling back to local time would yield 0ms and retry.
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

      const rfc850503 = jest.fn(
        async () =>
          new Response('busy', {
            status: 503,
            headers: { date: dateNow, 'retry-after': 'Thursday, 01-Jan-26 00:01:00 GMT' }
          })
      );
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: rfc850503,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).rejects.toThrow('HTTP 503');
      expect(rfc850503).toHaveBeenCalledTimes(1);

      const asctime503 = jest.fn(
        async () =>
          new Response('busy', {
            status: 503,
            headers: { date: dateNow, 'retry-after': 'Thu Jan  1 00:01:00 2026' }
          })
      );
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: asctime503,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).rejects.toThrow('HTTP 503');
      expect(asctime503).toHaveBeenCalledTimes(1);

      // x-ratelimit-remaining: 0 with future reset relative to headers.date exceeds largestDelay even when Date.now() is past reset.
      const rateLimited = jest.fn(
        async () =>
          new Response('limited', {
            status: 403,
            headers: {
              date: dateNow,
              'retry-after': '0',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(nowSec + 60)
            }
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

      // With Date.now() 2m behind headers.date, falling back to local time would yield 120s and refuse to retry.
      nowSpy.mockReturnValue(Date.parse(dateNow) - 120_000);
      const dateHeader429 = jest
        .fn()
        .mockResolvedValueOnce(
          new Response('slow down', { status: 429, headers: { date: dateNow, 'retry-after': dateNow } })
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 3 }), { status: 200 }));
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: dateHeader429,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).resolves.toEqual({ ok: 3 });
      expect(dateHeader429).toHaveBeenCalledTimes(2);

      const rfc850Retry429 = jest
        .fn()
        .mockResolvedValueOnce(
          new Response('slow down', {
            status: 429,
            headers: { date: dateNow, 'retry-after': 'Thursday, 01-Jan-26 00:00:00 GMT' }
          })
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 4 }), { status: 200 }));
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: rfc850Retry429,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).resolves.toEqual({ ok: 4 });
      expect(rfc850Retry429).toHaveBeenCalledTimes(2);

      const asctimeRetry429 = jest
        .fn()
        .mockResolvedValueOnce(
          new Response('slow down', {
            status: 429,
            headers: { date: dateNow, 'retry-after': 'Thu Jan  1 00:00:00 2026' }
          })
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 5 }), { status: 200 }));
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: asctimeRetry429,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).resolves.toEqual({ ok: 5 });
      expect(asctimeRetry429).toHaveBeenCalledTimes(2);

      const badDate = jest.fn(
        async () => new Response('slow down', { status: 429, headers: { date: dateNow, 'retry-after': 'not-a-date' } })
      );
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: badDate,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).rejects.toThrow('HTTP 429');
      expect(badDate).toHaveBeenCalledTimes(1);

      const impossibleDate = jest.fn(
        async () =>
          new Response('slow down', {
            status: 429,
            headers: { date: dateNow, 'retry-after': 'Thu, 32 Jan 2026 00:00:00 GMT' }
          })
      );
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: impossibleDate,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).rejects.toThrow('HTTP 429');
      expect(impossibleDate).toHaveBeenCalledTimes(1);

      for (const badHeaderDate of [
        'Thu, 32 Jan 2026 00:00:00 GMT',
        'Friday, 01-Jan-26 00:00:00 GMT',
        'Fri Jan  1 00:00:00 2026'
      ]) {
        const badWithDate = jest.fn(
          async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { date: badHeaderDate } })
        );
        await expect(
          readMainnetJson('https://example.test/data', {
            fetchImpl: badWithDate,
            label: 'fixture',
            timeoutMs: 1_000,
            delays: [1],
            withDate: true
          })
        ).rejects.toThrow('no server date');
      }

      // Missing x-ratelimit-reset with x-ratelimit-remaining: 0 stops immediately even on 429 with retry-after: 0.
      const missingReset = jest.fn(
        async () =>
          new Response('limited', {
            status: 429,
            headers: { date: dateNow, 'retry-after': '0', 'x-ratelimit-remaining': '0' }
          })
      );
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: missingReset,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).rejects.toThrow('HTTP 429');
      expect(missingReset).toHaveBeenCalledTimes(1);

      // Short x-ratelimit-reset relative to headers.date overrides both 429 default and behind-skewed Date.now().
      const shortReset = jest
        .fn()
        .mockResolvedValueOnce(
          new Response('limited', {
            status: 429,
            headers: {
              date: dateNow,
              'retry-after': '0',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(nowSec)
            }
          })
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ ok: 2 }), { status: 200 }));
      await expect(
        readMainnetJson('https://example.test/data', {
          fetchImpl: shortReset,
          label: 'fixture',
          timeoutMs: 1_000,
          delays: [5]
        })
      ).resolves.toEqual({ ok: 2 });
      expect(shortReset).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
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
