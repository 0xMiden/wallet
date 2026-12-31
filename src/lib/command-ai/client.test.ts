import {
  COMMAND_AI_PROXY_STORAGE_KEY,
  CommandAiClientError,
  compileCommandPrompt,
  resetCommandAiCapabilityCacheForTests,
  resolveCommandAiEndpoint
} from './client';

describe('command-ai client', () => {
  const originalFetch = global.fetch;
  const originalEnvUrl = process.env.COMMAND_AI_PROXY_URL;

  beforeEach(() => {
    localStorage.clear();
    delete process.env.COMMAND_AI_PROXY_URL;
    resetCommandAiCapabilityCacheForTests();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalEnvUrl === undefined) delete process.env.COMMAND_AI_PROXY_URL;
    else process.env.COMMAND_AI_PROXY_URL = originalEnvUrl;
  });

  it('accepts https and loopback http endpoints while rejecting arbitrary insecure http', () => {
    expect(resolveCommandAiEndpoint('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(resolveCommandAiEndpoint('http://localhost:8787')).toBe('http://localhost:8787');
    expect(resolveCommandAiEndpoint('https://ai.bread.example/')).toBe('https://ai.bread.example');
    expect(resolveCommandAiEndpoint('http://evil.example.com')).toBeNull();

    localStorage.setItem(COMMAND_AI_PROXY_STORAGE_KEY, 'http://127.0.0.1:9000/');
    expect(resolveCommandAiEndpoint()).toBe('http://127.0.0.1:9000');
  });

  it('prioritizes explicit override > localStorage > COMMAND_AI_PROXY_URL', () => {
    process.env.COMMAND_AI_PROXY_URL = 'https://miden-command-ai.example.workers.dev/';
    expect(resolveCommandAiEndpoint()).toBe('https://miden-command-ai.example.workers.dev');

    localStorage.setItem(COMMAND_AI_PROXY_STORAGE_KEY, 'http://127.0.0.1:8787/');
    expect(resolveCommandAiEndpoint()).toBe('http://127.0.0.1:8787');

    expect(resolveCommandAiEndpoint('https://override.example/')).toBe('https://override.example');
  });

  it('sends stateless redacted payload with credentials omitted and validates strict output', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          output: {
            result: {
              op: 'set_intent',
              action: 'send',
              amount: { kind: 'exact_ref', ref: 'AMT_1' },
              asset: 'MIDEN',
              to_asset: null,
              from_chain: null,
              to_chain: null,
              recipient_ref: 'CONTACT_1',
              provider: null,
              note_type: null,
              earn_op: null
            }
          }
        })
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const out = await compileCommandPrompt({
      redactedText: 'send <AMT_1> MIDEN to <CONTACT_1>',
      endpoint: 'http://127.0.0.1:8787'
    });

    expect(out.op).toBe('set_intent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8787/v1/compile');
    expect(init.credentials).toBe('omit');
    expect(JSON.parse(init.body as string)).toEqual({
      redactedText: 'send <AMT_1> MIDEN to <CONTACT_1>'
    });
  });

  it('classifies unconfigured, rate_limited, unavailable, and invalid_response errors cleanly', async () => {
    await expect(compileCommandPrompt({ redactedText: 'send <AMT_1> ETH' })).rejects.toMatchObject({
      name: 'CommandAiClientError',
      code: 'unconfigured'
    });

    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429 }) as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({ redactedText: 'test', endpoint: 'http://127.0.0.1:8787' })
    ).rejects.toMatchObject({ code: 'rate_limited' });

    global.fetch = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => '{bad json' }) as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({ redactedText: 'test', endpoint: 'http://127.0.0.1:8787' })
    ).rejects.toBeInstanceOf(CommandAiClientError);
  });

  it('review regression fails closed when a legacy Worker rejects help context', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Unexpected field: helpContext.' })
      })
      .mockResolvedValueOnce({ status: 200, ok: true, text: async () => '{"output":{"op":"cancel"}}' });
    global.fetch = fetchMock as unknown as typeof fetch;
    const request = { redactedText: 'cancel', helpContext: 'Privacy', endpoint: 'http://127.0.0.1:8787' } as const;

    await expect(compileCommandPrompt(request)).rejects.toMatchObject({ code: 'unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      redactedText: 'cancel',
      helpContext: 'Privacy',
      answers: ['performance']
    });
  });

  it('tells the Worker the app can show performance answers on every first message', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          output: {
            result: {
              op: 'query_ledger',
              query: 'performance',
              asset: null,
              counterparty_ref: null,
              direction: 'all',
              window: 'prev_month'
            }
          }
        })
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    const out = await compileCommandPrompt({
      redactedText: 'how did my portfolio perform last month',
      helpContext: null,
      endpoint: 'http://127.0.0.1:8787'
    });
    expect(out.op).toBe('query_performance');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      redactedText: 'how did my portfolio perform last month',
      helpContext: null,
      answers: ['performance']
    });
  });

  it('asks a Worker from before performance answers again without the flag', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Unexpected field: answers.' })
      })
      .mockResolvedValueOnce({ status: 200, ok: true, text: async () => '{"output":{"op":"cancel"}}' });
    global.fetch = fetchMock as unknown as typeof fetch;
    const request = { redactedText: 'cancel', helpContext: null, endpoint: 'http://127.0.0.1:8787' } as const;

    await expect(compileCommandPrompt(request)).resolves.toEqual({ op: 'cancel' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ redactedText: 'cancel', helpContext: null });
  });

  it('sends helpContext and snapshot together in one request for clarification follow-ups', async () => {
    const snapshot = {
      missingSlot: 'provider',
      allowedOptionIds: ['option_1'],
      draft: {
        action: 'bridge',
        asset: 'USDC',
        to_asset: null,
        from_chain: null,
        to_chain: 'miden',
        hasAmount: true,
        hasRecipient: false,
        provider: null,
        note_type: null,
        earn_op: null
      }
    };
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          output: {
            result: {
              op: 'patch_slots',
              patch: {
                action: null,
                amount: null,
                asset: null,
                to_asset: null,
                from_chain: null,
                to_chain: null,
                recipient_ref: null,
                provider: 'agglayer',
                note_type: null,
                earn_op: null
              }
            }
          }
        })
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const out = await compileCommandPrompt({
      redactedText: 'agglayer',
      helpContext: null,
      snapshot,
      endpoint: 'http://127.0.0.1:8787'
    });

    expect(out.op).toBe('patch_slots');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      redactedText: 'agglayer',
      helpContext: null,
      snapshot,
      answers: ['performance']
    });
  });

  it('falls back to the legacy two-step flow when an older Worker rejects helpContext with snapshot', async () => {
    const snapshot = {
      missingSlot: 'provider',
      allowedOptionIds: ['option_1'],
      draft: {
        action: 'bridge',
        asset: 'USDC',
        to_asset: null,
        from_chain: null,
        to_chain: 'miden',
        hasAmount: true,
        hasRecipient: false,
        provider: null,
        note_type: null,
        earn_op: null
      }
    };
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'cancel' } })
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const out = await compileCommandPrompt({
      redactedText: 'cancel',
      helpContext: null,
      snapshot,
      endpoint: 'http://127.0.0.1:8787'
    });

    expect(out).toEqual({ op: 'cancel' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      redactedText: 'cancel',
      helpContext: null,
      answers: ['performance']
    });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
      redactedText: 'cancel',
      snapshot
    });
  });

  it('does not re-send answers during the two-step fallback after the Worker already rejected answers', async () => {
    const snapshot = {
      missingSlot: 'provider',
      allowedOptionIds: ['option_1'],
      draft: {
        action: 'bridge',
        asset: 'USDC',
        to_asset: null,
        from_chain: null,
        to_chain: 'miden',
        hasAmount: true,
        hasRecipient: false,
        provider: null,
        note_type: null,
        earn_op: null
      }
    };
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Unexpected field: answers.' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'cancel' } })
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const out = await compileCommandPrompt({
      redactedText: 'cancel',
      helpContext: null,
      snapshot,
      endpoint: 'http://127.0.0.1:8787'
    });

    expect(out).toEqual({ op: 'cancel' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      redactedText: 'cancel',
      helpContext: null,
      snapshot
    });
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
      redactedText: 'cancel',
      helpContext: null
    });
    expect(JSON.parse(fetchMock.mock.calls[3][1].body)).toEqual({
      redactedText: 'cancel',
      snapshot
    });
  });

  const sampleSnapshot = {
    missingSlot: 'provider',
    allowedOptionIds: ['option_1'],
    draft: {
      action: 'bridge',
      asset: 'USDC',
      to_asset: null,
      from_chain: null,
      to_chain: 'miden',
      hasAmount: true,
      hasRecipient: false,
      provider: null,
      note_type: null,
      earn_op: null
    }
  };

  it('gives each fallback attempt its own 12 s timeout and honors external aborts including during 400 body reads', async () => {
    jest.useFakeTimers();
    try {
      const delayed = (ms: number, response: Partial<Response>) => (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(response as Response), ms);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        });

      const fetchMock = jest
        .fn()
        .mockImplementationOnce(
          delayed(100, {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
          })
        )
        .mockImplementationOnce(
          delayed(7_000, {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
          })
        )
        .mockImplementationOnce(
          delayed(7_000, {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ output: { op: 'cancel' } })
          })
        );
      global.fetch = fetchMock as unknown as typeof fetch;

      const promise = compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      });
      await jest.advanceTimersByTimeAsync(15_000);
      await expect(promise).resolves.toEqual({ op: 'cancel' });

      // Stalled 400 body read should reject with timeout or aborted rather than unavailable.
      resetCommandAiCapabilityCacheForTests();
      const abortController = new AbortController();
      global.fetch = jest.fn().mockImplementationOnce(async (_url: string, init?: RequestInit) => ({
        ok: false,
        status: 400,
        text: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('body aborted')), { once: true });
          })
      })) as unknown as typeof fetch;
      const abortedPromise = compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787',
        signal: abortController.signal
      });
      await Promise.resolve();
      abortController.abort();
      await expect(abortedPromise).rejects.toMatchObject({ code: 'aborted' });

      resetCommandAiCapabilityCacheForTests();
      global.fetch = jest.fn().mockImplementationOnce(async (_url: string, init?: RequestInit) => ({
        ok: false,
        status: 400,
        text: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('body timed out')), { once: true });
          })
      })) as unknown as typeof fetch;
      const timeoutPromise = compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      });
      await Promise.all([
        expect(timeoutPromise).rejects.toMatchObject({ code: 'timeout' }),
        jest.advanceTimersByTimeAsync(12_001)
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('caches unsupported capabilities per endpoint with TTL and retries answers on cached legacy help-only calls', async () => {
    jest.useFakeTimers();
    try {
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { op: 'cancel' } })
        } as Response)
        // Second call skips combined probe, hits help-only with answers, and retries without answers (3p2 P1).
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: 'bad_request', message: 'Unexpected field: answers.' })
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { op: 'cancel' } })
        } as Response)
        // Third call after TTL expiry re-probes combined + answers.
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { op: 'cancel' } })
        } as Response);
      global.fetch = fetchMock as unknown as typeof fetch;

      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'http://127.0.0.1:8787'
        })
      ).resolves.toEqual({ op: 'cancel' });

      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'http://127.0.0.1:8787'
        })
      ).resolves.toEqual({ op: 'cancel' });
      expect(JSON.parse(String((fetchMock.mock.calls[3][1] as RequestInit).body))).toEqual({
        redactedText: 'cancel',
        helpContext: null,
        answers: ['performance']
      });
      expect(JSON.parse(String((fetchMock.mock.calls[4][1] as RequestInit).body))).toEqual({
        redactedText: 'cancel',
        helpContext: null
      });

      jest.advanceTimersByTime(5 * 60_000 + 1);
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'http://127.0.0.1:8787'
        })
      ).resolves.toEqual({ op: 'cancel' });
      expect(JSON.parse(String((fetchMock.mock.calls[6][1] as RequestInit).body))).toEqual({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        answers: ['performance']
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns explain and query_performance early during legacy fallback and rejects unexpected explain on non-help calls', async () => {
    const explain = { op: 'explain', topic: 'Privacy', answer: 'Private notes stay off chain.' };
    const perf = { op: 'query_performance', asset: null, window: 'prev_month' };

    const explainFetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: explain })
      } as Response);
    global.fetch = explainFetch as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({
        redactedText: 'How private is it?',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).resolves.toEqual(explain);
    expect(explainFetch).toHaveBeenCalledTimes(2);

    resetCommandAiCapabilityCacheForTests();
    const perfFetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            output: {
              op: 'query_ledger',
              query: 'performance',
              asset: null,
              counterparty_ref: null,
              direction: 'all',
              window: 'prev_month'
            }
          })
      } as Response);
    global.fetch = perfFetch as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({
        redactedText: 'how did my portfolio perform last month',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).resolves.toEqual(perf);
    expect(perfFetch).toHaveBeenCalledTimes(2);

    resetCommandAiCapabilityCacheForTests();
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ output: explain })
    }) as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({
        redactedText: 'agglayer',
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).rejects.toMatchObject({ code: 'invalid_response', message: 'Unexpected explanation' });

    resetCommandAiCapabilityCacheForTests();
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: explain })
      }) as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({
        redactedText: 'agglayer',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).rejects.toMatchObject({ code: 'invalid_response', message: 'Unexpected explanation' });
  });

  it('clears cached combined rejection when help-only retry also returns Invalid help context', async () => {
    const fetchMock = jest
      .fn()
      // Prime noCombinedUntil with a combined 400 followed by a 200 help-only reply.
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'explain', topic: 'Privacy', answer: 'Private notes.' } })
      } as Response)
      // Cached legacy call whose help-only step returns Invalid help context clears noCombinedUntil.
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
      } as Response)
      // Next call re-probes combined payload with snapshot and answers.
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'cancel' } })
      } as Response);
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      compileCommandPrompt({
        redactedText: 'How private is it?',
        helpContext: 'Privacy',
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).resolves.toEqual({ op: 'explain', topic: 'Privacy', answer: 'Private notes.' });

    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: 'Privacy',
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).rejects.toMatchObject({ code: 'unavailable' });

    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).resolves.toEqual({ op: 'cancel' });
    expect(JSON.parse(String((fetchMock.mock.calls[3][1] as RequestInit).body))).toEqual({
      redactedText: 'cancel',
      helpContext: null,
      snapshot: sampleSnapshot,
      answers: ['performance']
    });
  });

  it('does not cache noCombinedUntil on help-only failures or while the retry is in flight', async () => {
    let resolveHelp!: (value: Response) => void;
    let markHelpStarted!: () => void;
    const helpStarted = new Promise<void>(resolve => {
      markHelpStarted = resolve;
    });
    const inFlightBodies: Record<string, unknown>[] = [];
    const fetchMock = jest.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      inFlightBodies.push(body);
      if (inFlightBodies.length === 1) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
        } as Response;
      }
      if (inFlightBodies.length === 2) {
        markHelpStarted();
        return await new Promise<Response>(resolve => {
          resolveHelp = resolve;
        });
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'cancel' } })
      } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const first = compileCommandPrompt({
      redactedText: 'cancel',
      helpContext: 'Privacy',
      snapshot: sampleSnapshot,
      endpoint: 'http://127.0.0.1:8787'
    });
    await helpStarted;

    // Concurrent request while help-only retry is in flight still probes combined.
    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).resolves.toEqual({ op: 'cancel' });
    expect(inFlightBodies[2]).toHaveProperty('snapshot');

    // Step 2 failing with 503 must not cache noCombinedUntil.
    resolveHelp({ ok: false, status: 503 } as Response);
    await expect(first).rejects.toMatchObject({ code: 'unavailable' });

    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'http://127.0.0.1:8787'
      })
    ).resolves.toEqual({ op: 'cancel' });
    expect(inFlightBodies[3]).toHaveProperty('snapshot');
  });

  it('prunes expired capability cache entries before evicting and enforces 32-entry LRU order', async () => {
    jest.useFakeTimers();
    try {
      const legacyStep = (endpoint: string) => `${endpoint}/v1/compile`;
      const seenBodies = new Map<string, Record<string, unknown>[]>();
      const rejectedCombined = new Set<string>();
      global.fetch = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const list = seenBodies.get(url) ?? [];
        list.push(body);
        seenBodies.set(url, list);
        if (rejectedCombined.has(url) && 'helpContext' in body && 'snapshot' in body) {
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ error: 'bad_request', message: 'Invalid help context.' })
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { op: 'cancel' } })
        } as Response;
      }) as unknown as typeof fetch;

      const ep = (i: number) => `https://worker-${i}.example`;
      const call = async (i: number) => {
        rejectedCombined.add(legacyStep(ep(i)));
        await compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: ep(i)
        });
      };

      // Insert ep(0) at t=0, then advance 1s and insert ep(1)..ep(31).
      await call(0);
      jest.advanceTimersByTime(1_000);
      for (let i = 1; i < 32; i++) await call(i);

      // Refresh ep(0) at t=299s (still valid) so it moves to MRU behind ep(1) without extending its 300s TTL.
      jest.advanceTimersByTime(5 * 60_000 - 2_000);
      await compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: ep(0)
      });

      // Advance past ep(0) TTL (still < ep(1)..ep(31) TTL): inserting ep(32) prunes expired ep(0) instead of live ep(1).
      jest.advanceTimersByTime(1_500);
      await call(32);
      seenBodies.clear();
      await call(1);
      expect(seenBodies.get(legacyStep(ep(1)))![0]).not.toHaveProperty('snapshot');

      // Now 32 live entries exist (ep(1)..ep(32), with ep(1) refreshed by the read above); ep(2) is oldest unread.
      seenBodies.clear();
      await call(33);
      // ep(2) was evicted (first POST probes combined); ep(1) was refreshed (first POST skips combined).
      seenBodies.clear();
      await call(2);
      expect(seenBodies.get(legacyStep(ep(2)))![0]).toHaveProperty('snapshot');
      seenBodies.clear();
      await call(1);
      expect(seenBodies.get(legacyStep(ep(1)))![0]).not.toHaveProperty('snapshot');
    } finally {
      jest.useRealTimers();
    }
  });

  it('enforces a streaming UTF-8 MAX_RESPONSE_BYTES cap on HTTP 400 and HTTP 200 responses', async () => {
    const parseSpy = jest.spyOn(JSON, 'parse');
    try {
      const makeStreamBody = (chunks: Uint8Array[]) => {
        let index = 0;
        const read = jest.fn(async () =>
          index < chunks.length ? { done: false, value: chunks[index++] } : { done: true, value: undefined }
        );
        return { body: { getReader: () => ({ read }) }, read };
      };

      // (1) Streaming HTTP 400 exceeding 64 KiB stops reading chunks, aborts the signal, and rejects unavailable.
      let signal400: AbortSignal | undefined;
      const stream400 = makeStreamBody([new Uint8Array(64 * 1024 + 1), new Uint8Array(10)]);
      const fetch400 = jest.fn(async (_url: string, init?: RequestInit) => {
        signal400 = init?.signal ?? undefined;
        return { ok: false, status: 400, body: stream400.body };
      }) as unknown as typeof fetch;
      global.fetch = fetch400;
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'https://oversized-stream-400.example/v1/compile'
        })
      ).rejects.toMatchObject({ code: 'unavailable' });
      expect(fetch400).toHaveBeenCalledTimes(1);
      expect(stream400.read).toHaveBeenCalledTimes(1);
      expect(signal400?.aborted).toBe(true);

      // (2) Streaming HTTP 200 exceeding 64 KiB stops reading chunks, aborts the signal, and rejects invalid_response.
      let signal200: AbortSignal | undefined;
      const stream200 = makeStreamBody([new Uint8Array(64 * 1024 + 1), new Uint8Array(10)]);
      const fetch200 = jest.fn(async (_url: string, init?: RequestInit) => {
        signal200 = init?.signal ?? undefined;
        return { ok: true, status: 200, body: stream200.body };
      }) as unknown as typeof fetch;
      global.fetch = fetch200;
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          endpoint: 'https://oversized-stream-200.example/v1/compile'
        })
      ).rejects.toMatchObject({ code: 'invalid_response' });
      expect(stream200.read).toHaveBeenCalledTimes(1);
      expect(signal200?.aborted).toBe(true);

      // (3) Multi-byte UTF-8 under 65,536 UTF-16 units but over 65,536 bytes is rejected without JSON.parse on 400 and 200.
      const multibyte400 = JSON.stringify({ message: 'Invalid help context.', pad: '€'.repeat(25_000) });
      expect(multibyte400.length).toBeLessThan(64 * 1024);
      const multibyte200 = JSON.stringify({ output: { op: 'cancel' }, pad: '€'.repeat(25_000) });
      expect(multibyte200.length).toBeLessThan(64 * 1024);
      parseSpy.mockClear();
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 400, text: async () => multibyte400 })
        .mockResolvedValueOnce({ ok: true, status: 200, text: async () => multibyte200 }) as unknown as typeof fetch;
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'https://multibyte-400.example/v1/compile'
        })
      ).rejects.toMatchObject({ code: 'unavailable' });
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          endpoint: 'https://multibyte-200.example/v1/compile'
        })
      ).rejects.toMatchObject({ code: 'invalid_response' });
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('rejects oversized Content-Length before reading body, enforces post-resolve abort, and caps cumulative fallback budget', async () => {
    // F53: oversized Content-Length header short-circuits before reading body on 200 and 400.
    const text200 = jest.fn(async () => JSON.stringify({ output: { op: 'cancel' } }));
    const text400 = jest.fn(async () => JSON.stringify({ message: 'Invalid help context.' }));
    const getReader400 = jest.fn();
    let oversized400Signal: AbortSignal | undefined;
    const exact200 = jest.fn(async () => JSON.stringify({ output: { op: 'cancel' } }));
    const exact400 = jest.fn(async () => JSON.stringify({ message: 'Invalid help context.' }));
    const fetchCL = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(64 * 1024 + 1) }),
        text: text200
      })
      .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
        oversized400Signal = init?.signal ?? undefined;
        return {
          ok: false,
          status: 400,
          headers: new Headers({ 'content-length': String(64 * 1024 + 1) }),
          body: { getReader: getReader400 },
          text: text400
        };
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(64 * 1024) }),
        text: exact200
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: new Headers({ 'content-length': String(64 * 1024) }),
        text: exact400
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output: { op: 'cancel' } })
      });
    global.fetch = fetchCL as unknown as typeof fetch;

    await expect(
      compileCommandPrompt({ redactedText: 'cancel', endpoint: 'https://cl-200.example' })
    ).rejects.toMatchObject({ code: 'invalid_response' });
    expect(text200).not.toHaveBeenCalled();

    fetchCL.mockClear();
    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'https://cl-400.example'
      })
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(fetchCL).toHaveBeenCalledTimes(1);
    expect(getReader400).not.toHaveBeenCalled();
    expect(text400).not.toHaveBeenCalled();
    expect(oversized400Signal?.aborted).toBe(true);

    // Exact 64 KiB boundary is accepted and read on both 200 and 400.
    await expect(
      compileCommandPrompt({ redactedText: 'cancel', endpoint: 'https://cl-exact-200.example' })
    ).resolves.toEqual({ op: 'cancel' });
    expect(exact200).toHaveBeenCalledTimes(1);

    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'https://cl-exact-400.example'
      })
    ).resolves.toEqual({ op: 'cancel' });
    expect(exact400).toHaveBeenCalledTimes(1);

    // F76: caller abort occurring right as fetch resolves throws aborted without reading the body.
    const caller = new AbortController();
    const abortedText = jest.fn(async () => JSON.stringify({ output: { op: 'cancel' } }));
    global.fetch = jest.fn(async () => {
      caller.abort();
      return {
        ok: true,
        status: 200,
        text: abortedText
      };
    }) as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({ redactedText: 'cancel', endpoint: 'https://post-abort.example', signal: caller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(abortedText).not.toHaveBeenCalled();

    // Caller abort preempts CommandAiClientError (e.g. 500 or 429 or invalid JSON).
    for (const badResponse of [
      { ok: false, status: 500, text: async () => '' },
      { ok: false, status: 429, text: async () => '' },
      { ok: true, status: 200, text: async () => '{bad json' }
    ]) {
      const abortOnErr = new AbortController();
      global.fetch = jest.fn(async () => {
        abortOnErr.abort();
        return badResponse;
      }) as unknown as typeof fetch;
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          endpoint: 'https://abort-error.example',
          signal: abortOnErr.signal
        })
      ).rejects.toMatchObject({ code: 'aborted' });
    }

    // F36/F61: cumulative 24s fallback budget clamps Attempt 3's timer to remaining 2s budget.
    jest.useFakeTimers();
    try {
      let attempt3Signal: AbortSignal | undefined;
      const slowFetch = jest
        .fn()
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(11_000);
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ message: 'Unexpected field: answers.' })
          };
        })
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(11_000);
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ message: 'Invalid help context.' })
          };
        })
        .mockImplementationOnce(
          (_url: string, init?: RequestInit) =>
            new Promise<Response>((resolve, reject) => {
              attempt3Signal = init?.signal ?? undefined;
              const timer = setTimeout(
                () =>
                  resolve({
                    ok: true,
                    status: 200,
                    text: async () =>
                      JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
                  } as Response),
                3_000
              );
              init?.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  const err = new Error('aborted');
                  err.name = 'AbortError';
                  reject(err);
                },
                { once: true }
              );
            })
        );
      global.fetch = slowFetch as unknown as typeof fetch;

      const budgetPromise = compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'https://slow-budget.example'
      });
      await Promise.all([
        expect(budgetPromise).rejects.toMatchObject({ code: 'timeout' }),
        jest.advanceTimersByTimeAsync(2_000)
      ]);
      expect(slowFetch).toHaveBeenCalledTimes(3);
      expect(attempt3Signal?.aborted).toBe(true);

      // Post-resolve timeout when Attempt 3 ignores signal: rejects timeout without caching noCombinedUntil.
      for (const terminalPayload of [
        { op: 'unsupported', reason: '', suggested_route: null },
        { op: 'explain', topic: 'Privacy', answer: 'Private notes.' }
      ]) {
        resetCommandAiCapabilityCacheForTests();
        const lateText = jest.fn(async () => JSON.stringify({ output: terminalPayload }));
        const lateBodies: Record<string, unknown>[] = [];
        global.fetch = jest
          .fn()
          .mockImplementationOnce(async () => {
            jest.advanceTimersByTime(11_000);
            return {
              ok: false,
              status: 400,
              text: async () => JSON.stringify({ message: 'Unexpected field: answers.' })
            };
          })
          .mockImplementationOnce(async () => {
            jest.advanceTimersByTime(11_000);
            return {
              ok: false,
              status: 400,
              text: async () => JSON.stringify({ message: 'Invalid help context.' })
            };
          })
          .mockImplementationOnce(async () => {
            jest.advanceTimersByTime(3_000);
            return {
              ok: true,
              status: 200,
              text: lateText
            };
          })
          .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
            lateBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ output: { op: 'cancel' } })
            };
          }) as unknown as typeof fetch;

        await expect(
          compileCommandPrompt({
            redactedText: 'cancel',
            helpContext: null,
            snapshot: sampleSnapshot,
            endpoint: 'https://late-timeout.example'
          })
        ).rejects.toMatchObject({ code: 'timeout' });
        expect(lateText).not.toHaveBeenCalled();

        await expect(
          compileCommandPrompt({
            redactedText: 'cancel',
            helpContext: null,
            snapshot: sampleSnapshot,
            endpoint: 'https://late-timeout.example'
          })
        ).resolves.toEqual({ op: 'cancel' });
        expect(lateBodies[0]).toHaveProperty('snapshot');
      }

      // Timeout preempts CommandAiClientError when response arrives after the 12s timer fired.
      resetCommandAiCapabilityCacheForTests();
      global.fetch = jest.fn(async () => {
        jest.advanceTimersByTime(12_000);
        return { ok: false, status: 500, text: async () => '' };
      }) as unknown as typeof fetch;
      await expect(
        compileCommandPrompt({ redactedText: 'cancel', endpoint: 'https://timeout-error.example' })
      ).rejects.toMatchObject({ code: 'timeout' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('tracks the cumulative fallback budget with monotonic time across wall-clock jumps', async () => {
    jest.useFakeTimers();
    const realDateNow = Date.now;
    let wallClockOffset = 0;
    const dateNowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realDateNow() + wallClockOffset);
    try {
      // Forward +60s wall-clock jump must not expire the 24s fallback budget early.
      const forwardFetch = jest
        .fn()
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(11_000);
          wallClockOffset += 60_000;
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ message: 'Unexpected field: answers.' })
          };
        })
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(1_000);
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ output: { op: 'cancel' } })
          };
        });
      global.fetch = forwardFetch as unknown as typeof fetch;
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'https://mono-forward.example'
        })
      ).resolves.toEqual({ op: 'cancel' });
      expect(forwardFetch).toHaveBeenCalledTimes(2);

      // Backward -60s wall-clock jump must not stretch the 24s fallback budget past Attempt 3.
      resetCommandAiCapabilityCacheForTests();
      wallClockOffset = 0;
      let attempt3Signal: AbortSignal | undefined;
      const followUpBodies: Record<string, unknown>[] = [];
      const backwardFetch = jest
        .fn()
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(11_000);
          wallClockOffset -= 60_000;
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ message: 'Unexpected field: answers.' })
          };
        })
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(11_000);
          wallClockOffset -= 60_000;
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ message: 'Invalid help context.' })
          };
        })
        .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
          attempt3Signal = init?.signal ?? undefined;
          jest.advanceTimersByTime(3_000);
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ output: { op: 'unsupported', reason: '', suggested_route: null } })
          };
        })
        .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
          followUpBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ output: { op: 'cancel' } })
          };
        });
      global.fetch = backwardFetch as unknown as typeof fetch;

      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'https://mono-backward.example'
        })
      ).rejects.toMatchObject({ code: 'timeout' });
      expect(backwardFetch).toHaveBeenCalledTimes(3);
      expect(attempt3Signal?.aborted).toBe(true);

      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'https://mono-backward.example'
        })
      ).resolves.toEqual({ op: 'cancel' });
      expect(followUpBodies[0]).toHaveProperty('snapshot');
    } finally {
      dateNowSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('enforces abort and timeout guards during body reads and when remaining fallback budget hits zero', async () => {
    // Body-read-phase caller abort preempts CommandAiClientError('invalid_response') (client.ts:248 above 249).
    const callerOnBadJson = new AbortController();
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        callerOnBadJson.abort();
        return '{bad json';
      }
    })) as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        endpoint: 'https://body-abort-json.example',
        signal: callerOnBadJson.signal
      })
    ).rejects.toMatchObject({ code: 'aborted' });

    // Body-read-phase caller abort on valid 200 (client.ts:245 caller-abort arm).
    const callerOnOk = new AbortController();
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        callerOnOk.abort();
        return JSON.stringify({ output: { op: 'cancel' } });
      }
    })) as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        endpoint: 'https://body-abort-ok.example',
        signal: callerOnOk.signal
      })
    ).rejects.toMatchObject({ code: 'aborted' });

    // Body-read-phase caller abort on 400 'Unexpected field: answers.' must not retry or cache noAnswersUntil.
    const callerOnAnswers = new AbortController();
    const answersBodies: Record<string, unknown>[] = [];
    const answersFetch = jest
      .fn()
      .mockImplementationOnce(async () => ({
        ok: false,
        status: 400,
        text: async () => {
          callerOnAnswers.abort();
          return JSON.stringify({ message: 'Unexpected field: answers.' });
        }
      }))
      .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
        answersBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { op: 'cancel' } })
        };
      });
    global.fetch = answersFetch as unknown as typeof fetch;
    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'https://body-abort-answers.example',
        signal: callerOnAnswers.signal
      })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(answersFetch).toHaveBeenCalledTimes(1);
    await expect(
      compileCommandPrompt({
        redactedText: 'cancel',
        helpContext: null,
        snapshot: sampleSnapshot,
        endpoint: 'https://body-abort-answers.example'
      })
    ).resolves.toEqual({ op: 'cancel' });
    expect(answersBodies[0]).toHaveProperty('answers');

    jest.useFakeTimers();
    try {
      // Body-read-phase timeout preempts CommandAiClientError('invalid_response') (client.ts:248 above 249).
      global.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => {
          jest.advanceTimersByTime(12_000);
          return '{bad json';
        }
      })) as unknown as typeof fetch;
      await expect(
        compileCommandPrompt({ redactedText: 'cancel', endpoint: 'https://body-timeout-json.example' })
      ).rejects.toMatchObject({ code: 'timeout' });

      // Body-read-phase timeout on Attempt 3 rejects timeout without caching noCombinedUntil (client.ts:245).
      for (const terminalPayload of [
        { op: 'unsupported', reason: '', suggested_route: null },
        { op: 'explain', topic: 'Privacy', answer: 'Private notes.' }
      ]) {
        resetCommandAiCapabilityCacheForTests();
        const followUpBodies: Record<string, unknown>[] = [];
        global.fetch = jest
          .fn()
          .mockImplementationOnce(async () => {
            jest.advanceTimersByTime(11_000);
            return {
              ok: false,
              status: 400,
              text: async () => JSON.stringify({ message: 'Unexpected field: answers.' })
            };
          })
          .mockImplementationOnce(async () => {
            jest.advanceTimersByTime(11_000);
            return {
              ok: false,
              status: 400,
              text: async () => JSON.stringify({ message: 'Invalid help context.' })
            };
          })
          .mockImplementationOnce(async () => ({
            ok: true,
            status: 200,
            text: async () => {
              jest.advanceTimersByTime(3_000);
              return JSON.stringify({ output: terminalPayload });
            }
          }))
          .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
            followUpBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ output: { op: 'cancel' } })
            };
          }) as unknown as typeof fetch;
        await expect(
          compileCommandPrompt({
            redactedText: 'cancel',
            helpContext: null,
            snapshot: sampleSnapshot,
            endpoint: 'https://body-timeout-attempt3.example'
          })
        ).rejects.toMatchObject({ code: 'timeout' });
        await expect(
          compileCommandPrompt({
            redactedText: 'cancel',
            helpContext: null,
            snapshot: sampleSnapshot,
            endpoint: 'https://body-timeout-attempt3.example'
          })
        ).resolves.toEqual({ op: 'cancel' });
        expect(followUpBodies[0]).toHaveProperty('snapshot');
      }

      // Body-read-phase timeout on combined 400 'Invalid help context.' stops before legacy retry (client.ts:245/325).
      resetCommandAiCapabilityCacheForTests();
      const combinedTimeoutFetch = jest.fn().mockImplementationOnce(async () => ({
        ok: false,
        status: 400,
        text: async () => {
          jest.advanceTimersByTime(12_000);
          return JSON.stringify({ message: 'Invalid help context.' });
        }
      }));
      global.fetch = combinedTimeoutFetch as unknown as typeof fetch;
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'https://body-timeout-combined-400.example'
        })
      ).rejects.toMatchObject({ code: 'timeout' });
      expect(combinedTimeoutFetch).toHaveBeenCalledTimes(1);

      // Body-read-phase timeout on cached-legacy 400 'Invalid help context.' does not clear noCombinedUntil.
      resetCommandAiCapabilityCacheForTests();
      const legacyBodies: Record<string, unknown>[] = [];
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ message: 'Invalid help context.' })
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ output: { op: 'explain', topic: 'Privacy', answer: 'Private notes.' } })
        })
        .mockImplementationOnce(async () => ({
          ok: false,
          status: 400,
          text: async () => {
            jest.advanceTimersByTime(12_000);
            return JSON.stringify({ message: 'Invalid help context.' });
          }
        }))
        .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
          legacyBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ output: { op: 'explain', topic: 'Privacy', answer: 'Still cached.' } })
          };
        }) as unknown as typeof fetch;
      await expect(
        compileCommandPrompt({
          redactedText: 'How private is it?',
          helpContext: 'Privacy',
          snapshot: sampleSnapshot,
          endpoint: 'https://body-timeout-legacy-400.example'
        })
      ).resolves.toEqual({ op: 'explain', topic: 'Privacy', answer: 'Private notes.' });
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: 'Privacy',
          snapshot: sampleSnapshot,
          endpoint: 'https://body-timeout-legacy-400.example'
        })
      ).rejects.toMatchObject({ code: 'timeout' });
      await expect(
        compileCommandPrompt({
          redactedText: 'How private is it?',
          helpContext: 'Privacy',
          snapshot: sampleSnapshot,
          endpoint: 'https://body-timeout-legacy-400.example'
        })
      ).resolves.toEqual({ op: 'explain', topic: 'Privacy', answer: 'Still cached.' });
      expect(legacyBodies[0]).not.toHaveProperty('snapshot');

      // Direct remainingMs <= 0 guard (client.ts:228-230): advance final 2 ms after Attempt 2 clears its timer.
      resetCommandAiCapabilityCacheForTests();
      let attempt2Signal: AbortSignal | undefined;
      const exhaustedFetch = jest
        .fn()
        .mockImplementationOnce(async () => {
          jest.advanceTimersByTime(11_999);
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ message: 'Unexpected field: answers.' })
          };
        })
        .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
          attempt2Signal = init?.signal ?? undefined;
          init?.signal?.addEventListener(
            'abort',
            () => {
              jest.advanceTimersByTime(2);
            },
            { once: true }
          );
          jest.advanceTimersByTime(11_999);
          return {
            ok: false,
            status: 400,
            text: async () => JSON.stringify({ message: 'Invalid help context.' })
          };
        });
      global.fetch = exhaustedFetch as unknown as typeof fetch;
      await expect(
        compileCommandPrompt({
          redactedText: 'cancel',
          helpContext: null,
          snapshot: sampleSnapshot,
          endpoint: 'https://remaining-zero.example'
        })
      ).rejects.toMatchObject({ code: 'timeout' });
      expect(attempt2Signal?.reason).not.toBe('timeout');
      expect(exhaustedFetch).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
