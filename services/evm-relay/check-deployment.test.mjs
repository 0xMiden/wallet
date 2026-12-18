import assert from 'node:assert/strict';
import test from 'node:test';

import {
  accessHostOf,
  checkDeployment,
  dashboardMode,
  dashboardProvider,
  validateEndpoint,
  validateOrigins
} from './check-deployment.mjs';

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

/** The answer of a dashboard path with no token: off (src/router.ts, unknown route) or on (src/admin/gate.ts). */
const dashboardAnswer = (status = 404, error = 'not_found', overrides = {}) => {
  const headers = { ...noStore, Vary: 'Origin', ...overrides };
  for (const [name, value] of Object.entries(headers)) if (value === null) delete headers[name];
  return Response.json({ error, message: 'The route does not exist.' }, { status, headers });
};
const dashboardOn = (overrides = {}) =>
  dashboardAnswer(401, 'unauthorized', { Vary: null, 'X-Frame-Options': 'DENY', ...overrides });
/** The redirect of Cloudflare Access to its login page, for a request with no token. */
const accessRedirect = (host = 'miden.cloudflareaccess.com', status = 302) =>
  new Response(null, {
    status,
    headers: { Location: `https://${host}/cdn-cgi/access/login/evm-relay.example?kid=x&redirect_url=%2Fadmin%2F` }
  });

/**
 * A fake Worker. Each override replaces one answer. With `manual`, the probe must read the redirects of `/healthz` and
 * of the dashboard paths itself (the wallet-url mode of the access provider); with `manualAdmin`, only those of the
 * dashboard paths (the google provider). Every other request refuses a redirect. `dashboardOrigin` is a second origin
 * that serves only dashboard paths (the custom domain of the google provider). A call on that origin is logged with it.
 */
const fixture = (overrides = {}, { manual = false, manualAdmin = false, dashboardOrigin = null } = {}) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const target = new URL(url);
    const isAdmin = target.pathname.startsWith('/admin/');
    calls.push(`${init.method} ${target.origin === endpoint ? '' : target.origin}${target.pathname}${target.search}`);
    assert.ok(target.origin === endpoint || (target.origin === dashboardOrigin && isAdmin), url);
    assert.equal(init.cache, 'no-store');
    const readsRedirect =
      init.method === 'GET' &&
      init.headers?.Origin === undefined &&
      ((manual && (target.pathname === '/healthz' || isAdmin)) || (manualAdmin && isAdmin));
    assert.equal(init.redirect, readsRedirect ? 'manual' : 'error');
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
        // The probe sends no token, no cookie and no origin.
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
  assert.deepEqual(result, { endpoint: 'https://evm-relay.example', notices: [] });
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

test('passes a service whose dashboard is on and refuses both dashboard paths with no token', async () => {
  const { fetchImpl } = fixture({ dashboard: () => dashboardOn() });
  assert.deepEqual(await checkDeployment({ ...options, admin: 'custom-domain', fetchImpl }), {
    endpoint: 'https://evm-relay.example',
    notices: []
  });
});

for (const [name, on, answer, path] of [
  ['the dashboard is off but the API route answers 401', false, () => dashboardOn(), '/admin/api/overview'],
  ['the dashboard is on but the API route answers 404', true, () => dashboardAnswer(), '/admin/api/overview'],
  [
    'the dashboard is on at a custom domain but the API route redirects to Access',
    true,
    () => accessRedirect(),
    '/admin/api/overview'
  ],
  [
    'the dashboard is on but the page is served without a token',
    true,
    pathname =>
      pathname === '/admin/'
        ? new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
        : dashboardOn(),
    '/admin/'
  ],
  [
    'the dashboard API answers 200 with no token',
    true,
    () => Response.json({ operator: 'x' }, { status: 200, headers: { ...noStore } }),
    '/admin/api/overview'
  ],
  [
    'the dashboard answers 404 with a CORS header',
    false,
    () => dashboardAnswer(404, 'not_found', { 'Access-Control-Allow-Origin': origin }),
    '/admin/api/overview'
  ],
  ['the dashboard 401 is cacheable', true, () => dashboardOn({ 'Cache-Control': null }), '/admin/api/overview'],
  [
    'the dashboard answers 404 with a body that is not JSON',
    false,
    () => new Response('nope', { status: 404, headers: { ...noStore } }),
    '/admin/api/overview'
  ]
]) {
  test(`fails when ${name}`, async () => {
    const { fetchImpl } = fixture({ dashboard: answer });
    await assert.rejects(
      checkDeployment({ ...options, admin: on ? 'custom-domain' : 'off', fetchImpl }),
      new RegExp(`answer ${on ? '401 unauthorized' : '404 not_found'} on ${path} with no token`)
    );
  });
}

