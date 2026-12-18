/**
 * @jest-environment node
 */
import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { BASE_URL, ORIGIN, TEST_EXECUTOR, bodyOf, createHarness, type Harness } from './harness';
import { AccessKeys, ACCESS_TOKEN_HEADER } from '../src/admin/access';
import type { AdminContext, AdminHandler, RpcBatch } from '../src/admin/contract';
import { DASHBOARD_HEADERS, PAGE_CSP, type AdminDeps, type AdminHandlers } from '../src/admin/gate';
import { ChainIntegrityError, RpcUnavailableError } from '../src/chain';
import { ConfigError } from '../src/config';
import { ApiError } from '../src/errors';
import { handleRequest } from '../src/index';
import { ParseError } from '../src/parse';
import { PriceUnavailableError } from '../src/prices';
import type { Env } from '../src/types';

const TEAM = 'https://miden-test.cloudflareaccess.com';
const AUD = 'cd'.repeat(32);
const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;
const KID = 'key-1';
const RSA = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256'
};
const encoder = new TextEncoder();
const NOT_FOUND = { error: 'not_found', message: 'The route does not exist.' };
const UNAUTHORIZED = { error: 'unauthorized', message: 'A valid Access token is required.' };

/**
 * The route handlers belong to other modules and have their own tests. Here each one records its context and answers
 * its name.
 */
const routeHandler = (name: string) =>
  jest.fn<AdminHandler>(async () => Response.json({ route: name }, { headers: { 'Cache-Control': 'max-age=60' } }));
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
const { overview, swap, pauseChain, setTargets, setGasMode, setRpc } = handlers;

let privateKey: CryptoKey;
let publicJwk: Record<string, unknown>;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('No key pair.');
  privateKey = pair.privateKey;
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (exported instanceof ArrayBuffer) throw new Error('No JWK.');
  publicJwk = { kid: KID, kty: 'RSA', alg: 'RS256', n: exported.n, e: exported.e };
});

const base64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const part = (value: unknown): string => base64Url(encoder.encode(JSON.stringify(value)));

