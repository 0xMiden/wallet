/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import {
  GMAIL_SEND_URL,
  GMAIL_TIMEOUT_MS,
  GOOGLE_TOKEN_URL,
  MAX_RECIPIENTS,
  accessTokenOf,
  isSimpleAddress,
  mimeMessage,
  sendEmail,
  type GmailFetch
} from '../src/alerts/gmail';

const CLIENT_ID = '123456789012-abcdef.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-test-client-secret';
const REFRESH_TOKEN = '1//0g-test-refresh-token';
const ACCESS_TOKEN = 'ya29.test-access-token';
const BODY_SECRET = 'body-value-that-must-not-leak';
const MESSAGE = mimeMessage({
  from: 'ops@miden.team',
  to: ['alice@miden.team'],
  subject: 'Test',
  text: 'Hello'
});

let warn: jest.SpiedFunction<typeof console.warn>;

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
});

/** The text of every log line of the test. */
function logText(): string {
  return warn.mock.calls.map(call => call.map(String).join(' ')).join('\n');
}

/** A fake fetch that answers each request with the given answer. */
function answering(make: () => Response): jest.Mock<GmailFetch> {
  return jest.fn<GmailFetch>(async () => make());
}

const jsonAnswer = (status: number, body: object): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A fake fetch that waits until the signal of the request aborts, then rejects with the reason of the signal. */
function hanging(): jest.Mock<GmailFetch> {
  return jest.fn<GmailFetch>(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (signal === undefined || signal === null) {
          reject(new Error('The request has no signal.'));
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason));
      })
  );
}

/** The one request of a fake fetch. */
function onlyRequest(fetch: jest.Mock<GmailFetch>): { url: string; init: RequestInit } {
  expect(fetch).toHaveBeenCalledTimes(1);
  const call = fetch.mock.calls[0];
  if (call === undefined) throw new Error('The fake fetch has no call.');
  const [url, init] = call;
  return { url, init };
}

function bodyText(init: RequestInit): string {
  if (typeof init.body !== 'string') throw new Error('The request body is not a string.');
  return init.body;
}

const refresh = (fetch: GmailFetch, timeoutMs?: number) =>
  accessTokenOf({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN,
    fetch,
    ...(timeoutMs === undefined ? {} : { timeoutMs })
  });

