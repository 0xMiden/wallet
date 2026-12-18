/**
 * @jest-environment node
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';

import {
  ADMIN_ORIGIN,
  CLIENT_ID,
  CLIENT_SECRET,
  GOOGLE_VARS,
  REFRESH_TOKEN,
  captureConsole,
  consoleLines,
  expectNoSecret,
  googleAuth,
  sealedToken
} from './alerts-fakes';
import { createHarness, type Harness } from './harness';
import type { AdminHandler } from '../src/admin/contract';
import type { AdminDeps, AdminHandlers } from '../src/admin/gate';
import type { TokenFetcher } from '../src/admin/google';
import { SigningKeys } from '../src/admin/jwt';
import { SENDER_SCOPES } from '../src/admin/sender-flow';
import { SENDER_COOKIE, SIGNIN_COOKIE, sessionCookie } from '../src/admin/session';
import { GMAIL_SEND_SCOPE } from '../src/alerts/gmail';
import { openSender } from '../src/alerts/sender';
import { GOOGLE_OIDC } from '../src/config';
import { handleRequest } from '../src/index';
import type { Env } from '../src/types';

const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;
const KID = 'google-key-1';
const CODE = '4/0Adeu5BW-sender-code';
const OPERATOR = 'operator@miden.team';
const RSA = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256'
};
const encoder = new TextEncoder();
const CLEAR_SENDER = `${SENDER_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

const routeHandler = () => jest.fn<AdminHandler>(async () => Response.json({}));
const handlers = {
  overview: routeHandler(),
  transactions: routeHandler(),
  swapQuote: routeHandler(),
  swap: routeHandler(),
  swapStatus: routeHandler(),
  bridgeQuote: routeHandler(),
  bridge: routeHandler(),
  bridgeStatus: routeHandler(),
  pauseChain: routeHandler(),
  setTargets: routeHandler(),
  setGasMode: routeHandler(),
  setRpc: routeHandler(),
  audit: routeHandler(),
  setAlerts: routeHandler(),
  setAlertsSender: routeHandler(),
  testAlert: routeHandler()
} satisfies AdminHandlers;

let privateKey: CryptoKey;
let publicJwk: Record<string, unknown>;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('No key pair.');
  privateKey = pair.privateKey;
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (exported instanceof ArrayBuffer) throw new Error('No JWK.');
  publicJwk = { kid: KID, kty: 'RSA', alg: 'RS256', use: 'sig', n: exported.n, e: exported.e };
});

const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const part = (value: unknown): string => base64Url(encoder.encode(JSON.stringify(value)));

async function idToken(nonce: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const claims = {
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
  const input = `${part({ alg: 'RS256', kid: KID, typ: 'JWT' })}.${part(claims)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, encoder.encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

/** The answer of the token endpoint of Google. */
interface TokenAnswerOptions {
  claims?: Record<string, unknown>;
  refreshToken?: string | null;
  scope?: string | null;
  status?: number;
}

/** A token endpoint in memory: it records each request and answers for the nonce of the last start. */
class FakeTokenEndpoint {
  readonly requests: { url: string; body: string }[] = [];
  options: TokenAnswerOptions = {};
  nonce = '';

  readonly fetch: TokenFetcher = async (url, init) => {
    this.requests.push({ url, body: typeof init.body === 'string' ? init.body : '' });
    const { claims = {}, refreshToken = REFRESH_TOKEN, scope = SENDER_SCOPES, status = 200 } = this.options;
    if (status !== 200) return Response.json({ error: 'invalid_grant' }, { status });
    const answer: Record<string, unknown> = {
      access_token: 'ya29.flow-access-token',
      expires_in: 3599,
      token_type: 'Bearer',
      id_token: await idToken(this.nonce, claims)
    };
    if (refreshToken !== null) answer.refresh_token = refreshToken;
    if (scope !== null) answer.scope = scope;
    return Response.json(answer);
  };
}

interface Fixture {
  harness: Harness;
  token: FakeTokenEndpoint;
  deps: AdminDeps;
}

function fixture(vars: Env = {}): Fixture {
  const harness = createHarness({ chains: [8453] });
  Object.assign(harness.env, GOOGLE_VARS, vars);
  const keys = new SigningKeys(
    async () => Response.json({ keys: [publicJwk] }),
    () => NOW_MS
  );
  const token = new FakeTokenEndpoint();
  let counter = 0;
  const random = (length: number): Uint8Array => {
    counter += 1;
    return new Uint8Array(length).fill(counter);
  };
  const deps: AdminDeps = { keys, rpc: async () => [], now: () => NOW_MS, handlers, tokenFetch: token.fetch, random };
  return { harness, token, deps };
}

