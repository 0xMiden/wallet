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
});
