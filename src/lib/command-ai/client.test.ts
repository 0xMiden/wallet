import {
  COMMAND_AI_PROXY_STORAGE_KEY,
  CommandAiClientError,
  compileCommandPrompt,
  resolveCommandAiEndpoint
} from './client';

describe('command-ai client', () => {
  const originalFetch = global.fetch;
  const originalEnvUrl = process.env.COMMAND_AI_PROXY_URL;

  beforeEach(() => {
    localStorage.clear();
    delete process.env.COMMAND_AI_PROXY_URL;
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
        json: async () => ({ error: 'bad_request', message: 'Unexpected field: helpContext.' })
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
        json: async () => ({ error: 'bad_request', message: 'Unexpected field: answers.' })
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
        json: async () => ({ error: 'bad_request', message: 'Invalid help context.' })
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
        json: async () => ({ error: 'bad_request', message: 'Unexpected field: answers.' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: 'bad_request', message: 'Invalid help context.' })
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
});
