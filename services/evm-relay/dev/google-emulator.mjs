// A local stand-in for the Google sign-in (OpenID Connect), so a developer can run the `google` provider of the dashboard
// gate (src/admin/gate.ts, src/admin/google.ts) on `wrangler dev` with no Google project. It has no dependency.
//
// It does what Google does for the authorization code flow with PKCE:
// - It makes an RSA key pair in memory at start, and serves the public key as a JWKS at /certs.
// - /authorize shows a form: an email and a checkbox "email verified". It is not a login: anyone who can open the page
//   can type any email. The `hd` claim is the domain of the email, except for gmail.com, which gives no `hd` (a
//   consumer account). The form redirects to the redirect URI with a code and the state, or with error=access_denied.
// - /token takes the code once. It checks the client id and the client secret (the fixed development values below), the
//   redirect URI, and the PKCE verifier against the stored S256 challenge. It returns an RS256 ID token with `iss` (its
//   own URL), `aud`, `azp`, `sub`, `email`, `email_verified`, `hd`, `nonce`, `iat` and `exp`.
//
// Run:   node dev/google-emulator.mjs [--port 8792] [--host 127.0.0.1]
// Or set GOOGLE_EMULATOR_PORT and GOOGLE_EMULATOR_HOST.
// It listens on a loopback address only (127.0.0.1 or localhost) and refuses any other. Never use it for a deployed
// Worker: the Worker refuses GOOGLE_OIDC_BASE unless ADMIN_ORIGIN is a loopback origin.
import { createHash, createSign, generateKeyPairSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_PORT = 8792;
export const DEFAULT_HOST = '127.0.0.1';
/** The fixed client id of local development. The Worker's GOOGLE_CLIENT_ID must be the same. */
export const CLIENT_ID = 'local-dev.apps.googleusercontent.com';
/** The fixed client secret of local development. The Worker's GOOGLE_CLIENT_SECRET must be the same. Not a secret. */
export const CLIENT_SECRET = 'local-dev-client-secret';
/** The hosts that the emulator listens on. Each one is a loopback host. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const NOT_LOOPBACK = 'The host must be 127.0.0.1 or localhost: the emulator listens on loopback only';
/** A code is valid for 5 minutes and for one use. */
const CODE_TTL_MS = 5 * 60_000;
/** The lifetime of an ID token, as Google gives it. */
const TOKEN_TTL_SECONDS = 60 * 60;
const MAX_FORM_BYTES = 8 * 1024;
/** A base64url value of 43 to 128 characters: the form of state, nonce, a PKCE challenge and a PKCE verifier. */
const BASE64URL_VALUE = /^[A-Za-z0-9_-]{43,128}$/;
const EMAIL = /^[^@\s<>"']{1,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;
const CONSUMER_DOMAIN = 'gmail.com';
const CALLBACK_PATH = '/admin/auth/callback';
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  // form-action: the form posts to this server, which redirects to the Worker on a loopback origin.
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:* http://localhost:*; " +
    "frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};
const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

const base64Url = value => Buffer.from(value).toString('base64url');

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** True for a host that the emulator can listen on: 127.0.0.1 or localhost. */
export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(host);
}

/** Read the options from the flags, then the env, then the defaults. Throw on a bad value. */
export function readOptions(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: { port: { type: 'string' }, host: { type: 'string' } },
    strict: true
  });
  const port = Number(values.port ?? env.GOOGLE_EMULATOR_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port must be an integer 1 to 65535');
  const host = values.host ?? env.GOOGLE_EMULATOR_HOST ?? DEFAULT_HOST;
  if (!isLoopbackHost(host)) throw new Error(NOT_LOOPBACK);
  return { port, host };
}

/** True for a redirect URI of a local Worker: `http://127.0.0.1:<port>/admin/auth/callback` or the same on localhost. */
export function isLocalRedirectUri(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    isLoopbackHost(url.hostname) &&
    url.port !== '' &&
    url.pathname === CALLBACK_PATH &&
    url.search === '' &&
    url.hash === '' &&
    url.username === '' &&
    url.password === '' &&
    `${url.origin}${CALLBACK_PATH}` === value
  );
}

/** The `hd` claim of an email: its domain in lower case, or null for gmail.com (a consumer account has no `hd`). */
export function hostedDomainOf(email) {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return domain === CONSUMER_DOMAIN ? null : domain;
}

