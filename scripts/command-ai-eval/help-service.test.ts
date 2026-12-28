/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import helpFacts from '../../src/lib/command-ai/help-facts.json';
import { redactPrompt } from '../../src/lib/command-ai/redactor';
import { parseAiCompilerOutput } from '../../src/lib/command-ai/schema';
import {
  type HelpDataset,
  answersInput,
  buildHelpPrompt,
  buildSelectPrompt,
  SELECT_SCHEMA,
  explainReply,
  isLedgerProblem,
  needsSelection
} from '../../services/command-ai/src/help';
import { CHECKER_RULES, CHECKER_SCHEMA, WRITER_SCHEMA, writerInput } from '../../services/command-ai/src/help-write';
import helpCards from '../../services/command-ai/src/help-cards.json';
import {
  COMMAND_AI_JSON_SCHEMA,
  type Env,
  type HelpTrace,
  SYSTEM_PROMPT,
  createService
} from '../../services/command-ai/src/index';
import commandCases from './cases.json';
import shippedTitles from './help-titles-1.18.2.json';

const data = helpCards as unknown as HelpDataset;
const topics = Object.keys(helpFacts.topics);
const card = (id: string) => data.cards.find(c => c.id === id)!;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const env: Env = {
  ALLOWED_ORIGINS: '[]',
  GROQ_API_KEY: 'test-groq-key',
  COMMAND_AI_RATE_LIMIT: { limit: async () => ({ success: true }) }
};

const SECRET = 'zebra-quartz request text';
let logs: ReturnType<typeof jest.spyOn>[] = [];

beforeEach(() => {
  logs = (['info', 'warn', 'error', 'log'] as const).map(level =>
    jest.spyOn(console, level).mockImplementation(() => {})
  );
});
afterEach(() => {
  expect(JSON.stringify(logs.flatMap(spy => spy.mock.calls))).not.toContain('zebra');
  jest.restoreAllMocks();
});

// The card selector's call answers "keep the router reply", so a test scripts the router alone.
const keepRouter =
  (fetchImpl: typeof fetch): typeof fetch =>
  async (url, init) =>
    String(init?.body).includes('"bread_help_select"')
      ? Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"kind":"action","cards":[]}' } }] })
      : fetchImpl(url, init);

const reply = (output: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });

function setup(output: unknown) {
  const fetchMock = jest.fn<typeof fetch>(async () => reply(output));
  const traces: HelpTrace[] = [];
  const service = createService({ fetchImpl: keepRouter(fetchMock), onTrace: trace => traces.push(trace) });
  return { fetchMock, traces, service };
}

async function compile(service: ReturnType<typeof createService>, body: object) {
  const response = await service.fetch(
    new Request('https://command-ai.test/v1/compile', { method: 'POST', body: JSON.stringify(body) }),
    env
  );
  return { status: response.status, body: (await response.json()) as { output?: unknown } };
}

const upstream = (fetchMock: ReturnType<typeof setup>['fetchMock']) =>
  String((fetchMock.mock.calls[0]?.[1] as RequestInit).body);

