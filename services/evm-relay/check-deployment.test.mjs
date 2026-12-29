import assert from 'node:assert/strict';
import test from 'node:test';

import { checkDeployment, dashboardMode, validateEndpoint, validateOrigins } from './check-deployment.mjs';

const endpoint = 'https://evm-relay.example';
const origin = 'https://wallet.example';
const options = { endpoint, origins: [origin], revision: 'release-sha' };

const noStore = { 'Cache-Control': 'private, no-store' };
const health = (body = { ok: true, revision: 'release-sha' }, status = 200) =>
  Response.json(body, { status, headers: { ...noStore } });
/** The preflight the Worker sends (src/http.ts and src/index.ts). An override replaces or, with null, drops a header. */
const preflightOk = (overrides = {}) => {
  const headers = {
    ...noStore,
    Vary: 'Origin',
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Expose-Headers': 'Retry-After',
    'Access-Control-Allow-Methods': 'GET, POST',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '600',
    ...overrides
  };
  for (const [name, value] of Object.entries(headers)) if (value === null) delete headers[name];
  return new Response(null, { status: 204, headers });
};
const forbidden = () =>
  Response.json(
    { error: 'origin_not_allowed', message: 'The origin is not allowed.' },
    { status: 403, headers: { ...noStore, Vary: 'Origin' } }
  );
/** The answer of GET /v1/account with no query (src/routes/account.ts). */
const accountInvalid = (overrides = {}) => {
  const headers = { ...noStore, Vary: 'Origin', 'Access-Control-Allow-Origin': origin, ...overrides };
  for (const [name, value] of Object.entries(headers)) if (value === null) delete headers[name];
  return Response.json(
    { error: 'invalid_request', message: 'chainId must be a positive decimal integer.' },
    { status: 400, headers }
  );
};

/** The answer of POST /v1/quote with the body `{}` (src/routes/quote.ts): fee_not_needed in sponsor mode. */
const quoteRefused = (error = 'fee_not_needed', overrides = {}) => {
  const headers = { ...noStore, Vary: 'Origin', 'Access-Control-Allow-Origin': origin, ...overrides };
  for (const [name, value] of Object.entries(headers)) if (value === null) delete headers[name];
  return Response.json({ error, message: 'The relayer pays the gas: a batch needs no fee.' }, { status: 400, headers });
};

/** The answer of a dashboard path with no session: off (src/router.ts, unknown route) or on (src/admin/gate.ts). */
const dashboardAnswer = (status = 404, error = 'not_found') =>
  Response.json({ error, message: 'The route does not exist.' }, { status, headers: { ...noStore } });
const dashboardOn = () => dashboardAnswer(401, 'unauthorized');

/**
 * A fake Worker. Each override replaces one answer. `dashboardOrigin` is the origin of the dashboard while it is on:
 * the probe must then read the redirects of the dashboard paths itself. Every other request refuses a redirect. Another
 * origin than the endpoint serves only dashboard paths, and a call on it is logged with its origin.
 */
