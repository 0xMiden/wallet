/**
 * @jest-environment node
 */
import { describe, expect, it, jest } from '@jest/globals';

import {
  COMMAND_AI_MAX_BODY_BYTES,
  COMMAND_AI_MAX_SNAPSHOT_BYTES,
  COMMAND_AI_MAX_TEXT_CHARS,
  type Env,
  createService,
  PERFORMANCE_RULES,
  SYSTEM_PROMPT
} from '../src/index';
import { type HelpDataset, buildHelpPrompt, explainReply } from '../src/help';
import helpCards from '../src/help-cards.json';

const HELP_DATA = helpCards as unknown as HelpDataset;
const answerFor = (id: string) => explainReply(HELP_DATA.cards.find(card => card.id === id)!);

const ALLOWED_ORIGIN = 'chrome-extension://coajhopfooegmaifelglfboehacldcbo';
const DEFAULT_ORIGINS = JSON.stringify([
  ALLOWED_ORIGIN,
  'http://localhost',
  'capacitor://localhost',
  'http://tauri.localhost',
  'tauri://localhost'
]);

const VALID_OUTPUT = {
  result: {
    op: 'set_intent',
    action: 'send',
    amount: { kind: 'exact_ref', ref: 'AMT_1' },
    asset: 'MIDEN',
    to_asset: null,
    from_chain: null,
    to_chain: null,
    recipient_ref: 'ADDR_1',
    provider: null,
    note_type: null,
    earn_op: null
  }
};

// The card selector's call answers "keep the router reply", so a test scripts the router alone.
const keepRouter =
  (fetchImpl: typeof fetch): typeof fetch =>
  async (url, init) =>
    String(init?.body).includes('"bread_help_select"')
      ? Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"kind":"action","cards":[]}' } }] })
      : fetchImpl(url, init);

function groqOkFetch(output: object = VALID_OUTPUT) {
  return jest.fn<typeof fetch>(async () =>
    Response.json({
      choices: [{ message: { content: JSON.stringify(output) } }]
    })
  );
}

function makeEnv(
  overrides: {
    allowedOrigins?: string;
    groqApiKey?: string | null;
    limitRemaining?: number;
    withRateLimit?: boolean;
    revision?: string;
  } = {}
): { env: Env; keys: string[] } {
  const keys: string[] = [];
  let remaining = overrides.limitRemaining ?? 10;
  const env: Env = {
    ALLOWED_ORIGINS: overrides.allowedOrigins ?? DEFAULT_ORIGINS,
    DEPLOYMENT_REVISION: overrides.revision ?? 'abc123',
    ...(overrides.groqApiKey === null ? {} : { GROQ_API_KEY: overrides.groqApiKey ?? 'test-groq-key' }),
    ...(overrides.withRateLimit === false
      ? {}
      : {
          COMMAND_AI_RATE_LIMIT: {
            async limit(options: { key: string }) {
              keys.push(options.key);
              if (remaining > 0) {
                remaining -= 1;
                return { success: true };
              }
              return { success: false };
            }
          }
        })
  };
  return { env, keys };
}

async function send(
  service: ReturnType<typeof createService>,
  env: Env,
  path: string,
  init: { method: string; headers?: Record<string, string>; body?: unknown }
): Promise<Response> {
  const headers = new Headers(init.headers);
  let body: BodyInit | undefined;
  if (typeof init.body === 'string') {
    body = init.body;
  } else if (init.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.body);
  }
  return service.fetch(
    new Request(`https://miden-command-ai.test${path}`, {
      method: init.method,
      headers,
      ...(body !== undefined ? { body } : {})
    }),
    env
  );
}

const HELP_SYSTEM = `${SYSTEM_PROMPT}\n\nA set_intent or set_plan step lists all of these keys, each unset one set to null, and its action is never null: action, amount, asset, to_asset, from_chain, to_chain, recipient_ref, provider, note_type, earn_op. A patch_slots patch holds its keys inside patch.`;