function send(value: Fixture, path: string, headers: Record<string, string> = {}): Promise<Response> {
  const { harness, deps } = value;
  return handleRequest(
    new Request(`${ADMIN_ORIGIN}${path}`, { headers }),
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

/** The `name=value` of a valid session cookie of the email. */
async function sessionPair(email: string = OPERATOR): Promise<string> {
  const [pair = ''] = (await sessionCookie(googleAuth(), email, NOW_MS)).split(';');
  return pair;
}

interface Started {
  location: URL;
  /** The `name=value` of the flow cookie. */
  cookie: string;
  state: string;
  session: string;
}

/** Start a sender connection with a session of the email. */
async function startSender(value: Fixture, email: string = OPERATOR): Promise<Started> {
  const session = await sessionPair(email);
  const response = await send(value, '/admin/auth/sender/login', { Cookie: session });
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('Location') ?? '');
  const [cookie = ''] = response.headers.getSetCookie().map(item => item.split(';')[0] ?? '');
  value.token.nonce = location.searchParams.get('nonce') ?? '';
  return { location, cookie, state: location.searchParams.get('state') ?? '', session };
}

/** The callback of a started connection, with the session and the flow cookie. */
function callback(value: Fixture, started: Started, query?: string, cookies?: string): Promise<Response> {
  const search = query ?? `state=${started.state}&code=${encodeURIComponent(CODE)}`;
  return send(value, `/admin/auth/callback?${search}`, { Cookie: cookies ?? `${started.session}; ${started.cookie}` });
}

/** Expect the redirect back to the page with the code, with the flow cookie removed and no other cookie. */
function expectBack(response: Response, code: string): void {
  expect(response.status).toBe(302);
  expect(response.headers.get('Location')).toBe(`/admin/?sender=${code}#configuration`);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.getSetCookie()).toEqual([CLEAR_SENDER]);
}