function sameText(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readForm(request) {
  return new Promise((resolveForm, reject) => {
    let size = 0;
    const parts = [];
    request.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_FORM_BYTES) {
        reject(new Error('The form is too large'));
        request.destroy();
        return;
      }
      parts.push(chunk);
    });
    request.on('end', () => resolveForm(new URLSearchParams(Buffer.concat(parts).toString('utf8'))));
    request.on('error', reject);
  });
}

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font:16px system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem}
input[type=email],button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.25rem 0}
.banner{background:#fff3cd;border:1px solid #c9a227;padding:.75rem;border-radius:.25rem}
.note{color:#666;font-size:14px;word-break:break-all}.error{color:#b00020}</style></head>
<body><p class="banner"><b>Local stand-in for Google.</b> This is not Google. Use it for local development only.</p>
<h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}

function sendPage(response, status, title, body) {
  response.writeHead(status, PAGE_HEADERS);
  response.end(page(title, body));
}

function sendJson(response, status, body) {
  response.writeHead(status, JSON_HEADERS);
  response.end(JSON.stringify(body));
}

/**
 * The authorization request of the query or the form, or an error text. The rules are stricter than Google's on
 * purpose: the Worker always sends each value.
 */
function authorizationRequest(params) {
  const request = {
    clientId: params.get('client_id') ?? '',
    redirectUri: params.get('redirect_uri') ?? '',
    responseType: params.get('response_type') ?? '',
    scope: params.get('scope') ?? '',
    state: params.get('state') ?? '',
    nonce: params.get('nonce') ?? '',
    challenge: params.get('code_challenge') ?? '',
    challengeMethod: params.get('code_challenge_method') ?? ''
  };
  switch (true) {
    case request.clientId !== CLIENT_ID:
      return { error: `client_id must be ${CLIENT_ID}.` };
    case !isLocalRedirectUri(request.redirectUri):
      return { error: `redirect_uri must be http://127.0.0.1:<port>${CALLBACK_PATH} (or localhost).` };
    case request.responseType !== 'code':
      return { error: 'response_type must be code.' };
    case !request.scope.split(' ').includes('openid'):
      return { error: 'scope must hold openid.' };
    case !BASE64URL_VALUE.test(request.state):
      return { error: 'state must be base64url, 43 to 128 characters.' };
    case !BASE64URL_VALUE.test(request.nonce):
      return { error: 'nonce must be base64url, 43 to 128 characters.' };
    case request.challengeMethod !== 'S256' || !BASE64URL_VALUE.test(request.challenge):
      return { error: 'code_challenge must be an S256 challenge.' };
    default:
      return { request };
  }
}

function hidden(name, value) {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

function signInForm(request, params, error = '') {
  const fields = [
    'client_id',
    'redirect_uri',
    'response_type',
    'scope',
    'state',
    'nonce',
    'code_challenge',
    'code_challenge_method'
  ]
    .map(name => hidden(name, params.get(name) ?? ''))
    .join('');
  const hd = params.get('hd');
  return `${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<p>Type any email. No password is checked. A gmail.com email gives no <code>hd</code> claim.</p>
<form method="post" action="/authorize">${fields}
<label>Email<input type="email" name="email" required autofocus placeholder="you@${escapeHtml(hd ?? 'miden.team')}"></label>
<p><label><input type="checkbox" name="email_verified" value="true" checked> Email verified</label></p>
<button type="submit" name="action" value="allow">Sign in</button>
<button type="submit" name="action" value="deny" formnovalidate>Cancel (error=access_denied)</button></form>
<p class="note">Client: ${escapeHtml(request.clientId)}<br>Redirect URI: ${escapeHtml(request.redirectUri)}</p>`;
}

/**
 * Start the emulator. Returns the server, a promise of its origin, and a close function. The clock is injectable.
 */
export function startEmulator({ port = DEFAULT_PORT, host = DEFAULT_HOST, now = () => Date.now() } = {}) {
  if (!isLoopbackHost(host)) throw new Error(NOT_LOOPBACK);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomBytes(16).toString('hex');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  /** Codes by value: the request of the code, the email and its facts, and the expiry. */
  const codes = new Map();
  const server = createServer();
  let origin = '';

  const signIdToken = grant => {
    const seconds = Math.floor(now() / 1000);
    const claims = {
      iss: origin,
      azp: CLIENT_ID,
      aud: CLIENT_ID,
      sub: `local-${createHash('sha256').update(grant.email.toLowerCase()).digest('hex').slice(0, 21)}`,
      email: grant.email,
      email_verified: grant.emailVerified,
      nonce: grant.nonce,
      iat: seconds,
      exp: seconds + TOKEN_TTL_SECONDS
    };
    if (grant.hd !== null) claims.hd = grant.hd;
    const header = base64Url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
    const payload = base64Url(JSON.stringify(claims));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
  };

  const showAuthorize = (url, response) => {
    const parsed = authorizationRequest(url.searchParams);
    if (parsed.error !== undefined) {
      sendPage(response, 400, 'Error 400: invalid_request', `<p class="error">${escapeHtml(parsed.error)}</p>`);
      return;
    }
    sendPage(response, 200, 'Sign in', signInForm(parsed.request, url.searchParams));
  };

  const submitAuthorize = async (request, response) => {
    const form = await readForm(request);
    const parsed = authorizationRequest(form);
    if (parsed.error !== undefined) {
      sendPage(response, 400, 'Error 400: invalid_request', `<p class="error">${escapeHtml(parsed.error)}</p>`);
      return;
    }
    const target = new URL(parsed.request.redirectUri);
    if (form.get('action') === 'deny') {
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('state', parsed.request.state);
      response.writeHead(302, { Location: target.href, 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    const email = (form.get('email') ?? '').trim();
    if (!EMAIL.test(email)) {
      sendPage(response, 400, 'Sign in', signInForm(parsed.request, form, 'Type a valid email.'));
      return;
    }
    const code = `local.${randomBytes(32).toString('base64url')}`;
    codes.set(code, {
      redirectUri: parsed.request.redirectUri,
      challenge: parsed.request.challenge,
      nonce: parsed.request.nonce,
      email,
      emailVerified: form.get('email_verified') === 'true',
      hd: hostedDomainOf(email),
      expiresAt: now() + CODE_TTL_MS
    });
    target.searchParams.set('code', code);
    target.searchParams.set('state', parsed.request.state);
    response.writeHead(302, { Location: target.href, 'Cache-Control': 'no-store' });
    response.end();
  };

  const token = async (request, response) => {
    const form = await readForm(request);
    if (form.get('client_id') !== CLIENT_ID || !sameText(form.get('client_secret') ?? '', CLIENT_SECRET)) {
      sendJson(response, 401, { error: 'invalid_client', error_description: 'The client id or secret is wrong.' });
      return;
    }
    if (form.get('grant_type') !== 'authorization_code') {
      sendJson(response, 400, { error: 'unsupported_grant_type' });
      return;
    }
    const code = form.get('code') ?? '';
    const grant = codes.get(code);
    // Single use: the code goes away on its first exchange, also on a failed one.
    codes.delete(code);
    if (grant === undefined || grant.expiresAt <= now()) {
      sendJson(response, 400, { error: 'invalid_grant', error_description: 'The code is unknown, used or expired.' });
      return;
    }
    if (form.get('redirect_uri') !== grant.redirectUri) {
      sendJson(response, 400, { error: 'invalid_grant', error_description: 'The redirect_uri is not the same.' });
      return;
    }
    const verifier = form.get('code_verifier') ?? '';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    if (!BASE64URL_VALUE.test(verifier) || !sameText(challenge, grant.challenge)) {
      sendJson(response, 400, { error: 'invalid_grant', error_description: 'The code_verifier is wrong.' });
      return;
    }
    sendJson(response, 200, {
      access_token: `local.${randomBytes(24).toString('base64url')}`,
      expires_in: 3599,
      token_type: 'Bearer',
      scope: 'openid email',
      id_token: signIdToken(grant)
    });
  };

  server.on('request', (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    const route = `${request.method} ${url.pathname}`;
    const handle = async () => {
      switch (route) {
        case 'GET /certs':
          sendJson(response, 200, { keys: [jwk] });
          return;
        case 'GET /authorize':
          showAuthorize(url, response);
          return;
        case 'POST /authorize':
          await submitAuthorize(request, response);
          return;
        case 'POST /token':
          await token(request, response);
          return;
        default:
          sendJson(response, 404, { error: 'not_found' });
      }
    };
    handle().catch(() => {
      if (!response.headersSent) sendJson(response, 400, { error: 'invalid_request' });
    });
  });

  const ready = new Promise((resolveReady, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      const bound = typeof address === 'object' && address !== null ? address.port : port;
      origin = `http://${host}:${bound}`;
      resolveReady({ origin, port: bound });
    });
  });

  return {
    server,
    ready,
    close: () => new Promise(resolveClose => server.close(() => resolveClose()))
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const options = readOptions();
    const emulator = startEmulator(options);
    const { origin } = await emulator.ready;
    console.log(`Local stand-in for Google is running at ${origin}. This is not Google.`);
    console.log('');
    console.log('Give these variables to the Worker (replace 8789 with the port of `wrangler dev`):');
    console.log(`  GOOGLE_CLIENT_ID=${CLIENT_ID}`);
    console.log('  ADMIN_EMAIL_DOMAIN=miden.team');
    console.log('  ADMIN_ORIGIN=http://127.0.0.1:8789');
    console.log(`  GOOGLE_OIDC_BASE=${origin}`);
    console.log('And these two secrets, in your own services/evm-relay/.dev.vars:');
    console.log(`  GOOGLE_CLIENT_SECRET=${CLIENT_SECRET}`);
    console.log('  ADMIN_SESSION_SECRET=<64 hex characters, for example from: openssl rand -hex 32>');
    console.log('');
    console.log('Then open http://127.0.0.1:8789/admin/ and sign in with any email of the domain.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The emulator did not start');
    process.exitCode = 1;
  }
}