async function token(email = 'operator@miden.team'): Promise<string> {
  const payload = { iss: TEAM, aud: [AUD], email, iat: NOW, nbf: NOW, exp: NOW + 600 };
  const input = `${part({ alg: 'RS256', kid: KID, typ: 'JWT' })}.${part(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, encoder.encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

/** The static files of the page: it records each request. */
class FakeAssets {
  readonly requests: Request[] = [];

  async fetch(input: RequestInfo | URL): Promise<Response> {
    if (!(input instanceof Request)) throw new Error('The gate passes a Request.');
    this.requests.push(input);
    if (new URL(input.url).pathname !== '/admin/') return new Response('Not found', { status: 404 });
    return new Response('<!doctype html><title>Relay</title>', {
      status: 200,
      headers: { 'Content-Type': 'text/html', ETag: '"page"' }
    });
  }

  connect(): never {
    throw new Error('The gate does not open sockets.');
  }
}

interface Fixture {
  harness: Harness;
  assets: FakeAssets;
  deps: AdminDeps;
  rpc: RpcBatch;
  certReads: () => number;
}

/** The env of the public API plus the dashboard variables (`dashboard`) and the ASSETS binding. */
function fixture(dashboard: Partial<Env> | null = {}, assets = true): Fixture {
  const harness = createHarness({ chains: [8453] });
  const files = new FakeAssets();
  if (dashboard !== null) {
    Object.assign(harness.env, {
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ADMIN_EMAIL_DOMAIN: 'miden.team',
      ...dashboard
    });
  }
  if (assets) harness.env.ASSETS = files;
  let reads = 0;
  const keys = new AccessKeys(
    async url => {
      reads += 1;
      expect(url).toBe(`${TEAM}/cdn-cgi/access/certs`);
      return Response.json({ keys: [publicJwk] });
    },
    () => NOW_MS
  );
  const rpc: RpcBatch = async () => [];
  return { harness, assets: files, deps: { keys, rpc, now: () => NOW_MS, handlers }, rpc, certReads: () => reads };
}

interface SendOptions {
  method?: string;
  token?: string | null;
  headers?: Record<string, string>;
  body?: string;
}

async function send(fixtureValue: Fixture, path: string, options: SendOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...options.headers };
  const value = options.token === undefined ? await token() : options.token;
  if (value !== null) headers[ACCESS_TOKEN_HEADER] = value;
  const init: RequestInit = { method: options.method ?? 'GET', headers };
  if (options.body !== undefined) init.body = options.body;
  const { harness, deps } = fixtureValue;
  return handleRequest(
    new Request(`${BASE_URL}${path}`, init),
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

/** A write of the page: its own origin and a JSON body. */
const pageWrite = (body: unknown = {}): SendOptions => ({
  method: 'POST',
  headers: { Origin: BASE_URL, 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

function expectDashboardHeaders(response: Response): void {
  for (const [name, value] of Object.entries(DASHBOARD_HEADERS)) expect(response.headers.get(name)).toBe(value);
  expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
}

/** The context of the last call of a handler. */
function contextOf(handler: jest.Mock<AdminHandler>): AdminContext {
  const call = handler.mock.calls.at(-1);
  if (call === undefined) throw new Error('The handler was not called.');
  return call[0];
}

afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('dashboard off', () => {
  it('answers every /admin path like an unknown route when no dashboard variable is set', async () => {
    const off = fixture(null);
    const unknown = await send(off, '/nope', { token: null });
    expect(unknown.status).toBe(404);
    for (const path of ['/admin', '/admin/', '/admin/index.html', '/admin/api/overview', '/admin/api/nope']) {
      for (const method of ['GET', 'POST']) {
        const response = await send(off, path, { method });
        expect(response.status).toBe(404);
        await expect(bodyOf(response)).resolves.toEqual(NOT_FOUND);
        expect(response.headers.get('X-Frame-Options')).toBeNull();
      }
    }
    expect(off.assets.requests).toHaveLength(0);
    expect(off.certReads()).toBe(0);
    expect(overview).not.toHaveBeenCalled();
  });

  it('treats empty variables as not set', async () => {
    const off = fixture({ ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '', ADMIN_EMAIL_DOMAIN: '' });
    expect((await send(off, '/admin/api/overview')).status).toBe(404);
  });

  it.each([
    ['only the AUD', { ACCESS_TEAM_DOMAIN: '', ADMIN_EMAIL_DOMAIN: '' }],
    ['no email domain', { ADMIN_EMAIL_DOMAIN: '' }],
    ['a team domain with a path', { ACCESS_TEAM_DOMAIN: `${TEAM}/` }],
    ['a team domain on another host', { ACCESS_TEAM_DOMAIN: 'https://miden.example' }],
    ['a local team domain without a port', { ACCESS_TEAM_DOMAIN: 'http://127.0.0.1' }],
    ['an email domain with @', { ADMIN_EMAIL_DOMAIN: '@miden.team' }],
    ['an AUD with a space', { ACCESS_AUD: 'a b' }]
  ])('answers 503 with %s, and the public API still works', async (_name, dashboard) => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const partial = fixture(dashboard);
    const response = await send(partial, '/admin/api/overview');
    expect(response.status).toBe(503);
    await expect(bodyOf(response)).resolves.toEqual({
      error: 'service_unavailable',
      message: 'The service is not configured.'
    });
    expectDashboardHeaders(response);
    expect((await send(partial, '/healthz', { token: null })).status).toBe(200);
    expect(partial.certReads()).toBe(0);
  });

  it('accepts the local emulator team domain', async () => {
    const local = fixture({ ACCESS_TEAM_DOMAIN: 'http://127.0.0.1:8790', ACCESS_AUD: 'local-dev' });
    // The keys of the fixture are of TEAM, so the token fails; the point is that the gate is on.
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const response = await send(local, '/admin/api/overview', { token: null });
    expect(response.status).toBe(401);
  });
});

describe('dashboard gate', () => {
  it('keeps /administrator and the public routes on the public router', async () => {
    const on = fixture();
    const response = await send(on, '/administrator', { token: null });
    expect(response.status).toBe(404);
    expect(response.headers.get('X-Frame-Options')).toBeNull();
    const health = await send(on, '/healthz', { token: null, headers: { Origin: ORIGIN } });
    expect(health.status).toBe(200);
    expect(health.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
  });

  it('refuses every /admin path without a token, before the route match and the static files', async () => {
    const on = fixture();
    for (const path of ['/admin', '/admin/', '/admin/index.html', '/admin/api/overview', '/admin/api/nope']) {
      const response = await send(on, path, { token: null });
      expect(response.status).toBe(401);
      await expect(bodyOf(response)).resolves.toEqual(UNAUTHORIZED);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expectDashboardHeaders(response);
    }
    expect(on.assets.requests).toHaveLength(0);
    expect(overview).not.toHaveBeenCalled();
  });

  it('goes around the CORS gate: an origin outside ALLOWED_ORIGINS gets the dashboard, with no CORS header', async () => {
    const on = fixture();
    const response = await send(on, '/admin/api/overview', { headers: { Origin: 'https://relay-admin.example' } });
    expect(response.status).toBe(200);
    expectDashboardHeaders(response);
    expect(response.headers.get('Vary')).toBeNull();
  });

  it('refuses a valid token of another email domain with 403', async () => {
    const on = fixture();
    for (const email of ['a@evil-miden.team', 'a@x.miden.team']) {
      const response = await send(on, '/admin/api/overview', { token: await token(email) });
      expect(response.status).toBe(403);
      await expect(bodyOf(response)).resolves.toEqual({
        error: 'forbidden',
        message: 'The operator email is not allowed.'
      });
      expectDashboardHeaders(response);
    }
    expect(overview).not.toHaveBeenCalled();
  });

  it('redirects /admin to /admin/', async () => {
    const response = await send(fixture(), '/admin');
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/admin/');
    expectDashboardHeaders(response);
  });

  it('serves the static files after the token check, with the CSP and without the token', async () => {
    const on = fixture();
    const response = await send(on, '/admin/', { headers: { 'If-None-Match': '"old"' } });
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('<title>Relay</title>');
    expect(response.headers.get('Content-Security-Policy')).toBe(PAGE_CSP);
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(response.headers.get('ETag')).toBe('"page"');
    expectDashboardHeaders(response);
    const [request] = on.assets.requests;
    expect(request?.url).toBe(`${BASE_URL}/admin/`);
    expect(request?.method).toBe('GET');
    expect(request?.headers.get(ACCESS_TOKEN_HEADER)).toBeNull();
    expect(request?.headers.get('If-None-Match')).toBe('"old"');
    const missing = await send(on, '/admin/nope.js');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Content-Security-Policy')).toBe(PAGE_CSP);
  });

  it('answers 503 for a static file without the ASSETS binding', async () => {
    const response = await send(fixture({}, false), '/admin/');
    expect(response.status).toBe(503);
    expectDashboardHeaders(response);
  });

  it('allows only GET on the page and the redirect', async () => {
    for (const path of ['/admin', '/admin/']) {
      const response = await send(fixture(), path, pageWrite());
      expect(response.status).toBe(405);
      expect(response.headers.get('Allow')).toBe('GET');
    }
  });

  it('answers 404 for the paths of the google provider, after the token check', async () => {
    const on = fixture();
    const paths = [
      '/admin/signin',
      '/admin/signin.js',
      '/admin/auth/login',
      '/admin/auth/callback?code=x&state=y',
      '/admin/auth/sender/login'
    ];
    for (const path of paths) {
      const response = await send(on, path);
      expect(response.status).toBe(404);
      await expect(bodyOf(response)).resolves.toEqual(NOT_FOUND);
      expect(response.headers.getSetCookie()).toEqual([]);
      expectDashboardHeaders(response);
      expect((await send(on, path, { token: null })).status).toBe(401);
    }
    const logout = await send(on, '/admin/auth/logout', pageWrite());
    expect(logout.status).toBe(404);
    expect(on.assets.requests).toHaveLength(0);
  });

  it('gives the access provider to the routes', async () => {
    await send(fixture(), '/admin/api/overview');
    expect(contextOf(overview).auth).toEqual({ provider: 'access' });
  });

  it('reads the keys once for many requests', async () => {
    const on = fixture();
    for (let index = 0; index < 3; index += 1) await send(on, '/admin/api/overview');
    expect(on.certReads()).toBe(1);
  });
});

describe('dashboard write protection', () => {
  it.each([
    ['no origin', { 'Content-Type': 'application/json' }],
    ['another origin', { Origin: 'https://evil.example', 'Content-Type': 'application/json' }],
    ['the origin with a path', { Origin: `${BASE_URL}/`, 'Content-Type': 'application/json' }],
    ['no content type', { Origin: BASE_URL }],
    ['a form body', { Origin: BASE_URL, 'Content-Type': 'application/x-www-form-urlencoded' }],
    ['a text body', { Origin: BASE_URL, 'Content-Type': 'text/plain' }]
  ])('refuses a POST with %s', async (_name, headers) => {
    const on = fixture();
    const paths = [
      '/admin/api/swap',
      '/admin/api/chains/pause',
      '/admin/api/chains/targets',
      '/admin/api/gas-mode',
      '/admin/api/rpc'
    ];
    for (const path of paths) {
      const response = await send(on, path, { method: 'POST', headers, body: '{}' });
      expect(response.status).toBe(403);
      await expect(bodyOf(response)).resolves.toMatchObject({ error: 'forbidden' });
      expectDashboardHeaders(response);
    }
    expect(swap).not.toHaveBeenCalled();
    expect(pauseChain).not.toHaveBeenCalled();
    expect(setTargets).not.toHaveBeenCalled();
    expect(setGasMode).not.toHaveBeenCalled();
    expect(setRpc).not.toHaveBeenCalled();
  });

  it('accepts a POST of the page with a JSON content type and parameters', async () => {
    const response = await send(fixture(), '/admin/api/swap', {
      method: 'POST',
      headers: { Origin: BASE_URL, 'Content-Type': 'Application/JSON; charset=utf-8' },
      body: '{}'
    });
    expect(response.status).toBe(200);
    expect(swap).toHaveBeenCalledTimes(1);
  });

  it('refuses other methods without the page origin', async () => {
    for (const method of ['PUT', 'DELETE', 'OPTIONS', 'HEAD']) {
      const response = await send(fixture(), '/admin/api/overview', { method });
      expect(response.status).toBe(403);
    }
  });
});

describe('dashboard API router', () => {
  it.each<[string, string, keyof AdminHandlers]>([
    ['/admin/api/overview', 'GET', 'overview'],
    ['/admin/api/transactions?chainId=8453', 'GET', 'transactions'],
    ['/admin/api/swap/quote', 'POST', 'swapQuote'],
    ['/admin/api/swap', 'POST', 'swap'],
    ['/admin/api/swap/status?chainId=8453&id=1', 'GET', 'swapStatus'],
    ['/admin/api/bridge/quote', 'POST', 'bridgeQuote'],
    ['/admin/api/bridge', 'POST', 'bridge'],
    ['/admin/api/bridge/status?depositAddress=0x1', 'GET', 'bridgeStatus'],
    ['/admin/api/chains/pause', 'POST', 'pauseChain'],
    ['/admin/api/chains/targets', 'POST', 'setTargets'],
    ['/admin/api/gas-mode', 'POST', 'setGasMode'],
    ['/admin/api/rpc', 'POST', 'setRpc'],
    ['/admin/api/audit?limit=5', 'GET', 'audit'],
    ['/admin/api/alerts', 'POST', 'setAlerts'],
    ['/admin/api/alerts/sender', 'POST', 'setAlertsSender'],
    ['/admin/api/alerts/test', 'POST', 'testAlert']
  ])('routes %s %s to %s with the context of the request', async (path, method, name) => {
    const on = fixture();
    const response = await send(on, path, method === 'GET' ? {} : pageWrite());
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toEqual({ route: name });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expectDashboardHeaders(response);
    const context = contextOf(handlers[name]);
    expect(context.operator).toEqual({ email: 'operator@miden.team' });
    expect(context.relayer).toBe(TEST_EXECUTOR);
    expect([...context.config.chains.keys()]).toEqual([8453]);
    expect(context.url.href).toBe(`${BASE_URL}${path}`);
    expect(context.rpc).toBe(on.rpc);
    expect(context.now()).toBe(NOW_MS);
    expect(context.senders).toBe(on.harness.senders.directory);
    expect(context.prices).toBe(on.harness.prices);
    // The cache of the public routes, so a control write shows on them at once.
    expect(context.controls).toBe(on.harness.controls);
    // The settings of the public routes, so a gas mode write and a public read use one store.
    expect(context.settings).toBe(on.harness.senders.settings);
    expect(context.deployEnv).toBe(on.harness.env);
    // The alert storage of the Worker. The `access` provider has no Google settings.
    expect(context.alerts).toBe(on.harness.senders.alerts);
    expect(context.google).toBeNull();
  });

  it('gives each route the env in effect: the RPC endpoints of the dashboard on top of the deploy env', async () => {
    const on = fixture();
    const dashboardUrl = 'https://dash.example/dash-secret-key';
    const write = { url: dashboardUrl, operator: 'earlier@miden.team', deployHost: null };
    on.harness.senders.settingsStore.setRpc({ chainId: 10, ...write });
    on.harness.senders.settingsStore.setRpc({ chainId: 8453, ...write });
    const response = await send(on, '/admin/api/overview');
    expect(response.status).toBe(200);
    const context = contextOf(overview);
    expect([...context.config.chains.keys()]).toEqual([10, 8453]);
    expect(Reflect.get(context.env, 'RPC_URL_10')).toBe(dashboardUrl);
    expect(Reflect.get(context.env, 'RPC_URL_8453')).toBe(dashboardUrl);
    // The deploy env stays as it is, so the routes can tell a dashboard endpoint from a secret.
    expect(Reflect.get(context.deployEnv, 'RPC_URL_10')).toBeUndefined();
    expect(Reflect.get(context.deployEnv, 'RPC_URL_8453')).toBe('https://rpc.example/secret-key');
    // The gate reads the settings and not the cache.
    expect(on.harness.senders.settingsReads).toBe(1);
  });

  it('answers 503 with no handler call when the settings cannot be read and the isolate has no value', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const on = fixture();
    on.harness.senders.settingsError = new Error('The Durable Object does not answer.');
    const response = await send(on, '/admin/api/overview');
    expect(response.status).toBe(503);
    await expect(bodyOf(response)).resolves.toMatchObject({ error: 'service_unavailable' });
    expect(overview).not.toHaveBeenCalled();
  });

  it.each([
    ['/admin/api/overview', 'POST', 'GET'],
    ['/admin/api/transactions', 'POST', 'GET'],
    ['/admin/api/swap/status', 'POST', 'GET'],
    ['/admin/api/swap/quote', 'GET', 'POST'],
    ['/admin/api/swap', 'GET', 'POST'],
    ['/admin/api/chains/pause', 'GET', 'POST'],
    ['/admin/api/chains/targets', 'GET', 'POST'],
    ['/admin/api/gas-mode', 'GET', 'POST'],
    ['/admin/api/rpc', 'GET', 'POST'],
    ['/admin/api/audit', 'POST', 'GET']
  ])('answers 405 for %s with %s', async (path, method, allow) => {
    const response = await send(fixture(), path, method === 'GET' ? {} : pageWrite());
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe(allow);
    await expect(bodyOf(response)).resolves.toEqual({
      error: 'method_not_allowed',
      message: `The route allows only: ${allow}.`
    });
  });

  it.each([
    '/admin/api',
    '/admin/api/',
    '/admin/api/nope',
    '/admin/api/overview/',
    '/admin/api/swap/quote/x',
    '/admin/api/chains',
    '/admin/api/chains/',
    '/admin/api/chains/pause/',
    '/admin/api/chains/8453/pause',
    '/admin/api/gas-mode/',
    '/admin/api/gas-mode/deduct'
  ])('answers 404 for %s', async path => {
    const on = fixture();
    const response = await send(on, path);
    expect(response.status).toBe(404);
    await expect(bodyOf(response)).resolves.toEqual(NOT_FOUND);
    expect(on.assets.requests).toHaveLength(0);
  });

  it('answers 503 when the relayer key is missing or the config does not parse', async () => {
    const noKey = fixture();
    delete noKey.harness.env.RELAYER_PRIVATE_KEY;
    expect((await send(noKey, '/admin/api/overview')).status).toBe(503);
    const badConfig = fixture();
    badConfig.harness.env.RELAY_CONFIG = '{';
    expect((await send(badConfig, '/admin/api/overview')).status).toBe(503);
    expect(overview).not.toHaveBeenCalled();
  });

  it.each([
    ['an ApiError', () => new ApiError(400, 'amount_too_low', 'Too low.'), 400, 'amount_too_low', 'Too low.'],
    [
      'an RpcUnavailableError',
      () => new RpcUnavailableError('down'),
      502,
      'rpc_unavailable',
      'The chain RPC does not answer.'
    ],
    [
      'a ChainIntegrityError',
      () => new ChainIntegrityError('The chain answered a bad value.'),
      503,
      'service_unavailable',
      'The service is not available.'
    ],
    [
      'a PriceUnavailableError',
      () => new PriceUnavailableError('none'),
      503,
      'price_unavailable',
      'A price is not available now. Try again later.'
    ],
    ['a ConfigError', () => new ConfigError('bad'), 503, 'service_unavailable', 'The service is not configured.'],
    [
      'a ParseError',
      () => new ParseError('body.amountIn is missing.'),
      400,
      'invalid_request',
      'body.amountIn is missing.'
    ],
    ['another error', () => new Error('secret detail'), 500, 'internal_error', 'The request failed.']
  ])('maps %s of a route', async (_name, error, status, code, message) => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    overview.mockImplementationOnce(async () => {
      throw error();
    });
    const response = await send(fixture(), '/admin/api/overview');
    expect(response.status).toBe(status);
    await expect(bodyOf(response)).resolves.toEqual({ error: code, message });
    expectDashboardHeaders(response);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret detail');
  });
});
