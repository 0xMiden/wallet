/**
 * @jest-environment node
 */
import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';

import { BASE_URL, TEST_EXECUTOR, bodyOf, createHarness, type Harness } from './harness';
import type { AdminContext, AdminHandler } from '../src/admin/contract';
import { DASHBOARD_HEADERS, PAGE_CSP, type AdminDeps, type AdminHandlers } from '../src/admin/gate';
import { SCOPES, TOKEN_TIMEOUT_MS, type TokenFetcher } from '../src/admin/google';
import { SigningKeys } from '../src/admin/jwt';
import { SESSION_COOKIE, SESSION_SECONDS, SIGNIN_COOKIE, sessionCookie } from '../src/admin/session';
import { GOOGLE_OIDC, parseAdminAuth } from '../src/config';
import { handleRequest } from '../src/index';
import type { Env } from '../src/types';

const ADMIN_ORIGIN = 'https://relay-admin.test';
const CLIENT_ID = '123456789012-abcdef.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-test-client-secret';
const SESSION_SECRET = '5a'.repeat(32);
const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;
const KID = 'google-key-1';
const CODE = '4/0Adeu5BW-test-code';
const RSA = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256'
};
const encoder = new TextEncoder();
const GOOGLE_VARS: Env = {
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
  ADMIN_SESSION_SECRET: SESSION_SECRET,
  ADMIN_ORIGIN,
  ADMIN_EMAIL_DOMAIN: 'miden.team'
};
const NOT_FOUND = { error: 'not_found', message: 'The route does not exist.' };
const NO_SESSION = { error: 'unauthorized', message: 'A valid session is required.' };

const routeHandler = (name: string) => jest.fn<AdminHandler>(async () => Response.json({ route: name }));
const handlers = {
  overview: routeHandler('overview'),
  transactions: routeHandler('transactions'),
  swapQuote: routeHandler('swapQuote'),
  swap: routeHandler('swap'),
  swapStatus: routeHandler('swapStatus'),
  bridgeQuote: routeHandler('bridgeQuote'),
  bridge: routeHandler('bridge'),
  bridgeStatus: routeHandler('bridgeStatus'),
  pauseChain: routeHandler('pauseChain'),
  setTargets: routeHandler('setTargets'),
  setGasMode: routeHandler('setGasMode'),
  setRpc: routeHandler('setRpc'),
  audit: routeHandler('audit'),
  setAlerts: routeHandler('setAlerts'),
  setAlertsSender: routeHandler('setAlertsSender'),
  testAlert: routeHandler('testAlert')
} satisfies AdminHandlers;

interface SigningKey {
  privateKey: CryptoKey;
  jwk: Record<string, unknown>;
}

async function signingKey(kid: string): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('No key pair.');
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (exported instanceof ArrayBuffer) throw new Error('No JWK.');
  return {
    privateKey: pair.privateKey,
    jwk: { kid, kty: 'RSA', alg: 'RS256', use: 'sig', n: exported.n, e: exported.e }
  };
}

let google: SigningKey;
let stranger: SigningKey;

beforeAll(async () => {
  [google, stranger] = await Promise.all([signingKey(KID), signingKey(KID)]);
});

const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const part = (value: unknown): string => base64Url(encoder.encode(JSON.stringify(value)));