describe('accessTokenOf', () => {
  it('gives the access token and sends a form request with the refresh token', async () => {
    const fetch = answering(() =>
      jsonAnswer(200, { access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3599, scope: 'x' })
    );
    await expect(refresh(fetch)).resolves.toEqual({ ok: true, accessToken: ACCESS_TOKEN });
    const { url, init } = onlyRequest(fetch);
    expect(url).toBe(GOOGLE_TOKEN_URL);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect(headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    expect(headers.get('Authorization')).toBeNull();
    const form = new URLSearchParams(bodyText(init));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN
    });
  });

  it('accepts the token type in another case', async () => {
    const fetch = answering(() => jsonAnswer(200, { access_token: ACCESS_TOKEN, token_type: 'bearer' }));
    await expect(refresh(fetch)).resolves.toEqual({ ok: true, accessToken: ACCESS_TOKEN });
  });

  it('gives `revoked` for invalid_grant', async () => {
    const fetch = answering(() =>
      jsonAnswer(400, {
        error: 'invalid_grant',
        error_description: `Token has been expired or revoked. ${BODY_SECRET}`
      })
    );
    await expect(refresh(fetch)).resolves.toEqual({ ok: false, reason: 'revoked' });
  });

  it.each([
    ['another OAuth error', () => jsonAnswer(400, { error: 'invalid_request', error_description: BODY_SECRET })],
    ['invalid_grant with another status', () => jsonAnswer(401, { error: 'invalid_grant' })],
    ['an invalid client', () => jsonAnswer(401, { error: 'invalid_client', error_description: BODY_SECRET })],
    ['a server error', () => new Response(BODY_SECRET, { status: 500 })],
    ['a redirect answer', () => new Response(null, { status: 302, headers: { Location: 'https://evil.test/' } })],
    ['bad JSON', () => new Response(`{${BODY_SECRET}`, { status: 200 })],
    ['a JSON array', () => jsonAnswer(200, [ACCESS_TOKEN])],
    ['no access token', () => jsonAnswer(200, { token_type: 'Bearer' })],
    ['an empty access token', () => jsonAnswer(200, { access_token: '', token_type: 'Bearer' })],
    ['an access token that is a number', () => jsonAnswer(200, { access_token: 42, token_type: 'Bearer' })],
    [
      'an access token with a line break',
      () => jsonAnswer(200, { access_token: 'ya29\r\nX: y', token_type: 'Bearer' })
    ],
    ['an access token with a space', () => jsonAnswer(200, { access_token: 'ya29 x', token_type: 'Bearer' })],
    [
      'an access token that is too long',
      () => jsonAnswer(200, { access_token: 'a'.repeat(4097), token_type: 'Bearer' })
    ],
    ['no token type', () => jsonAnswer(200, { access_token: ACCESS_TOKEN })],
    ['another token type', () => jsonAnswer(200, { access_token: ACCESS_TOKEN, token_type: 'MAC' })],
    ['a status 201', () => jsonAnswer(201, { access_token: ACCESS_TOKEN, token_type: 'Bearer' })],
    [
      'an answer that is too long',
      () => jsonAnswer(200, { access_token: ACCESS_TOKEN, token_type: 'Bearer', pad: 'p'.repeat(70_000) })
    ]
  ])('gives `failed` for %s', async (_name, make) => {
    await expect(refresh(answering(make))).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(logText()).not.toContain(BODY_SECRET);
  });

  it('never asks for `redirect: error`, which the Workers runtime refuses with a TypeError', async () => {
    const fetch = jest.fn<GmailFetch>(async (_url, init) => {
      if (init.redirect === 'error')
        throw new TypeError('Invalid redirect value, must be one of "follow" or "manual".');
      return jsonAnswer(200, { access_token: ACCESS_TOKEN, token_type: 'Bearer' });
    });
    await expect(refresh(fetch)).resolves.toEqual({ ok: true, accessToken: ACCESS_TOKEN });
  });

  it('gives `failed` when the network fails', async () => {
    const fetch = jest.fn<GmailFetch>(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(refresh(fetch)).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(logText()).toContain('TypeError');
  });

  it('gives `failed` after the time limit', async () => {
    const fetch = hanging();
    await expect(refresh(fetch, 20)).resolves.toEqual({ ok: false, reason: 'failed' });
    const { init } = onlyRequest(fetch);
    expect(init.signal?.aborted).toBe(true);
    expect(logText()).toContain('TimeoutError');
  });

  it('has a time limit of 10 seconds by default', () => {
    expect(GMAIL_TIMEOUT_MS).toBe(10_000);
  });

  it('never logs a secret or a token', async () => {
    await refresh(answering(() => jsonAnswer(400, { error: 'invalid_client', error_description: BODY_SECRET })));
    await refresh(answering(() => jsonAnswer(200, { access_token: ACCESS_TOKEN })));
    await refresh(answering(() => jsonAnswer(200, { access_token: ACCESS_TOKEN, token_type: 'Bearer' })));
    await refresh(
      jest.fn<GmailFetch>(async () => {
        throw new Error(`network error ${CLIENT_SECRET} ${REFRESH_TOKEN}`);
      })
    );
    const logs = logText();
    for (const secret of [CLIENT_SECRET, REFRESH_TOKEN, ACCESS_TOKEN, BODY_SECRET]) expect(logs).not.toContain(secret);
  });
});

const send = (fetch: GmailFetch, accessToken: string = ACCESS_TOKEN, timeoutMs?: number) =>
  sendEmail({ accessToken, message: MESSAGE, fetch, ...(timeoutMs === undefined ? {} : { timeoutMs }) });