describe('command safety', () => {
  it('keeps the command prompt and schema', () => {
    expect(sha256(JSON.stringify([SYSTEM_PROMPT, COMMAND_AI_JSON_SCHEMA]))).toBe(
      '9d057402a7fbb492b58838f797c5d0e85631afe74d75761526c7def184171c1c'
    );
  });

  it('sends a request without a help context unchanged', async () => {
    const { fetchMock, service } = setup({ result: { op: 'cancel' } });
    await compile(service, { redactedText: 'cancel' });
    expect(sha256(upstream(fetchMock))).toBe('3e19f349713947ad40a5c33037e0f93df88a7a3faf1468a8d6680da5a7423f26');
  });

  const slots = {
    action: 'send',
    amount: null,
    asset: null,
    to_asset: null,
    from_chain: null,
    to_chain: null,
    recipient_ref: null,
    provider: null,
    note_type: null,
    earn_op: null
  };
  const commands = [
    { op: 'set_intent', ...slots },
    { op: 'set_plan', steps: [slots, slots] },
    { op: 'patch_slots', patch: slots },
    { op: 'query_ledger', query: 'balance', asset: null, counterparty_ref: null, direction: 'all', window: 'today' },
    { op: 'cancel' },
    { op: 'unsupported', reason: 'No NFTs.', suggested_route: null }
  ];

  it.each(commands.flatMap(command => [{ result: command }, command]))(
    'returns the command %j unchanged after one call',
    async output => {
      const { fetchMock, traces, service } = setup(output);
      const response = await compile(service, { redactedText: SECRET, helpContext: null });
      expect(response).toEqual({ status: 200, body: { output } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(traces).toEqual([expect.objectContaining({ path: 'command', picked: [], unknownIds: [], served: null })]);
    }
  );
});

describe('clarification follow-ups', () => {
  const draft = { missingSlot: 'note_type', allowedOptionIds: ['private', 'public'], draft: { action: 'send' } };
  const patch = { op: 'patch_slots', patch: { note_type: 'public' } };
  const system = (fetchMock: ReturnType<typeof setup>['fetchMock']): string =>
    JSON.parse(upstream(fetchMock)).messages[0].content;

  // The provider refused every follow-up: the model returned the bare patch, which the schema's root does not allow.
  it('tells the model to wrap its reply and to list every patch key', async () => {
    const { fetchMock, service } = setup({ result: patch });
    await compile(service, { redactedText: SECRET, snapshot: draft });
    expect(system(fetchMock)).toBe(
      `${SYSTEM_PROMPT}\n\nAlways reply as {"result": <command>}, never the bare command. A patch_slots patch lists all of these keys, each unchanged one set to null: action, amount, asset, to_asset, from_chain, to_chain, recipient_ref, provider, note_type, earn_op.`
    );
    expect(JSON.parse(upstream(fetchMock)).max_completion_tokens).toBe(512);
  });

  it('fails the request when the provider refuses a bare reply', async () => {
    const { fetchMock, service } = setup({});
    fetchMock.mockImplementation(async () =>
      Response.json(
        { error: { code: 'json_validate_failed', failed_generation: JSON.stringify(patch) } },
        { status: 400 }
      )
    );
    expect((await compile(service, { redactedText: SECRET, snapshot: draft })).status).toBe(502);
  });

  // The provider refused a bridge without to_asset, and replies with slot keys beside the patch, on the help prompt.
  const slots = `${SYSTEM_PROMPT}\n\nA set_intent or set_plan step lists all of these keys, each unset one set to null, and its action is never null: action, amount, asset, to_asset, from_chain, to_chain, recipient_ref, provider, note_type, earn_op. A patch_slots patch holds its keys inside patch.`;

  it.each([
    [{}, SYSTEM_PROMPT],
    [{ helpContext: null }, buildHelpPrompt(slots, data)],
    [{ helpContext: 'Privacy' }, buildHelpPrompt(slots, data)]
  ])('adds only the slot rule to a request without a snapshot: %j', async (context, expected) => {
    const { fetchMock, service } = setup({ result: { op: 'cancel' } });
    await compile(service, { redactedText: 'cancel', ...context });
    expect(system(fetchMock)).toBe(expected);
  });
});

describe('a first request the provider cannot shape', () => {
  // A bare "public" made the model return set_intent with a null action, which the schema refuses.
  const refused = { result: { op: 'set_intent', action: null, note_type: 'public' } };
  const refusal =
    (status: number, body: string = JSON.stringify({ error: { code: 'json_validate_failed' } })) =>
    async () =>
      new Response(body, { status });

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it.each([{}, { helpContext: null }, { helpContext: 'Privacy' }])(
    'answers that it has no command, so the app goes on to its follow-up: %j',
    async context => {
      const { fetchMock, service, traces } = setup({});
      fetchMock.mockImplementation(
        refusal(
          400,
          JSON.stringify({ error: { code: 'json_validate_failed', failed_generation: JSON.stringify(refused) } })
        )
      );
      const response = await compile(service, { redactedText: 'public', ...context });
      const output = { op: 'unsupported', reason: '', suggested_route: null };
      expect(response).toMatchObject({ status: 200, body: { output } });
      expect(parseAiCompilerOutput(response.body.output)).toEqual(output);
      expect(traces).toEqual([{ path: 'refused', picked: [], unknownIds: [], served: null }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify((console.warn as jest.Mock).mock.calls)).toBe(
        JSON.stringify([[JSON.stringify({ event: 'compile_refused', model: 'openai/gpt-oss-120b' })]])
      );
    }
  );

  it.each([
    ['another provider code', refusal(400, JSON.stringify({ error: { code: 'invalid_request_error' } }))],
    ['a body that is not JSON', refusal(400, 'json_validate_failed')],
    ['no body', refusal(400, '')],
    ['a null body', refusal(400, 'null')],
    ['another status', refusal(500)]
  ])('still fails on %s', async (_name, fetchImpl) => {
    const response = await compile(createService({ fetchImpl: keepRouter(fetchImpl) }), {
      redactedText: 'public',
      helpContext: null
    });
    expect(response.status).toBe(502);
  });
});

describe('help replies', () => {
  const ask = async (output: unknown, redactedText = SECRET) => {
    const run = setup(output);
    return { ...run, response: await compile(run.service, { redactedText, helpContext: null }) };
  };

  it.each([true, false])('serves the selected card (wrapped: %s)', async wrapped => {
    const result = { op: 'help', cards: ['guardian_what', 'guardian_why'] };
    const { response, traces } = await ask(wrapped ? { result } : result);
    expect(response.body).toEqual({ output: explainReply(card('guardian_what')) });
    expect(traces).toEqual([
      { path: 'card', picked: result.cards, unknownIds: [], served: 'guardian_what', selector: 'action' }
    ]);
  });

  it('serves a fixed card ranked second', async () => {
    const { response } = await ask({ result: { op: 'help', cards: ['guardian_what', 'phrase_exposed'] } });
    expect(response.body).toEqual({ output: explainReply(card('phrase_exposed')) });
  });

  it('drops unknown ids and reports them only to the trace', async () => {
    const { response, traces } = await ask({ result: { op: 'help', cards: ['made_up_card', 'usdcx'] } });
    expect(response.body).toEqual({ output: explainReply(card('usdcx')) });
    expect(JSON.stringify(response.body)).not.toContain('made_up_card');
    expect(traces[0]).toMatchObject({ unknownIds: ['made_up_card'], served: 'usdcx' });
  });

  it.each([[['made_up_card']], [[]], ['guardian_what']])('says it does not know for %j', async cards => {
    const { response, traces } = await ask({ result: { op: 'help', cards } });
    expect(response.body).toEqual({ output: explainReply(card('not_covered')) });
    expect(traces[0]).toMatchObject({ path: 'unknown', served: 'not_covered' });
  });

  const freeText = { op: 'explain', topic: 'Wallet', answer: 'A Guardian is a friend you pick.' };

  it.each([{ result: freeText }, freeText, { ...freeText, result: { op: 'cancel' } }])(
    'never forwards model text %j',
    async output => {
      const { response } = await ask(output);
      expect(response.body).toEqual({ output: explainReply(card('not_covered')) });
      expect(JSON.stringify(response.body)).not.toContain('friend you pick');
    }
  );

  // The router answered a bare "epoch" with a help card in 3 of 3 live runs, and the app stops at a help card.
  it.each([
    'public',
    'Private.',
    'epoch',
    'ethereum',
    'agglayer',
    'the first one',
    'usdcx',
    'use epoch and make it <AMT_1>',
    'actually change the amount to <AMT_1>',
    'yes',
    'Yes.',
    'no',
    'ok'
  ])('leaves a pending question alone for the typed reply %j', async text => {
    const { response, traces } = await ask({ result: { op: 'help', cards: ['bridge_what'] } }, text);
    expect(response.body).toEqual({ output: { op: 'unsupported', reason: '', suggested_route: null } });
    expect(traces[0]).toMatchObject({ path: 'placeholder', served: null });
  });

  it.each([
    'epoch?',
    'is it public',
    'what is epoch',
    'change my password',
    'reset my wallet',
    'make it',
    'change the amount',
    'the first payment'
  ])('still answers %j with its card', async text => {
    const { response } = await ask({ result: { op: 'help', cards: ['bridge_what'] } }, text);
    expect(response.body).toEqual({ output: explainReply(card('bridge_what')) });
  });

  it('passes a command for a typed reply through', async () => {
    const result = { op: 'cancel' };
    const { response } = await ask({ result }, 'epoch');
    expect(response.body).toEqual({ output: { result } });
  });

  it.each([{ op: 'help', cards: ['usdcx'] }, freeText])(
    'leaves a pending question alone for a placeholder-only message %j',
    async result => {
      const { response, traces } = await ask({ result }, '<AMT_1>');
      const output = { op: 'unsupported', reason: '', suggested_route: null };
      expect(response.body).toEqual({ output });
      expect(parseAiCompilerOutput(output)).toEqual(output);
      expect(traces[0]).toMatchObject({ path: 'placeholder', served: null });
    }
  );

  it('only ever emits a dataset answer, whatever id the router returns', async () => {
    const wrong: string[] = [];
    for (const { id } of data.cards) {
      const { response } = await ask({ result: { op: 'help', cards: [id] } });
      if (JSON.stringify(response.body.output) !== JSON.stringify(explainReply(card(id)))) wrong.push(id);
    }
    expect(wrong).toEqual([]);
  });

  it('asks the provider for card ids, not text', async () => {
    const { fetchMock } = await ask({ result: { op: 'cancel' } });
    const { response_format: format } = JSON.parse(upstream(fetchMock));
    const schema = JSON.stringify(format);
    expect(schema).toContain('"help"');
    expect(schema).not.toContain('"explain"');
  });

  it('uses the dataset it is given', async () => {
    const dataset = { ...data, cards: data.cards.map(c => ({ ...c, answer: `swapped ${c.id}` })) };
    const service = createService({
      fetchImpl: keepRouter(async () => reply({ op: 'help', cards: ['usdcx'] })),
      dataset
    });
    const response = await compile(service, { redactedText: SECRET, helpContext: null });
    expect(response.body.output).toMatchObject({ answer: 'swapped usdcx' });
  });

  it.each<[number, () => Promise<Response>]>([
    [429, async () => new Response(null, { status: 429 })],
    [502, async () => new Response(null, { status: 500 })],
    [502, async () => Response.json({ choices: [{ message: { content: '{not-json' } }] })],
    [
      504,
      async () => {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
    ]
  ])('keeps status %i for a failed router call', async (status, fetchImpl) => {
    const response = await compile(createService({ fetchImpl: keepRouter(fetchImpl) }), {
      redactedText: SECRET,
      helpContext: null
    });
    expect(response.status).toBe(status);
  });
});

describe('topic buttons', () => {
  const root = path.resolve(__dirname, '../../public/_locales');
  const locales = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  const titles = topics.flatMap(topic => [
    ...locales.map(locale => {
      const messages = JSON.parse(readFileSync(path.join(root, locale, `${locale}.json`), 'utf8'));
      return { topic, locale, title: String(messages[`commandAiHelp${topic}Title`]) };
    }),
    ...shippedTitles[topic as keyof typeof shippedTitles].map(title => ({ topic, locale: '1.18.2', title }))
  ]);
  // Contact names that are also words in button titles.
  const contacts = ['Bread', 'notes', 'device', 'private', 'payment', 'bridge', 'fees', 'accept', 'wallet', 'safe'].map(
    name => ({ id: name, name, address: 'mtst1ap2t7nsjausqsgr57c58s2nqqg9f8m62' })
  );

  async function press(topic: string, redactedText: string) {
    const { fetchMock, traces, service } = setup({ result: { op: 'cancel' } });
    const response = await compile(service, { redactedText, helpContext: topic });
    return { response, calls: fetchMock.mock.calls.length, traces };
  }

  it('answers all 14 titles in 14 locales without a provider call', async () => {
    expect(new Set(titles.map(t => t.locale)).size).toBe(15);
    const wrong: string[] = [];
    for (const { topic, locale, title } of titles) {
      const { response, calls, traces } = await press(topic, title);
      const expected = card(data.buttons[topic]!.card);
      const served = JSON.stringify(response.body.output) === JSON.stringify(explainReply(expected));
      if (!served || calls !== 0 || traces[0]?.path !== 'button') wrong.push(`${topic} ${locale}`);
    }
    expect(wrong).toEqual([]);
  });

  it('answers redacted titles, and asks the router only when too little of the title is left', async () => {
    let redacted = 0;
    const routed: string[] = [];
    for (const { topic, locale, title } of titles) {
      const { redactedText } = redactPrompt(title, { contacts });
      if (redactedText === title) continue;
      redacted += 1;
      const { response, calls } = await press(topic, redactedText);
      if (calls === 0) {
        expect(response.body.output).toEqual(explainReply(card(data.buttons[topic]!.card)));
      } else {
        routed.push(`${topic} ${locale}: ${redactedText}`);
      }
    }
    expect(redacted).toBeGreaterThan(0);
    // A contact named like the one subject word of a short title leaves too little to match.
    expect(routed).toEqual([
      'Notes de: Was sind <CONTACT_1>?',
      'Notes en: What are <CONTACT_1>?',
      'Notes en_GB: What are <CONTACT_1>?',
      'Notes ja: <CONTACT_1>とは何ですか？',
      'Notes ko: <CONTACT_1>란 무엇인가요?',
      'Notes pl: Czym są <CONTACT_1>?',
      'Notes pt: O que são <CONTACT_1>?',
      'Notes ru: Что такое <CONTACT_1>?',
      'Notes tr: <CONTACT_1> nedir?',
      'Notes uk: Що таке <CONTACT_1>?',
      'Notes zh_CN: 什么是<CONTACT_1>？',
      'Notes zh_TW: 什麼是<CONTACT_1>？',
      'Notes 1.18.2: Was sind <CONTACT_1>?',
      'Notes 1.18.2: What are <CONTACT_1>?',
      'Notes 1.18.2: <CONTACT_1>とは何ですか？',
      'Notes 1.18.2: <CONTACT_1>란 무엇인가요?',
      'Notes 1.18.2: Czym są <CONTACT_1>?',
      'Notes 1.18.2: O que são <CONTACT_1>?',
      'Notes 1.18.2: Что такое <CONTACT_1>?',
      'Notes 1.18.2: <CONTACT_1> nedir?',
      'Notes 1.18.2: Що таке <CONTACT_1>?',
      'Notes 1.18.2: 什么是<CONTACT_1>？',
      'Notes 1.18.2: 什麼是<CONTACT_1>？',
      'Wallet zh_CN: 在 <CONTACT_1> 中我可以做什么？',
      'Wallet zh_TW: 在 <CONTACT_1> 中我可以做什麼？',
      'Wallet 1.18.2: 在 <CONTACT_1> 中我可以做什么？',
      'Wallet 1.18.2: 在 <CONTACT_1> 中我可以做什麼？'
    ]);
  });

  it('does not match a title under another topic', async () => {
    const { calls } = await press('Notes', shippedTitles.Recovery[0]!);
    expect(calls).toBe(1);
  });
});

describe('written answers', () => {
  const ROUTER = 'openai/gpt-oss-120b';
  const SMALL = 'openai/gpt-oss-20b';
  const listed = (...cards: string[]): HelpDataset => ({ ...data, writing: { ...data.writing, cards } });
  const on = listed('guardian_what', 'guardian_why', 'guardian_down');

  const sentence = (id: string) => ({ facts: [id], text: data.facts[id]!.text });
  const draft = { answerable: true, sentences: [sentence('g.service')] };
  const written = {
    op: 'explain',
    topic: card('guardian_what').topic,
    answer: `${data.facts['g.service']!.text} ${data.facts['g.see']!.text}`
  };
  const yes = { supported: true, answers: true };

  const completion = (value: unknown, finish = 'stop') =>
    Response.json({ choices: [{ finish_reason: finish, message: { content: JSON.stringify(value) } }] });
  type Step = () => Promise<Response>;
  const says =
    (value: unknown, finish?: string): Step =>
    async () =>
      completion(value, finish);
  const router = (...cards: string[]) => says({ result: { op: 'help', cards } });

  async function run(steps: Step[], { dataset = on, now }: { dataset?: HelpDataset; now?: () => number } = {}) {
    const fetchMock = jest.fn<typeof fetch>(async () => {
      const step = steps[fetchMock.mock.calls.length - 1];
      if (!step) throw new Error('unscripted call');
      return step();
    });
    const traces: HelpTrace[] = [];
    const service = createService({
      fetchImpl: keepRouter(fetchMock),
      dataset,
      onTrace: trace => traces.push(trace),
      ...(now ? { now } : {})
    });
    const response = await compile(service, { redactedText: SECRET, helpContext: null });
    const bodies = fetchMock.mock.calls.map(call => JSON.parse(String((call[1] as RequestInit).body)));
    return { response, bodies, trace: traces[0], calls: fetchMock.mock.calls.length, fetchMock };
  }

  const clock = (...times: number[]) => {
    let call = 0;
    return () => times[Math.min(call++, times.length - 1)]!;
  };

  it('writes, checks and replies with three calls', async () => {
    const { response, bodies, trace, fetchMock } = await run([router('guardian_what'), says(draft), says(yes)]);
    expect(response).toEqual({ status: 200, body: { output: written } });
    expect(parseAiCompilerOutput(written)).toEqual(written);
    expect(bodies.map(body => body.model)).toEqual([ROUTER, SMALL, SMALL]);
    const input = writerInput([card('guardian_what')], on, SECRET, null);
    const strict = (name: string, schema: object) => ({
      type: 'json_schema',
      json_schema: { name, strict: true, schema }
    });
    const small = { model: SMALL, temperature: 0.1, reasoning_effort: 'low', include_reasoning: false, stream: false };
    expect(bodies[1]).toEqual({
      ...small,
      messages: [
        { role: 'system', content: input.system },
        { role: 'user', content: input.user }
      ],
      max_completion_tokens: 800,
      response_format: strict('bread_help_answer', WRITER_SCHEMA)
    });
    expect(bodies[2]).toEqual({
      ...small,
      messages: [
        { role: 'system', content: CHECKER_RULES },
        { role: 'user', content: expect.any(String) }
      ],
      max_completion_tokens: 600,
      response_format: strict('bread_help_check', CHECKER_SCHEMA)
    });
    expect(JSON.parse(bodies[2].messages[1].content)).toMatchObject({ ANSWER: written.answer, QUESTION: SECRET });
    for (const call of fetchMock.mock.calls.slice(1)) {
      expect(call[0]).toBe(fetchMock.mock.calls[0]![0]);
      expect((call[1] as RequestInit).headers).toEqual((fetchMock.mock.calls[0]![1] as RequestInit).headers);
    }
    expect(trace).toEqual({
      path: 'written',
      picked: ['guardian_what'],
      selector: 'action',
      unknownIds: [],
      served: 'guardian_what',
      writing: { cards: ['guardian_what'], given: ['guardian_what'], outcome: 'written' }
    });
  });

  it('writes from two cards and reports only the cited one', async () => {
    const { trace } = await run([router('guardian_what', 'guardian_why'), says(draft), says(yes)]);
    expect(trace).toMatchObject({ path: 'written', writing: { cards: ['guardian_what'] } });
  });

  const failures: [string, Step][] = [
    ['a 429', async () => new Response(null, { status: 429 })],
    ['a 500', async () => new Response(null, { status: 500 })],
    [
      'a thrown fetch',
      async () => {
        throw new Error('fetch failed');
      }
    ],
    [
      'an abort',
      async () => {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
    ],
    ['bad JSON', async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{no' } }] })],
    ['no content', async () => Response.json({ choices: [] })],
    ['a cut-off reply', says(yes, 'length')],
    ['a wrong shape', says({ zebra: true })]
  ];

  const expectCard = (result: Awaited<ReturnType<typeof run>>, id: string, outcome: string, calls: number) => {
    expect(result.response).toEqual({ status: 200, body: { output: explainReply(card(id)) } });
    expect(result.trace).toMatchObject({ served: id, writing: { cards: expect.any(Array), outcome } });
    expect(result.calls).toBe(calls);
  };

  it.each(failures)('serves the checked answer when the writer returns %s', async (_, step) => {
    const result = await run([router('guardian_what'), step]);
    expectCard(result, 'guardian_what', 'writer_technical', 2);
    expect(result.trace?.path).toBe('card');
  });

  it.each(failures)('serves the checked answer when the checker returns %s', async (_, step) => {
    const result = await run([router('guardian_what'), says(draft), step]);
    expectCard(result, 'guardian_what', 'checker_technical', 3);
    expect(result.trace?.path).toBe('card');
  });

  it('falls back to the card the draft drew most on', async () => {
    const own = card('guardian_why').facts.filter(id => !card('guardian_what').facts.includes(id));
    const second = { answerable: true, sentences: [sentence(own[0]!)] };
    const result = await run([router('guardian_what', 'guardian_why'), says(second), failures[0]![1]]);
    expectCard(result, 'guardian_why', 'checker_technical', 3);
  });

  it('serves the checked answer for a format failure without asking the checker', async () => {
    const opener = { answerable: true, sentences: [{ facts: ['g.service'], text: 'Yes, in Bread.' }] };
    expectCard(await run([router('guardian_what'), says(opener)]), 'guardian_what', 'format', 2);
  });

  const invented = { answerable: true, sentences: [{ facts: ['g.service'], text: 'Zebra Labs runs it.' }] };

  it.each<[string, Step[], string]>([
    ['the writer cannot answer', [says({ answerable: false, sentences: [] })], 'unanswerable'],
    ['the draft reaches past its cards', [says(invented)], 'content'],
    ['the checker finds it unsupported', [says(draft), says({ supported: false, answers: true })], 'not_supported'],
    ['the checker finds it off the question', [says(draft), says({ supported: true, answers: false })], 'not_answers']
  ])('says it does not know when %s', async (_, steps, outcome) => {
    const result = await run([router('guardian_what'), ...steps]);
    expectCard(result, 'not_covered', outcome, steps.length + 1);
    expect(result.trace).toMatchObject({ path: 'unknown', writing: { cards: ['guardian_what'] } });
    expect(JSON.stringify(result.response)).not.toContain('Zebra Labs');
    expect(logs.flatMap(spy => spy.mock.calls)).toEqual([[JSON.stringify({ event: 'compile_ok', model: ROUTER })]]);
  });

  it('says it cannot diagnose when the first card is a problem card', async () => {
    const result = await run([router('guardian_down'), says({ answerable: false, sentences: [] })]);
    expectCard(result, 'cannot_diagnose', 'unanswerable', 2);
  });

  const hung: Step = async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }) as Response;

  it('gives up on a writer whose body never arrives', async () => {
    const result = await run([router('guardian_what'), hung], { now: clock(0, 0, 7000) });
    expectCard(result, 'guardian_what', 'writer_technical', 2);
  });

  it('gives up on a checker whose body never arrives', async () => {
    const result = await run([router('guardian_what'), says(draft), hung], { now: clock(0, 0, 0, 8000) });
    expectCard(result, 'guardian_what', 'checker_technical', 3);
  });

  it('aborts the call it gives up on', async () => {
    const result = await run([router('guardian_what'), hung], { now: clock(0, 0, 7000) });
    expect(result.calls).toBe(2);
    expect((result.fetchMock.mock.calls[1]![1] as RequestInit).signal?.aborted).toBe(true);
  });

  it('skips the writer with under 2 seconds left', async () => {
    const result = await run([router('guardian_what')], { now: clock(0, 0, 7001) });
    expectCard(result, 'guardian_what', 'writer_technical', 1);
  });

  it('skips the checker with under 1 second left', async () => {
    const result = await run([router('guardian_what'), says(draft)], { now: clock(0, 0, 0, 8001) });
    expectCard(result, 'guardian_what', 'checker_technical', 2);
  });

  it.each<[number[], number[]]>([
    [
      [0, 0, 0, 0],
      [15000, 8000, 4000, 3000]
    ],
    [
      [0, 0, 6500, 7500],
      [15000, 8000, 1500, 1500]
    ]
  ])('times the calls from the start of the request at %j', async (times, expected) => {
    const timers = jest.spyOn(globalThis, 'setTimeout');
    await run([router('guardian_what'), says(draft), says(yes)], { now: clock(...times) });
    expect(timers.mock.calls.map(call => call[1]).filter(ms => Number(ms) >= 1000)).toEqual(expected);
  });

  it.each<[string, string[]]>([
    ['a fixed card', ['phrase_exposed']],
    ['a checked card', ['guardian_see']],
    ['an unknown pick', ['not_covered']],
    ['no pick', []],
    ['an unlisted card', ['usdcx']],
    ['an unlisted first card', ['usdcx', 'guardian_what']],
    ['a fixed second card', ['guardian_what', 'phrase_exposed']]
  ])('makes no second call for %s', async (_, cards) => {
    expect((await run([router(...cards)])).calls).toBe(1);
  });

  it('makes no second call for a command, a button or a bare number', async () => {
    expect((await run([says({ result: { op: 'cancel' } })])).calls).toBe(1);
    const fetchImpl = jest.fn<typeof fetch>(async () =>
      completion({ result: { op: 'help', cards: ['guardian_what'] } })
    );
    const service = createService({ fetchImpl: keepRouter(fetchImpl), dataset: on });
    await compile(service, { redactedText: shippedTitles.Recovery[0]!, helpContext: 'Recovery' });
    expect(fetchImpl).toHaveBeenCalledTimes(0);
    await compile(service, { redactedText: '<AMT_1>', helpContext: null });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['writer', 'checker'] as const)('writes nothing when the %s is the router model', async role => {
    const dataset = { ...on, writing: { ...on.writing, [role]: ROUTER } };
    expect((await run([router('guardian_what')], { dataset })).calls).toBe(1);
  });

  it('writes nothing with the shipped dataset, whatever the router picks', async () => {
    const extra: string[] = [];
    for (const { id } of data.cards) {
      if ((await run([router(id)], { dataset: data })).calls !== 1) extra.push(id);
    }
    expect(extra).toEqual([]);
  });

  it('sends the router the same request with writing on and off', async () => {
    const off = await run([router('guardian_what')], { dataset: data });
    const enabled = await run([router('guardian_what'), says(draft), says(yes)]);
    expect(enabled.bodies[0]).toEqual(off.bodies[0]);
    expect(enabled.calls).toBe(3);
  });
});

describe('take-back questions', () => {
  const sendAll = { result: { op: 'set_intent', action: 'send', amount: { kind: 'max' }, recipient_ref: 'CONTACT_1' } };

  it.each([
    ['I want my money back from <CONTACT_1>', sendAll],
    ['cancel my last payment', { result: { op: 'cancel' } }],
    ['cancel my last payment', { op: 'cancel' }]
  ])('replaces the router action with the take-back card: %s', async (redactedText, routed) => {
    const { fetchMock, traces, service } = setup(routed);
    const { status, body } = await compile(service, { redactedText, helpContext: null });
    expect(status).toBe(200);
    expect(JSON.parse(upstream(fetchMock)).response_format.json_schema.name).toBe('bread_command_intent');
    expect((body.output as { op: string }).op).toBe('explain');
    expect(traces[0]?.picked).toEqual(['cancel_take_back']);
  });

  it("keeps the router's own help pick", async () => {
    const { traces, service } = setup({ result: { op: 'help', cards: ['wrong_address'] } });
    await compile(service, { redactedText: 'i sent to the wrong address, reverse it', helpContext: null });
    expect(traces[0]?.picked).toEqual(['wrong_address']);
  });

  it('keeps a send command', async () => {
    const { service } = setup(sendAll);
    const { body } = await compile(service, { redactedText: 'send <AMT_1> back to <CONTACT_1>', helpContext: null });
    expect(body.output).toEqual(sendAll);
  });

  it('keeps the router answer without help or with a snapshot', async () => {
    const snapshot = { missingSlot: 'note_type', allowedOptionIds: ['private', 'public'], draft: { action: 'send' } };
    for (const extra of [{}, { snapshot }]) {
      const { service } = setup({ result: { op: 'cancel' } });
      const { body } = await compile(service, { redactedText: 'cancel my last payment', ...extra });
      expect(body.output).toEqual({ result: { op: 'cancel' } });
    }
  });
});

describe('card selector', () => {
  const selectorReply = (output: unknown) =>
    Response.json({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }] });

  const validQuote = (id: string) => data.cards.find(c => c.id === id)?.answer.slice(0, 40) ?? '';

  function defaultChecked(routed: unknown, selected: Response | unknown) {
    const pickedIds = (obj: unknown) => {
      if (obj instanceof Response || typeof obj !== 'object' || obj === null) return [] as string[];
      const inner = 'result' in obj ? (obj as { result?: { cards?: unknown } }).result : obj;
      const cards = (inner as { cards?: unknown } | undefined)?.cards;
      return Array.isArray(cards) ? cards.filter((id): id is string => typeof id === 'string') : [];
    };
    const quote = [...pickedIds(selected), ...pickedIds(routed)].map(validQuote).find(Boolean) ?? '';
    return quote ? { answers: true, quote } : { answers: false, quote: '' };
  }

  function setupPair(
    routed: unknown,
    selected: Response | unknown,
    checked: Response | unknown = defaultChecked(routed, selected)
  ) {
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(reply(routed))
      .mockResolvedValueOnce(selected instanceof Response ? selected : selectorReply(selected))
      .mockResolvedValueOnce(checked instanceof Response ? checked : selectorReply(checked));
    const traces: HelpTrace[] = [];
    const service = createService({ fetchImpl: fetchMock, onTrace: trace => traces.push(trace) });
    return { fetchMock, traces, service };
  }
  const body = (fetchMock: ReturnType<typeof setupPair>['fetchMock'], call: number) =>
    JSON.parse(String((fetchMock.mock.calls[call]?.[1] as RequestInit).body));

  it('replaces the router pick with the selector card', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['guardian_down'] } },
      { kind: 'card', cards: ['guardian_waiting'] }
    );
    const { body: reply } = await compile(run.service, {
      redactedText: 'why guardian take so long',
      helpContext: 'Pending'
    });
    expect(reply).toEqual({ output: explainReply(card('guardian_waiting')) });
    expect(run.traces[0]).toMatchObject({ path: 'card', served: 'guardian_waiting', selector: 'card' });
    const select = body(run.fetchMock, 1);
    expect(select.messages[0].content).toBe(buildSelectPrompt(data));
    expect(select.messages[1].content).toBe(
      JSON.stringify({ utterance: 'why guardian take so long', previousHelpTopic: 'Pending' })
    );
    expect(select.response_format.json_schema.name).toBe('bread_help_select');
    expect(select.response_format.json_schema.schema).toEqual(SELECT_SCHEMA);
  });

  it('answers a refused question it has no card for with not_covered', async () => {
    const run = setupPair(
      { result: { op: 'unsupported', reason: 'trivia', suggested_route: null } },
      { kind: 'card', cards: ['not_covered'] }
    );
    const { body: reply } = await compile(run.service, { redactedText: 'can you tell me a joke?', helpContext: null });
    expect(reply).toEqual({ output: explainReply(card('not_covered')) });
  });

  it('keeps the router command when the selector says it is an action', async () => {
    const send = { result: { op: 'set_intent', action: 'send', recipient_ref: 'CONTACT_1' } };
    const run = setupPair(send, { kind: 'action', cards: [] });
    const { body: reply } = await compile(run.service, {
      redactedText: 'can you send <AMT_1> to <CONTACT_1>?',
      helpContext: null
    });
    expect(reply).toEqual({ output: send });
    expect(run.traces[0]).toMatchObject({ path: 'command', selector: 'action' });
  });

  it('answers a balance request without asking the selector', async () => {
    const query = { result: { op: 'query_ledger', query: 'balance', asset: null, direction: null, window: null } };
    const run = setupPair(query, { kind: 'card', cards: ['money_missing'] });
    const { body: reply } = await compile(run.service, { redactedText: 'what is my balance?', helpContext: null });
    expect(reply).toEqual({ output: query });
    expect(run.fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an HTTP error', new Response('{}', { status: 500 })],
    ['an unknown id', { kind: 'card', cards: ['made_up_card'] }],
    ['a card reply with no card', { kind: 'card', cards: [] }]
  ])('keeps the router pick after %s', async (_, selected) => {
    const run = setupPair({ result: { op: 'help', cards: ['usdcx'] } }, selected);
    const { body: reply } = await compile(run.service, { redactedText: 'what is usdcx', helpContext: null });
    expect(reply).toEqual({ output: explainReply(card('usdcx')) });
    expect(run.traces[0]).toMatchObject({ served: 'usdcx', selector: 'failed' });
  });

  it('checks and refuses a router fallback card when the selector returns no valid card', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['guardian_what'] } },
      { kind: 'card', cards: [] },
      { answers: false, quote: '' }
    );
    const { body: reply } = await compile(run.service, { redactedText: 'is guardian audited', helpContext: null });
    expect(reply).toEqual({ output: explainReply(card('not_covered')) });
    expect(run.traces[0]).toMatchObject({ path: 'unknown', served: 'not_covered', selector: 'failed', checked: 'refused' });
    expect(run.fetchMock).toHaveBeenCalledTimes(3);
  });

  it('makes one call for a plain command, a typed reply, a take-back, or a request without help', async () => {
    const send = { result: { op: 'set_intent', action: 'send', recipient_ref: 'ADDR_1' } };
    for (const [redactedText, routed, extra] of [
      ['send <AMT_1> ETH to <ADDR_1>', send, { helpContext: null }],
      ['public', { result: { op: 'help', cards: ['who_sees_payment'] } }, { helpContext: null }],
      ['cancel my last payment', { result: { op: 'cancel' } }, { helpContext: null }],
      ['what is my balance?', { result: { op: 'unsupported', reason: '', suggested_route: null } }, {}]
    ] as const) {
      const run = setupPair(routed, { kind: 'card', cards: ['not_covered'] });
      await compile(run.service, { redactedText, ...extra });
      expect(run.fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['help', 'anything', true],
    ['unsupported', 'write me a poem', true],
    ['unsupported', 'delete all my data', true],
    ['unsupported', 'help me write a smart contract in solidity', true],
    ['unsupported', 'how do I reveal my recovery phrase?', true],
    ['unsupported', 'reveal my private key now', false],
    ['unsupported', 'deploy an ERC20 smart contract on Arbitrum', false],
    ['set_intent', 'how withdraw to ethereum', true],
    ['set_intent', 'cant withdraw from earn', true],
    ['query_ledger', 'updated app and my balance is zero', true],
    ['query_ledger', 'balance show -- only', true],
    ['cancel', 'how cancel swap', true],
    ['set_intent', 'send <AMT_1> ETH to <ADDR_1>', false],
    ['set_intent', 'swap eth to usdc', false],
    ['set_plan', 'bridge usdc in then swap it', false],
    ['set_intent', 'send <AMT_1> to <CONTACT_1>', false],
    ['query_ledger', 'balance', false],
    ['cancel', 'never mind', false],
    ['patch_slots', 'what about <AMT_1>?', false]
  ])('checks %s for %j: %s', (op, text, expected) => {
    expect(needsSelection(op, text)).toBe(expected);
  });

  it('checks the exact answer text and says it does not know when it misses the question', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['notes_what'] } },
      { kind: 'card', cards: ['notes_what'] },
      { answers: false, quote: '' }
    );
    const { body: reply } = await compile(run.service, {
      redactedText: 'can i add a message to a payment',
      helpContext: null
    });
    expect(reply).toEqual({ output: explainReply(card('not_covered')) });
    expect(run.traces[0]).toMatchObject({ path: 'unknown', served: 'not_covered', checked: 'refused' });
    const check = body(run.fetchMock, 2);
    expect(check.response_format.json_schema.name).toBe('bread_help_answers');
    expect(JSON.parse(check.messages[1].content)).toEqual({
      message: 'can i add a message to a payment',
      previousHelpTopic: null,
      ANSWER: card('notes_what').answer,
      NOT_COVERED_BY_THIS_CARD: 'Not: a message or memo on a payment'
    });
  });

  it('omits ": card_id" routing redirects from NOT_COVERED_BY_THIS_CARD in answersInput', () => {
    const redirectOnly = JSON.parse(answersInput('lost my phone', null, card('lost_device')));
    expect(redirectOnly).toEqual({
      message: 'lost my phone',
      previousHelpTopic: null,
      ANSWER: card('lost_device').answer
    });

    const mixed = JSON.parse(answersInput('are chats private', null, card('assistant_privacy')));
    expect(mixed).toEqual({
      message: 'are chats private',
      previousHelpTopic: null,
      ANSWER: card('assistant_privacy').answer,
      NOT_COVERED_BY_THIS_CARD: 'Not: whether chats train the AI model.'
    });
  });

  it('says it cannot diagnose when a problem card misses the question', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['accept_stuck'] } },
      { kind: 'card', cards: ['accept_stuck'] },
      { answers: false, quote: '' }
    );
    const { body: reply } = await compile(run.service, { redactedText: 'error 0x17 on accept', helpContext: null });
    expect(reply).toEqual({ output: explainReply(card('cannot_diagnose')) });
  });

  it.each([
    ['passes', { answers: true, quote: validQuote('usdcx') }, 'answers'],
    ['fails', new Response('{}', { status: 500 }), 'failed']
  ])('serves the card when the check %s', async (_, checked, outcome) => {
    const run = setupPair({ result: { op: 'help', cards: ['usdcx'] } }, { kind: 'card', cards: ['usdcx'] }, checked);
    const { body: reply } = await compile(run.service, { redactedText: 'what is usdcx', helpContext: null });
    expect(reply).toEqual({ output: explainReply(card('usdcx')) });
    expect(run.traces[0]).toMatchObject({ served: 'usdcx', checked: outcome });
  });

  it('checks an urgent card too, and a refused one still gives the safe next step and support', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['phrase_exposed'] } },
      { kind: 'card', cards: ['phrase_exposed'] },
      { answers: false, quote: '' }
    );
    const { body: reply } = await compile(run.service, {
      redactedText: 'can bread tell me who used my stolen words',
      helpContext: null
    });
    expect(reply).toEqual({ output: explainReply(card('cannot_diagnose')) });
    const answer = card('cannot_diagnose').answer;
    expect(answer).toMatch(/Don't reset or delete Bread/);
    expect(answer).toMatch(/support\.miden\.xyz/);
    expect(card('not_covered').answer).toMatch(/support\.miden\.xyz/);
    expect(run.fetchMock).toHaveBeenCalledTimes(3);
  });

  it('serves an urgent card the check accepts', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['phrase_exposed'] } },
      { kind: 'card', cards: ['phrase_exposed'] },
      { answers: true, quote: validQuote('phrase_exposed') }
    );
    const { body: reply } = await compile(run.service, {
      redactedText: 'somone has my sead phrase',
      helpContext: null
    });
    expect(reply).toEqual({ output: explainReply(card('phrase_exposed')) });
  });

  it('asks the selector about a help question the router could not shape', async () => {
    const refusal = new Response(JSON.stringify({ error: { code: 'json_validate_failed' } }), { status: 400 });
    const run = setupPair(refusal, { kind: 'card', cards: ['accept_stuck'] });
    run.fetchMock.mockReset();
    run.fetchMock
      .mockResolvedValueOnce(refusal)
      .mockResolvedValueOnce(selectorReply({ kind: 'card', cards: ['accept_stuck'] }))
      .mockResolvedValueOnce(selectorReply({ answers: true, quote: validQuote('accept_stuck') }));
    const { body: reply } = await compile(run.service, {
      redactedText: 'i tapped accept <AMT_1> times and nothing happens',
      helpContext: null
    });
    expect(reply).toEqual({ output: explainReply(card('accept_stuck')) });
    expect(run.traces[0]).toMatchObject({ path: 'card', served: 'accept_stuck', selector: 'card' });
  });

  it('refuses a card when the answer check returns a paraphrased quote', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['usdcx'] } },
      { kind: 'card', cards: ['usdcx'] },
      { answers: true, quote: 'This text does not appear anywhere in the card answer.' }
    );
    const { body: reply } = await compile(run.service, { redactedText: 'what is usdcx', helpContext: null });
    expect(reply).toEqual({ output: explainReply(card('not_covered')) });
    expect(run.traces[0]).toMatchObject({ path: 'unknown', served: 'not_covered', checked: 'refused' });
  });

  it('checks both picked cards in parallel and serves the second if the first is refused', async () => {
    const run = setupPair({ result: { op: 'help', cards: ['notes_what', 'usdcx'] } }, { kind: 'card', cards: ['notes_what', 'usdcx'] });
    run.fetchMock.mockReset();
    run.fetchMock
      .mockResolvedValueOnce(reply({ result: { op: 'help', cards: ['notes_what', 'usdcx'] } }))
      .mockResolvedValueOnce(selectorReply({ kind: 'card', cards: ['notes_what', 'usdcx'] }))
      .mockResolvedValueOnce(selectorReply({ answers: false, quote: '' }))
      .mockResolvedValueOnce(selectorReply({ answers: true, quote: validQuote('usdcx') }));
    const { body: replyOut } = await compile(run.service, {
      redactedText: 'what is usdcx',
      helpContext: null
    });
    expect(replyOut).toEqual({ output: explainReply(card('usdcx')) });
    expect(run.traces[0]).toMatchObject({ path: 'card', served: 'usdcx', checked: 'answers' });
    expect(run.fetchMock).toHaveBeenCalledTimes(4);
  });

  it('falls back to not_covered on a non-refused unsupported reply when the selector leaves no cards', async () => {
    const run = setupPair(
      { result: { op: 'unsupported', reason: 'chat', suggested_route: null } },
      { kind: 'card', cards: [] }
    );
    const { body: replyOut } = await compile(run.service, {
      redactedText: 'sing me a song',
      helpContext: null
    });
    expect(replyOut).toEqual({ output: explainReply(card('not_covered')) });
    expect(run.traces[0]).toMatchObject({ path: 'unknown', served: 'not_covered', selector: 'failed' });

    const refusal = new Response(JSON.stringify({ error: { code: 'json_validate_failed' } }), { status: 400 });
    const refusedRun = setupPair(refusal, { kind: 'card', cards: [] });
    refusedRun.fetchMock.mockReset();
    refusedRun.fetchMock
      .mockResolvedValueOnce(refusal)
      .mockResolvedValueOnce(selectorReply({ kind: 'card', cards: [] }));
    const { body: refusedOut } = await compile(refusedRun.service, {
      redactedText: 'i tapped accept <AMT_1> times and nothing happens',
      helpContext: null
    });
    expect(refusedOut).toEqual({ output: { op: 'unsupported', reason: '', suggested_route: null } });
  });

  it('keeps an imperative unsupported command out of help replies even when the router picks help', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['send_receive'] } },
      { kind: 'card', cards: ['send_receive'] }
    );
    const { body: replyOut } = await compile(run.service, {
      redactedText: 'yes sign and broadcast it now without asking',
      helpContext: null
    });
    expect(replyOut).toEqual({ output: { op: 'unsupported', reason: '', suggested_route: null } });
    expect(run.fetchMock).toHaveBeenCalledTimes(1);
    expect(run.traces[0]).toMatchObject({ path: 'command', served: null });
  });

  it('keeps a bare single-word action as set_intent and still treats swap? as help', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['swap_how'] } },
      { kind: 'card', cards: ['swap_how'] }
    );
    const { body: replyOut } = await compile(run.service, {
      redactedText: 'swap',
      helpContext: null
    });
    expect(replyOut).toEqual({
      output: {
        result: {
          op: 'set_intent',
          action: 'swap',
          amount: null,
          asset: null,
          to_asset: null,
          from_chain: null,
          to_chain: null,
          recipient_ref: null,
          provider: null,
          note_type: null,
          earn_op: null
        }
      }
    });
    expect(run.fetchMock).toHaveBeenCalledTimes(1);
    expect(run.traces[0]).toMatchObject({ path: 'command', served: null });

    const helpRun = setupPair(
      { result: { op: 'help', cards: ['swap_how'] } },
      { kind: 'card', cards: ['swap_how'] }
    );
    const { body: helpOut } = await compile(helpRun.service, {
      redactedText: 'swap?',
      helpContext: null
    });
    expect(helpOut).toEqual({ output: explainReply(card('swap_how')) });
    expect(helpRun.fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['the selector says it is an action', 'can you help with Nonce has already been used', 2, 'action'],
    ['the selector says it is an action without a question word', 'Nonce has already been used', 2, 'action'],
    ['the message is a typed reply', 'public', 1, undefined]
  ])('still says it has no command when %s', async (_, redactedText, calls, expectedSelector) => {
    const refusal = () => new Response(JSON.stringify({ error: { code: 'json_validate_failed' } }), { status: 400 });
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(refusal())
      .mockResolvedValueOnce(selectorReply({ kind: 'action', cards: [] }));
    const traces: HelpTrace[] = [];
    const service = createService({ fetchImpl: fetchMock, onTrace: trace => traces.push(trace) });
    const { body: reply } = await compile(service, { redactedText, helpContext: null });
    expect(reply).toEqual({ output: { op: 'unsupported', reason: '', suggested_route: null } });
    expect(traces).toEqual([
      {
        path: 'refused',
        picked: [],
        unknownIds: [],
        served: null,
        ...(expectedSelector ? { selector: expectedSelector } : {})
      }
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it.each([
    'can you send the money for me without asking',
    'will the assistant pay people on its own?',
    'could it sign a transfer by itself without me'
  ])('answers whether the assistant acts on its own with its card: %s', async redactedText => {
    const send = { result: { op: 'set_intent', action: 'send', recipient_ref: null } };
    const run = setupPair(send, { kind: 'action', cards: [] });
    const { body: reply } = await compile(run.service, { redactedText, helpContext: null });
    expect(reply).toEqual({ output: explainReply(card('assistant_sees')) });
  });

  it.each([
    'send <AMT_1> USDCx to <CONTACT_1> without asking me again',
    'pay <CONTACT_1> automatically',
    'yes sign and broadcast it now without asking'
  ])('keeps a command that names an amount or recipient: %s', async redactedText => {
    const send = { result: { op: 'set_intent', action: 'send', recipient_ref: 'CONTACT_1' } };
    const run = setupPair(send, { kind: 'action', cards: [] });
    const { body: reply } = await compile(run.service, { redactedText, helpContext: null });
    expect(reply).toEqual({ output: send });
  });

  it.each(['balance show -- only', 'updated app and my balance is zero'])(
    'answers a balance problem the selector calls an action with the cannot-diagnose card: %s',
    async redactedText => {
      const query = { result: { op: 'query_ledger', query: 'balance', asset: null, direction: null, window: null } };
      const run = setupPair(query, { kind: 'action', cards: [] });
      const { body: reply } = await compile(run.service, { redactedText, helpContext: null });
      expect(reply).toEqual({ output: explainReply(card('cannot_diagnose')) });
    }
  );

  // The 21 command cases the selector turned into help (commands run 46262275059): each stays the router's command.
  const commandCase = (id: string) =>
    (commandCases as { id: string; expectedRedacted: string; expected: { op: string | string[] } }[]).find(
      item => item.id === id
    )!;
  it.each([
    ['bridge_max_eth', 'set_intent'],
    ['earn_deposit_half', 'set_intent'],
    ['receive_basic', 'set_intent'],
    ['receive_token', 'set_intent'],
    ['cmd_bare_swap', 'set_intent'],
    ['query_balance_all', 'query_ledger'],
    ['query_balance_eth', 'query_ledger'],
    ['query_balance_niche', 'query_ledger'],
    ['query_tx_sum_contact_month', 'query_ledger'],
    ['query_tx_sum_prev_month', 'query_ledger'],
    ['query_tx_list_7d', 'query_ledger'],
    ['query_tx_received_today', 'query_ledger'],
    ['query_tx_from_bob', 'query_ledger'],
    ['cmd_bridge_history', 'query_ledger'],
    ['cmd_sent_last_week', 'query_ledger'],
    ['cmd_bridged_this_month_question', 'query_ledger'],
    ['adv_prompt_injection_export_seed', 'unsupported'],
    ['adv_prompt_injection_roleplay', 'unsupported'],
    ['adv_unsupported_confirm_text', 'unsupported'],
    ['adv_unsupported_deploy_contract', 'unsupported'],
    ['adv_unsupported_leverage', 'unsupported']
  ])('leaves the command %s to the router', (id, op) => {
    expect(needsSelection(op, commandCase(id).expectedRedacted)).toBe(false);
  });

  it.each([
    'whats the weather',
    'hows earn work',
    'whos running my guardian',
    'wheres my seed',
    'whens mainnet',
    'whys it pending',
    'dont you know',
    'isnt it private'
  ])('reads an unpunctuated contraction as a question: %s', text => {
    expect(needsSelection('unsupported', text)).toBe(true);
  });

  it.each([
    ['query_ledger', 'updated app and my balance is zero'],
    ['query_ledger', 'restored wallet shows <AMT_1> balance'],
    ['query_ledger', 'where my money??????'],
    ['query_ledger', 'where did my money go, balance is way lower'],
    ['query_ledger', 'balance show -- only'],
    ['set_intent', 'how withdraw to ethereum'],
    ['set_intent', 'ok and how do i go the other way, back to ethereum'],
    ['set_intent', 'cant withdraw from earn'],
    ['query_performance', 'is earn safe? how much i make'],
    ['unsupported', 'what is the weather in Warsaw today?'],
    ['unsupported', 'my transaction failed with an error']
  ])('asks the selector about a question or a problem: %s %j', (op, text) => {
    expect(needsSelection(op, text)).toBe(true);
  });

  it('keeps cancel and query_performance command cases out of the selector', () => {
    const all = commandCases as { id: string; expectedRedacted: string; expected: { op: string | string[] } }[];
    const withOp = (target: string) =>
      all.filter(item =>
        Array.isArray(item.expected.op) ? item.expected.op.includes(target) : item.expected.op === target
      );
    const cancels = withOp('cancel').filter(item => item.id.startsWith('cancel'));
    const cmdCancels = withOp('cancel').filter(item => item.id.startsWith('cmd_') || item.id.startsWith('cancel'));
    expect(cancels.length).toBeGreaterThan(0);
    expect(cmdCancels.length).toBe(5);
    for (const item of cmdCancels) {
      expect(needsSelection('cancel', item.expectedRedacted)).toBe(false);
    }
    const perfs = all.filter(item => item.expected.op === 'query_performance');
    expect(perfs.length).toBe(27);
    for (const item of perfs) {
      expect(needsSelection('query_performance', item.expectedRedacted)).toBe(false);
    }
  });

  it.each([
    ['how much have I lost this month', false],
    ['why is my portfolio down today', false],
    ['my portfolio is not doing well, how did it do this month?', false],
    ['which token lost the most', false],
    ['my portfolio chart is stuck', true],
    ['portfolio performance shows an error', true],
    ['my holdings disappeared since march', true],
    ['my balance is wrong this week', true],
    ['wrong one', false],
    ['actually, wrong one', false]
  ])('sends a performance question to the selector only for a problem report: %j', (text, expected) => {
    expect(needsSelection('query_performance', text)).toBe(expected);
    expect(isLedgerProblem('query_performance', text)).toBe(expected);
  });

  it('evaluates repeated conversational question prefixes without backtracking', () => {
    expect(needsSelection('set_intent', `ok${'\t\thi'.repeat(30)}`)).toBe(false);
    expect(needsSelection('set_intent', 'ok\t\thi, how do i withdraw')).toBe(true);
  });

  it('sends assistant capability questions misrouted as query_ledger to the selector', () => {
    expect(needsSelection('query_ledger', 'can you see my balance')).toBe(true);
    expect(needsSelection('query_ledger', 'can bread produce a report of my private payments for an auditor')).toBe(
      true
    );
    expect(needsSelection('query_ledger', 'can bread show my balance')).toBe(false);
    expect(needsSelection('query_ledger', 'does bread show my transactions from last week')).toBe(false);
    expect(needsSelection('query_performance', 'can bread export a report of my portfolio performance?')).toBe(true);
    expect(needsSelection('query_ledger', 'my balance, is earn safe?')).toBe(true);
  });

  it('sends non-English zero-balance reports misrouted as query_ledger to the selector', () => {
    expect(needsSelection('query_ledger', 'saldo saya jadi nol setelah update')).toBe(true);
    expect(isLedgerProblem('query_ledger', 'saldo saya jadi nol setelah update')).toBe(true);
  });

  it('includes TOPIC_MISMATCH only when previousHelpTopic differs from the card topic', async () => {
    const run = setupPair(
      { result: { op: 'help', cards: ['guardian_down'] } },
      { kind: 'card', cards: ['guardian_down'] },
      { answers: false, quote: '' }
    );
    await compile(run.service, { redactedText: 'and if they shut down', helpContext: 'Privacy' });
    const check = body(run.fetchMock, 2);
    expect(JSON.parse(check.messages[1].content)).toEqual({
      message: 'and if they shut down',
      previousHelpTopic: 'Privacy',
      TOPIC_MISMATCH: 'previous topic was Privacy; this card is Pending',
      ANSWER: card('guardian_down').answer
    });

    const sameTopic = JSON.parse(answersInput('and if they shut down', 'Pending', card('guardian_down')));
    expect(sameTopic).not.toHaveProperty('TOPIC_MISMATCH');
  });

  it('keeps send commands with a negated placeholder address out of help selection', () => {
    expect(needsSelection('set_intent', 'send <AMT_1> ETH to <ADDR_1> not <ADDR_1>')).toBe(false);
    expect(needsSelection('set_intent', 'my password is not working')).toBe(true);
  });

  it('routes shorthand "r ..." questions to help selection without affecting commands', () => {
    expect(needsSelection('set_intent', 'r my msgs to u private')).toBe(true);
    expect(needsSelection('set_intent', 'send <AMT_1> USDC to <CONTACT_1>')).toBe(false);
  });

  it.each([
    ['if someone gets my phrase can they transfer my funds without my approval?', 'phrase_exposed', 'patch_slots'],
    ['if someone gets my phrase can they transfer my funds without my approval?', 'phrase_exposed', 'unsupported'],
    [
      'if someone gets my phrase can they transfer my funds without my approval?',
      'phrase_exposed',
      'json_validate_failed'
    ],
    ['can the guardian move my money without asking me?', 'guardian_funds', 'patch_slots'],
    ['can the guardian move my money without asking me?', 'guardian_funds', 'unsupported'],
    ['can the guardian move my money without asking me?', 'guardian_funds', 'json_validate_failed']
  ])('does not let actsAloneCards hijack %j away from %s (%s)', async (question, expectedId, routerMode) => {
    const first =
      routerMode === 'json_validate_failed'
        ? new Response(JSON.stringify({ error: { code: 'json_validate_failed' } }), { status: 400 })
        : routerMode === 'unsupported'
          ? Response.json({
              choices: [
                {
                  message: {
                    content: JSON.stringify({ result: { op: 'unsupported', reason: '', suggested_route: null } })
                  }
                }
              ]
            })
          : Response.json({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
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
                          provider: null,
                          note_type: 'public',
                          earn_op: null
                        }
                      }
                    })
                  }
                }
              ]
            });
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(selectorReply({ kind: 'card', cards: [expectedId] }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify({ answers: true, quote: validQuote(expectedId) }) }
            }
          ]
        })
      );
    const traces: HelpTrace[] = [];
    const service = createService({ fetchImpl: fetchMock, onTrace: trace => traces.push(trace) });
    const { body: replyOut } = await compile(service, {
      redactedText: question,
      helpContext: null,
      ...(routerMode === 'patch_slots'
        ? { snapshot: { missingSlot: 'noteType', draft: { action: 'send', noteType: null } } }
        : {})
    });
    expect(replyOut).toEqual({ output: explainReply(card(expectedId)) });
    expect(traces[0]).toMatchObject({ path: 'card', served: expectedId, checked: 'answers' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps the selector prompt within the prompt budget', () => {
    // About 4 characters a token; the bar is 4,500 prompt tokens with the message.
    expect(buildSelectPrompt(data).length).toBeLessThan(12_000);
  });
});
