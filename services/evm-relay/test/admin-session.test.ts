/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import {
  COOKIE_VERSION,
  LOCAL_SESSION_COOKIE,
  LOCAL_SIGNIN_COOKIE,
  SESSION_COOKIE,
  SESSION_SECONDS,
  SIGNIN_COOKIE,
  SIGNIN_SECONDS,
  clearCookie,
  cookieValue,
  readSession,
  readSignin,
  sessionCookie,
  signinCookie,
  type SigninValues
} from '../src/admin/session';
import { parseAdminAuth, type AdminGoogleAuth } from '../src/config';
import type { Env } from '../src/types';

const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;
const SECRET = 'cd'.repeat(32);
const GOOGLE_ENV: Env = {
  GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'GOCSPX-test',
  ADMIN_SESSION_SECRET: SECRET,
  ADMIN_ORIGIN: 'https://relay-admin.test',
  ADMIN_EMAIL_DOMAIN: 'miden.team'
};
const SIGNIN: SigninValues = { state: 'A'.repeat(43), nonce: 'B'.repeat(43), verifier: 'C'.repeat(43) };
const encoder = new TextEncoder();

function googleAuth(vars: Env = {}): AdminGoogleAuth {
  const auth = parseAdminAuth({ ...GOOGLE_ENV, ...vars });
  if (auth?.provider !== 'google') throw new Error('The test env is not the google provider.');
  return auth;
}

const AUTH = googleAuth();
const LOCAL_AUTH = googleAuth({ ADMIN_ORIGIN: 'http://127.0.0.1:8789' });

/** The `name=value` part of a Set-Cookie value. */
function pairOf(setCookie: string): string {
  const [pair = ''] = setCookie.split(';');
  return pair;
}

/** The value part of a Set-Cookie value. */
function valueOf(setCookie: string): string {
  const pair = pairOf(setCookie);
  return pair.slice(pair.indexOf('=') + 1);
}

function requestWith(cookie: string | null): Request {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.Cookie = cookie;
  return new Request('https://relay-admin.test/admin/api/overview', { headers });
}

const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

/**
 * A cookie value that a holder of the secret signs, with any payload: the way to test the checks after the HMAC. The
 * HMAC input is the purpose label, a dot and the base64url payload.
 */