const fixture = (overrides = {}, dashboardOrigin = null) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const target = new URL(url);
    const isAdmin = target.pathname.startsWith('/admin/');
    calls.push(`${init.method} ${target.origin === endpoint ? '' : target.origin}${target.pathname}${target.search}`);
    assert.ok(target.origin === endpoint || (target.origin === dashboardOrigin && isAdmin), url);
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, isAdmin && dashboardOrigin !== null ? 'manual' : 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    switch (`${init.method} ${target.pathname}`) {
      case 'OPTIONS /v1/relay':
        assert.equal(init.headers.Origin, origin);
        assert.equal(init.headers['Access-Control-Request-Method'], 'POST');
        assert.equal(init.headers['Access-Control-Request-Headers'], 'content-type');
        return overrides.preflight?.() ?? preflightOk();
      case 'GET /v1/account':
        assert.equal(target.search, '');
        assert.equal(init.headers.Origin, origin);
        return overrides.account?.() ?? accountInvalid();
      case 'POST /v1/quote':
        assert.equal(target.search, '');
        assert.equal(init.headers.Origin, origin);
        assert.equal(init.headers['Content-Type'], 'application/json');
        assert.equal(init.body, '{}');
        return overrides.quote?.() ?? quoteRefused();
      case 'GET /healthz':
        if (init.headers?.Origin !== undefined) {
          assert.notEqual(init.headers.Origin, origin);
          return overrides.foreign?.() ?? forbidden();
        }
        return overrides.health?.() ?? health();
      case 'GET /admin/api/overview':
      case 'GET /admin/':
      case 'GET /admin/signin':
      case 'GET /admin/auth/login':
        // The probe sends no cookie and no origin.
        assert.equal(init.headers, undefined);
        return overrides.dashboard?.(target.pathname, target.origin) ?? dashboardAnswer();
      default:
        throw new Error(`Unexpected request ${init.method} ${target.pathname}`);
    }
  };
  return { calls, fetchImpl };
};

test('validateEndpoint accepts an https base URL with a path and refuses the rest', () => {
  assert.equal(validateEndpoint('https://evm-relay.example'), 'https://evm-relay.example');
  assert.equal(validateEndpoint('https://api.example/relay'), 'https://api.example/relay');
  for (const bad of [
    'http://evm-relay.example',
    'https://evm-relay.example/',
    'https://user:pw@evm-relay.example',
    'https://evm-relay.example?x=1',
    'https://evm-relay.example#x',
    'not a url'
  ]) {
    assert.throws(() => validateEndpoint(bad), /EVM relay base URL/i, bad);
  }
});

test('validateOrigins accepts exact origins and refuses an empty list, a wildcard and a non-string', () => {
  assert.deepEqual(validateOrigins([origin, 'capacitor://localhost']), [origin, 'capacitor://localhost']);
  for (const bad of [[], ['https://*.example'], ['*'], [''], [1], 'https://wallet.example', null]) {
    assert.throws(() => validateOrigins(bad), /exact wallet origins/, JSON.stringify(bad));
  }
});

test('passes a ready service that reports the revision, allows the wallet origin, refuses a foreign one and routes', async () => {
  const { calls, fetchImpl } = fixture();
  const result = await checkDeployment({ ...options, fetchImpl });
  assert.deepEqual(result, { endpoint: 'https://evm-relay.example' });
  assert.deepEqual(calls, [
    'GET /healthz',
    'OPTIONS /v1/relay',
    'GET /healthz',
    'GET /v1/account',
    'POST /v1/quote',
    'GET /admin/api/overview',
    'GET /admin/'
  ]);
});

test('fails when the dashboard is off but the API route answers 401', async () => {
  const { fetchImpl } = fixture({ dashboard: () => dashboardOn() });
  assert.equal(dashboardMode({ hostname: '', endpoint }), 'off');
  await assert.rejects(
    checkDeployment({ ...options, fetchImpl }),
    /does not answer 404 not_found on \/admin\/api\/overview while the dashboard is off$/
  );
});

test('passes a deduct service whose quote route refuses the empty body', async () => {
  const { fetchImpl } = fixture({ quote: () => quoteRefused('invalid_request') });
  assert.deepEqual(await checkDeployment({ ...options, fetchImpl }), { endpoint: 'https://evm-relay.example' });
});

