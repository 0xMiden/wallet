/**
 * @jest-environment node
 */
import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';

import {
  ADMIN_ORIGIN,
  CLIENT_ID,
  CLIENT_SECRET,
  KID,
  NOW,
  OPERATOR,
  base64Url,
  contextOf,
  cookiePair,
  expectDashboardHeaders,
  googleFixture,
  jwtPart,
  pageWrite,
  send,
  sessionPair,
  signJwt,
  signingKey,
  type GoogleFixture,
  type SigningKey
} from './admin-auth-fakes';
import { BASE_URL, bodyOf } from './harness';
import { SESSION_COOKIE, SESSION_SECONDS, SIGNIN_COOKIE, SIGNIN_SECONDS } from '../src/admin/session';
import { GOOGLE_OIDC } from '../src/config';
import type { Env } from '../src/types';

const CODE = '4/0Adeu5BW-test-code';
const NOT_FOUND = { error: 'not_found', message: 'The route does not exist.' };
const NO_SESSION = { error: 'unauthorized', message: 'A valid session is required.' };

let google: SigningKey;
let stranger: SigningKey;

beforeAll(async () => {
  [google, stranger] = await Promise.all([signingKey(), signingKey()]);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const fixture = (vars: Env = {}): GoogleFixture => googleFixture(vars, [google]);

/** The claims of a valid ID token of Google for the nonce. */
function claims(nonce: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: 'https://accounts.google.com',
    azp: CLIENT_ID,
    aud: CLIENT_ID,
    sub: '110169484474386276334',
    hd: 'miden.team',
    email: OPERATOR,
    email_verified: true,
    nonce,
    iat: NOW - 5,
    exp: NOW + 3600,
    ...overrides
  };
}

/** The Set-Cookie header of a cookie name, or an empty text. */
const setCookieOf = (response: Response, name: string): string =>
  response.headers.getSetCookie().find(value => value.startsWith(`${name}=`)) ?? '';

interface Started {
  location: URL;
  /** The `name=value` of the sign-in cookie. */
  cookie: string;
  state: string;
  nonce: string;
}

async function startLogin(value: GoogleFixture): Promise<Started> {
  const response = await send(value, '/admin/auth/login');
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('Location') ?? '');
  return {
    location,
    cookie: cookiePair(response.headers.getSetCookie()[0] ?? ''),
    state: location.searchParams.get('state') ?? '',
    nonce: location.searchParams.get('nonce') ?? ''
  };
}

/** The callback of a started sign-in. */
const callbackOf = (value: GoogleFixture, started: Started): Promise<Response> =>
  send(value, `/admin/auth/callback?state=${started.state}&code=${encodeURIComponent(CODE)}`, {
    cookie: started.cookie
  });

