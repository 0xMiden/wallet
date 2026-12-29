/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { CLIENT_ID, CLIENT_SECRET } from './admin-auth-fakes';
import {
  ACCESS_TOKEN,
  REFRESH_TOKEN,
  SECRET_TEXTS,
  captureConsole,
  consoleLines,
  expectNoSecret
} from './alerts-fakes';
import {
  GMAIL_SEND_URL,
  GOOGLE_TOKEN_URL,
  MAX_RECIPIENTS,
  accessTokenOf,
  mimeMessage,
  sendEmail,
  type GmailFetch
} from '../src/alerts/gmail';

const BODY_SECRET = 'body-value-that-must-not-leak';
/** A complete answer of the token endpoint. */
const TOKEN_ANSWER = { access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3599 };
const MESSAGE = mimeMessage({ from: 'ops@miden.team', to: ['alice@miden.team'], subject: 'Test', text: 'Hello' });

beforeEach(() => captureConsole());

afterEach(() => {
  expectNoSecret(consoleLines.join('\n'), [...SECRET_TEXTS, BODY_SECRET]);
  jest.restoreAllMocks();
});

/** A fake fetch that answers each request with the given answer. */
function answering(make: () => Response): jest.Mock<GmailFetch> {
  return jest.fn<GmailFetch>(async () => make());
}

/** A fake fetch that waits until the signal of the request aborts, then rejects with the reason of the signal. */
function hanging(): jest.Mock<GmailFetch> {
  return jest.fn<GmailFetch>(
    (_url, { signal }) =>
      new Promise<Response>((_resolve, reject) => {
        if (signal === undefined || signal === null) reject(new Error('The request has no signal.'));
        else signal.addEventListener('abort', () => reject(signal.reason));
      })
  );
}

/** The one request of a fake fetch, with its body as text. */
function onlyRequest(fetch: jest.Mock<GmailFetch>): { url: string; init: RequestInit; body: string } {
  expect(fetch).toHaveBeenCalledTimes(1);
  const call = fetch.mock.calls[0];
  if (call === undefined) throw new Error('The fake fetch has no call.');
  const [url, init] = call;
  if (typeof init.body !== 'string') throw new Error('The request body is not a string.');
  return { url, init, body: init.body };
}

const refresh = (fetch: GmailFetch, timeoutMs = 1_000) =>
  accessTokenOf({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN,
    fetch,
    timeoutMs
  });

describe('accessTokenOf', () => {
  it('gives the access token and sends a form request with the refresh token', async () => {
    const fetch = answering(() => Response.json(TOKEN_ANSWER));
    await expect(refresh(fetch)).resolves.toEqual({ ok: true, accessToken: ACCESS_TOKEN });
    const { url, init, body } = onlyRequest(fetch);
    expect(url).toBe(GOOGLE_TOKEN_URL);
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN
    });
  });

  it('gives `revoked` for invalid_grant', async () => {
    const fetch = answering(() =>
      Response.json({ error: 'invalid_grant', error_description: `Revoked. ${BODY_SECRET}` }, { status: 400 })
    );
    await expect(refresh(fetch)).resolves.toEqual({ ok: false, reason: 'revoked' });
  });

  it.each([
    ['another OAuth error', () => Response.json({ error: 'invalid_request' }, { status: 400 })],
    ['invalid_grant with another status', () => Response.json({ error: 'invalid_grant' }, { status: 401 })],
    ['a server error', () => Response.json(TOKEN_ANSWER, { status: 500 })],
    [
      'a redirect answer',
      () => Response.json(TOKEN_ANSWER, { status: 302, headers: { Location: 'https://evil.test/' } })
    ],
    ['an access token with a line break', () => Response.json({ access_token: 'ya29\r\nX: y', token_type: 'Bearer' })]
  ])('gives `failed` for %s', async (_name, make) => {
    await expect(refresh(answering(make))).resolves.toEqual({ ok: false, reason: 'failed' });
  });

  it('gives `failed` after the time limit', async () => {
    const fetch = hanging();
    await expect(refresh(fetch, 20)).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(onlyRequest(fetch).init.signal?.aborted).toBe(true);
    expect(consoleLines.join('\n')).toContain('TimeoutError');
  });

  it('never logs a secret or a token', async () => {
    // afterEach checks the log lines of these answers for each secret.
    await refresh(
      answering(() => Response.json({ error: 'invalid_client', error_description: BODY_SECRET }, { status: 400 }))
    );
    await refresh(answering(() => Response.json({ access_token: ACCESS_TOKEN })));
    await refresh(async () => {
      throw new Error(`network error ${CLIENT_SECRET} ${REFRESH_TOKEN}`);
    });
    expect(consoleLines).toHaveLength(3);
  });
});