for (const [name, answer] of [
  [
    'answers 503 because the config does not parse',
    () =>
      Response.json(
        { error: 'service_unavailable', message: 'The service is not configured.' },
        { status: 503, headers: { ...noStore, 'Access-Control-Allow-Origin': origin } }
      )
  ],
  [
    'answers 404 because the route is missing',
    () =>
      Response.json(
        { error: 'not_found', message: 'The route does not exist.' },
        { status: 404, headers: { ...noStore, 'Access-Control-Allow-Origin': origin } }
      )
  ],
  ['answers 400 with another error code', () => quoteRefused('unsupported_chain')],
  ['answers 400 with a body that is not JSON', () => new Response('bad', { status: 400, headers: { ...noStore } })],
  ['omits the allow-origin header', () => quoteRefused('fee_not_needed', { 'Access-Control-Allow-Origin': null })],
  ['is cacheable', () => quoteRefused('fee_not_needed', { 'Cache-Control': null })]
]) {
  test(`fails when the quote route ${name}`, async () => {
    const { fetchImpl } = fixture({ quote: answer });
    await assert.rejects(checkDeployment({ ...options, fetchImpl }), /route a quote/);
  });
}

test('refuses empty or wildcard origins before any request', async () => {
  const { calls, fetchImpl } = fixture();
  await assert.rejects(checkDeployment({ ...options, origins: [], fetchImpl }), /exact wallet origins/);
  await assert.rejects(
    checkDeployment({ ...options, origins: ['https://*.example'], fetchImpl }),
    /exact wallet origins/
  );
  assert.deepEqual(calls, []);
});

test('refuses an http endpoint before any request', async () => {
  const { calls, fetchImpl } = fixture();
  await assert.rejects(checkDeployment({ ...options, endpoint: 'http://evm-relay.example', fetchImpl }), /HTTPS/);
  assert.deepEqual(calls, []);
});

test('fails when the service is not ready', async () => {
  const { fetchImpl } = fixture({ health: () => health({ ok: false, revision: 'release-sha' }, 503) });
  await assert.rejects(checkDeployment({ ...options, fetchImpl }), /not ready/);
});

test('fails when the service reports another revision', async () => {
  const { fetchImpl } = fixture({ health: () => health({ ok: true, revision: 'older-sha' }) });
  await assert.rejects(checkDeployment({ ...options, fetchImpl }), /release revision/);
});

test('fails when the health response is cacheable', async () => {
  const { fetchImpl } = fixture({
    health: () => Response.json({ ok: true, revision: 'release-sha' }, { status: 200 })
  });
  await assert.rejects(checkDeployment({ ...options, fetchImpl }), /not ready/);
});

test('fails when the health response is not JSON', async () => {
  const { fetchImpl } = fixture({ health: () => new Response('<html>', { status: 200 }) });
  await assert.rejects(checkDeployment({ ...options, fetchImpl }), /JSON response/);
});

test('retries the health check up to the limit, then stops', async () => {
  let attempts = 0;
  const { fetchImpl } = fixture({
    health: () => {
      attempts += 1;
      return attempts < 3 ? health({ ok: false, revision: 'release-sha' }, 503) : health();
    }
  });
  const result = await checkDeployment({ ...options, fetchImpl, healthAttempts: 3 });
  assert.equal(result.endpoint, 'https://evm-relay.example');
  assert.equal(attempts, 3);
  await assert.rejects(checkDeployment({ ...options, fetchImpl, healthAttempts: 0 }), /retry limit/);
});

test('fails when the preflight refuses the wallet origin', async () => {
  const { fetchImpl } = fixture({ preflight: () => forbidden() });
  await assert.rejects(checkDeployment({ ...options, fetchImpl }), /configured wallet origin/);
});

test('fails when the preflight answers for another origin', async () => {
  const { fetchImpl } = fixture({
    preflight: () => preflightOk({ 'Access-Control-Allow-Origin': 'https://other.example' })
  });
  await assert.rejects(checkDeployment({ ...options, fetchImpl }), /configured wallet origin/);
});

