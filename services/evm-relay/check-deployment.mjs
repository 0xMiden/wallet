// Post-deploy probe of the evm-relay Worker. The deploy workflow runs it after `wrangler deploy`. It checks that the
// deployed revision answers `/healthz`, that a configured wallet origin passes the CORS preflight, that an unknown
// origin is refused, that `GET /v1/account` with no query answers `400 invalid_request`, and that `POST /v1/quote`
// with the body `{}` answers `400 fee_not_needed` (sponsor mode) or `400 invalid_request` (deduct mode). These two
// requests prove that the router and the config are live, and they read no chain and ask no price source. Last, it
// reads the dashboard paths with no token and no cookie, never `200` on a path that needs a sign-in:
// - off: `404 not_found`.
// - `access` provider at a custom domain: `401 unauthorized` on the workers.dev URL. At the wallet URL, a path can also
//   answer with a redirect to the Access login: then an Access application protects the path.
// - `google` provider: on the dashboard origin, `/admin/` redirects to `/admin/signin`, the API answers
//   `401 unauthorized`, the sign-in page is HTML with a CSP, and `/admin/auth/login` redirects to Google with the
//   client id and the redirect URI and sets the sign-in cookie. At a custom domain, the workers.dev URL answers `404`.
// The probe sends no relay and writes no data. It never prints a Location header or a cookie.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FOREIGN_ORIGIN = 'https://evm-relay-probe.invalid';
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const noStore = response => /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('Cache-Control') ?? '');
/** The methods and the request headers the wallet sends to the relay (src/http.ts allows exactly these). */
const WALLET_METHODS = ['GET', 'POST'];
const WALLET_HEADERS = ['content-type'];
/** The answers of `POST /v1/quote` with the body `{}`: sponsor mode, then deduct mode. */
const QUOTE_PROBE_ERRORS = ['fee_not_needed', 'invalid_request'];
/** The dashboard paths that the probe reads with no token: an API route, and the page (a static file). */
const DASHBOARD_PROBE_PATHS = ['/admin/api/overview', '/admin/'];
/** The answer of a dashboard path with no token: off, the dashboard does not exist; on, the gate refuses. */
const DASHBOARD_OFF = { status: 404, error: 'not_found' };
const DASHBOARD_ON = { status: 401, error: 'unauthorized' };
/**
 * The dashboard modes: `off`; `custom-domain`, the dashboard has its own hostname and the probe reads the workers.dev
 * URL, which has no Access; `wallet-url`, the dashboard is on the host of EVM_RELAY_URL behind a path-scoped Access
 * application.
 */
export const DASHBOARD_MODES = ['off', 'custom-domain', 'wallet-url'];
/** The sign-in providers of the dashboard. */
export const DASHBOARD_PROVIDERS = ['access', 'google'];
/** The authorization endpoint of Google: the Location of `/admin/auth/login`. */
const GOOGLE_AUTHORIZE = { host: 'accounts.google.com', path: '/o/oauth2/v2/auth' };
/** The paths of the `google` provider (src/admin/google.ts). */
const SIGNIN_PATH = '/admin/signin';
const LOGIN_PATH = '/admin/auth/login';
const GOOGLE_CALLBACK_PATH = '/admin/auth/callback';
/** The redirect statuses of the Access login. */
const ACCESS_REDIRECT_STATUSES = [301, 302, 303, 307];
/** The host of an Access team domain: one label and `.cloudflareaccess.com`. */
const ACCESS_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/;

/** True when the comma-separated list holds every name as a whole token; header names ignore case. */
const allowsEvery = (list, names, ignoreCase) => {
  const tokens = new Set(
    (list ?? '')
      .split(',')
      .map(token => (ignoreCase ? token.trim().toLowerCase() : token.trim()))
      .filter(token => token.length > 0)
  );
  return names.every(name => tokens.has(name));
};

/** True when the Vary header names Origin. */
const variesByOrigin = response =>
  (response.headers.get('Vary') ?? '').split(',').some(value => value.trim().toLowerCase() === 'origin');

/**
 * The base URL the wallet-config document names as `relay.url`: https, no credentials, query, fragment or trailing
 * slash. Returns the base as a string with no trailing slash, so a path appends to it.
 */