const send = (fetch: GmailFetch) => sendEmail({ accessToken: ACCESS_TOKEN, message: MESSAGE, fetch });

describe('sendEmail', () => {
  it('sends the base64url message with the bearer token', async () => {
    const fetch = answering(() => Response.json({ id: '18c0', threadId: '18c0', labelIds: ['SENT'] }));
    await expect(send(fetch)).resolves.toEqual({ ok: true });
    const { url, init, body } = onlyRequest(fetch);
    expect(url).toBe(GMAIL_SEND_URL);
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(body)).toEqual({ raw: Buffer.from(MESSAGE, 'utf8').toString('base64url') });
  });

  it.each([
    ['401', 401, { message: BODY_SECRET }, 'unauthorized'],
    ['403 for a missing permission', 403, { errors: [{ reason: 'insufficientPermissions' }] }, 'unauthorized'],
    ['403 for a user rate limit', 403, { errors: [{ reason: 'userRateLimitExceeded' }] }, 'rate_limited'],
    ['429', 429, { message: BODY_SECRET }, 'rate_limited'],
    ['500', 500, { message: BODY_SECRET }, 'failed']
  ])('maps %s', async (_name, status, error, reason) => {
    await expect(send(answering(() => Response.json({ error }, { status })))).resolves.toEqual({ ok: false, reason });
  });
});

/** The headers (unfolded), the header lines and the decoded body of a MIME text. */
function parsed(message: string): { headers: Map<string, string>; headerLines: string[]; body: string } {
  const split = message.indexOf('\r\n\r\n');
  expect(split).toBeGreaterThan(0);
  const head = message.slice(0, split);
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r\n[ \t]/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    headers.set(line.slice(0, colon), line.slice(colon + 2));
  }
  const body = Buffer.from(message.slice(split + 4).replace(/\r\n/g, ''), 'base64').toString('utf8');
  return { headers, headerLines: head.split('\r\n'), body };
}

/** The text of a header made of RFC 2047 B encoded words. */
function decodeWords(value: string): string {
  return value
    .split(' ')
    .map(word => {
      const match = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word);
      if (match?.[1] === undefined) throw new Error('The word is not an encoded word.');
      return Buffer.from(match[1], 'base64').toString('utf8');
    })
    .join('');
}

const mime = (overrides: Partial<Parameters<typeof mimeMessage>[0]>): string =>
  mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject: 'Test', text: 'x', ...overrides });

describe('mimeMessage', () => {
  it('makes a plain-text message with CRLF line ends and the headers', () => {
    const message = mime({
      to: ['alice@miden.team', 'bob@miden.team'],
      subject: 'EVM relay: low gas on Base (8 relays left)',
      text: 'Line one\nLine two\r\n\r\nBcc: evil@attacker.test'
    });
    expect(message.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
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
    expect(body).toBe('Line one\r\nLine two\r\n\r\nBcc: evil@attacker.test');
  });

  it('encodes a subject that is not ASCII as encoded words', () => {
    const subject = 'Rappel : gaz bas sur Base (8 relais restants) — vérifiez ✓';
    const { headers, headerLines } = parsed(mime({ subject }));
    expect(decodeWords(headers.get('Subject') ?? '')).toBe(subject);
    // RFC 2047, section 2: a line with an encoded word is at most 76 characters.
    for (const line of headerLines) expect(line.length).toBeLessThanOrEqual(76);
  });

  it('folds a long recipient list', () => {
    // On one line, these addresses pass the limit of 998 characters (RFC 5322, section 2.1.1).
    const to = Array.from({ length: MAX_RECIPIENTS }, (_value, index) => `operator-${index}@miden.team`);
    expect(to.join(', ').length).toBeGreaterThan(998);
    const { headers, headerLines } = parsed(mime({ to }));
    expect(headers.get('To')).toBe(to.join(', '));
    for (const line of headerLines) expect(line.length).toBeLessThanOrEqual(78);
  });

  it.each([
    'ops@miden.team\r\nBcc: evil@attacker.test',
    'ops@miden.team\n',
    'ops@miden.team, evil@attacker.test',
    'Ops <ops@miden.team>',
    '"ops"@miden.team',
    'ops@miden.team\u0000'
  ])('refuses the address %j', address => {
    const message = 'An email address is not a simple local@domain address.';
    expect(() => mime({ from: address })).toThrow(message);
    expect(() => mime({ to: ['a@miden.team', address] })).toThrow(message);
  });

  it.each(['a\r\nBcc: evil@attacker.test', 'a\u0085b'])('refuses the subject %j', subject => {
    expect(() => mime({ subject })).toThrow('The subject has a control character.');
  });
});