async function forge(label: string, payload: unknown, secret = SECRET): Promise<string> {
  const encoded = base64Url(encoder.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw',
    Buffer.from(secret, 'hex'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${label}.${encoded}`));
  return `${encoded}.${base64Url(new Uint8Array(mac))}`;
}

const SESSION_LABEL = 'evm-relay-admin-session';
const SIGNIN_LABEL = 'evm-relay-admin-signin';

const sessionPayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: COOKIE_VERSION,
  email: 'operator@miden.team',
  iat: NOW,
  exp: NOW + SESSION_SECONDS,
  ...overrides
});

async function readForged(payload: Record<string, unknown>, auth = AUTH): Promise<unknown> {
  return readSession(requestWith(`${SESSION_COOKIE}=${await forge(SESSION_LABEL, payload)}`), auth, NOW_MS);
}

describe('the session cookie', () => {
  it('has the __Host- name and the attributes of the brief', async () => {
    const setCookie = await sessionCookie(AUTH, 'operator@miden.team', NOW_MS);
    expect(setCookie).toMatch(
      new RegExp(
        `^${SESSION_COOKIE}=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200$`
      )
    );
    expect(SESSION_SECONDS).toBe(12 * 60 * 60);
    const [payload = ''] = valueOf(setCookie).split('.');
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual({
      v: 1,
      email: 'operator@miden.team',
      iat: NOW,
      exp: NOW + SESSION_SECONDS
    });
  });

  it('reads back the operator, also among other cookies', async () => {
    const pair = pairOf(await sessionCookie(AUTH, 'operator@miden.team', NOW_MS));
    await expect(readSession(requestWith(pair), AUTH, NOW_MS)).resolves.toEqual({ email: 'operator@miden.team' });
    await expect(readSession(requestWith(`a=1; ${pair};b=2`), AUTH, NOW_MS + 1000)).resolves.toEqual({
      email: 'operator@miden.team'
    });
  });

  it('expires after SESSION_SECONDS', async () => {
    const pair = pairOf(await sessionCookie(AUTH, 'operator@miden.team', NOW_MS));
    const last = NOW_MS + SESSION_SECONDS * 1000 - 1000;
    await expect(readSession(requestWith(pair), AUTH, last)).resolves.toEqual({ email: 'operator@miden.team' });
    await expect(readSession(requestWith(pair), AUTH, NOW_MS + SESSION_SECONDS * 1000)).resolves.toBeNull();
  });

  it('refuses a cookie made in the future, past the clock skew', async () => {
    const pair = pairOf(await sessionCookie(AUTH, 'operator@miden.team', NOW_MS + 61_000));
    await expect(readSession(requestWith(pair), AUTH, NOW_MS)).resolves.toBeNull();
  });

  it('refuses no cookie, an empty cookie and a cookie of another name', async () => {
    const value = valueOf(await sessionCookie(AUTH, 'operator@miden.team', NOW_MS));
    for (const header of [null, '', `${SESSION_COOKIE}=`, `relay_admin=${value}`, `x${SESSION_COOKIE}=${value}`]) {
      await expect(readSession(requestWith(header), AUTH, NOW_MS)).resolves.toBeNull();
    }
  });

  it('refuses a tampered payload and a tampered signature', async () => {
    const value = valueOf(await sessionCookie(AUTH, 'operator@miden.team', NOW_MS));
    const [payload = '', mac = ''] = value.split('.');
    const other = base64Url(encoder.encode(JSON.stringify(sessionPayload({ email: 'other@miden.team' }))));
    const flipped = `${mac.slice(0, 10)}${mac[10] === 'A' ? 'B' : 'A'}${mac.slice(11)}`;
    for (const tampered of [
      `${other}.${mac}`,
      `${payload}.${flipped}`,
      `${payload}.`,
      `${payload}`,
      `.${mac}`,
      `${payload}.${mac}.x`,
      `${payload}.${mac}=`,
      `${payload}x.${mac}`
    ]) {
      await expect(readSession(requestWith(`${SESSION_COOKIE}=${tampered}`), AUTH, NOW_MS)).resolves.toBeNull();
    }
  });

  it('refuses a cookie of another secret', async () => {
    const other = googleAuth({ ADMIN_SESSION_SECRET: 'ef'.repeat(32) });
    const pair = pairOf(await sessionCookie(other, 'operator@miden.team', NOW_MS));
    await expect(readSession(requestWith(pair), AUTH, NOW_MS)).resolves.toBeNull();
  });

  it('refuses a sign-in cookie in the place of a session cookie, and the reverse', async () => {
    const signin = valueOf(await signinCookie(AUTH, SIGNIN, NOW_MS));
    await expect(readSession(requestWith(`${SESSION_COOKIE}=${signin}`), AUTH, NOW_MS)).resolves.toBeNull();
    const session = valueOf(await sessionCookie(AUTH, 'operator@miden.team', NOW_MS));
    await expect(readSignin(requestWith(`${SIGNIN_COOKIE}=${session}`), AUTH, NOW_MS)).resolves.toBeNull();
    // A session payload signed with the sign-in label is not a session.
    const relabelled = await forge(SIGNIN_LABEL, sessionPayload());
    await expect(readSession(requestWith(`${SESSION_COOKIE}=${relabelled}`), AUTH, NOW_MS)).resolves.toBeNull();
  });

  it('accepts a forged cookie of the right form, so the checks below test only their own field', async () => {
    await expect(readForged(sessionPayload())).resolves.toEqual({ email: 'operator@miden.team' });
  });

  it.each([
    ['another version', { v: 2 }],
    ['a version text', { v: '1' }],
    ['no version', { v: undefined }],
    ['an email of another domain', { email: 'a@evil.example' }],
    ['an email of a subdomain', { email: 'a@x.miden.team' }],
    ['an email in upper case', { email: 'Operator@miden.team' }],
    ['no email', { email: undefined }],
    ['an expired cookie', { exp: NOW }],
    ['a lifetime longer than SESSION_SECONDS', { iat: NOW - 10, exp: NOW + SESSION_SECONDS }],
    ['exp before iat', { iat: NOW + 10, exp: NOW + 5 }],
    ['a fraction of a second', { exp: NOW + 100.5 }],
    ['an exp text', { exp: String(NOW + 100) }],
    ['an extra field', { admin: true }]
  ])('refuses a signed payload with %s', async (_name, overrides) => {
    await expect(readForged(sessionPayload(overrides))).resolves.toBeNull();
  });

  it('refuses a payload that is not a JSON object', async () => {
    for (const payload of [[1], 'text', null]) {
      const value = await forge(SESSION_LABEL, payload);
      await expect(readSession(requestWith(`${SESSION_COOKIE}=${value}`), AUTH, NOW_MS)).resolves.toBeNull();
    }
  });

  it('ends the sessions of the old domain when ADMIN_EMAIL_DOMAIN changes', async () => {
    const pair = pairOf(await sessionCookie(AUTH, 'operator@miden.team', NOW_MS));
    const other = googleAuth({ ADMIN_EMAIL_DOMAIN: 'other.team' });
    await expect(readSession(requestWith(pair), other, NOW_MS)).resolves.toBeNull();
  });

  it('refuses a cookie name that is in the header two times', async () => {
    const pair = pairOf(await sessionCookie(AUTH, 'operator@miden.team', NOW_MS));
    await expect(readSession(requestWith(`${pair}; ${pair}`), AUTH, NOW_MS)).resolves.toBeNull();
    await expect(readSession(requestWith(`${pair}; ${SESSION_COOKIE}=x.y`), AUTH, NOW_MS)).resolves.toBeNull();
  });

  it('refuses a cookie value that is too long', async () => {
    const long = `${'a'.repeat(3000)}.${'b'.repeat(43)}`;
    await expect(readSession(requestWith(`${SESSION_COOKIE}=${long}`), AUTH, NOW_MS)).resolves.toBeNull();
  });

  it('has a clear value with the same name and attributes', () => {
    expect(clearCookie(AUTH, 'session')).toBe(`${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    expect(clearCookie(AUTH, 'signin')).toBe(`${SIGNIN_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  });
});

describe('the cookies of a loopback origin', () => {
  it('have no __Host- prefix and no Secure attribute', async () => {
    const session = await sessionCookie(LOCAL_AUTH, 'operator@miden.team', NOW_MS);
    expect(session).toMatch(
      new RegExp(`^${LOCAL_SESSION_COOKIE}=[A-Za-z0-9_.-]+; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200$`)
    );
    const signin = await signinCookie(LOCAL_AUTH, SIGNIN, NOW_MS);
    expect(signin).toMatch(
      new RegExp(`^${LOCAL_SIGNIN_COOKIE}=[A-Za-z0-9_.-]+; Path=/; HttpOnly; SameSite=Lax; Max-Age=600$`)
    );
    expect(clearCookie(LOCAL_AUTH, 'session')).toBe(
      `${LOCAL_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
    );
    expect(LOCAL_SESSION_COOKIE).toBe('relay_admin');
    expect(LOCAL_SIGNIN_COOKIE).toBe('relay_signin');
  });

  it('read only their own names', async () => {
    const pair = pairOf(await sessionCookie(LOCAL_AUTH, 'operator@miden.team', NOW_MS));
    await expect(readSession(requestWith(pair), LOCAL_AUTH, NOW_MS)).resolves.toEqual({ email: 'operator@miden.team' });
    const value = valueOf(pair);
    await expect(readSession(requestWith(`${SESSION_COOKIE}=${value}`), LOCAL_AUTH, NOW_MS)).resolves.toBeNull();
    await expect(readSession(requestWith(pair), AUTH, NOW_MS)).resolves.toBeNull();
  });
});

describe('the sign-in cookie', () => {
  it('has the __Host- name, lasts SIGNIN_SECONDS and holds the sign-in values', async () => {
    const setCookie = await signinCookie(AUTH, SIGNIN, NOW_MS);
    expect(setCookie).toMatch(
      new RegExp(`^${SIGNIN_COOKIE}=[A-Za-z0-9_.-]+; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$`)
    );
    expect(SIGNIN_SECONDS).toBe(600);
    const pair = pairOf(setCookie);
    await expect(readSignin(requestWith(pair), AUTH, NOW_MS + 599_000)).resolves.toEqual(SIGNIN);
    await expect(readSignin(requestWith(pair), AUTH, NOW_MS + 600_000)).resolves.toBeNull();
  });

  it.each([
    ['a short state', { state: 'A'.repeat(42) }],
    ['a state with another character', { state: `${'A'.repeat(42)}=` }],
    ['a number nonce', { nonce: 7 }],
    ['no verifier', { verifier: undefined }],
    ['another version', { v: 2 }],
    ['an extra field', { email: 'operator@miden.team' }],
    ['a lifetime longer than SIGNIN_SECONDS', { exp: NOW + SIGNIN_SECONDS + 1 }]
  ])('refuses a signed payload with %s', async (_name, overrides) => {
    const payload = { v: 1, ...SIGNIN, iat: NOW, exp: NOW + SIGNIN_SECONDS, ...overrides };
    const value = await forge(SIGNIN_LABEL, payload);
    await expect(readSignin(requestWith(`${SIGNIN_COOKIE}=${value}`), AUTH, NOW_MS)).resolves.toBeNull();
  });
});

describe('cookieValue', () => {
  it('reads one cookie strictly', () => {
    expect(cookieValue('a=1; b=2', 'b')).toBe('2');
    expect(cookieValue(' a = 1 ;b=2', 'a')).toBe('1');
    expect(cookieValue('a=x=y', 'a')).toBe('x=y');
    expect(cookieValue('a=1; a=2', 'a')).toBeNull();
    expect(cookieValue('a=1; a=1', 'a')).toBeNull();
    expect(cookieValue('a=', 'a')).toBeNull();
    expect(cookieValue('a; b=2', 'a')).toBeNull();
    expect(cookieValue('ba=1', 'a')).toBeNull();
    expect(cookieValue(null, 'a')).toBeNull();
  });
});
