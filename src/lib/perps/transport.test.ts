import { PerpsError } from './errors';
import { postPerpsJson } from './transport';

const jsonRes = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  }) as unknown as Response;

describe('perps transport', () => {
  it('retries transient 429/503 only when retryable is true and never retries exchange writes when false', async () => {
    let calls = 0;
    const flakyFetch = jest.fn(async () => {
      calls += 1;
      if (calls < 2) {
        return jsonRes('rate limit', 429);
      }
      return jsonRes({ ok: true }, 200);
    });

    const ok = await postPerpsJson<{ ok: boolean }>(
      'https://hl.test/info',
      { type: 'allMids' },
      {
        retryable: true,
        fetchImpl: flakyFetch as unknown as typeof fetch,
        baseBackoffMs: 1
      }
    );
    expect(ok).toEqual({ ok: true });
    expect(calls).toBe(2);

    calls = 0;
    await expect(
      postPerpsJson(
        'https://hl.test/exchange',
        { action: {} },
        {
          retryable: false,
          fetchImpl: flakyFetch as unknown as typeof fetch,
          baseBackoffMs: 1
        }
      )
    ).rejects.toThrow(PerpsError);
    expect(calls).toBe(1);
  });

  it('aborts on timeout and supports caller AbortSignal cleanly', async () => {
    const hangingFetch = jest.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        })
    );

    await expect(
      postPerpsJson(
        'https://hl.test/info',
        {},
        { timeoutMs: 20, retryable: false, fetchImpl: hangingFetch as unknown as typeof fetch }
      )
    ).rejects.toThrow(/timed out|abort/i);

    const external = new AbortController();
    const p = postPerpsJson(
      'https://hl.test/info',
      {},
      {
        timeoutMs: 5_000,
        retryable: false,
        signal: external.signal,
        fetchImpl: hangingFetch as unknown as typeof fetch
      }
    );
    external.abort();
    await expect(p).rejects.toThrow(PerpsError);
  });

  it('retries a read after a network failure or HTTP timeout and accepts an empty response', async () => {
    const fetchImpl = jest
      .fn<Promise<Response>, Parameters<typeof fetch>>()
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(jsonRes('', 408))
      .mockResolvedValueOnce(jsonRes('', 204));

    await expect(
      postPerpsJson('https://hl.test/info', { type: 'allMids' }, { retryable: true, fetchImpl, baseBackoffMs: 1 })
    ).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('does not make another request after an abort received while reading a retryable response', async () => {
    const abort = new AbortController();
    const response = {
      ...jsonRes('rate limit', 429),
      text: async () => {
        abort.abort();
        return 'rate limit';
      }
    };
    const fetchImpl = jest.fn(async () => response);

    await expect(
      postPerpsJson('https://hl.test/info', {}, { retryable: true, fetchImpl, signal: abort.signal })
    ).rejects.toThrow('Request aborted');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('invokes onBeforeFetch immediately before fetchImpl and skips it when preflight fails or aborted', async () => {
    const events: string[] = [];
    const onBeforeFetch = jest.fn(() => events.push('beforeFetch'));
    const okFetch = jest.fn(async () => {
      events.push('fetch');
      return jsonRes({ ok: true }, 200);
    });

    await postPerpsJson(
      'https://hl.test/exchange',
      { action: {} },
      {
        retryable: false,
        fetchImpl: okFetch as unknown as typeof fetch,
        onBeforeFetch
      }
    );
    expect(events).toEqual(['beforeFetch', 'fetch']);
    expect(onBeforeFetch).toHaveBeenCalledTimes(1);

    onBeforeFetch.mockClear();
    const aborted = new AbortController();
    aborted.abort('cancelled');
    await expect(
      postPerpsJson(
        'https://hl.test/exchange',
        { action: {} },
        {
          retryable: false,
          signal: aborted.signal,
          fetchImpl: okFetch as unknown as typeof fetch,
          onBeforeFetch
        }
      )
    ).rejects.toThrow(PerpsError);
    expect(onBeforeFetch).not.toHaveBeenCalled();

    const prevFetch = globalThis.fetch;
    (globalThis as { fetch?: typeof fetch }).fetch = undefined;
    try {
      await expect(
        postPerpsJson(
          'https://hl.test/exchange',
          { action: {} },
          {
            retryable: false,
            onBeforeFetch
          }
        )
      ).rejects.toThrow(PerpsError);
      expect(onBeforeFetch).not.toHaveBeenCalled();
    } finally {
      (globalThis as { fetch?: typeof fetch }).fetch = prevFetch;
    }
  });
});