test('reads the dashboard mode from the hostname and the wallet URL', () => {
  assert.equal(dashboardMode({ hostname: undefined, endpoint }), 'off');
  assert.equal(dashboardMode({ hostname: '', endpoint }), 'off');
  assert.equal(dashboardMode({ hostname: 'relay-admin.miden.example', endpoint }), 'custom-domain');
  assert.equal(dashboardMode({ hostname: 'evm-relay.example', endpoint }), 'wallet-url');
  assert.equal(
    dashboardMode({
      hostname: 'miden-evm-relay.team.workers.dev',
      endpoint: 'https://miden-evm-relay.team.workers.dev'
    }),
    'wallet-url'
  );
});

test('reads the Access team host, and refuses a team domain that is not https://<team>.cloudflareaccess.com', () => {
  assert.equal(accessHostOf(undefined), null);
  assert.equal(accessHostOf(''), null);
  assert.equal(accessHostOf('https://miden.cloudflareaccess.com'), 'miden.cloudflareaccess.com');
  for (const bad of [
    'https://miden.cloudflareaccess.com/',
    'https://Miden.cloudflareaccess.com',
    'http://miden.cloudflareaccess.com',
    'https://a.b.cloudflareaccess.com',
    'https://miden.cloudflareaccess.com.evil.example',
    'miden.cloudflareaccess.com'
  ]) {
    assert.throws(() => accessHostOf(bad), /EVM_RELAY_ACCESS_TEAM_DOMAIN must be https:\/\//, bad);
  }
});

test('refuses an unknown dashboard mode before any request', async () => {
  const { calls, fetchImpl } = fixture();
  await assert.rejects(checkDeployment({ ...options, admin: true, fetchImpl }), /Invalid dashboard mode/);
  assert.deepEqual(calls, []);
});

const walletUrl = { ...options, admin: 'wallet-url' };

test('wallet URL: passes a 401 of the Worker on both paths, with a notice that Access is missing', async () => {
  const { calls, fetchImpl } = fixture({ dashboard: () => dashboardOn() }, { manual: true });
  const result = await checkDeployment({ ...walletUrl, fetchImpl });
  assert.equal(result.endpoint, 'https://evm-relay.example');
  assert.equal(result.notices.length, 1);
  assert.match(
    result.notices[0],
    /^Cloudflare Access does not protect \/admin\/api\/overview and \/admin\/ yet\. .* no operator can sign in\./
  );
  assert.deepEqual(calls.slice(-2), ['GET /admin/api/overview', 'GET /admin/']);
});

test('wallet URL: passes an Access redirect on both paths, with no notice', async () => {
  for (const status of [301, 302, 303, 307]) {
    const { fetchImpl } = fixture({ dashboard: () => accessRedirect(undefined, status) }, { manual: true });
    assert.deepEqual(await checkDeployment({ ...walletUrl, fetchImpl }), {
      endpoint: 'https://evm-relay.example',
      notices: []
    });
    // With the team domain, the redirect must go to that team.
    assert.deepEqual(
      await checkDeployment({ ...walletUrl, accessTeamDomain: 'https://miden.cloudflareaccess.com', fetchImpl }),
      { endpoint: 'https://evm-relay.example', notices: [] }
    );
  }
});

test('wallet URL: names only the path that Access does not protect', async () => {
  const { fetchImpl } = fixture(
    { dashboard: pathname => (pathname === '/admin/' ? accessRedirect() : dashboardOn()) },
    { manual: true }
  );
  const { notices } = await checkDeployment({ ...walletUrl, fetchImpl });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Cloudflare Access does not protect \/admin\/api\/overview yet\./);
});

test('wallet URL: refuses a bad team domain before any request', async () => {
  const { calls, fetchImpl } = fixture({}, { manual: true });
  await assert.rejects(
    checkDeployment({ ...walletUrl, accessTeamDomain: 'https://miden.cloudflareaccess.com/', fetchImpl }),
    /EVM_RELAY_ACCESS_TEAM_DOMAIN must be https:\/\//
  );
  assert.deepEqual(calls, []);
});

