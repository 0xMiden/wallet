// Shared helpers of the dashboard sign-in tests: the sign-in settings, a signing key and its JWTs, a fake token
// endpoint, a fake ASSETS binding, a session cookie, and a Worker request through the real gate with fake handlers.
import { expect, jest } from '@jest/globals';

import { createHarness, type Harness } from './harness';
import type { AdminContext, AdminHandler, RpcBatch } from '../src/admin/contract';
import { DASHBOARD_HEADERS, type AdminDeps, type AdminHandlers } from '../src/admin/gate';
import type { TokenFetcher } from '../src/admin/google';
import { SigningKeys } from '../src/admin/jwt';
import { sessionCookie } from '../src/admin/session';
import { parseAdminAuth, type AdminGoogleAuth } from '../src/config';
import { handleRequest } from '../src/index';
import type { Env } from '../src/types';

export const ADMIN_ORIGIN = 'https://relay-admin.test';
export const CLIENT_ID = '123456789012-abcdef.apps.googleusercontent.com';
export const CLIENT_SECRET = 'GOCSPX-test-client-secret';
export const SESSION_SECRET = '5a'.repeat(32);
export const OPERATOR = 'operator@miden.team';
export const NOW_MS = 1_700_000_000_000;
export const NOW = NOW_MS / 1000;
export const KID = 'google-key-1';

export const GOOGLE_VARS: Env = {
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
  ADMIN_SESSION_SECRET: SESSION_SECRET,
  ADMIN_ORIGIN,
  ADMIN_EMAIL_DOMAIN: 'miden.team'
};

/** The sign-in settings of GOOGLE_VARS with `vars` on top. */
export function googleAuth(vars: Env = {}): AdminGoogleAuth {
  const auth = parseAdminAuth({ ...GOOGLE_VARS, ...vars });
  if (auth === null) throw new Error('The dashboard is off.');
  return auth;
}

export const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
/** One JSON part of a compact JWT. */
export const jwtPart = (value: unknown): string => base64Url(new TextEncoder().encode(JSON.stringify(value)));

export interface SigningKey {
  privateKey: CryptoKey;
  /** The JWKS entry of the public key. */
  jwk: Record<string, unknown>;
}

export async function signingKey(kid = KID): Promise<SigningKey> {
  const algorithm = {
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256'
  };
  const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('No key pair.');
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (exported instanceof ArrayBuffer) throw new Error('No JWK.');
  return {
    privateKey: pair.privateKey,
    jwk: { kid, kty: 'RSA', alg: 'RS256', use: 'sig', n: exported.n, e: exported.e }
  };
}