async function sign(claims: Record<string, unknown>, key: CryptoKey = google.privateKey): Promise<string> {
  const input = `${part({ alg: 'RS256', kid: KID, typ: 'JWT' })}.${part(claims)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

/** The claims of a valid ID token of Google for the nonce. */
function claims(nonce: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: 'https://accounts.google.com',
    azp: CLIENT_ID,
    aud: CLIENT_ID,
    sub: '110169484474386276334',
    hd: 'miden.team',
    email: 'operator@miden.team',
    email_verified: true,
    nonce,
    iat: NOW - 5,
    exp: NOW + 3600,
    ...overrides
  };
}

/** The static files of the page: it records each request and serves the files of the sign-in. */
class FakeAssets {
  readonly requests: Request[] = [];

  async fetch(input: RequestInfo | URL): Promise<Response> {
    if (!(input instanceof Request)) throw new Error('The gate passes a Request.');
    this.requests.push(input);
    const { pathname } = new URL(input.url);
    switch (pathname) {
      case '/admin/':
      case '/admin/signin':
      case '/admin/signin.js':
      case '/admin/style.css':
        return new Response(`file ${pathname}`, { status: 200 });
      default:
        return new Response('Not found', { status: 404 });
    }
  }

  connect(): never {
    throw new Error('The gate does not open sockets.');
  }
}

/** A token endpoint in memory. It records each request and answers with `answer`. */
class FakeTokenEndpoint {
  readonly requests: { url: string; init: RequestInit }[] = [];
  answer: (init: RequestInit) => Promise<Response> = async () =>
    Response.json({ error: 'no answer set' }, { status: 500 });

  readonly fetch: TokenFetcher = async (url, init) => {
    this.requests.push({ url, init });
    return this.answer(init);
  };

  /** Answer with an ID token of the claims. */
  idToken(token: Promise<string> | string): void {
    this.answer = async () =>
      Response.json({ access_token: 'ya29.x', expires_in: 3599, token_type: 'Bearer', id_token: await token });
  }
}

interface Fixture {
  harness: Harness;
  assets: FakeAssets;
  token: FakeTokenEndpoint;
  deps: AdminDeps;
  clock: { now: number };
  certReads: string[];
  origin: string;
}

function fixture(vars: Env = {}): Fixture {
  const harness = createHarness({ chains: [8453] });
  Object.assign(harness.env, GOOGLE_VARS, vars);
  const assets = new FakeAssets();
  harness.env.ASSETS = assets;
  const clock = { now: NOW_MS };
  const certReads: string[] = [];
  const keys = new SigningKeys(
    async url => {
      certReads.push(url);
      return Response.json({ keys: [google.jwk] });
    },
    () => clock.now
  );
  const token = new FakeTokenEndpoint();
  let counter = 0;
  const random = (length: number): Uint8Array => {
    counter += 1;
    return new Uint8Array(length).fill(counter);
  };
  const deps: AdminDeps = {
    keys,
    rpc: async () => [],
    now: () => clock.now,
    handlers,
    tokenFetch: token.fetch,
    random
  };
  return { harness, assets, token, deps, clock, certReads, origin: vars.ADMIN_ORIGIN ?? ADMIN_ORIGIN };
}

interface SendOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** The origin of the request URL. The default is the ADMIN_ORIGIN of the fixture. */
  origin?: string;
}

function send(value: Fixture, path: string, options: SendOptions = {}): Promise<Response> {
  const init: RequestInit = { method: options.method ?? 'GET', headers: { ...options.headers } };
  if (options.body !== undefined) init.body = options.body;
  const { harness, deps } = value;
  return handleRequest(
    new Request(`${options.origin ?? value.origin}${path}`, init),
    harness.env,
    harness.reader,
    harness.senders.directory,
    harness.prices,
    deps,
    harness.controls,
    harness.senders.settings,
    harness.senders.alerts
  );
}

/** The `name=value` part of each Set-Cookie header. */
function cookiePairs(response: Response): string[] {
  return response.headers.getSetCookie().map(value => value.split(';')[0] ?? '');
}

/** The Set-Cookie header of a cookie name, or undefined. */
function setCookieOf(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().find(value => value.startsWith(`${name}=`));
}

function expectDashboardHeaders(response: Response): void {
  for (const [name, value] of Object.entries(DASHBOARD_HEADERS)) expect(response.headers.get(name)).toBe(value);
  expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
}

/** A page write: the dashboard origin and a JSON body. */
const pageWrite = (value: Fixture, headers: Record<string, string> = {}): SendOptions => ({
  method: 'POST',
  headers: { Origin: value.origin, 'Content-Type': 'application/json', ...headers },
  body: '{}'
});

interface Started {
  location: URL;
  /** The `name=value` of the sign-in cookie. */
  cookie: string;
  state: string;
  nonce: string;
}

async function startLogin(value: Fixture): Promise<Started> {
  const response = await send(value, '/admin/auth/login');
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('Location') ?? '');
  const [cookie = ''] = cookiePairs(response);
  return {
    location,
    cookie,
    state: location.searchParams.get('state') ?? '',
    nonce: location.searchParams.get('nonce') ?? ''
  };
}

/** The callback of a started sign-in, with the state of the start unless the query says otherwise. */
function callbackOf(value: Fixture, started: Started, query?: string, cookie: string | null = started.cookie) {
  const search = query ?? `state=${started.state}&code=${encodeURIComponent(CODE)}`;
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.Cookie = cookie;
  return send(value, `/admin/auth/callback?${search}`, { headers });
}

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

/** The context of the last call of a handler. */
function contextOf(handler: jest.Mock<AdminHandler>): AdminContext {
  const call = handler.mock.calls.at(-1);
  if (call === undefined) throw new Error('The handler was not called.');
  return call[0];
}

/** A valid session cookie (`name=value`) of the email. */
async function sessionPair(email = 'operator@miden.team', vars: Env = {}): Promise<string> {
  const auth = parseAdminAuth({ ...GOOGLE_VARS, ...vars });
  if (auth?.provider !== 'google') throw new Error('Not the google provider.');
  const [pair = ''] = (await sessionCookie(auth, email, NOW_MS)).split(';');
  return pair;
}

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('GET /admin/auth/login', () => {
  it('redirects to Google with each parameter, and sets the sign-in cookie', async () => {
    const value = fixture();
    const response = await send(value, '/admin/auth/login');
    expect(response.status).toBe(302);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expectDashboardHeaders(response);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(GOOGLE_OIDC.authorize);
    // The random source of the fixture gives bytes of 1, then 2, then 3.
    const state = base64Url(new Uint8Array(32).fill(1));
    const nonce = base64Url(new Uint8Array(32).fill(2));
    const verifier = base64Url(new Uint8Array(32).fill(3));
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect(Object.fromEntries(location.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: `${ADMIN_ORIGIN}/admin/auth/callback`,
      response_type: 'code',
      scope: 'openid email',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      hd: 'miden.team',
      prompt: 'select_account'
    });
    expect(SCOPES).toBe('openid email');
    expect([...location.searchParams.keys()]).toHaveLength(10);
    // The verifier never leaves in the URL.
    expect(location.href).not.toContain(verifier);
    const [setCookie] = response.headers.getSetCookie();
    expect(setCookie).toMatch(
      new RegExp(
        `^${SIGNIN_COOKIE}=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$`
      )
    );
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });

  it('builds the redirect URI from ADMIN_ORIGIN, never from the Host of the request', async () => {
    const value = fixture();
    const response = await send(value, '/admin/auth/login', {
      headers: { Host: 'evil.example', 'X-Forwarded-Host': 'evil.example' }
    });
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.searchParams.get('redirect_uri')).toBe(`${ADMIN_ORIGIN}/admin/auth/callback`);
  });

  it('makes new values for each sign-in', async () => {
    const value = fixture();
    const first = await startLogin(value);
    const second = await startLogin(value);
    expect(second.state).not.toBe(first.state);
    expect(second.nonce).not.toBe(first.nonce);
    expect(second.cookie).not.toBe(first.cookie);
  });

  it('allows only GET', async () => {
    const value = fixture();
    const response = await send(value, '/admin/auth/login', pageWrite(value));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
  });
});

describe('GET /admin/auth/callback', () => {
  it('sets the session after a valid sign-in, and the session opens the API', async () => {
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(sign(claims(started.nonce, { email: 'Operator@Miden.Team' })));
    const response = await callbackOf(value, started);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/admin/');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expectDashboardHeaders(response);
    expect(setCookieOf(response, SIGNIN_COOKIE)).toBe(
      `${SIGNIN_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
    );
    const session = setCookieOf(response, SESSION_COOKIE) ?? '';
    expect(session).toMatch(new RegExp(`; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_SECONDS}$`));
    expect(value.certReads).toEqual([GOOGLE_OIDC.certs]);

    const api = await send(value, '/admin/api/overview', { headers: { Cookie: session.split(';')[0] ?? '' } });
    expect(api.status).toBe(200);
    await expect(bodyOf(api)).resolves.toEqual({ route: 'overview' });
    const context = contextOf(handlers.overview);
    expect(context.operator).toEqual({ email: 'operator@miden.team' });
    expect(context.auth).toEqual({ provider: 'google' });
    expect(context.relayer).toBe(TEST_EXECUTOR);
  });

  it('sends the code to the token endpoint with PKCE, as a form, with a time limit', async () => {
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(sign(claims(started.nonce)));
    await callbackOf(value, started);
    expect(value.token.requests).toHaveLength(1);
    const [request] = value.token.requests;
    expect(request?.url).toBe(GOOGLE_OIDC.token);
    expect(request?.init.method).toBe('POST');
    expect(request?.init.redirect).toBe('manual');
    expect(request?.init.signal).toBeInstanceOf(AbortSignal);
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
    expect(TOKEN_TIMEOUT_MS).toBe(5_000);
  });

  it('accepts the issuer accounts.google.com and an hd in upper case', async () => {
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(sign(claims(started.nonce, { iss: 'accounts.google.com', hd: 'MIDEN.TEAM', azp: undefined })));
    const response = await callbackOf(value, started);
    expect(response.headers.get('Location')).toBe('/admin/');
  });

  it('answers denied for an error of Google, and does not call the token endpoint', async () => {
    const value = fixture();
    const started = await startLogin(value);
    expectSigninError(await callbackOf(value, started, 'error=access_denied&state=x'), 'denied');
    expectSigninError(await callbackOf(value, started, 'error=<script>'), 'denied');
    expect(value.token.requests).toHaveLength(0);
  });

  /** A change of the callback request: another query, or another Cookie header (null: none). */
  interface CallbackChange {
    query?: string;
    cookie?: string | null;
  }

  it.each<[string, (started: Started) => CallbackChange]>([
    ['no sign-in cookie', () => ({ cookie: null })],
    ['another state', () => ({ query: `state=${'Z'.repeat(43)}&code=x` })],
    ['no state', () => ({ query: 'code=x' })],
    ['an empty state', () => ({ query: 'state=&code=x' })],
    ['two states', started => ({ query: `state=${started.state}&state=${started.state}&code=x` })],
    ['a cookie of another sign-in', () => ({ cookie: `${SIGNIN_COOKIE}=${'a'.repeat(20)}.${'b'.repeat(43)}` })],
    ['the cookie two times', started => ({ cookie: `${started.cookie}; ${started.cookie}` })]
  ])('answers state for %s', async (_name, make) => {
    const value = fixture();
    const started = await startLogin(value);
    const change = make(started);
    const cookie = change.cookie === undefined ? started.cookie : change.cookie;
    const response = await callbackOf(value, started, change.query, cookie);
    expectSigninError(response, 'state');
    expect(value.token.requests).toHaveLength(0);
  });

  it('answers state for an expired sign-in cookie', async () => {
    expect.hasAssertions();
    const value = fixture();
    const started = await startLogin(value);
    value.clock.now += 600_000;
    expectSigninError(await callbackOf(value, started), 'state');
  });

  it('answers failed without a code, and with a code that is too long', async () => {
    const value = fixture();
    const started = await startLogin(value);
    expectSigninError(await callbackOf(value, started, `state=${started.state}`), 'failed');
    expectSigninError(await callbackOf(value, started, `state=${started.state}&code=${'c'.repeat(2049)}`), 'failed');
    expect(value.token.requests).toHaveLength(0);
  });

  it.each<[string, () => Promise<Response>]>([
    ['a 400 answer', async () => Response.json({ error: 'invalid_grant' }, { status: 400 })],
    ['a redirect', async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } })],
    ['a body that is not JSON', async () => new Response('<html>', { status: 200 })],
    ['a body without id_token', async () => Response.json({ access_token: 'x' })],
    ['an id_token that is not a text', async () => Response.json({ id_token: 7 })],
    ['a network error', async () => Promise.reject(new TypeError('network'))]
  ])('answers failed when the token endpoint gives %s', async (_name, answer) => {
    expect.hasAssertions();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = fixture();
    const started = await startLogin(value);
    value.token.answer = answer;
    expectSigninError(await callbackOf(value, started), 'failed');
  });

  it('answers failed when the token endpoint does not answer in time', async () => {
    expect.hasAssertions();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = fixture();
    value.deps.tokenTimeoutMs = 20;
    const started = await startLogin(value);
    value.token.answer = init =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    expectSigninError(await callbackOf(value, started), 'failed');
  });

  it.each<[string, (nonce: string) => Record<string, unknown>]>([
    ['another audience', nonce => claims(nonce, { aud: 'other.apps.googleusercontent.com' })],
    ['an audience list', nonce => claims(nonce, { aud: [CLIENT_ID] })],
    ['another azp', nonce => claims(nonce, { azp: 'other.apps.googleusercontent.com' })],
    ['another issuer', nonce => claims(nonce, { iss: 'https://evil.example' })],
    ['the issuer of the local stand-in', nonce => claims(nonce, { iss: 'http://127.0.0.1:8792' })],
    ['no issuer', nonce => claims(nonce, { iss: undefined })],
    ['another nonce', () => claims('N'.repeat(43))],
    ['no nonce', nonce => ({ ...claims(nonce), nonce: undefined })],
    ['an expired token', nonce => claims(nonce, { exp: NOW - 60 })],
    ['no exp', nonce => claims(nonce, { exp: undefined })],
    ['an iat in the future', nonce => claims(nonce, { iat: NOW + 61 })],
    ['no iat', nonce => claims(nonce, { iat: undefined })],
    ['an nbf in the future', nonce => claims(nonce, { nbf: NOW + 61 })]
  ])('answers failed for a token with %s', async (_name, make) => {
    expect.hasAssertions();
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(sign(make(started.nonce)));
    expectSigninError(await callbackOf(value, started), 'failed');
  });

  it('answers failed for a token of another key, a changed token and a token that is not a JWT', async () => {
    expect.hasAssertions();
    const value = fixture();
    for (const token of [
      async (nonce: string) => sign(claims(nonce), stranger.privateKey),
      async (nonce: string) => {
        const [head, , signature] = (await sign(claims(nonce))).split('.');
        return `${head}.${part(claims(nonce, { email: 'other@miden.team' }))}.${signature}`;
      },
      async () => 'not-a-jwt',
      async (nonce: string) => `${part({ alg: 'none', kid: KID })}.${part(claims(nonce))}.`
    ]) {
      const started = await startLogin(value);
      value.token.idToken(token(started.nonce));
      expectSigninError(await callbackOf(value, started), 'failed');
    }
  });

  it('answers failed when the signing keys of Google cannot be read', async () => {
    expect.hasAssertions();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const value = fixture();
    value.deps.keys = new SigningKeys(
      async () => new Response('down', { status: 503 }),
      () => NOW_MS
    );
    const started = await startLogin(value);
    value.token.idToken(sign(claims(started.nonce)));
    expectSigninError(await callbackOf(value, started), 'failed');
  });

  it.each<[string, Record<string, unknown>]>([
    ['email_verified false', { email_verified: false }],
    ['email_verified as a text', { email_verified: 'true' }],
    ['no email_verified', { email_verified: undefined }],
    ['no hd (a consumer account)', { hd: undefined, email: 'operator@gmail.com' }],
    ['no hd with an email of the domain', { hd: undefined }],
    ['another hd', { hd: 'evil.example', email: 'operator@evil.example' }],
    ['a subdomain hd', { hd: 'x.miden.team' }],
    ['the right hd with an email of another domain', { email: 'operator@evil.example' }],
    ['the right hd with an email of a subdomain', { email: 'operator@x.miden.team' }],
    ['the right hd with no email', { email: undefined }]
  ])('answers domain for a valid token with %s', async (_name, overrides) => {
    expect.hasAssertions();
    const value = fixture();
    const started = await startLogin(value);
    value.token.idToken(sign(claims(started.nonce, overrides)));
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
    const idToken = await sign(claims(started.nonce, { email: 'operator@evil.example' }));
    value.token.answer = async () => Response.json({ error: 'bad', id_token: idToken, code: CODE }, { status: 400 });
    await callbackOf(value, started);
    value.token.idToken(idToken);
    await callbackOf(value, await startLogin(value));
    const text = lines.join(' ');
    for (const secret of [CODE, idToken.slice(0, 40), CLIENT_SECRET, 'operator@', started.state, started.nonce]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('POST /admin/auth/logout', () => {
  it('needs the write check', async () => {
    const value = fixture();
    for (const headers of [
      { 'Content-Type': 'application/json' },
      { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      { Origin: ADMIN_ORIGIN, 'Content-Type': 'text/plain' }
    ]) {
      const response = await send(value, '/admin/auth/logout', { method: 'POST', headers, body: '{}' });
      expect(response.status).toBe(403);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  });

  it('removes the session cookie with or without a session', async () => {
    const value = fixture();
    for (const cookie of [await sessionPair(), null]) {
      const headers: Record<string, string> = {};
      if (cookie !== null) headers.Cookie = cookie;
      const response = await send(value, '/admin/auth/logout', pageWrite(value, headers));
      expect(response.status).toBe(204);
      expect(response.headers.getSetCookie()).toEqual([
        `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
      ]);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expectDashboardHeaders(response);
    }
  });

  it('allows only POST', async () => {
    const response = await send(fixture(), '/admin/auth/logout');
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });
});

describe('the gate in the google provider', () => {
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
    const paths = [
      '/admin/app.js',
      '/admin/index.html',
      '/admin/api/overview',
      '/admin/api/nope',
      '/admin/signin.html'
    ];
    for (const path of paths) {
      const response = await send(value, path);
      expect(response.status).toBe(401);
      await expect(bodyOf(response)).resolves.toEqual(NO_SESSION);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expectDashboardHeaders(response);
    }
    for (const path of ['/admin/', '/admin/api/swap']) {
      const response = await send(value, path, pageWrite(value));
      expect(response.status).toBe(401);
    }
    expect(value.assets.requests).toHaveLength(0);
    expect(handlers.overview).not.toHaveBeenCalled();
    expect(handlers.swap).not.toHaveBeenCalled();
  });

  it('answers 401 for a session cookie that is not valid', async () => {
    const value = fixture();
    const valid = await sessionPair();
    for (const cookie of [
      `${valid}x`,
      valid.replace(SESSION_COOKIE, 'relay_admin'),
      `${valid}; ${valid}`,
      await sessionPair('operator@miden.team', { ADMIN_SESSION_SECRET: 'ee'.repeat(32) })
    ]) {
      const response = await send(value, '/admin/api/overview', { headers: { Cookie: cookie } });
      expect(response.status).toBe(401);
    }
    value.clock.now += SESSION_SECONDS * 1000;
    expect((await send(value, '/admin/api/overview', { headers: { Cookie: valid } })).status).toBe(401);
    expect(handlers.overview).not.toHaveBeenCalled();
  });

  it('serves the three public files without a session, with the CSP of the page', async () => {
    const value = fixture();
    for (const path of ['/admin/signin', '/admin/signin.js', '/admin/style.css']) {
      const response = await send(value, path, { headers: { Cookie: 'x=1', 'If-None-Match': '"a"' } });
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe(`file ${path}`);
      expect(response.headers.get('Content-Security-Policy')).toBe(PAGE_CSP);
      expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
      expectDashboardHeaders(response);
      const request = value.assets.requests.at(-1);
      expect(request?.url).toBe(`${ADMIN_ORIGIN}${path}`);
      expect(request?.headers.get('Cookie')).toBeNull();
      expect(request?.headers.get('If-None-Match')).toBe('"a"');
    }
    const post = await send(value, '/admin/signin', pageWrite(value));
    expect(post.status).toBe(405);
  });

  it('serves the page and the routes with a valid session', async () => {
    const value = fixture();
    const cookie = await sessionPair();
    const page = await send(value, '/admin/', { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    expect(page.headers.get('Content-Security-Policy')).toBe(PAGE_CSP);
    expect(value.assets.requests.at(-1)?.headers.get('Cookie')).toBeNull();
    const redirect = await send(value, '/admin', { headers: { Cookie: cookie } });
    expect(redirect.headers.get('Location')).toBe('/admin/');
    const write = await send(value, '/admin/api/chains/pause', pageWrite(value, { Cookie: cookie }));
    expect(write.status).toBe(200);
    expect(contextOf(handlers.pauseChain).operator).toEqual({ email: 'operator@miden.team' });
    const crossSite = await send(value, '/admin/api/chains/pause', {
      ...pageWrite(value, { Cookie: cookie }),
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json', Cookie: cookie }
    });
    expect(crossSite.status).toBe(403);
  });

  it('answers 404 on any origin other than ADMIN_ORIGIN, also for the public paths', async () => {
    const value = fixture();
    const cookie = await sessionPair();
    const paths = [
      '/admin',
      '/admin/',
      '/admin/signin',
      '/admin/auth/login',
      '/admin/auth/callback',
      '/admin/api/overview'
    ];
    for (const origin of [BASE_URL, 'https://relay-admin.test:8443', 'http://relay-admin.test']) {
      for (const path of paths) {
        const response = await send(value, path, { origin, headers: { Cookie: cookie } });
        expect(response.status).toBe(404);
        await expect(bodyOf(response)).resolves.toEqual(NOT_FOUND);
        expectDashboardHeaders(response);
      }
    }
    expect(value.assets.requests).toHaveLength(0);
    expect(handlers.overview).not.toHaveBeenCalled();
  });

  it('answers 503 for a partial google config, and the public API still works', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const value = fixture({ GOOGLE_CLIENT_SECRET: '' });
    const response = await send(value, '/admin/auth/login');
    expect(response.status).toBe(503);
    expect((await send(value, '/healthz')).status).toBe(200);
  });
});

describe('the google provider with the local stand-in', () => {
  const LOCAL_ORIGIN = 'http://127.0.0.1:8789';
  const BASE = 'http://127.0.0.1:8792';

  it('uses the endpoints of GOOGLE_OIDC_BASE and the cookie names without __Host-', async () => {
    const value = fixture({ ADMIN_ORIGIN: LOCAL_ORIGIN, GOOGLE_OIDC_BASE: BASE });
    const started = await startLogin(value);
    expect(`${started.location.origin}${started.location.pathname}`).toBe(`${BASE}/authorize`);
    expect(started.location.searchParams.get('redirect_uri')).toBe(`${LOCAL_ORIGIN}/admin/auth/callback`);
    expect(started.cookie.startsWith('relay_signin=')).toBe(true);
    value.token.idToken(sign(claims(started.nonce, { iss: BASE })));
    const response = await callbackOf(value, started);
    expect(response.headers.get('Location')).toBe('/admin/');
    expect(value.token.requests[0]?.url).toBe(`${BASE}/token`);
    expect(value.certReads).toEqual([`${BASE}/certs`]);
    const session = setCookieOf(response, 'relay_admin') ?? '';
    expect(session).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200$/);
    expect(setCookieOf(response, 'relay_signin')).toBe('relay_signin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    const api = await send(value, '/admin/api/overview', { headers: { Cookie: session.split(';')[0] ?? '' } });
    expect(api.status).toBe(200);
  });

  it('refuses the issuer of Google there', async () => {
    const value = fixture({ ADMIN_ORIGIN: LOCAL_ORIGIN, GOOGLE_OIDC_BASE: BASE });
    const started = await startLogin(value);
    value.token.idToken(sign(claims(started.nonce)));
    const response = await callbackOf(value, started);
    expect(response.headers.get('Location')).toBe('/admin/signin?error=failed');
  });
});