describe('sendEmail', () => {
  it('sends the base64url message with the bearer token', async () => {
    const fetch = answering(() => jsonAnswer(200, { id: '18c0', threadId: '18c0', labelIds: ['SENT'] }));
    await expect(send(fetch)).resolves.toEqual({ ok: true });
    const { url, init } = onlyRequest(fetch);
    expect(url).toBe(GMAIL_SEND_URL);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(headers.get('Content-Type')).toBe('application/json');
    const body: unknown = JSON.parse(bodyText(init));
    expect(body).toEqual({ raw: expect.stringMatching(/^[A-Za-z0-9_-]+$/) });
    if (typeof body !== 'object' || body === null || !('raw' in body) || typeof body.raw !== 'string') {
      throw new Error('The body has no raw field.');
    }
    expect(Buffer.from(body.raw, 'base64url').toString('utf8')).toBe(MESSAGE);
    expect(bodyText(init)).not.toContain(CLIENT_SECRET);
  });

  it('gives `ok` for an answer with no body', async () => {
    await expect(send(answering(() => new Response(null, { status: 204 })))).resolves.toEqual({ ok: true });
  });

  it.each([
    ['401', () => jsonAnswer(401, { error: { code: 401, message: BODY_SECRET } }), 'unauthorized'],
    [
      '403 for a missing permission',
      () =>
        jsonAnswer(403, {
          error: { code: 403, errors: [{ reason: 'insufficientPermissions' }], message: BODY_SECRET }
        }),
      'unauthorized'
    ],
    ['403 with no JSON', () => new Response(BODY_SECRET, { status: 403 }), 'unauthorized'],
    [
      '403 for a user rate limit',
      () => jsonAnswer(403, { error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } }),
      'rate_limited'
    ],
    [
      '403 for a daily limit',
      () => jsonAnswer(403, { error: { code: 403, errors: [{ reason: 'dailyLimitExceeded' }] } }),
      'rate_limited'
    ],
    ['403 RESOURCE_EXHAUSTED', () => jsonAnswer(403, { error: { status: 'RESOURCE_EXHAUSTED' } }), 'rate_limited'],
    ['429', () => jsonAnswer(429, { error: { code: 429, message: BODY_SECRET } }), 'rate_limited'],
    ['400', () => jsonAnswer(400, { error: { code: 400, message: BODY_SECRET } }), 'failed'],
    ['500', () => new Response(BODY_SECRET, { status: 500 }), 'failed'],
    [
      'a redirect answer',
      () => new Response(null, { status: 302, headers: { Location: 'https://evil.test/' } }),
      'failed'
    ]
  ])('maps %s', async (_name, make, reason) => {
    const result = await send(answering(make));
    expect(result).toEqual({ ok: false, reason });
    expect(JSON.stringify(result)).not.toContain(BODY_SECRET);
    expect(logText()).not.toContain(BODY_SECRET);
  });

  it('gives `failed` when the network fails', async () => {
    const fetch = jest.fn<GmailFetch>(async () => {
      throw new TypeError(`fetch failed ${ACCESS_TOKEN}`);
    });
    await expect(send(fetch)).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(logText()).not.toContain(ACCESS_TOKEN);
  });

  it('gives `failed` after the time limit', async () => {
    const fetch = hanging();
    await expect(send(fetch, ACCESS_TOKEN, 20)).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(onlyRequest(fetch).init.signal?.aborted).toBe(true);
  });

  it('sends nothing with an access token that cannot go into a header', async () => {
    const fetch = answering(() => jsonAnswer(200, {}));
    for (const token of ['', 'ya29\r\nBcc: x', 'ya29 x', 'é'.repeat(3)]) {
      await expect(send(fetch, token)).resolves.toEqual({ ok: false, reason: 'failed' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

/** The headers (unfolded) and the decoded body of a MIME text. */
function parsed(message: string): { headers: Map<string, string>; rawHeaders: string; body: string; rawBody: string } {
  const split = message.indexOf('\r\n\r\n');
  expect(split).toBeGreaterThan(0);
  const rawHeaders = message.slice(0, split);
  const rawBody = message.slice(split + 4);
  const headers = new Map<string, string>();
  for (const line of rawHeaders.replace(/\r\n[ \t]/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    headers.set(line.slice(0, colon), line.slice(colon + 2));
  }
  const body = Buffer.from(rawBody.replace(/\r\n/g, ''), 'base64').toString('utf8');
  return { headers, rawHeaders, body, rawBody };
}

/** The text of a header made of RFC 2047 B encoded words. */
function decodeWords(value: string): string {
  const words = value.split(' ');
  return words
    .map(word => {
      const match = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word);
      if (match === null || match[1] === undefined) throw new Error('The word is not an encoded word.');
      return Buffer.from(match[1], 'base64');
    })
    .reduce((text, bytes) => text + bytes.toString('utf8'), '');
}

describe('mimeMessage', () => {
  it('makes a plain-text message with CRLF line ends and the headers', () => {
    const message = mimeMessage({
      from: 'ops@miden.team',
      to: ['alice@miden.team', 'bob@miden.team'],
      subject: 'EVM relay: low gas on Base (8 relays left)',
      text: 'Line one\nLine two\r\nLine three'
    });
    expect(message.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    expect(message.endsWith('\r\n')).toBe(true);
    const { headers, body } = parsed(message);
    expect(Object.fromEntries(headers)).toEqual({
      From: 'ops@miden.team',
      To: 'alice@miden.team, bob@miden.team',
      Subject: 'EVM relay: low gas on Base (8 relays left)',
      'MIME-Version': '1.0',
      'Content-Type': 'text/plain; charset=UTF-8',
      'Content-Transfer-Encoding': 'base64',
      'Auto-Submitted': 'auto-generated'
    });
    expect(body).toBe('Line one\r\nLine two\r\nLine three');
  });

  it('gives back a body that is not ASCII, in base64 lines of 76 characters', () => {
    const text = `Relays left: 3 — gas élevé ✓ 🔥\n${'Zürich '.repeat(60)}`;
    const message = mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject: 'Test', text });
    const { body, rawBody } = parsed(message);
    expect(body).toBe(text.replace(/\n/g, '\r\n'));
    const lines = rawBody.split('\r\n').filter(line => line !== '');
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines.slice(0, -1)) expect(line).toHaveLength(76);
    for (const line of lines) expect(line).toMatch(/^[A-Za-z0-9+/=]{1,76}$/);
  });

  it('encodes a subject that is not ASCII as encoded words', () => {
    const subject = 'Rappel : gaz bas sur Base (8 relais restants) — vérifiez ✓';
    const { headers, rawHeaders } = parsed(
      mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject, text: '' })
    );
    const value = headers.get('Subject') ?? '';
    expect(value.startsWith('=?UTF-8?B?')).toBe(true);
    expect(decodeWords(value)).toBe(subject);
    // RFC 2047, section 2: a line with an encoded word is at most 76 characters.
    for (const line of rawHeaders.split('\r\n')) expect(line.length).toBeLessThanOrEqual(76);
  });

  it('splits a long subject that is not ASCII only between code points', () => {
    const subject = '🔥é'.repeat(40);
    const { headers, rawHeaders } = parsed(
      mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject, text: 'x' })
    );
    for (const line of rawHeaders.split('\r\n')) expect(line.length).toBeLessThanOrEqual(76);
    const value = headers.get('Subject') ?? '';
    const words = value.split(' ');
    expect(words.length).toBeGreaterThan(3);
    for (const word of words) {
      expect(word.length).toBeLessThanOrEqual(75);
      expect(decodeWords(word)).not.toContain('�');
    }
    expect(decodeWords(value)).toBe(subject);
  });

  it('encodes an ASCII subject that holds `=?`', () => {
    const subject = 'Not a =?UTF-8?B?word?= at all';
    const { headers } = parsed(mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject, text: '' }));
    expect(decodeWords(headers.get('Subject') ?? '')).toBe(subject);
  });

  it('folds a long recipient list', () => {
    const to = Array.from({ length: MAX_RECIPIENTS }, (_value, index) => `operator-${index}@miden.team`);
    const { headers, rawHeaders } = parsed(mimeMessage({ from: 'ops@miden.team', to, subject: 'Test', text: 'x' }));
    expect(headers.get('To')).toBe(to.join(', '));
    for (const line of rawHeaders.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
  });

  it('accepts simple addresses', () => {
    for (const address of [
      'ops@miden.team',
      "o'brien+alerts@mail.example.co.uk",
      'first.last@sub-domain.example.org',
      `${'l'.repeat(64)}@miden.team`
    ]) {
      expect(isSimpleAddress(address)).toBe(true);
    }
  });

  const refused = [
    '',
    'ops',
    'ops@',
    '@miden.team',
    'ops@miden',
    'a b@miden.team',
    'ops@miden.team\r\nBcc: evil@attacker.test',
    'ops@miden.team\nBcc: evil@attacker.test',
    'ops@miden.team, evil@attacker.test',
    'ops@miden.team,evil@attacker.test',
    '<ops@miden.team>',
    'Ops <ops@miden.team>',
    '"ops"@miden.team',
    'ops(x)@miden.team',
    'ops;x@miden.team',
    'a..b@miden.team',
    '.ops@miden.team',
    'ops.@miden.team',
    'ops@-miden.team',
    'ops@miden-.team',
    'ops@miden..team',
    'ops@@miden.team',
    'ops@miden.team\u0000',
    'ops@miden.team\t',
    'ops\u0085@miden.team',
    'opé@miden.team',
    `${'l'.repeat(65)}@miden.team`,
    `ops@${'d'.repeat(63)}.${'d'.repeat(63)}.${'d'.repeat(63)}.${'d'.repeat(60)}.team`
  ];

  it.each(refused)('refuses the address %j', address => {
    expect(isSimpleAddress(address)).toBe(false);
    const message = 'An email address is not a simple local@domain address.';
    expect(() => mimeMessage({ from: address, to: ['a@miden.team'], subject: 'x', text: 'x' })).toThrow(message);
    expect(() =>
      mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team', address], subject: 'x', text: 'x' })
    ).toThrow(message);
  });

  it('refuses an empty list and a list that is too long', () => {
    expect(() => mimeMessage({ from: 'ops@miden.team', to: [], subject: 'x', text: 'x' })).toThrow(
      'The recipient list is empty.'
    );
    const to = Array.from({ length: MAX_RECIPIENTS + 1 }, (_value, index) => `o${index}@miden.team`);
    expect(() => mimeMessage({ from: 'ops@miden.team', to, subject: 'x', text: 'x' })).toThrow(
      'The recipient list is too long.'
    );
  });

  it.each(['a\rb', 'a\nBcc: evil@attacker.test', 'a\tb', 'a\u0000b', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b'])(
    'refuses the subject %j',
    subject => {
      expect(() => mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject, text: 'x' })).toThrow(
        'The subject has a control character.'
      );
    }
  );

  it('refuses a subject that is too long', () => {
    expect(() =>
      mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject: 's'.repeat(256), text: 'x' })
    ).toThrow('The subject is too long.');
  });

  it('keeps a line break of the body in the body', () => {
    const { headers, body } = parsed(
      mimeMessage({
        from: 'ops@miden.team',
        to: ['a@miden.team'],
        subject: 'x',
        text: 'x\r\n\r\nBcc: evil@attacker.test'
      })
    );
    expect(headers.has('Bcc')).toBe(false);
    expect(body).toBe('x\r\n\r\nBcc: evil@attacker.test');
  });
});
