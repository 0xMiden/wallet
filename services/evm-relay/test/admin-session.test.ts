/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import {
  ADMIN_ORIGIN,
  NOW,
  NOW_MS,
  OPERATOR,
  SESSION_SECRET,
  base64Url,
  cookiePair,
  googleAuth,
  jwtPart,
  sessionPair
} from './admin-auth-fakes';
import {
  COOKIE_VERSION,
  SENDER_COOKIE,
  SESSION_COOKIE,
  SESSION_SECONDS,
  SIGNIN_COOKIE,
  SIGNIN_SECONDS,
  operatorEmail,
  readSenderFlow,
  readSession,
  readSignin,
  senderCookie,
  sessionCookie,
  signinCookie
} from '../src/admin/session';

const AUTH = googleAuth();
const SIGNIN = { state: 'A'.repeat(43), nonce: 'B'.repeat(43), verifier: 'C'.repeat(43) };

const requestWith = (cookie: string): Request => new Request(ADMIN_ORIGIN, { headers: { Cookie: cookie } });

/** The operator of a Cookie header at the time. */
const read = (cookie: string, nowMs = NOW_MS, auth = AUTH) => readSession(requestWith(cookie), auth, nowMs);

/** The value part of a `name=value` pair. */
const valueOf = (pair: string): string => pair.slice(pair.indexOf('=') + 1);

const sessionPayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: COOKIE_VERSION,
  email: OPERATOR,
  iat: NOW,
  exp: NOW + SESSION_SECONDS,
  ...overrides
});

/**
 * A session cookie that a holder of the secret signs, with any payload and the label of any purpose: the way to test
 * one check at a time.
 */
async function forge(payload: Record<string, unknown>, label = 'evm-relay-admin-session'): Promise<string> {
  const encoded = jwtPart(payload);
  const algorithm = { name: 'HMAC', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('raw', Buffer.from(SESSION_SECRET, 'hex'), algorithm, false, ['sign']);
  const input = new TextEncoder().encode(`${label}.${encoded}`);
  const mac = await crypto.subtle.sign('HMAC', key, input);
  return `${SESSION_COOKIE}=${encoded}.${base64Url(new Uint8Array(mac))}`;
}

describe('the session cookie', () => {
  it('reads back the operator, also among other cookies', async () => {
    const setCookie = await sessionCookie(AUTH, OPERATOR, NOW_MS);
    expect(setCookie).toMatch(
      /^__Host-relay_admin=[\w-]+\.[\w-]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200$/
    );
    await expect(read(`a=1; ${cookiePair(setCookie)};b=2`)).resolves.toEqual({ email: OPERATOR });
  });

  it('expires after SESSION_SECONDS', async () => {
    const pair = await sessionPair();
    await expect(read(pair, NOW_MS + SESSION_SECONDS * 1000 - 1000)).resolves.toEqual({ email: OPERATOR });
    await expect(read(pair, NOW_MS + SESSION_SECONDS * 1000)).resolves.toBeNull();
  });

  it('refuses a tampered payload and a tampered signature', async () => {
    const [payload = '', mac = ''] = valueOf(await sessionPair()).split('.');
    const other = jwtPart(sessionPayload({ email: 'other@miden.team' }));
    const flipped = `${mac.slice(0, 10)}${mac[10] === 'A' ? 'B' : 'A'}${mac.slice(11)}`;
    const tampered = [
      `${other}.${mac}`,
      `${payload}.${flipped}`,
      `${payload}.`,
      payload,
      `.${mac}`,
      `${payload}.${mac}.x`
    ];
    for (const value of tampered) await expect(read(`${SESSION_COOKIE}=${value}`)).resolves.toBeNull();
  });

  it('refuses a cookie of another secret', async () => {
    const pair = await sessionPair(OPERATOR, { ADMIN_SESSION_SECRET: 'ef'.repeat(32) });
    await expect(read(pair)).resolves.toBeNull();
  });

  it('refuses a cookie of one purpose in the place of another', async () => {
    const session = valueOf(await sessionPair());
    const signin = valueOf(cookiePair(await signinCookie(AUTH, SIGNIN, NOW_MS)));
    const sender = valueOf(cookiePair(await senderCookie(AUTH, { ...SIGNIN, email: OPERATOR }, NOW_MS)));
    // Each value is valid under its own name.
    const readSigninOf = (value: string) => readSignin(requestWith(`${SIGNIN_COOKIE}=${value}`), AUTH, NOW_MS);
    const readSenderOf = (value: string) => readSenderFlow(requestWith(`${SENDER_COOKIE}=${value}`), AUTH, NOW_MS);
    await expect(readSigninOf(signin)).resolves.toEqual(SIGNIN);
    await expect(readSenderOf(sender)).resolves.toEqual({ ...SIGNIN, email: OPERATOR });
    for (const value of [signin, sender]) await expect(read(`${SESSION_COOKIE}=${value}`)).resolves.toBeNull();
    for (const value of [session, sender]) await expect(readSigninOf(value)).resolves.toBeNull();
    for (const value of [session, signin]) await expect(readSenderOf(value)).resolves.toBeNull();
    // The label alone refuses it: a payload with the right fields for the reader, signed for another purpose.
    const signinPayload = { v: COOKIE_VERSION, ...SIGNIN, iat: NOW, exp: NOW + SIGNIN_SECONDS };
    const readers = {
      'evm-relay-admin-session': async (label: string) => read(await forge(sessionPayload(), label)),
      'evm-relay-admin-signin': async (label: string) => readSigninOf(valueOf(await forge(signinPayload, label))),
      'evm-relay-admin-sender': async (label: string) =>
        readSenderOf(valueOf(await forge({ ...signinPayload, email: OPERATOR }, label)))
    };
    for (const [own, readForged] of Object.entries(readers)) {
      for (const label of Object.keys(readers)) {
        expect([own, label, (await readForged(label)) !== null]).toEqual([own, label, own === label]);
      }
    }
  });

  it.each([
    ['an email of another domain', { email: 'a@evil.example' }],
    ['a lifetime longer than SESSION_SECONDS', { exp: NOW + SESSION_SECONDS + 1 }],
    ['another version', { v: 2 }],
    ['an end in the past', { iat: NOW - 10, exp: NOW }]
  ])('refuses a signed payload with %s', async (_name, overrides) => {
    await expect(read(await forge(sessionPayload()))).resolves.toEqual({ email: OPERATOR });
    await expect(read(await forge(sessionPayload(overrides)))).resolves.toBeNull();
  });

  it('ends the sessions of the old domain when ADMIN_EMAIL_DOMAIN changes', async () => {
    const other = googleAuth({ ADMIN_EMAIL_DOMAIN: 'other.team' });
    await expect(read(await sessionPair(), NOW_MS, other)).resolves.toBeNull();
  });

  it('refuses a cookie name that is in the header two times', async () => {
    const pair = await sessionPair();
    await expect(read(`${pair}; ${pair}`)).resolves.toBeNull();
    await expect(read(`${pair}; ${SESSION_COOKIE}=x.y`)).resolves.toBeNull();
  });
});

describe('operatorEmail', () => {
  it('keeps only an email of the exact domain, in lower case', () => {
    expect(operatorEmail('Op@MIDEN.team', 'miden.team')).toBe('op@miden.team');
    for (const email of [
      'a@evil-miden.team',
      'a@x.miden.team',
      'a@miden.team.evil.example',
      'a@miden.team ',
      'miden.team',
      '@miden.team',
      'a@b@miden.team',
      7,
      undefined
    ]) {
      expect(operatorEmail(email, 'miden.team')).toBeNull();
    }
  });
});