for (const [name, headers] of [
  ['omits Vary', { Vary: null }],
  ['omits Access-Control-Allow-Headers', { 'Access-Control-Allow-Headers': null }],
  ['does not allow content-type', { 'Access-Control-Allow-Headers': 'authorization' }],
  ['allows only a lookalike header', { 'Access-Control-Allow-Headers': 'x-content-type' }],
  ['omits Access-Control-Allow-Methods', { 'Access-Control-Allow-Methods': null }],
  ['does not allow POST', { 'Access-Control-Allow-Methods': 'GET' }],
  ['does not allow GET', { 'Access-Control-Allow-Methods': 'POST' }],
  ['allows only a lookalike method', { 'Access-Control-Allow-Methods': 'GETS, POST' }]
]) {
  test(`fails when the preflight ${name}`, async () => {
    const { fetchImpl } = fixture({ preflight: () => preflightOk(headers) });
    await assert.rejects(checkDeployment({ ...options, fetchImpl }), /configured wallet origin/);
  });
}

test('passes a preflight whose lists are reordered, spaced and in mixed case', async () => {
  const { fetchImpl } = fixture({
    preflight: () =>
      preflightOk({
        'Access-Control-Allow-Methods': 'POST ,GET',
        'Access-Control-Allow-Headers': ' Content-Type '
      })
  });
  assert.deepEqual(await checkDeployment({ ...options, fetchImpl }), { endpoint: 'https://evm-relay.example' });
});

test('fails when a foreign origin is accepted', async () => {
  const { fetchImpl } = fixture({ foreign: () => health() });
  await assert.rejects(checkDeployment({ ...options, fetchImpl }), /not configured/);
});

test('fails when a foreign origin gets 403 with an allow-origin header', async () => {
  const { fetchImpl } = fixture({
    foreign: () =>
      Response.json(
        { error: 'origin_not_allowed', message: 'The origin is not allowed.' },
        { status: 403, headers: { 'Access-Control-Allow-Origin': 'https://evm-relay-probe.invalid' } }
      )
  });
  await assert.rejects(checkDeployment({ ...options, fetchImpl }), /not configured/);
});

for (const [name, answer] of [
  [
    'answers 503 because the config does not parse',
    () =>
      Response.json(
        { error: 'service_unavailable', message: 'The service is not configured.' },
        { status: 503, headers: { ...noStore, 'Access-Control-Allow-Origin': origin } }
      )
  ],
  [
    'answers 404 because the route is missing',
    () =>
      Response.json(
        { error: 'not_found', message: 'The route does not exist.' },
        { status: 404, headers: { ...noStore, 'Access-Control-Allow-Origin': origin } }
      )
  ],
  [
    'answers 400 with another error code',
    () =>
      Response.json(
        { error: 'unsupported_chain', message: 'The chain is not supported.' },
        { status: 400, headers: { ...noStore, 'Access-Control-Allow-Origin': origin } }
      )
  ],
  ['answers 400 with a body that is not JSON', () => new Response('bad', { status: 400, headers: { ...noStore } })],
  ['omits the allow-origin header', () => accountInvalid({ 'Access-Control-Allow-Origin': null })],
  ['is cacheable', () => accountInvalid({ 'Cache-Control': null })]
]) {
  test(`fails when the account read ${name}`, async () => {
    const { fetchImpl } = fixture({ account: answer });
    await assert.rejects(checkDeployment({ ...options, fetchImpl }), /account read/);
  });
}

// The dashboard while it is on (src/admin/gate.ts and src/admin/google.ts).
const GOOGLE_CLIENT_ID = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
const ADMIN_HOST = 'relay-admin.miden.example';
const ADMIN_ORIGIN = `https://${ADMIN_HOST}`;
const SIGNIN_COOKIE = '__Host-relay_signin=payload.mac; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600';
const PKCE_STATE = 'state-value-never-printed';
const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