for (const [name, answer, teamDomain, message] of [
  [
    'answers 200 with no token',
    () => Response.json({ operator: 'x' }, { status: 200, headers: { ...noStore } }),
    null,
    /does not answer 401 unauthorized or a redirect to Cloudflare Access on \/admin\/api\/overview with no token/
  ],
  [
    'serves the page with no token',
    pathname =>
      pathname === '/admin/'
        ? new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
        : accessRedirect(),
    null,
    /does not answer 401 unauthorized or a redirect to Cloudflare Access on \/admin\/ with no token/
  ],
  [
    'answers 404 because the dashboard is off',
    () => dashboardAnswer(),
    null,
    /^Error: Deployed service answers 404 on \/admin\/api\/overview: the dashboard is off, but EVM_RELAY_ADMIN_HOSTNAME/
  ],
  [
    'answers a cacheable 401',
    () => dashboardOn({ 'Cache-Control': null }),
    null,
    /does not answer 401 unauthorized or a redirect/
  ],
  ['answers 403', () => dashboardAnswer(403, 'forbidden'), null, /does not answer 401 unauthorized or a redirect/],
  [
    'redirects to a host that is not Access',
    () => accessRedirect('login.evil.example'),
    null,
    /does not answer 401 unauthorized or a redirect/
  ],
  [
    'redirects to the Access login of another team',
    () => accessRedirect('other.cloudflareaccess.com'),
    'https://miden.cloudflareaccess.com',
    /does not answer 401 unauthorized or a redirect/
  ],
  [
    'redirects to Access with status 308',
    () => accessRedirect(undefined, 308),
    null,
    /does not answer 401 unauthorized or a redirect/
  ]
]) {
  test(`wallet URL: fails when the dashboard ${name}`, async () => {
    const { fetchImpl } = fixture({ dashboard: answer }, { manual: true });
    await assert.rejects(checkDeployment({ ...walletUrl, accessTeamDomain: teamDomain, fetchImpl }), message);
  });
}

test('wallet URL: says that Access must cover only /admin when /healthz redirects to the Access login', async () => {
  const { calls, fetchImpl } = fixture({ health: () => accessRedirect() }, { manual: true });
  await assert.rejects(
    checkDeployment({ ...walletUrl, fetchImpl }),
    /^Error: Cloudflare Access protects the whole hostname of EVM_RELAY_URL: .* to the path \/admin$/
  );
  assert.deepEqual(calls, ['GET /healthz']);
});

test('wallet URL: a /healthz redirect to another host keeps the usual health failure', async () => {
  const { fetchImpl } = fixture({ health: () => accessRedirect('login.evil.example') }, { manual: true });
  await assert.rejects(checkDeployment({ ...walletUrl, fetchImpl }), /did not return a JSON response/);
});