/** Expect a redirect to the sign-in page with the error, no session cookie, and the sign-in cookie removed. */
function expectSigninError(response: Response, error: string): void {
  expect(response.status).toBe(302);
  expect(response.headers.get('Location')).toBe(`/admin/signin?error=${error}`);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.getSetCookie()).toEqual([
    `${SIGNIN_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
  ]);
  expectDashboardHeaders(response);
}

describe('GET /admin/auth/login', () => {
  it('redirects to Google with each parameter, and sets the sign-in cookie', async () => {
    const response = await send(fixture(), '/admin/auth/login');
    expect(response.status).toBe(302);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expectDashboardHeaders(response);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    // The random source of the fixture gives bytes of 1, then 2, then 3.
    const verifier = base64Url(new Uint8Array(32).fill(3));
    expect(Object.fromEntries(location.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: `${ADMIN_ORIGIN}/admin/auth/callback`,
      response_type: 'code',
      scope: 'openid email',
      state: base64Url(new Uint8Array(32).fill(1)),
      nonce: base64Url(new Uint8Array(32).fill(2)),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      hd: 'miden.team',
      prompt: 'select_account'
    });
    // The verifier never leaves in the URL.
    expect(location.href).not.toContain(verifier);
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(
        new RegExp(`^${SIGNIN_COOKIE}=[\\w-]+\\.[\\w-]+; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$`)
      )
    ]);
  });
});

describe('GET /admin/auth/callback', () => {
  it('sets the session after a valid sign-in, and the session opens the API', async () => {
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(signJwt(google, claims(started.nonce, { email: 'Operator@Miden.Team' })));
    const response = await callbackOf(value, started);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/admin/');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expectDashboardHeaders(response);
    expect(setCookieOf(response, SIGNIN_COOKIE)).toBe(
      `${SIGNIN_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
    );
    const session = setCookieOf(response, SESSION_COOKIE);
    expect(session).toMatch(new RegExp(`; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_SECONDS}$`));
    expect(value.certReads).toEqual(['https://www.googleapis.com/oauth2/v3/certs']);
    const api = await send(value, '/admin/api/overview', { cookie: cookiePair(session) });
    expect(api.status).toBe(200);
    expect(contextOf(value.handlers.overview).operator).toEqual({ email: OPERATOR });
  });

  it('sends the code to the token endpoint with PKCE, as a form, with a time limit', async () => {
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(signJwt(google, claims(started.nonce)));
    await callbackOf(value, started);
    expect(value.token.requests).toHaveLength(1);
    const [request] = value.token.requests;
    expect(request?.url).toBe('https://oauth2.googleapis.com/token');
    expect(request?.init).toMatchObject({ method: 'POST', redirect: 'manual', signal: expect.any(AbortSignal) });
    expect(new Headers(request?.init.headers).get('Content-Type')).toBe('application/x-www-form-urlencoded');
    const body = request?.init.body;
    if (typeof body !== 'string') throw new Error('The body is not a form text.');
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: 'authorization_code',
      code: CODE,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: `${ADMIN_ORIGIN}/admin/auth/callback`,
      code_verifier: base64Url(new Uint8Array(32).fill(3))
    });
  });

  it.each<[string, (started: Started, value: GoogleFixture) => { query?: string; cookie?: string }]>([
    ['no sign-in cookie', () => ({ cookie: '' })],
    ['another state', () => ({ query: `state=${'Z'.repeat(43)}&code=x` })],
    ['no state', () => ({ query: 'code=x' })],
    ['two states', ({ state }) => ({ query: `state=${state}&state=${state}&code=x` })],
    ['the cookie two times', ({ cookie }) => ({ cookie: `${cookie}; ${cookie}` })],
    [
      'an expired sign-in cookie',
      (_started, value) => {
        value.clock.now += SIGNIN_SECONDS * 1000;
        return {};
      }
    ]
  ])('answers state for %s', async (_name, change) => {
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(signJwt(google, claims(started.nonce)));
    const { query = `state=${started.state}&code=x`, cookie = started.cookie } = change(started, value);
    expectSigninError(await send(value, `/admin/auth/callback?${query}`, { cookie }), 'state');
    expect(value.token.requests).toHaveLength(0);
  });

  it.each<[string, () => Promise<Response>]>([
    ['a 400 answer', async () => Response.json({ error: 'invalid_grant' }, { status: 400 })],
    ['a network error', async () => Promise.reject(new TypeError('network'))]
  ])('answers failed when the token endpoint gives %s', async (_name, answer) => {
    expect.hasAssertions();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = fixture();
    const started = await startLogin(value);
    value.token.answer = answer;
    expectSigninError(await callbackOf(value, started), 'failed');
  });

  it.each<[string, Record<string, unknown>]>([
    ['another audience', { aud: 'other.apps.googleusercontent.com' }],
    ['another azp', { azp: 'other.apps.googleusercontent.com' }],
    ['another issuer', { iss: 'https://evil.example' }],
    ['another nonce', { nonce: 'N'.repeat(43) }],
    ['a lifetime that ended', { exp: NOW - 60 }]
  ])('answers failed for a token with %s', async (_name, overrides) => {
    expect.hasAssertions();
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(signJwt(google, claims(started.nonce, overrides)));
    expectSigninError(await callbackOf(value, started), 'failed');
  });

  it('answers failed for a token of another key, a changed token and a token that is not a JWT', async () => {
    expect.hasAssertions();
    const value = fixture();
    for (const token of [
      async (nonce: string) => signJwt(stranger, claims(nonce)),
      async (nonce: string) => {
        const [head, , signature] = (await signJwt(google, claims(nonce))).split('.');
        return `${head}.${jwtPart(claims(nonce, { email: 'other@miden.team' }))}.${signature}`;
      },
      async () => 'not-a-jwt',
      async (nonce: string) => `${jwtPart({ alg: 'none', kid: KID })}.${jwtPart(claims(nonce))}.`
    ]) {
      const started = await startLogin(value);
      value.token.idToken(token(started.nonce));
      expectSigninError(await callbackOf(value, started), 'failed');
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['an email that is not verified', { email_verified: false }],
    ['no hd', { hd: undefined }],
    ['another hd', { hd: 'evil.example' }],
    ['the right hd with an email of another domain', { email: 'operator@evil-miden.team' }],
    ['the right hd with an email of a subdomain', { email: 'operator@x.miden.team' }]
  ])('answers domain for a valid token with %s', async (_name, overrides) => {
    expect.hasAssertions();
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(signJwt(google, claims(started.nonce, overrides)));
    expectSigninError(await callbackOf(value, started), 'domain');
  });

  it('logs no code, no token, no secret and no email', async () => {
    const lines: unknown[] = [];
    const levels: ('log' | 'warn' | 'error' | 'info' | 'debug')[] = ['log', 'warn', 'error', 'info', 'debug'];
    for (const level of levels) {
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(...args);
      });
    }
    const value = fixture();
    const started = await startLogin(value);
    const idToken = await signJwt(google, claims(started.nonce, { email: 'operator@evil.example' }));
    value.token.answer = async () => Response.json({ error: 'bad', id_token: idToken, code: CODE }, { status: 400 });
    await callbackOf(value, started);
    value.token.idToken(idToken);
    await callbackOf(value, await startLogin(value));
    // The 400 answer gives one line.
    expect(lines).not.toHaveLength(0);
    const text = lines.join(' ');
    for (const secret of [CODE, idToken.slice(0, 40), CLIENT_SECRET, 'operator@', started.state, started.nonce]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('POST /admin/auth/logout', () => {
  it('removes the session cookie with or without a session', async () => {
    const value = fixture();
    for (const cookie of [await sessionPair(), undefined]) {
      const response = await send(value, '/admin/auth/logout', pageWrite(value, cookie));
      expect(response.status).toBe(204);
      expect(response.headers.getSetCookie()).toEqual([
        `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
      ]);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expectDashboardHeaders(response);
    }
  });
});

describe('the session check of the gate', () => {
  it('redirects /admin and /admin/ to the sign-in page without a session', async () => {
    const value = fixture();
    for (const path of ['/admin', '/admin/']) {
      const response = await send(value, path);
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/admin/signin');
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expectDashboardHeaders(response);
    }
    expect(value.assets.requests).toHaveLength(0);
  });

  it('answers 401 for every other path without a session, before the route match and the static files', async () => {
    const value = fixture();
    const paths = ['/admin/app.js', '/admin/index.html', '/admin/signin.html', '/admin/api/overview', '/admin/api/no'];
    for (const path of paths) {
      const response = await send(value, path);
      expect(response.status).toBe(401);
      await expect(bodyOf(response)).resolves.toEqual(NO_SESSION);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expectDashboardHeaders(response);
    }
    for (const path of ['/admin/', '/admin/api/rpc']) {
      expect((await send(value, path, pageWrite(value))).status).toBe(401);
    }
    expect(value.assets.requests).toHaveLength(0);
    expect(value.handlers.overview).not.toHaveBeenCalled();
    expect(value.handlers.setRpc).not.toHaveBeenCalled();
  });

  it('answers 401 for a session cookie that is not valid', async () => {
    const value = fixture();
    const valid = await sessionPair();
    for (const cookie of [
      `${valid}x`,
      valid.replace(SESSION_COOKIE, 'relay_admin'),
      await sessionPair(OPERATOR, { ADMIN_SESSION_SECRET: 'ee'.repeat(32) })
    ]) {
      expect((await send(value, '/admin/api/overview', { cookie })).status).toBe(401);
    }
    value.clock.now += SESSION_SECONDS * 1000;
    expect((await send(value, '/admin/api/overview', { cookie: valid })).status).toBe(401);
    expect(value.handlers.overview).not.toHaveBeenCalled();
  });

  it('answers 404 on any origin other than ADMIN_ORIGIN, also for the public paths', async () => {
    const value = fixture();
    const cookie = await sessionPair();
    const paths = ['/admin/', '/admin/signin', '/admin/auth/login', '/admin/auth/callback', '/admin/api/overview'];
    for (const origin of [BASE_URL, `${ADMIN_ORIGIN}:8443`, ADMIN_ORIGIN.replace('https:', 'http:')]) {
      for (const path of paths) {
        const response = await send(value, path, { origin, cookie });
        expect(response.status).toBe(404);
        await expect(bodyOf(response)).resolves.toEqual(NOT_FOUND);
        expectDashboardHeaders(response);
      }
    }
    expect(value.assets.requests).toHaveLength(0);
    expect(value.handlers.overview).not.toHaveBeenCalled();
  });

  it('signs in on a loopback ADMIN_ORIGIN with Google and the cookie names without __Host-', async () => {
    const origin = 'http://127.0.0.1:8789';
    const value = fixture({ ADMIN_ORIGIN: origin });
    const started = await startLogin(value);
    expect(`${started.location.origin}${started.location.pathname}`).toBe(GOOGLE_OIDC.authorize);
    expect(started.location.searchParams.get('redirect_uri')).toBe(`${origin}/admin/auth/callback`);
    expect(started.cookie.startsWith('relay_signin=')).toBe(true);
    value.token.idToken(signJwt(google, claims(started.nonce)));
    const response = await callbackOf(value, started);
    expect(response.headers.get('Location')).toBe('/admin/');
    const session = setCookieOf(response, 'relay_admin');
    expect(session).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200$/);
    expect(setCookieOf(response, 'relay_signin')).toBe('relay_signin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    expect((await send(value, '/admin/api/overview', { cookie: cookiePair(session) })).status).toBe(200);
  });
});