/** The redirect of `/admin/` with no session. */
const signinRedirect = () => new Response(null, { status: 302, headers: { Location: '/admin/signin', ...noStore } });
/** The sign-in page: a static file with the page CSP. An override replaces or, with null, drops a header. */
const signinPage = (overrides = {}) => {
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'",
    'Cache-Control': 'private, no-cache',
    ...overrides
  };
  for (const [name, value] of Object.entries(headers)) if (value === null) delete headers[name];
  return new Response('<!doctype html>', { status: 200, headers });
};
/** The answer of `/admin/auth/login`: the redirect to Google and the sign-in cookie. */
const googleLogin = (origin, { query = {}, base = GOOGLE_AUTHORIZE_URL, cookie = true } = {}) => {
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: `${origin}/admin/auth/callback`,
    response_type: 'code',
    scope: 'openid email',
    state: PKCE_STATE,
    nonce: 'nonce-value',
    code_challenge: 'challenge-value',
    code_challenge_method: 'S256',
    hd: 'miden.team',
    prompt: 'select_account',
    ...query
  });
  const headers = new Headers({ Location: `${base}?${params}`, 'Cache-Control': 'private, no-store' });
  if (cookie) headers.append('Set-Cookie', SIGNIN_COOKIE);
  return new Response(null, { status: 302, headers });
};
/**
 * A fake gate whose ADMIN_ORIGIN is `adminOrigin`. On another origin each dashboard path
 * answers `404 not_found`. Each override replaces the answer of one path: `root`, `overview`, `signin`, `login` on the
 * dashboard origin, and `foreign` on the other origin.
 */
const googleGate =
  (adminOrigin, overrides = {}) =>
  (pathname, requestOrigin) => {
    if (requestOrigin !== adminOrigin) return overrides.foreign?.(pathname) ?? dashboardAnswer();
    switch (pathname) {
      case '/admin/':
        return overrides.root?.() ?? signinRedirect();
      case '/admin/api/overview':
        return overrides.overview?.() ?? dashboardOn();
      case '/admin/signin':
        return overrides.signin?.() ?? signinPage();
      case '/admin/auth/login':
        return overrides.login?.() ?? googleLogin(adminOrigin);
      default:
        throw new Error(`Unexpected dashboard path ${pathname}`);
    }
  };

/** The probe options and the fake Worker with the dashboard on in one mode. */
const googleCase = (mode, overrides = {}) => {
  const adminHostname = mode === 'custom-domain' ? ADMIN_HOST : 'evm-relay.example';
  const dashboardOrigin = `https://${adminHostname}`;
  const { calls, fetchImpl } = fixture({ dashboard: googleGate(dashboardOrigin, overrides) }, dashboardOrigin);
  assert.equal(dashboardMode({ hostname: adminHostname, endpoint }), mode);
  const probe = { ...options, admin: mode, adminHostname, googleClientId: GOOGLE_CLIENT_ID, fetchImpl };
  return { calls, probe };
};

test('google at a custom domain: passes, reads the dashboard origin, and the workers.dev URL answers 404', async () => {
  const { calls, probe } = googleCase('custom-domain');
  assert.deepEqual(await checkDeployment(probe), { endpoint: 'https://evm-relay.example' });
  assert.deepEqual(calls, [
    'GET /healthz',
    'OPTIONS /v1/relay',
    'GET /healthz',
    'GET /v1/account',
    'POST /v1/quote',
    `GET ${ADMIN_ORIGIN}/admin/`,
    `GET ${ADMIN_ORIGIN}/admin/api/overview`,
    `GET ${ADMIN_ORIGIN}/admin/signin`,
    `GET ${ADMIN_ORIGIN}/admin/auth/login`,
    'GET /admin/api/overview',
    'GET /admin/'
  ]);
});

test('google at the wallet URL: passes on the origin of EVM_RELAY_URL, with no workers.dev check', async () => {
  const { calls, probe } = googleCase('wallet-url');
  assert.deepEqual(await checkDeployment(probe), { endpoint: 'https://evm-relay.example' });
  assert.deepEqual(calls.slice(5), [
    'GET /admin/',
    'GET /admin/api/overview',
    'GET /admin/signin',
    'GET /admin/auth/login'
  ]);
});