test('passes a deduct service whose quote route refuses the empty body', async () => {
  const { fetchImpl } = fixture({ quote: () => quoteRefused('invalid_request') });
  assert.deepEqual(await checkDeployment({ ...options, fetchImpl }), {
    endpoint: 'https://evm-relay.example',
    notices: []
  });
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
  assert.deepEqual(await checkDeployment({ ...options, fetchImpl }), {
    endpoint: 'https://evm-relay.example',
    notices: []
  });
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

// The google provider (src/admin/gate.ts and src/admin/google.ts).
const GOOGLE_CLIENT_ID = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
const ADMIN_HOST = 'relay-admin.miden.example';
const ADMIN_ORIGIN = `https://${ADMIN_HOST}`;
const SIGNIN_COOKIE = '__Host-relay_signin=payload.mac; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600';
const PKCE_STATE = 'state-value-never-printed';
const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

/** The redirect of `/admin/` with no session. */
const signinRedirect = (location = '/admin/signin', status = 302) =>
  new Response(null, { status, headers: { Location: location, 'Cache-Control': 'private, no-store' } });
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
 * A fake gate of the google provider whose ADMIN_ORIGIN is `adminOrigin`. On another origin each dashboard path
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

/** The probe options and the fake Worker of the google provider in one mode. */
const googleCase = (mode, overrides = {}) => {
  const customDomain = mode === 'custom-domain';
  const adminOrigin = customDomain ? ADMIN_ORIGIN : endpoint;
  const { calls, fetchImpl } = fixture(
    { dashboard: googleGate(adminOrigin, overrides) },
    { manualAdmin: true, dashboardOrigin: customDomain ? ADMIN_ORIGIN : null }
  );
  const probe = {
    ...options,
    admin: mode,
    adminProvider: 'google',
    adminHostname: customDomain ? ADMIN_HOST : 'evm-relay.example',
    googleClientId: GOOGLE_CLIENT_ID,
    fetchImpl
  };
  return { calls, probe };
};

test('reads the dashboard provider from EVM_RELAY_GOOGLE_CLIENT_ID', () => {
  assert.equal(dashboardProvider(undefined), 'access');
  assert.equal(dashboardProvider(''), 'access');
  assert.equal(dashboardProvider(GOOGLE_CLIENT_ID), 'google');
});

test('google at a custom domain: passes, reads the dashboard origin, and the workers.dev URL answers 404', async () => {
  const { calls, probe } = googleCase('custom-domain');
  assert.deepEqual(await checkDeployment(probe), { endpoint: 'https://evm-relay.example', notices: [] });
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
  assert.deepEqual(await checkDeployment(probe), { endpoint: 'https://evm-relay.example', notices: [] });
  assert.deepEqual(calls.slice(5), [
    'GET /admin/',
    'GET /admin/api/overview',
    'GET /admin/signin',
    'GET /admin/auth/login'
  ]);
  // The access-only reads stay off: the /healthz read refuses a redirect (the fixture checks it).
  assert.equal(calls[0], 'GET /healthz');
});

const ROOT_FAILS = /does not redirect \/admin\/ to \/admin\/signin with no session$/;
const OVERVIEW_FAILS = /does not answer 401 unauthorized on \/admin\/api\/overview with no session$/;
const SIGNIN_FAILS = /does not serve the sign-in page \/admin\/signin as HTML with a Content-Security-Policy$/;
const loginFails = fault => new RegExp(`does not start the Google sign-in on /admin/auth/login: ${fault}$`);
const NOT_GOOGLE = loginFails('it does not redirect to https://accounts\\.google\\.com/o/oauth2/v2/auth');

for (const mode of ['custom-domain', 'wallet-url']) {
  const origin = mode === 'custom-domain' ? ADMIN_ORIGIN : endpoint;
  for (const [name, overrides, message] of [
    ['/admin/ answers 200', { root: () => signinPage() }, ROOT_FAILS],
    ['/admin/ redirects to another path', { root: () => signinRedirect('/admin/') }, ROOT_FAILS],
    [
      '/admin/ redirects to another host',
      { root: () => signinRedirect('https://evil.example/admin/signin') },
      ROOT_FAILS
    ],
    ['/admin/ redirects with 301', { root: () => signinRedirect('/admin/signin', 301) }, ROOT_FAILS],
    [
      'the overview answers 200 with no session',
      { overview: () => Response.json({ chains: [] }, { status: 200, headers: { ...noStore } }) },
      OVERVIEW_FAILS
    ],
    ['the overview answers 404', { overview: () => dashboardAnswer() }, OVERVIEW_FAILS],
    ['the overview 401 is cacheable', { overview: () => dashboardOn({ 'Cache-Control': null }) }, OVERVIEW_FAILS],
    ['the sign-in page is missing', { signin: () => dashboardAnswer() }, SIGNIN_FAILS],
    ['the sign-in page has no CSP', { signin: () => signinPage({ 'Content-Security-Policy': null }) }, SIGNIN_FAILS],
    ['the sign-in page is not HTML', { signin: () => signinPage({ 'Content-Type': 'text/plain' }) }, SIGNIN_FAILS],
    ['the login does not redirect', { login: () => signinPage() }, loginFails('it does not answer 302')],
    [
      'the login redirect is relative',
      { login: () => signinRedirect('/o/oauth2/v2/auth?client_id=x') },
      loginFails('its Location is not an absolute URL')
    ],
    [
      'the login redirects to another host',
      { login: () => googleLogin(origin, { base: 'https://accounts.google.com.evil.example/o/oauth2/v2/auth' }) },
      NOT_GOOGLE
    ],
    [
      'the login redirects over http',
      { login: () => googleLogin(origin, { base: 'http://accounts.google.com/o/oauth2/v2/auth' }) },
      NOT_GOOGLE
    ],
    [
      'the login redirects to another path of Google',
      { login: () => googleLogin(origin, { base: 'https://accounts.google.com/other' }) },
      NOT_GOOGLE
    ],
    [
      'the login sends another client_id',
      { login: () => googleLogin(origin, { query: { client_id: 'other.apps.googleusercontent.com' } }) },
      loginFails('its client_id is not EVM_RELAY_GOOGLE_CLIENT_ID')
    ],
    [
      'the login sends the redirect URI of another origin',
      {
        login: () =>
          googleLogin(origin, {
            query: { redirect_uri: 'https://miden-evm-relay.team.workers.dev/admin/auth/callback' }
          })
      },
      loginFails('its redirect_uri is not /admin/auth/callback on the dashboard origin')
    ],
    [
      'the login sends another redirect path',
      { login: () => googleLogin(origin, { query: { redirect_uri: `${origin}/admin/` } }) },
      loginFails('its redirect_uri is not /admin/auth/callback on the dashboard origin')
    ],
    [
      'the login asks for a token',
      { login: () => googleLogin(origin, { query: { response_type: 'token' } }) },
      loginFails('it does not ask for an authorization code with PKCE \\(S256\\)')
    ],
    [
      'the login uses the plain PKCE method',
      { login: () => googleLogin(origin, { query: { code_challenge_method: 'plain' } }) },
      loginFails('it does not ask for an authorization code with PKCE \\(S256\\)')
    ],
    [
      'the login sets no cookie',
      { login: () => googleLogin(origin, { cookie: false }) },
      loginFails('it sets no sign-in cookie')
    ]
  ]) {
    test(`google (${mode}): fails when ${name}, and prints no Location and no cookie`, async () => {
      const { probe } = googleCase(mode, overrides);
      await assert.rejects(checkDeployment(probe), error => {
        assert.match(error.message, message);
        for (const secret of [PKCE_STATE, 'payload.mac', 'challenge-value', 'nonce-value', 'client_id=']) {
          assert.ok(!error.message.includes(secret), error.message);
        }
        return true;
      });
    });
  }
}

const WORKERS_DEV_FAILS = path =>
  new RegExp(
    `does not answer 404 not_found on ${path} of EVM_RELAY_URL: with Google sign-in at a custom domain, the ` +
      'dashboard must answer only on EVM_RELAY_ADMIN_HOSTNAME$'
  );

for (const [name, foreign, path] of [
  ['answers 401 on the API', () => dashboardOn(), '/admin/api/overview'],
  [
    'serves the page',
    pathname => (pathname === '/admin/' ? signinPage() : dashboardAnswer()),
    '/admin/'
  ],
  [
    'redirects the page to the sign-in',
    pathname => (pathname === '/admin/' ? signinRedirect() : dashboardAnswer()),
    '/admin/'
  ],
  [
    'answers 200 on the API',
    () => Response.json({ chains: [] }, { status: 200, headers: { ...noStore } }),
    '/admin/api/overview'
  ],
  [
    'answers 404 with a CORS header',
    () => dashboardAnswer(404, 'not_found', { 'Access-Control-Allow-Origin': origin }),
    '/admin/api/overview'
  ]
]) {
  test(`google (custom-domain): fails when the workers.dev URL ${name}`, async () => {
    const { probe } = googleCase('custom-domain', { foreign });
    await assert.rejects(checkDeployment(probe), WORKERS_DEV_FAILS(path));
  });
}

test('google: refuses a missing client id, a bad provider and a bad hostname before any request', async () => {
  const { calls, probe } = googleCase('custom-domain');
  for (const googleClientId of [null, '']) {
    await assert.rejects(
      checkDeployment({ ...probe, googleClientId }),
      /^Error: Set EVM_RELAY_GOOGLE_CLIENT_ID for the probe of the Google sign-in$/
    );
  }
  await assert.rejects(checkDeployment({ ...probe, adminProvider: 'other' }), /Invalid dashboard provider/);
  for (const adminHostname of [null, '', 'https://relay-admin.miden.example', `${ADMIN_HOST}:8443`, 'Relay.example']) {
    await assert.rejects(
      checkDeployment({ ...probe, adminHostname }),
      /EVM_RELAY_ADMIN_HOSTNAME must be a bare lower-case hostname/
    );
  }
  assert.deepEqual(calls, []);
});

test('google: the dashboard off ignores the provider and expects 404', async () => {
  const { fetchImpl } = fixture();
  const off = { ...options, admin: 'off', adminProvider: 'google', googleClientId: GOOGLE_CLIENT_ID, fetchImpl };
  assert.deepEqual(await checkDeployment(off), { endpoint: 'https://evm-relay.example', notices: [] });
});