export function validateEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Set a public HTTPS EVM relay base URL');
  }
  if (
    typeof value !== 'string' ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    value.endsWith('/')
  ) {
    throw new Error('EVM relay base URL must use HTTPS with no credentials, query, fragment or trailing slash');
  }
  return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
}

export function validateOrigins(origins) {
  if (
    !Array.isArray(origins) ||
    !origins.length ||
    origins.some(origin => typeof origin !== 'string' || !origin || origin.includes('*'))
  ) {
    throw new Error('Configure exact wallet origins before checking the service');
  }
  return origins;
}

/** Read a JSON body. Null when the body is not JSON. */
async function readBody(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * The dashboard mode from the deploy settings. The release check allows all four dashboard settings or none, so the
 * hostname alone says if the dashboard is on. A hostname equal to the host of the endpoint is the `wallet-url` mode.
 */
export function dashboardMode({ hostname, endpoint }) {
  if (!hostname) return 'off';
  return hostname === new URL(validateEndpoint(endpoint)).hostname ? 'wallet-url' : 'custom-domain';
}

/**
 * The sign-in provider from the deploy settings. The release check allows the settings of one provider only, so a set
 * EVM_RELAY_GOOGLE_CLIENT_ID says `google`; else the provider is `access`.
 */
export function dashboardProvider(googleClientId) {
  return googleClientId ? 'google' : 'access';
}

/**
 * The origin of the dashboard of the `google` provider (its ADMIN_ORIGIN): the origin of EVM_RELAY_URL in the
 * `wallet-url` mode, else `https://<EVM_RELAY_ADMIN_HOSTNAME>`.
 */
function googleDashboardOrigin(admin, base, hostname) {
  if (admin === 'wallet-url') return new URL(base).origin;
  let url;
  try {
    url = new URL(`https://${hostname}`);
  } catch {
    url = null;
  }
  if (typeof hostname !== 'string' || url === null || url.hostname !== hostname) {
    throw new Error('EVM_RELAY_ADMIN_HOSTNAME must be a bare lower-case hostname');
  }
  return url.origin;
}

/** The host of the Access team domain `https://<team>.cloudflareaccess.com`, or null when it is not given. */
export function accessHostOf(teamDomain) {
  if (!teamDomain) return null;
  let url;
  try {
    url = new URL(teamDomain);
  } catch {
    url = null;
  }
  if (url === null || url.protocol !== 'https:' || !ACCESS_HOST.test(url.hostname) || url.origin !== teamDomain) {
    throw new Error('EVM_RELAY_ACCESS_TEAM_DOMAIN must be https://<team>.cloudflareaccess.com with no path');
  }
  return url.hostname;
}

/**
 * True when the response is a redirect to the Access login: an https `Location` on the team host, or on any
 * `<team>.cloudflareaccess.com` host when the probe does not know the team (`accessHost` is null).
 */
function isAccessRedirect(response, accessHost) {
  if (!ACCESS_REDIRECT_STATUSES.includes(response.status)) return false;
  let location;
  try {
    location = new URL(response.headers.get('Location') ?? '');
  } catch {
    return false;
  }
  if (location.protocol !== 'https:' || location.port || location.username || location.password) return false;
  return accessHost === null ? ACCESS_HOST.test(location.hostname) : location.hostname === accessHost;
}

/** True when the dashboard answer is the expected JSON error, with no CORS header and no-store. */
const isDashboardError = (response, body, expected) =>
  response.status === expected.status &&
  record(body) &&
  body.error === expected.error &&
  response.headers.get('Access-Control-Allow-Origin') === null &&
  noStore(response);

export async function checkDeployment({
  endpoint,
  origins,
  revision,
  admin = 'off',
  adminProvider = 'access',
  adminHostname = null,
  googleClientId = null,
  accessTeamDomain = null,
  fetchImpl = fetch,
  healthAttempts = 1
}) {
  const base = validateEndpoint(endpoint);
  const allowed = validateOrigins(origins);
  if (!Number.isInteger(healthAttempts) || healthAttempts < 1 || healthAttempts > 10) {
    throw new Error('Invalid health retry limit');
  }
  if (!DASHBOARD_MODES.includes(admin)) throw new Error('Invalid dashboard mode');
  if (!DASHBOARD_PROVIDERS.includes(adminProvider)) throw new Error('Invalid dashboard provider');
  const google = admin !== 'off' && adminProvider === 'google';
  if (google && (typeof googleClientId !== 'string' || !googleClientId)) {
    throw new Error('Set EVM_RELAY_GOOGLE_CLIENT_ID for the probe of the Google sign-in');
  }
  const dashboardOrigin = google ? googleDashboardOrigin(admin, base, adminHostname) : null;
  // Only the wallet-url mode of the access provider reads the team domain: the other modes expect no Access answer.
  const walletUrl = admin === 'wallet-url' && !google;
  const accessHost = walletUrl ? accessHostOf(accessTeamDomain) : null;

  const requestAt = (url, init) =>
    fetchImpl(url, {
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(20_000),
      ...init
    });
  const request = (path, init) => requestAt(`${base}${path}`, init);

  // In the wallet-url mode the probe reads a redirect of /healthz, so it can tell an Access application on the whole
  // hostname from other failures.
  const healthInit = walletUrl ? { method: 'GET', redirect: 'manual' } : { method: 'GET' };
  for (let attempt = 1; ; attempt += 1) {
    try {
      let response;
      let body;
      try {
        response = await request('/healthz', healthInit);
      } catch {
        throw new Error('Deployment health did not return a JSON response');
      }
      if (walletUrl && isAccessRedirect(response, accessHost)) {
        throw new Error(
          'Cloudflare Access protects the whole hostname of EVM_RELAY_URL: /healthz redirects to the Access login. ' +
            'The wallet calls this hostname, so limit the Access application to the path /admin'
        );
      }
      try {
        body = await response.json();
      } catch {
        throw new Error('Deployment health did not return a JSON response');
      }
      if (!response.ok || !record(body) || body.ok !== true || !noStore(response)) {
        throw new Error('Deployed service is not ready');
      }
      if (revision && body.revision !== revision) {
        throw new Error('Deployed service does not report the requested release revision');
      }
      break;
    } catch (error) {
      if (attempt >= healthAttempts) throw error;
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
  }

  // The wallet reads with GET and sends a relay with POST and a JSON body.
  const preflight = await request('/v1/relay', {
    method: 'OPTIONS',
    headers: {
      Origin: allowed[0],
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type'
    }
  });
  const allowsMethods = allowsEvery(preflight.headers.get('Access-Control-Allow-Methods'), WALLET_METHODS, false);
  const allowsHeaders = allowsEvery(preflight.headers.get('Access-Control-Allow-Headers'), WALLET_HEADERS, true);
  if (
    preflight.status !== 204 ||
    preflight.headers.get('Access-Control-Allow-Origin') !== allowed[0] ||
    !variesByOrigin(preflight) ||
    !allowsMethods ||
    !allowsHeaders
  ) {
    throw new Error('Deployed service does not accept the configured wallet origin');
  }

  const foreign = await request('/healthz', { method: 'GET', headers: { Origin: FOREIGN_ORIGIN } });
  if (foreign.status !== 403 || foreign.headers.get('Access-Control-Allow-Origin') !== null) {
    throw new Error('Deployed service accepts an origin that is not configured');
  }

  // The account route parses the config before it checks the query, so a broken config answers 503 here.
  const account = await request('/v1/account', { method: 'GET', headers: { Origin: allowed[0] } });
  const accountBody = await readBody(account);
  if (
    account.status !== 400 ||
    !record(accountBody) ||
    accountBody.error !== 'invalid_request' ||
    account.headers.get('Access-Control-Allow-Origin') !== allowed[0] ||
    !noStore(account)
  ) {
    throw new Error('Deployed service does not route an account read with its config');
  }

  // The quote route parses the config and checks the gas mode before it reads the body: sponsor mode answers
  // fee_not_needed, deduct mode refuses the empty body. Both stop before a chain read and a price request.
  const quote = await request('/v1/quote', {
    method: 'POST',
    headers: { Origin: allowed[0], 'Content-Type': 'application/json' },
    body: '{}'
  });
  const quoteBody = await readBody(quote);
  if (
    quote.status !== 400 ||
    !record(quoteBody) ||
    !QUOTE_PROBE_ERRORS.includes(quoteBody.error) ||
    quote.headers.get('Access-Control-Allow-Origin') !== allowed[0] ||
    !noStore(quote)
  ) {
    throw new Error('Deployed service does not route a quote with its config');
  }

  // The operator dashboard on the public URL, with no Access token: an API route and a file of the page. Off, the
  // Worker answers 404 as for an unknown route. On at a custom domain, the gate answers 401: this proves that the
  // Worker runs before the static files and that the workers.dev URL, which has no Access in front of it, gives nothing
  // without a token. On at the wallet URL, see probeWalletUrlDashboard. The google provider: see probeGoogleDashboard.
  if (google) {
    const customDomain = admin === 'custom-domain';
    await probeGoogleDashboard({ requestAt, base, dashboardOrigin, googleClientId, customDomain });
    return { endpoint: base, notices: [] };
  }
  let notices = [];
  switch (admin) {
    case 'off':
    case 'custom-domain': {
      const expected = admin === 'off' ? DASHBOARD_OFF : DASHBOARD_ON;
      for (const path of DASHBOARD_PROBE_PATHS) {
        const response = await request(path, { method: 'GET' });
        if (!isDashboardError(response, await readBody(response), expected)) {
          throw new Error(
            `Deployed service does not answer ${expected.status} ${expected.error} on ${path} with no token`
          );
        }
      }
      break;
    }
    case 'wallet-url':
      notices = await probeWalletUrlDashboard(request, accessHost);
      break;
  }

  return { endpoint: base, notices };
}

/**
 * The dashboard on the host of EVM_RELAY_URL, with no token. Each path must answer with a redirect to the Access login
 * (an Access application protects the path), or `401 unauthorized` from the Worker (no Access application protects the
 * path yet, and the Worker still refuses). A 401 passes with a notice: no operator can sign in. Any other answer fails,
 * `200` and `404` too. Returns the notices.
 */
async function probeWalletUrlDashboard(request, accessHost) {
  const unprotected = [];
  for (const path of DASHBOARD_PROBE_PATHS) {
    const response = await request(path, { method: 'GET', redirect: 'manual' });
    if (isAccessRedirect(response, accessHost)) continue;
    const body = await readBody(response);
    switch (response.status) {
      case DASHBOARD_ON.status:
        if (isDashboardError(response, body, DASHBOARD_ON)) {
          unprotected.push(path);
          continue;
        }
        break;
      case DASHBOARD_OFF.status:
        throw new Error(
          `Deployed service answers 404 on ${path}: the dashboard is off, but EVM_RELAY_ADMIN_HOSTNAME is set`
        );
    }
    throw new Error(
      `Deployed service does not answer ${DASHBOARD_ON.status} ${DASHBOARD_ON.error} or a redirect to Cloudflare ` +
        `Access on ${path} with no token`
    );
  }
  if (!unprotected.length) return [];
  return [
    `Cloudflare Access does not protect ${unprotected.join(' and ')} yet. The Worker refuses each request with no ` +
      'token, so no operator can sign in. Add a self-hosted Access application for the path /admin of this hostname.'
  ];
}

/** True when the media type of the Content-Type header is `text/html`. */
const isHtml = response =>
  (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase() === 'text/html';

/**
 * The fault of the answer of `/admin/auth/login`, or null when it is the redirect to Google: `302`, a `Location` at the
 * authorization endpoint of Google with the client id, the redirect URI, `response_type=code` and PKCE S256, and a
 * `Set-Cookie` header (the sign-in cookie). The text names a setting, never the Location or the cookie.
 */
function googleLoginFault(response, clientId, redirectUri) {
  if (response.status !== 302) return 'it does not answer 302';
  let location;
  try {
    location = new URL(response.headers.get('Location') ?? '');
  } catch {
    return 'its Location is not an absolute URL';
  }
  const params = location.searchParams;
  switch (true) {
    case location.protocol !== 'https:':
    case location.host !== GOOGLE_AUTHORIZE.host:
    case location.pathname !== GOOGLE_AUTHORIZE.path:
    case location.username !== '' || location.password !== '':
      return `it does not redirect to https://${GOOGLE_AUTHORIZE.host}${GOOGLE_AUTHORIZE.path}`;
    case params.get('client_id') !== clientId:
      return 'its client_id is not EVM_RELAY_GOOGLE_CLIENT_ID';
    case params.get('redirect_uri') !== redirectUri:
      return `its redirect_uri is not ${GOOGLE_CALLBACK_PATH} on the dashboard origin`;
    case params.get('response_type') !== 'code':
    case params.get('code_challenge_method') !== 'S256':
    case !params.get('code_challenge'):
      return 'it does not ask for an authorization code with PKCE (S256)';
    case response.headers.get('Set-Cookie') === null:
      return 'it sets no sign-in cookie';
    default:
      return null;
  }
}

/**
 * The dashboard of the `google` provider, with no cookie and no redirect followed. On the dashboard origin: `/admin/`
 * redirects to `/admin/signin`, the API answers `401 unauthorized`, the sign-in page is HTML with a CSP, and
 * `/admin/auth/login` redirects to Google. In the `custom-domain` mode, the workers.dev URL (EVM_RELAY_URL) answers
 * `404 not_found` on the dashboard paths: the Worker serves the dashboard only on its ADMIN_ORIGIN.
 */
async function probeGoogleDashboard({ requestAt, base, dashboardOrigin, googleClientId, customDomain }) {
  const read = url => requestAt(url, { method: 'GET', redirect: 'manual' });

  const root = await read(`${dashboardOrigin}/admin/`);
  await root.body?.cancel();
  if (root.status !== 302 || root.headers.get('Location') !== SIGNIN_PATH) {
    throw new Error(`Deployed service does not redirect /admin/ to ${SIGNIN_PATH} with no session`);
  }

  const overview = await read(`${dashboardOrigin}/admin/api/overview`);
  if (!isDashboardError(overview, await readBody(overview), DASHBOARD_ON)) {
    throw new Error('Deployed service does not answer 401 unauthorized on /admin/api/overview with no session');
  }

  const signin = await read(`${dashboardOrigin}${SIGNIN_PATH}`);
  await signin.body?.cancel();
  if (signin.status !== 200 || !isHtml(signin) || signin.headers.get('Content-Security-Policy') === null) {
    throw new Error(
      `Deployed service does not serve the sign-in page ${SIGNIN_PATH} as HTML with a Content-Security-Policy`
    );
  }

  const login = await read(`${dashboardOrigin}${LOGIN_PATH}`);
  await login.body?.cancel();
  const fault = googleLoginFault(login, googleClientId, `${dashboardOrigin}${GOOGLE_CALLBACK_PATH}`);
  if (fault !== null) {
    throw new Error(`Deployed service does not start the Google sign-in on ${LOGIN_PATH}: ${fault}`);
  }

  if (!customDomain) return;
  for (const path of DASHBOARD_PROBE_PATHS) {
    const response = await read(`${base}${path}`);
    if (!isDashboardError(response, await readBody(response), DASHBOARD_OFF)) {
      throw new Error(
        `Deployed service does not answer 404 not_found on ${path} of EVM_RELAY_URL: with Google sign-in at a ` +
          'custom domain, the dashboard must answer only on EVM_RELAY_ADMIN_HOSTNAME'
      );
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const result = await checkDeployment({
      endpoint: process.env.EVM_RELAY_URL,
      origins: JSON.parse(process.env.EVM_RELAY_ALLOWED_ORIGINS ?? '[]'),
      revision: process.env.EVM_RELAY_REVISION,
      admin: dashboardMode({ hostname: process.env.EVM_RELAY_ADMIN_HOSTNAME, endpoint: process.env.EVM_RELAY_URL }),
      // Set: the google provider. The probe compares the client_id of the Google redirect with it.
      adminProvider: dashboardProvider(process.env.EVM_RELAY_GOOGLE_CLIENT_ID),
      adminHostname: process.env.EVM_RELAY_ADMIN_HOSTNAME,
      googleClientId: process.env.EVM_RELAY_GOOGLE_CLIENT_ID,
      // Optional. With it, the probe requires an Access redirect to this team; else to any cloudflareaccess.com team.
      accessTeamDomain: process.env.EVM_RELAY_ACCESS_TEAM_DOMAIN,
      healthAttempts: 5
    });
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `endpoint=${result.endpoint}\n`);
    // In GitHub Actions a warning annotation shows the notice on the summary of a run that passes.
    const prefix = process.env.GITHUB_ACTIONS === 'true' ? '::warning::' : 'Notice: ';
    for (const notice of result.notices) console.log(`${prefix}${notice}`);
    console.log(`EVM relay ready at ${result.endpoint}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'EVM relay readiness failed');
    process.exitCode = 1;
  }
}