const ROOT_FAILS = /does not redirect \/admin\/ to \/admin\/signin with no session$/;
const OVERVIEW_FAILS = /does not answer 401 unauthorized on \/admin\/api\/overview with no session$/;
const SIGNIN_FAILS = /does not serve the sign-in page \/admin\/signin as HTML with a Content-Security-Policy$/;
const loginFails = fault => new RegExp(`does not start the Google sign-in on /admin/auth/login: ${fault}$`);
for (const [name, overrides, message] of [
  ['/admin/ answers 200', { root: () => signinPage() }, ROOT_FAILS],
  [
    'the overview answers 200 with no session',
    { overview: () => Response.json({ chains: [] }, { status: 200, headers: { ...noStore } }) },
    OVERVIEW_FAILS
  ],
  ['the sign-in page has no CSP', { signin: () => signinPage({ 'Content-Security-Policy': null }) }, SIGNIN_FAILS],
  [
    'the login redirects to another host',
    { login: () => googleLogin(ADMIN_ORIGIN, { base: 'https://accounts.google.com.evil.example/o/oauth2/v2/auth' }) },
    loginFails('it does not redirect to https://accounts\\.google\\.com/o/oauth2/v2/auth')
  ],
  [
    'the login sends another client_id',
    { login: () => googleLogin(ADMIN_ORIGIN, { query: { client_id: 'other.apps.googleusercontent.com' } }) },
    loginFails('its client_id is not EVM_RELAY_GOOGLE_CLIENT_ID')
  ],
  [
    'the login sends the redirect URI of another origin',
    { login: () => googleLogin(endpoint) },
    loginFails('its redirect_uri is not /admin/auth/callback on the dashboard origin')
  ],
  [
    'the login uses the plain PKCE method',
    { login: () => googleLogin(ADMIN_ORIGIN, { query: { code_challenge_method: 'plain' } }) },
    loginFails('it does not ask for an authorization code with PKCE \\(S256\\)')
  ],
  [
    'the login sets no cookie',
    { login: () => googleLogin(ADMIN_ORIGIN, { cookie: false }) },
    loginFails('it sets no sign-in cookie')
  ]
]) {
  test(`google (custom-domain): fails when ${name}, and prints no Location and no cookie`, async () => {
    const { probe } = googleCase('custom-domain', overrides);
    await assert.rejects(checkDeployment(probe), error => {
      assert.match(error.message, message);
      for (const secret of [PKCE_STATE, 'payload.mac', 'challenge-value', 'nonce-value', 'client_id=']) {
        assert.ok(!error.message.includes(secret), error.message);
      }
      return true;
    });
  });
}

const WORKERS_DEV_FAILS = path =>
  new RegExp(
    `does not answer 404 not_found on ${path} of EVM_RELAY_URL: with a custom domain, the dashboard must answer only ` +
      'on EVM_RELAY_ADMIN_HOSTNAME$'
  );

for (const [name, foreign, path] of [
  ['answers 401 on the API', () => dashboardOn(), '/admin/api/overview'],
  ['serves the page', pathname => (pathname === '/admin/' ? signinPage() : dashboardAnswer()), '/admin/']
]) {
  test(`google (custom-domain): fails when the workers.dev URL ${name}`, async () => {
    const { probe } = googleCase('custom-domain', { foreign });
    await assert.rejects(checkDeployment(probe), WORKERS_DEV_FAILS(path));
  });
}

test('google: refuses a missing client id, a bad mode and a bad hostname before any request', async () => {
  const { calls, probe } = googleCase('custom-domain');
  await assert.rejects(checkDeployment({ ...probe, googleClientId: '' }), /Set EVM_RELAY_GOOGLE_CLIENT_ID/);
  await assert.rejects(checkDeployment({ ...probe, admin: true }), /Invalid dashboard mode/);
  for (const adminHostname of [null, `${ADMIN_HOST}:8443`]) {
    await assert.rejects(checkDeployment({ ...probe, adminHostname }), /EVM_RELAY_ADMIN_HOSTNAME must be a bare/);
  }
  assert.deepEqual(calls, []);
});