beforeEach(() => captureConsole());

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('GET /admin/auth/sender/login', () => {
  it('redirects to Google with the Gmail send scope, offline access and consent, and sets the flow cookie', async () => {
    const value = fixture();
    const session = await sessionPair();
    const response = await send(value, '/admin/auth/sender/login', { Cookie: session });
    expect(response.status).toBe(302);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const location = new URL(response.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(GOOGLE_OIDC.authorize);
    const state = base64Url(new Uint8Array(32).fill(1));
    const nonce = base64Url(new Uint8Array(32).fill(2));
    const verifier = base64Url(new Uint8Array(32).fill(3));
    expect(Object.fromEntries(location.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: `${ADMIN_ORIGIN}/admin/auth/callback`,
      response_type: 'code',
      scope: `openid email ${GMAIL_SEND_SCOPE}`,
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      login_hint: OPERATOR,
      hd: 'miden.team'
    });
    expect(location.href).not.toContain(verifier);
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(
      new RegExp(
        `^${SENDER_COOKIE}=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$`
      )
    );
  });

  it('answers as every other page with no session', async () => {
    const value = fixture();
    const response = await send(value, '/admin/auth/sender/login');
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: 'unauthorized',
      message: 'A valid session is required.'
    });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('starts no flow when another operator is the sender', async () => {
    const value = fixture();
    await value.harness.senders.alertsStore.connectSender({
      email: 'other@miden.team',
      sealedToken: await sealedToken(),
      replace: null
    });
    const response = await send(value, '/admin/auth/sender/login', { Cookie: await sessionPair() });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/admin/?sender=failed#configuration');
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('starts a flow when the stored sender of another operator does not open with the client secret', async () => {
    const value = fixture();
    value.harness.senders.alertsStore.connectSender({
      email: 'other@miden.team',
      sealedToken: await sealedToken(REFRESH_TOKEN, 'GOCSPX-old-secret'),
      replace: null
    });
    const started = await startSender(value);
    expect(started.location.origin).toBe('https://accounts.google.com');
    expectBack(await callback(value, started), 'connected');
    expect(value.harness.senders.alertsStore.runRead().sender?.email).toBe(OPERATOR);
  });

  it('answers 404 on another origin than ADMIN_ORIGIN', async () => {
    const value = fixture();
    const { harness, deps } = value;
    const response = await handleRequest(
      new Request('https://relay.workers.dev/admin/auth/sender/login', { headers: { Cookie: await sessionPair() } }),
      harness.env,
      harness.reader,
      harness.senders.directory,
      harness.prices,
      deps,
      harness.controls,
      harness.senders.settings,
      harness.senders.alerts
    );
    expect(response.status).toBe(404);
  });
});

describe('GET /admin/auth/callback of a sender connection', () => {
  it('stores the sealed refresh token, writes the change log, and keeps the session cookie', async () => {
    const value = fixture();
    const started = await startSender(value);
    const response = await callback(value, started);
    expectBack(response, 'connected');
    // The code exchange: the verifier of the flow and the client secret, to the token endpoint of Google.
    expect(value.token.requests).toHaveLength(1);
    const exchange = new URLSearchParams(value.token.requests[0]?.body);
    expect(value.token.requests[0]?.url).toBe(GOOGLE_OIDC.token);
    expect(Object.fromEntries(exchange)).toEqual({
      grant_type: 'authorization_code',
      code: CODE,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: `${ADMIN_ORIGIN}/admin/auth/callback`,
      code_verifier: base64Url(new Uint8Array(32).fill(3))
    });
    const stored = value.harness.senders.alertsStore.runRead().sender;
    expect(stored).toMatchObject({ email: OPERATOR, at: value.harness.senders.alertsClock.now });
    expect(stored?.sealedToken).not.toContain(REFRESH_TOKEN);
    await expect(openSender(stored, CLIENT_SECRET)).resolves.toMatchObject({ refreshToken: REFRESH_TOKEN });
    const page = await value.harness.senders.settingsStore.auditPage({ limit: 5, before: null });
    expect(page.entries.map(entry => [entry.action, entry.by, entry.before, entry.after])).toEqual([
      ['alert_sender_connected', OPERATOR, null, OPERATOR]
    ]);
    expectNoSecret(JSON.stringify(page));
    expectNoSecret(consoleLines.join('\n'));
  });

  it('replaces the sender when the same operator connects again', async () => {
    const value = fixture();
    expectBack(await callback(value, await startSender(value)), 'connected');
    const first = value.harness.senders.alertsStore.runRead().sender?.sealedToken;
    value.token.options = { refreshToken: '1//second-refresh-token' };
    expectBack(await callback(value, await startSender(value)), 'connected');
    const second = value.harness.senders.alertsStore.runRead().sender;
    expect(second?.sealedToken).not.toBe(first);
    await expect(openSender(second ?? null, CLIENT_SECRET)).resolves.toMatchObject({
      refreshToken: '1//second-refresh-token'
    });
  });

  it('answers failed when another operator connected after the start', async () => {
    const value = fixture();
    const started = await startSender(value);
    value.harness.senders.alertsStore.connectSender({
      email: 'other@miden.team',
      sealedToken: await sealedToken(),
      replace: null
    });
    expectBack(await callback(value, started), 'failed');
    expect(value.harness.senders.alertsStore.runRead().sender?.email).toBe('other@miden.team');
  });

  it.each([
    ['access_denied', 'denied'],
    ['server_error', 'failed']
  ])('answers the Google error %s as %s, with no code exchange', async (error, code) => {
    const value = fixture();
    const started = await startSender(value);
    expectBack(await callback(value, started, `state=${started.state}&error=${error}`), code);
    expect(value.token.requests).toEqual([]);
    expect(value.harness.senders.alertsStore.runRead().sender).toBeNull();
  });

  it('answers mismatch when the Google account is not the account of the session', async () => {
    const value = fixture();
    const started = await startSender(value);
    value.token.options = { claims: { email: 'someone@miden.team' } };
    expectBack(await callback(value, started), 'mismatch');
    value.token.options = { claims: { hd: undefined, email: 'operator@gmail.com' } };
    expectBack(await callback(value, await startSender(value)), 'mismatch');
    expect(value.harness.senders.alertsStore.runRead().sender).toBeNull();
  });

  it('answers denied when Google did not grant the Gmail scope or gave no refresh token', async () => {
    const value = fixture();
    value.token.options = { scope: 'openid email' };
    expectBack(await callback(value, await startSender(value)), 'denied');
    value.token.options = { scope: null };
    expectBack(await callback(value, await startSender(value)), 'denied');
    value.token.options = { refreshToken: null };
    expectBack(await callback(value, await startSender(value)), 'denied');
    expect(value.harness.senders.alertsStore.runRead().sender).toBeNull();
  });

  it('answers failed for a refused exchange, a bad ID token, a missing code and an ended session', async () => {
    const value = fixture();
    value.token.options = { status: 400 };
    expectBack(await callback(value, await startSender(value)), 'failed');
    value.token.options = { claims: { nonce: 'another-nonce' } };
    expectBack(await callback(value, await startSender(value)), 'failed');
    value.token.options = { claims: { aud: 'another-client' } };
    expectBack(await callback(value, await startSender(value)), 'failed');
    value.token.options = {};
    const started = await startSender(value);
    expectBack(await callback(value, started, `state=${started.state}`), 'failed');
    // No session, or the session of another operator.
    expectBack(await callback(value, started, undefined, started.cookie), 'failed');
    const otherSession = `${await sessionPair('b@miden.team')}; ${started.cookie}`;
    expectBack(await callback(value, started, undefined, otherSession), 'failed');
    expect(value.harness.senders.alertsStore.runRead().sender).toBeNull();
  });

  it('answers failed when the storage fails, and logs no secret', async () => {
    const value = fixture();
    const started = await startSender(value);
    value.harness.senders.alertsError = new Error(`storage down ${REFRESH_TOKEN}`);
    expectBack(await callback(value, started), 'failed');
    expect(consoleLines).toContain('evm-relay: a sender connection failed.');
    expectNoSecret(consoleLines.join('\n'));
  });

  it('never completes a sender connection with the state of a sign-in', async () => {
    const value = fixture();
    const sender = await startSender(value);
    const login = await send(value, '/admin/auth/login');
    const signinCookie = login.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    const signinState = new URL(login.headers.get('Location') ?? '').searchParams.get('state') ?? '';
    // The state of the sign-in with both cookies: the sign-in handles it, and its cookie checks pass, so it is a sign-in.
    value.token.nonce = new URL(login.headers.get('Location') ?? '').searchParams.get('nonce') ?? '';
    const response = await send(value, `/admin/auth/callback?state=${signinState}&code=${CODE}`, {
      Cookie: `${sender.session}; ${sender.cookie}; ${signinCookie}`
    });
    expect(response.headers.get('Location')).toBe('/admin/');
    expect(value.harness.senders.alertsStore.runRead().sender).toBeNull();
    // The state of the sign-in with the flow cookie only: a failed sign-in, never a sender connection.
    const only = await send(value, `/admin/auth/callback?state=${signinState}&code=${CODE}`, {
      Cookie: `${sender.session}; ${sender.cookie}`
    });
    expect(only.headers.get('Location')).toBe('/admin/signin?error=state');
    expect(value.harness.senders.alertsStore.runRead().sender).toBeNull();
  });

  it('never completes a sign-in with the state of a sender connection', async () => {
    const value = fixture();
    const login = await send(value, '/admin/auth/login');
    const signinCookie = login.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    const sender = await startSender(value);
    // The state of the sender connection with the sign-in cookie only: the sign-in refuses the state.
    const response = await send(value, `/admin/auth/callback?state=${sender.state}&code=${CODE}`, {
      Cookie: signinCookie
    });
    expect(response.headers.get('Location')).toBe('/admin/signin?error=state');
    expect(response.headers.getSetCookie().some(item => item.startsWith('__Host-relay_session='))).toBe(false);
    expect(value.token.requests).toEqual([]);
    // A flow cookie that is a sign-in cookie under the flow name does not pass the HMAC check of its label.
    const forged = signinCookie.replace(`${SIGNIN_COOKIE}=`, `${SENDER_COOKIE}=`);
    const second = await send(value, `/admin/auth/callback?state=${sender.state}&code=${CODE}`, {
      Cookie: `${sender.session}; ${forged}`
    });
    expect(second.headers.get('Location')).toBe('/admin/signin?error=state');
    expect(value.harness.senders.alertsStore.runRead().sender).toBeNull();
  });
});

describe('sign-in records the operator for the alerts', () => {
  it('adds the operator of a new session, and a storage failure does not stop the sign-in', async () => {
    const value = fixture();
    const login = await send(value, '/admin/auth/login');
    const location = new URL(login.headers.get('Location') ?? '');
    value.token.nonce = location.searchParams.get('nonce') ?? '';
    const cookie = login.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    const path = `/admin/auth/callback?state=${location.searchParams.get('state')}&code=${CODE}`;
    const response = await send(value, path, { Cookie: cookie });
    expect(response.headers.get('Location')).toBe('/admin/');
    expect(value.harness.senders.alertsCalls).toContain('recordOperator');
    expect(value.harness.senders.alertsStore.read(OPERATOR, false).enabled).toBe(true);

    const failing = fixture();
    failing.harness.senders.alertsError = new Error('down');
    const again = await send(failing, '/admin/auth/login');
    const againLocation = new URL(again.headers.get('Location') ?? '');
    failing.token.nonce = againLocation.searchParams.get('nonce') ?? '';
    const answer = await send(
      failing,
      `/admin/auth/callback?state=${againLocation.searchParams.get('state')}&code=${CODE}`,
      { Cookie: again.headers.getSetCookie()[0]?.split(';')[0] ?? '' }
    );
    expect(answer.headers.get('Location')).toBe('/admin/');
    expect(consoleLines).toContain('evm-relay: the operator of a new session could not be recorded for the alerts.');
  });
});