/** A compact JWT of the payload, signed with the key. `header` changes the default header. */
export async function signJwt(
  key: SigningKey,
  payload: Record<string, unknown>,
  header: Record<string, unknown> = {}
): Promise<string> {
  const input = `${jwtPart({ alg: 'RS256', kid: KID, typ: 'JWT', ...header })}.${jwtPart(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

/** A token endpoint in memory. It records each request and answers with `answer`. */
export class FakeTokenEndpoint {
  readonly requests: { url: string; init: RequestInit }[] = [];
  answer: () => Promise<Response> = async () => Response.json({ error: 'no answer set' }, { status: 500 });

  readonly fetch: TokenFetcher = async (url, init) => {
    this.requests.push({ url, init });
    return this.answer();
  };

  /** Answer with the ID token. */
  idToken(token: Promise<string> | string): void {
    this.answer = async () =>
      Response.json({ access_token: 'ya29.x', expires_in: 3599, token_type: 'Bearer', id_token: await token });
  }
}

/** The static files of the page. It records each request, and has the page and the three public files. */
export class FakeAssets {
  readonly requests: Request[] = [];

  async fetch(input: RequestInfo | URL): Promise<Response> {
    if (!(input instanceof Request)) throw new Error('The gate passes a Request.');
    this.requests.push(input);
    const { pathname } = new URL(input.url);
    const known = ['/admin/', '/admin/signin', '/admin/signin.js', '/admin/style.css'].includes(pathname);
    return known
      ? new Response(`file ${pathname}`, { headers: { ETag: '"page"' } })
      : new Response('Not found', { status: 404 });
  }

  connect(): never {
    throw new Error('The gate does not open sockets.');
  }
}

const routeHandler = (name: string) =>
  jest.fn<AdminHandler>(async () => Response.json({ route: name }, { headers: { 'Cache-Control': 'max-age=60' } }));

/** Fake route handlers: each one records its context and answers its name. The real ones have their own tests. */
export const adminHandlers = () =>
  ({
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
  }) satisfies AdminHandlers;

export interface GoogleFixture {
  harness: Harness;
  assets: FakeAssets;
  token: FakeTokenEndpoint;
  handlers: ReturnType<typeof adminHandlers>;
  rpc: RpcBatch;
  deps: AdminDeps;
  clock: { now: number };
  /** The URL of each read of the signing keys. */
  certReads: string[];
  origin: string;
}

/** A Worker with the dashboard on. The random source gives bytes of 1, then 2, then 3. `vars: null` is dashboard off. */
export function googleFixture(vars: Env | null = {}, jwks: readonly SigningKey[] = []): GoogleFixture {
  const harness = createHarness({ chains: [8453] });
  if (vars !== null) Object.assign(harness.env, GOOGLE_VARS, vars);
  const assets = new FakeAssets();
  harness.env.ASSETS = assets;
  const clock = { now: NOW_MS };
  const certReads: string[] = [];
  const keys = new SigningKeys(
    async url => {
      certReads.push(url);
      return Response.json({ keys: jwks.map(key => key.jwk) });
    },
    () => clock.now
  );
  const token = new FakeTokenEndpoint();
  const handlers = adminHandlers();
  const rpc: RpcBatch = async () => [];
  let counter = 0;
  const random = (length: number): Uint8Array => {
    counter += 1;
    return new Uint8Array(length).fill(counter);
  };
  const deps: AdminDeps = { keys, rpc, now: () => clock.now, handlers, tokenFetch: token.fetch, random };
  const origin = vars?.ADMIN_ORIGIN ?? ADMIN_ORIGIN;
  return { harness, assets, token, handlers, rpc, deps, clock, certReads, origin };
}

export interface SendOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** The Cookie header. */
  cookie?: string | undefined;
  /** The origin of the request URL. The default is the dashboard origin of the fixture. */
  origin?: string;
}

export function send(value: GoogleFixture, path: string, options: SendOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.cookie !== undefined) headers.set('Cookie', options.cookie);
  const init: RequestInit = { method: options.method ?? 'GET', headers };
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

/** A write of the page: the dashboard origin and a JSON body. */
export const pageWrite = (value: GoogleFixture, cookie?: string): SendOptions => ({
  method: 'POST',
  headers: { Origin: value.origin, 'Content-Type': 'application/json' },
  body: '{}',
  cookie
});

/** The `name=value` part of a Set-Cookie value. */
export const cookiePair = (setCookie: string): string => setCookie.split(';')[0] ?? '';

/** A session cookie (`name=value`) of the operator, made at NOW_MS. */
export async function sessionPair(email = OPERATOR, vars: Env = {}): Promise<string> {
  return cookiePair(await sessionCookie(googleAuth(vars), email, NOW_MS));
}

export function expectDashboardHeaders(response: Response): void {
  for (const [name, value] of Object.entries(DASHBOARD_HEADERS)) expect(response.headers.get(name)).toBe(value);
  expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
}

/** The context of the last call of a fake handler. */
export function contextOf(handler: jest.Mock<AdminHandler>): AdminContext {
  const call = handler.mock.calls.at(-1);
  if (call === undefined) throw new Error('The handler was not called.');
  return call[0];
}
