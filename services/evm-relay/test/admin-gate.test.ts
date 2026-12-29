/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import {
  GOOGLE_VARS,
  NOW_MS,
  OPERATOR,
  contextOf,
  expectDashboardHeaders,
  googleAuth,
  googleFixture,
  pageWrite,
  send,
  sessionPair,
  type GoogleFixture
} from './admin-auth-fakes';
import { BASE_URL, TEST_EXECUTOR, bodyOf } from './harness';
import { API_ROUTES, PAGE_CSP, type AdminHandlers } from '../src/admin/gate';
import { LOGOUT_PATH } from '../src/admin/google';
import { RpcUnavailableError } from '../src/chain';

const NOT_FOUND = { error: 'not_found', message: 'The route does not exist.' };

/** The number of calls of the fake handlers. */
const handlerCalls = (value: GoogleFixture): number =>
  Object.values(value.handlers).reduce((calls, handler) => calls + handler.mock.calls.length, 0);

afterEach(() => {
  jest.restoreAllMocks();
});

describe('dashboard off', () => {
  it('answers every /admin path like an unknown route when no dashboard variable is set', async () => {
    const off = googleFixture(null);
    const cookie = await sessionPair();
    for (const path of ['/admin', '/admin/', '/admin/signin', '/admin/auth/login', '/admin/api/overview']) {
      for (const method of ['GET', 'POST']) {
        const response = await send(off, path, { method, cookie });
        expect(response.status).toBe(404);
        await expect(bodyOf(response)).resolves.toEqual(NOT_FOUND);
        // The answer of the public router.
        expect(response.headers.get('X-Frame-Options')).toBeNull();
      }
    }
    expect(off.assets.requests).toHaveLength(0);
    expect(handlerCalls(off)).toBe(0);
  });

  it('answers 503 with a partial config, and the public API still works', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const partial = googleFixture({ GOOGLE_CLIENT_SECRET: '' });
    for (const path of ['/admin/', '/admin/auth/login', '/admin/api/overview']) {
      const response = await send(partial, path, { cookie: await sessionPair() });
      expect(response.status).toBe(503);
      await expect(bodyOf(response)).resolves.toEqual({
        error: 'service_unavailable',
        message: 'The service is not configured.'
      });
      expectDashboardHeaders(response);
    }
    expect(JSON.stringify(logged.mock.calls)).not.toContain(GOOGLE_VARS.ADMIN_SESSION_SECRET);
    expect((await send(partial, '/healthz', { origin: BASE_URL })).status).toBe(200);
    expect(partial.assets.requests).toHaveLength(0);
  });
});

describe('dashboard gate', () => {
  it('serves the static files after the session check, with the CSP and without the cookie', async () => {
    const on = googleFixture();
    const cookie = await sessionPair();
    const headers = { 'If-None-Match': '"old"' };
    // The page needs the session. The sign-in page and its two files do not.
    for (const path of ['/admin/', '/admin/signin', '/admin/signin.js', '/admin/style.css']) {
      const response = await send(on, path, path === '/admin/' ? { cookie, headers } : { headers });
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe(`file ${path}`);
      expect(response.headers.get('Content-Security-Policy')).toBe(PAGE_CSP);
      expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
      expect(response.headers.get('ETag')).toBe('"page"');
      expectDashboardHeaders(response);
      const request = on.assets.requests.at(-1);
      expect(request?.url).toBe(`${on.origin}${path}`);
      expect(request?.headers.get('Cookie')).toBeNull();
      expect(request?.headers.get('If-None-Match')).toBe('"old"');
    }
    const redirect = await send(on, '/admin', { cookie });
    expect([redirect.status, redirect.headers.get('Location')]).toEqual([302, '/admin/']);
  });

  it.each([
    ['no origin', { 'Content-Type': 'application/json' }],
    ['another origin', { Origin: 'https://evil.example', 'Content-Type': 'application/json' }],
    ['a form body', { Origin: GOOGLE_VARS.ADMIN_ORIGIN ?? '', 'Content-Type': 'application/x-www-form-urlencoded' }]
  ])('refuses a POST with %s', async (_name, headers) => {
    const on = googleFixture();
    const cookie = await sessionPair();
    // Every POST route of the route table, so a new route is in this check at once.
    const paths = [...API_ROUTES].filter(([, route]) => route.method === 'POST').map(([path]) => path);
    expect(paths).toEqual(expect.arrayContaining(['/admin/api/swap', '/admin/api/bridge', '/admin/api/rpc']));
    for (const path of [LOGOUT_PATH, ...paths]) {
      const response = await send(on, path, { method: 'POST', headers, body: '{}', cookie });
      expect([path, response.status]).toEqual([path, 403]);
      await expect(bodyOf(response)).resolves.toMatchObject({ error: 'forbidden' });
      expect(response.headers.getSetCookie()).toEqual([]);
      expectDashboardHeaders(response);
    }
    expect(handlerCalls(on)).toBe(0);
  });
});