describe('command-ai standalone Worker', () => {
  it('routes opted-in help questions to checked cards without sending a draft or changing the legacy schema', async () => {
    const output = { result: { op: 'help', cards: ['privacy_overview'] } };
    const fetchMock = groqOkFetch(output);
    const service = createService({ fetchImpl: keepRouter(fetchMock) });
    const { env } = makeEnv();
    const response = await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'Can people see the payment amount?', helpContext: 'Privacy' }
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ output: answerFor('privacy_overview') });
    await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'cancel' }
    });
    await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'send ETH', helpContext: null }
    });
    const readRequest = (index: number) => {
      const [, init] = fetchMock.mock.calls[index] as [string, RequestInit];
      return JSON.parse(String(init.body));
    };
    const help = readRequest(0);
    const legacy = readRequest(1);
    expect(readRequest(2)).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 512 });
    expect(help).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 512 });
    expect(legacy).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 512 });
    expect(JSON.parse(help.messages[1].content)).toEqual({
      utterance: 'Can people see the payment amount?',
      previousHelpTopic: 'Privacy'
    });
    expect(help.messages[0].content).toBe(buildHelpPrompt(HELP_SYSTEM, HELP_DATA));
    expect(legacy.messages[0].content).toBe(SYSTEM_PROMPT);
    expect(JSON.stringify(help.response_format)).toContain('"help"');
    expect(JSON.stringify(legacy.response_format)).not.toContain('"help"');
    const combined = await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'what is a note?', helpContext: null, snapshot: { missingSlot: 'recipient' } }
    });
    expect(combined.status).toBe(200);
    await expect(combined.json()).resolves.toEqual({ output: answerFor('privacy_overview') });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const combinedReq = readRequest(3);
    expect(JSON.parse(combinedReq.messages[1].content)).toEqual({
      snapshot: { missingSlot: 'recipient' },
      utterance: 'what is a note?'
    });
    expect(combinedReq.messages[0].content).toContain('Always reply as {"result": <command>}');
    expect(JSON.stringify(combinedReq.response_format)).toContain('"help"');
    expect(JSON.stringify(combinedReq.response_format)).toContain('"patch_slots"');
  });

  it('compiles a single-request clarification follow-up with snapshot and helpContext without calling the help selector', async () => {
    const patch = {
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
    };
    const fetchMock = groqOkFetch(patch);
    const service = createService({ fetchImpl: fetchMock });
    const { env } = makeEnv();
    const response = await send(service, env, '/v1/compile', {
      method: 'POST',
      body: {
        redactedText: 'agglayer',
        helpContext: 'Bridge',
        snapshot: { missingSlot: 'provider', draft: { action: 'bridge', asset: 'USDC', provider: null } }
      }
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ output: patch });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(JSON.parse(body.messages[1].content)).toEqual({
      snapshot: { missingSlot: 'provider', draft: { action: 'bridge', asset: 'USDC', provider: null } },
      utterance: 'agglayer',
      previousHelpTopic: 'Bridge'
    });
  });

  it('keeps unsupported clarification follow-ups as unsupported instead of routing them to not_covered', async () => {
    const unsupported = { result: { op: 'unsupported', reason: 'Unclear reply', suggested_route: null } };
    const fetchMock = groqOkFetch(unsupported);
    const service = createService({ fetchImpl: fetchMock });
    const { env } = makeEnv();
    const response = await send(service, env, '/v1/compile', {
      method: 'POST',
      body: {
        redactedText: 'purple elephant',
        helpContext: null,
        snapshot: { missingSlot: 'provider', draft: { action: 'bridge', asset: 'USDC', provider: null } }
      }
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ output: unsupported });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('offers the performance answer only to an app that says it can show one', async () => {
    const performance = {
      result: {
        op: 'query_ledger',
        query: 'performance',
        asset: null,
        counterparty_ref: null,
        direction: 'all',
        window: 'prev_month'
      }
    };
    const fetchMock = groqOkFetch(performance);
    const service = createService({ fetchImpl: fetchMock });
    const { env } = makeEnv();
    const flagged = await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'how did my portfolio perform last month', helpContext: null, answers: ['performance'] }
    });
    expect(flagged.status).toBe(200);
    await expect(flagged.json()).resolves.toEqual({ output: performance });
    // "lost" and "down" describe performance here, so no card selector runs.
    await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'how much have I lost this month', helpContext: null, answers: ['performance'] }
    });
    await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'how did my portfolio perform last month', helpContext: null }
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const readRequest = (index: number) =>
      JSON.parse(String((fetchMock.mock.calls[index] as [string, RequestInit])[1].body));
    const [withFlag, , without] = [readRequest(0), readRequest(1), readRequest(2)];
    expect(withFlag.messages[0].content).toContain(`\n${PERFORMANCE_RULES}\n- "cancel"`);
    expect(JSON.stringify(withFlag.response_format)).toContain('"performance"');
    expect(JSON.stringify(withFlag.response_format)).toContain('"this_year"');
    expect(without.messages[0].content).toBe(buildHelpPrompt(HELP_SYSTEM, HELP_DATA));
    expect(JSON.stringify(without.response_format)).not.toContain('performance');

    for (const answers of [['charts'], 'performance', ['performance', 'performance']]) {
      const refused = await send(service, env, '/v1/compile', {
        method: 'POST',
        body: { redactedText: 'how did my portfolio do', helpContext: null, answers }
      });
      expect(refused.status).toBe(400);
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('takes a performance period the message states over the one the model picked', async () => {
    const reply = (window: string) => ({
      result: {
        op: 'query_ledger',
        query: 'performance',
        asset: null,
        counterparty_ref: null,
        direction: 'all',
        window
      }
    });
    const { env } = makeEnv();
    for (const [text, picked, stated] of [
      ['how did my <TOKEN_1> do this week', 'last_30d', 'this_week'],
      ['has my portfolio grown since I started', 'last_30d', 'all_time'],
      ['how much have I made in total', 'last_30d', 'all_time'],
      ['compare my portfolio now vs a month ago', 'prev_month', 'last_30d'],
      ['what did I earn from price moves last month', 'last_30d', 'prev_month'],
      ['how is my portfolio doing', 'last_30d', 'last_30d']
    ] as const) {
      const service = createService({ fetchImpl: groqOkFetch(reply(picked)) });
      const res = await send(service, env, '/v1/compile', {
        method: 'POST',
        body: { redactedText: text, helpContext: null, answers: ['performance'] }
      });
      await expect(res.json()).resolves.toEqual({ output: reply(stated) });
    }
  });

  it('accepts a successful first-turn null help request without a draft', async () => {
    const output = { result: { op: 'help', cards: ['miden_what'] } };
    const fetchMock = groqOkFetch(output);
    const service = createService({ fetchImpl: keepRouter(fetchMock) });
    const { env } = makeEnv();
    const response = await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'How does Miden work?', helpContext: null }
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ output: answerFor('miden_what') });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1];
    const body = JSON.parse(String(init?.body));
    expect(body.messages[1].content).toBe('How does Miden work?');
    const withoutPrompt = JSON.stringify({ ...body, messages: [body.messages[1]] });
    expect(withoutPrompt).not.toContain('snapshot');
    expect(withoutPrompt).not.toContain('missingSlot');
    expect(withoutPrompt).not.toContain('previousHelpTopic');
    expect(body.messages[0].content).toBe(buildHelpPrompt(HELP_SYSTEM, HELP_DATA));
    expect(JSON.stringify(body.response_format)).toContain('"help"');
  });

  it('rejects an unknown help topic before calling the provider', async () => {
    const fetchMock = groqOkFetch();
    const service = createService({ fetchImpl: keepRouter(fetchMock) });
    const { env } = makeEnv();
    const response = await send(service, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'How does Miden work?', helpContext: 'NotATopic' }
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'bad_request',
      message: 'Invalid help context.'
    });
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('answers /healthz with revision and no-store caching, and rejects non-GET methods', async () => {
    const service = createService();
    const { env } = makeEnv({ revision: 'rev-123' });

    const ok = await send(service, env, '/healthz', { method: 'GET' });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(ok.json()).resolves.toEqual({ ok: true, revision: 'rev-123' });

    const post = await send(service, env, '/healthz', { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET');

    const missing = await send(service, env, '/unknown', { method: 'GET' });
    expect(missing.status).toBe(404);
  });

  it('enforces exact CORS origins, preflight, and rejects invalid ALLOWED_ORIGINS configs', async () => {
    const service = createService({ fetchImpl: keepRouter(groqOkFetch()) });
    const { env } = makeEnv();

    const preflight = await send(service, env, '/v1/compile', {
      method: 'OPTIONS',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type'
      }
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(ALLOWED_ORIGIN);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('POST');
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('Content-Type');
    expect(preflight.headers.get('Vary')).toContain('Origin');

    const foreign = await send(service, env, '/v1/compile', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
      body: { redactedText: 'send <AMT_1> ETH' }
    });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get('Access-Control-Allow-Origin')).toBeNull();

    for (const badOrigins of [
      'not-json',
      JSON.stringify(['https://*.example.com']),
      JSON.stringify(['http://insecure.example']),
      JSON.stringify(['https://a.example/path'])
    ]) {
      const { env: badEnv } = makeEnv({ allowedOrigins: badOrigins });
      const res = await send(service, badEnv, '/healthz', { method: 'GET' });
      expect(res.status).toBe(503);
    }
  });

  it('compiles redacted text with and without a clarification snapshot', async () => {
    const fetchMock = groqOkFetch();
    const service = createService({ fetchImpl: keepRouter(fetchMock) });
    const { env, keys } = makeEnv();

    const first = await send(service, env, '/v1/compile', {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'CF-Connecting-IP': '198.51.100.2' },
      body: { redactedText: 'send <AMT_1> MIDEN to <ADDR_1>' }
    });
    expect(first.status).toBe(200);
    expect(first.headers.get('Access-Control-Allow-Origin')).toBe(ALLOWED_ORIGIN);
    await expect(first.json()).resolves.toEqual({ output: VALID_OUTPUT });

    const second = await send(service, env, '/v1/compile', {
      method: 'POST',
      headers: { Origin: 'http://tauri.localhost', 'CF-Connecting-IP': '198.51.100.2' },
      body: {
        redactedText: 'to <ADDR_1>',
        snapshot: { missingSlot: 'recipient', draft: { action: 'send' } }
      }
    });
    expect(second.status).toBe(200);
    expect(keys).toEqual(['command-ai:198.51.100.2', 'command-ai:198.51.100.2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    const sent = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
    expect(JSON.parse(sent.messages[1]?.content ?? '')).toEqual({
      snapshot: { missingSlot: 'recipient', draft: { action: 'send' } },
      utterance: 'to <ADDR_1>'
    });
  });

  it('returns 503 when GROQ_API_KEY or COMMAND_AI_RATE_LIMIT is missing', async () => {
    const service = createService({ fetchImpl: keepRouter(groqOkFetch()) });

    const noKey = await send(service, makeEnv({ groqApiKey: null }).env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'send <AMT_1> ETH' }
    });
    expect(noKey.status).toBe(503);

    const noLimit = await send(service, makeEnv({ withRateLimit: false }).env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'send <AMT_1> ETH' }
    });
    expect(noLimit.status).toBe(503);
  });

  it('enforces the command-ai rate limit with Retry-After 60', async () => {
    const fetchMock = groqOkFetch();
    const service = createService({ fetchImpl: keepRouter(fetchMock) });
    const { env } = makeEnv({ limitRemaining: 0 });

    const res = await send(service, env, '/v1/compile', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.9' },
      body: { redactedText: 'send <AMT_1> ETH' }
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects invalid bodies, extra keys, bad snapshots, oversized payloads, and wrong methods', async () => {
    const service = createService({ fetchImpl: keepRouter(groqOkFetch()) });
    const { env } = makeEnv({ limitRemaining: 50 });

    for (const badBody of [
      {},
      { redactedText: '   ' },
      { redactedText: 123 },
      { redactedText: 'a'.repeat(COMMAND_AI_MAX_TEXT_CHARS + 1) },
      { redactedText: 'send <AMT_1>', extra: true },
      { redactedText: 'send <AMT_1>', snapshot: [] },
      { redactedText: 'send <AMT_1>', snapshot: { pad: 'x'.repeat(COMMAND_AI_MAX_SNAPSHOT_BYTES) } }
    ]) {
      const response = await send(service, env, '/v1/compile', { method: 'POST', body: badBody });
      expect(response.status).toBe(400);
    }

    const oversized = await send(service, env, '/v1/compile', {
      method: 'POST',
      body: JSON.stringify({ redactedText: 'x'.repeat(COMMAND_AI_MAX_BODY_BYTES + 64) })
    });
    expect(oversized.status).toBe(413);

    const wrongMethod = await send(service, env, '/v1/compile', { method: 'GET' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('Allow')).toBe('POST');
  });

  it('maps upstream Groq 429, 500, malformed JSON, and AbortError timeouts cleanly', async () => {
    const { env } = makeEnv();

    const rateLimited = createService({
      fetchImpl: jest.fn<typeof fetch>(async () => new Response('slow down', { status: 429 }))
    });
    const res429 = await send(rateLimited, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'send <AMT_1> ETH' }
    });
    expect(res429.status).toBe(429);
    expect(res429.headers.get('Retry-After')).toBe('60');

    const badStatus = createService({
      fetchImpl: jest.fn<typeof fetch>(async () => new Response('oops', { status: 500 }))
    });
    const res502 = await send(badStatus, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'send <AMT_1> ETH' }
    });
    expect(res502.status).toBe(502);

    const badJson = createService({
      fetchImpl: jest.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: '{not-json' } }] }))
    });
    const resBadJson = await send(badJson, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'send <AMT_1> ETH' }
    });
    expect(resBadJson.status).toBe(502);

    const timedOut = createService({
      fetchImpl: jest.fn<typeof fetch>(async () => {
        const error = new Error('The operation was aborted.');
        error.name = 'AbortError';
        throw error;
      })
    });
    const res504 = await send(timedOut, env, '/v1/compile', {
      method: 'POST',
      body: { redactedText: 'send <AMT_1> ETH' }
    });
    expect(res504.status).toBe(504);
  });
});