describe('dashboard API router', () => {
  it.each<[string, string, keyof AdminHandlers]>([
    ['GET', '/admin/api/overview', 'overview'],
    ['GET', '/admin/api/transactions', 'transactions'],
    ['POST', '/admin/api/swap/quote', 'swapQuote'],
    ['POST', '/admin/api/swap', 'swap'],
    ['GET', '/admin/api/swap/status', 'swapStatus'],
    ['POST', '/admin/api/bridge/quote', 'bridgeQuote'],
    ['POST', '/admin/api/bridge', 'bridge'],
    ['GET', '/admin/api/bridge/status', 'bridgeStatus'],
    ['POST', '/admin/api/chains/pause', 'pauseChain'],
    ['POST', '/admin/api/chains/targets', 'setTargets'],
    ['POST', '/admin/api/gas-mode', 'setGasMode'],
    ['POST', '/admin/api/rpc', 'setRpc'],
    ['GET', '/admin/api/audit', 'audit'],
    ['POST', '/admin/api/alerts', 'setAlerts'],
    ['POST', '/admin/api/alerts/sender', 'setAlertsSender'],
    ['POST', '/admin/api/alerts/test', 'testAlert']
  ])('routes %s %s to %s with the context of the request', async (method, path, name) => {
    const on = googleFixture();
    const cookie = await sessionPair();
    const target = `${path}?chainId=8453`;
    const response = await send(on, target, method === 'GET' ? { cookie } : pageWrite(on, cookie));
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toEqual({ route: name });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expectDashboardHeaders(response);
    const context = contextOf(on.handlers[name]);
    expect(context.operator).toEqual({ email: OPERATOR });
    expect(context.relayer).toBe(TEST_EXECUTOR);
    expect(context.url.href).toBe(`${on.origin}${target}`);
    expect([...context.config.chains.keys()]).toEqual([8453]);
    expect(context.google).toEqual(googleAuth());
    expect(context.now()).toBe(NOW_MS);
    // The services of the public routes, so a write shows on them at once and uses the same store.
    expect(context.rpc).toBe(on.rpc);
    expect(context.senders).toBe(on.harness.senders.directory);
    expect(context.prices).toBe(on.harness.prices);
    expect(context.controls).toBe(on.harness.controls);
    expect(context.settings).toBe(on.harness.senders.settings);
    expect(context.alerts).toBe(on.harness.senders.alerts);
    expect(context.deployEnv).toBe(on.harness.env);
    // The other method does not reach the handler.
    const wrong = await send(on, target, method === 'GET' ? pageWrite(on, cookie) : { cookie });
    expect([wrong.status, wrong.headers.get('Allow')]).toEqual([405, method]);
    expect(handlerCalls(on)).toBe(1);
  });

  it('gives each route the env in effect: the RPC endpoints of the dashboard on top of the deploy env', async () => {
    const on = googleFixture();
    const dashboardUrl = 'https://dash.example/dash-secret-key';
    const write = { url: dashboardUrl, operator: 'earlier@miden.team', deployHost: null };
    on.harness.senders.settingsStore.setRpc({ chainId: 10, ...write });
    on.harness.senders.settingsStore.setRpc({ chainId: 8453, ...write });
    const response = await send(on, '/admin/api/overview', { cookie: await sessionPair() });
    expect(response.status).toBe(200);
    const context = contextOf(on.handlers.overview);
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
    const on = googleFixture();
    on.harness.senders.settingsError = new Error('The Durable Object does not answer.');
    const response = await send(on, '/admin/api/overview', { cookie: await sessionPair() });
    expect(response.status).toBe(503);
    await expect(bodyOf(response)).resolves.toMatchObject({ error: 'service_unavailable' });
    expect(handlerCalls(on)).toBe(0);
  });

  it.each([
    [
      'an RpcUnavailableError',
      new RpcUnavailableError('secret detail'),
      502,
      { error: 'rpc_unavailable', message: 'The chain RPC does not answer.' }
    ],
    ['another error', new Error('secret detail'), 500, { error: 'internal_error', message: 'The request failed.' }]
  ])('maps %s of a route', async (_name, error, status, body) => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const on = googleFixture();
    on.handlers.overview.mockImplementationOnce(async () => {
      throw error;
    });
    const response = await send(on, '/admin/api/overview', { cookie: await sessionPair() });
    expect(response.status).toBe(status);
    await expect(bodyOf(response)).resolves.toEqual(body);
    expectDashboardHeaders(response);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret detail');
  });
});
