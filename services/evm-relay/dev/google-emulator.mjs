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
// The stand-in also serves the Google endpoints of the low-gas alerts (src/alerts/), so a local Worker can connect a
// sender, send alerts and revoke the sender with no Google project:
// - When the scope of /authorize names the Gmail send scope, the form shows a consent checkbox for it. Its default is
//   the start switch `--gmail-scope grant` (the default) or `--gmail-scope deny`. Without the checkbox, the answer of
//   /token does not name the Gmail scope, as when an operator does not grant it at Google.
// - /token gives a refresh token for a request with `access_type=offline`, and takes `grant_type=refresh_token`: it
//   gives a new access token for a refresh token that it gave and did not revoke.
// - POST /gmail/v1/users/me/messages/send: a fake Gmail send. It needs an access token of the Gmail scope. It records
//   each message, and prints only its recipients and its subject. GET /emulator/messages gives the records as JSON.
// - POST /revoke: a fake revocation of a refresh token (and of its access tokens).
// - POST /emulator/refresh with the form `answer=invalid_grant` makes each refresh answer `invalid_grant` (as after a
//   revocation at Google); `answer=ok` sets it back. The start switch `--refresh invalid_grant` does the same at start.
//
// Run:   node dev/google-emulator.mjs [--port 8792] [--host 127.0.0.1] [--gmail-scope grant|deny]
//                                    [--refresh ok|invalid_grant]
// Or set GOOGLE_EMULATOR_PORT, GOOGLE_EMULATOR_HOST, GOOGLE_EMULATOR_GMAIL_SCOPE and GOOGLE_EMULATOR_REFRESH.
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
/** The send-only Gmail scope of the alert sender. */
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const GMAIL_SEND_PATH = '/gmail/v1/users/me/messages/send';
/** The largest JSON body of a fake Gmail send. */
const MAX_SEND_BYTES = 512 * 1024;
const GMAIL_SCOPE_CHOICES = new Set(['grant', 'deny']);
const REFRESH_CHOICES = new Set(['ok', 'invalid_grant']);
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
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      'gmail-scope': { type: 'string' },
      refresh: { type: 'string' }
    },
    strict: true
  });
  const port = Number(values.port ?? env.GOOGLE_EMULATOR_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port must be an integer 1 to 65535');
  const host = values.host ?? env.GOOGLE_EMULATOR_HOST ?? DEFAULT_HOST;
  if (!isLoopbackHost(host)) throw new Error(NOT_LOOPBACK);
  const gmailScope = values['gmail-scope'] ?? env.GOOGLE_EMULATOR_GMAIL_SCOPE ?? 'grant';
  if (!GMAIL_SCOPE_CHOICES.has(gmailScope)) throw new Error('--gmail-scope must be grant or deny');
  const refresh = values.refresh ?? env.GOOGLE_EMULATOR_REFRESH ?? 'ok';
  if (!REFRESH_CHOICES.has(refresh)) throw new Error('--refresh must be ok or invalid_grant');
  return { port, host, gmailScope, refresh };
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

/** The body of the request as text, at most `max` bytes. */
function readBody(request, max) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const parts = [];
    request.on('data', chunk => {
      size += chunk.length;
      if (size > max) {
        reject(new Error('The body is too large'));
        request.destroy();
        return;
      }
      parts.push(chunk);
    });
    request.on('end', () => resolveBody(Buffer.concat(parts).toString('utf8')));
    request.on('error', reject);
  });
}

async function readForm(request) {
  return new URLSearchParams(await readBody(request, MAX_FORM_BYTES));
}

/** The text of the RFC 2047 encoded words of a header value (`=?UTF-8?B?...?=`), else the value. */
function decodeWords(value) {
  return value.replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=(\s+(?==\?UTF-8\?B\?))?/gi, (_match, data) =>
    Buffer.from(data, 'base64').toString('utf8')
  );
}

/** The `To` addresses and the `Subject` of an RFC 5322 message. Folded header lines are joined. */
export function messageSummary(raw) {
  const head = raw.split('\r\n\r\n', 1)[0] ?? '';
  const unfolded = head.replace(/\r\n[ \t]+/g, ' ');
  const headers = new Map();
  for (const line of unfolded.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  const to = (headers.get('to') ?? '')
    .split(',')
    .map(address => address.trim())
    .filter(address => address !== '');
  return { from: headers.get('from') ?? '', to, subject: decodeWords(headers.get('subject') ?? '') };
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
    challengeMethod: params.get('code_challenge_method') ?? '',
    // `offline`: the answer of /token holds a refresh token.
    accessType: params.get('access_type') ?? ''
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

/** True when the space-separated scopes name the Gmail send scope. */
function asksGmail(scope) {
  return scope.split(' ').includes(GMAIL_SEND_SCOPE);
}

function signInForm(request, params, gmailDefault, error = '') {
  const fields = [
    'client_id',
    'redirect_uri',
    'response_type',
    'scope',
    'state',
    'nonce',
    'code_challenge',
    'code_challenge_method',
    'access_type',
    'prompt',
    'include_granted_scopes',
    'hd'
  ]
    .map(name => hidden(name, params.get(name) ?? ''))
    .join('');
  const hd = params.get('hd');
  const hint = params.get('login_hint') ?? '';
  const consent = asksGmail(request.scope)
    ? `<p><label><input type="checkbox" name="gmail_send" value="true"${gmailDefault === 'grant' ? ' checked' : ''}>
Allow: send email on your behalf (${escapeHtml(GMAIL_SEND_SCOPE)})</label></p>`
    : '';
  return `${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<p>Type any email. No password is checked. A gmail.com email gives no <code>hd</code> claim.</p>
<form method="post" action="/authorize">${fields}
<label>Email<input type="email" name="email" required autofocus value="${escapeHtml(hint)}" placeholder="you@${escapeHtml(hd ?? 'miden.team')}"></label>
<p><label><input type="checkbox" name="email_verified" value="true" checked> Email verified</label></p>${consent}
<button type="submit" name="action" value="allow">Sign in</button>
<button type="submit" name="action" value="deny" formnovalidate>Cancel (error=access_denied)</button></form>
<p class="note">Client: ${escapeHtml(request.clientId)}<br>Redirect URI: ${escapeHtml(request.redirectUri)}</p>`;
}

/**
 * Start the emulator. Returns the server, a promise of its origin, and a close function. The clock is injectable.
 */
export function startEmulator({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  now = () => Date.now(),
  gmailScope = 'grant',
  refresh = 'ok',
  log = line => console.log(line)
} = {}) {
  if (!isLoopbackHost(host)) throw new Error(NOT_LOOPBACK);
  if (!GMAIL_SCOPE_CHOICES.has(gmailScope)) throw new Error('gmailScope must be grant or deny');
  if (!REFRESH_CHOICES.has(refresh)) throw new Error('refresh must be ok or invalid_grant');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomBytes(16).toString('hex');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  /** Codes by value: the request of the code, the email and its facts, and the expiry. */
  const codes = new Map();
  /** Refresh tokens by value: the email and the granted scope. */
  const refreshTokens = new Map();
  /** Access tokens by value: the refresh token that gave it (or null) and the granted scope. */
  const accessTokens = new Map();
  /** Each fake Gmail send: `{ from, to, subject, at }`. */
  const messages = [];
  const controls = { refresh };
  const server = createServer();
  let origin = '';

  const newAccessToken = (refreshToken, scope) => {
    const value = `local.${randomBytes(24).toString('base64url')}`;
    accessTokens.set(value, { refreshToken, scope });
    return value;
  };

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
    sendPage(response, 200, 'Sign in', signInForm(parsed.request, url.searchParams, gmailScope));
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
      sendPage(response, 400, 'Sign in', signInForm(parsed.request, form, gmailScope, 'Type a valid email.'));
      return;
    }
    const code = `local.${randomBytes(32).toString('base64url')}`;
    const gmail = asksGmail(parsed.request.scope) && form.get('gmail_send') === 'true';
    codes.set(code, {
      redirectUri: parsed.request.redirectUri,
      challenge: parsed.request.challenge,
      nonce: parsed.request.nonce,
      email,
      emailVerified: form.get('email_verified') === 'true',
      hd: hostedDomainOf(email),
      offline: parsed.request.accessType === 'offline',
      scope: gmail ? `openid email ${GMAIL_SEND_SCOPE}` : 'openid email',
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
    switch (form.get('grant_type')) {
      case 'authorization_code':
        break;
      case 'refresh_token':
        refreshGrant(form, response);
        return;
      default:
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
    const answer = {
      access_token: '',
      expires_in: 3599,
      token_type: 'Bearer',
      scope: grant.scope,
      id_token: signIdToken(grant)
    };
    let refreshToken = null;
    if (grant.offline) {
      refreshToken = `local-refresh.${randomBytes(32).toString('base64url')}`;
      refreshTokens.set(refreshToken, { email: grant.email, scope: grant.scope });
      answer.refresh_token = refreshToken;
    }
    answer.access_token = newAccessToken(refreshToken, grant.scope);
    sendJson(response, 200, answer);
  };

  /** `grant_type=refresh_token`: a new access token for a refresh token that the stand-in gave and did not revoke. */
  const refreshGrant = (form, response) => {
    const stored = refreshTokens.get(form.get('refresh_token') ?? '');
    if (stored === undefined || controls.refresh === 'invalid_grant') {
      sendJson(response, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      return;
    }
    sendJson(response, 200, {
      access_token: newAccessToken(form.get('refresh_token'), stored.scope),
      expires_in: 3599,
      token_type: 'Bearer',
      scope: stored.scope
    });
  };

  /** The fake Gmail send: an access token of the Gmail scope, then `{ raw }` with a base64url RFC 5322 message. */
  const gmailSend = async (request, response) => {
    const authorization = request.headers.authorization ?? '';
    const access = authorization.startsWith('Bearer ') ? accessTokens.get(authorization.slice(7)) : undefined;
    if (access === undefined) {
      sendJson(response, 401, { error: { code: 401, status: 'UNAUTHENTICATED', message: 'Invalid credentials' } });
      return;
    }
    if (!asksGmail(access.scope)) {
      sendJson(response, 403, {
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: 'Request had insufficient authentication scopes.',
          errors: [{ reason: 'insufficientPermissions' }]
        }
      });
      return;
    }
    const body = JSON.parse(await readBody(request, MAX_SEND_BYTES));
    if (typeof body?.raw !== 'string') {
      sendJson(response, 400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'raw is missing.' } });
      return;
    }
    const summary = messageSummary(Buffer.from(body.raw, 'base64url').toString('utf8'));
    messages.push({ ...summary, at: now() });
    // The recipients and the subject only: never the body or a token.
    log(`Gmail send: to ${summary.to.join(', ')}; subject: ${summary.subject}`);
    const id = randomBytes(8).toString('hex');
    sendJson(response, 200, { id, threadId: id, labelIds: ['SENT'] });
  };

  /** The fake revocation: the refresh token and each access token that it gave. */
  const revoke = async (request, response) => {
    const form = await readForm(request);
    const value = form.get('token') ?? '';
    if (!refreshTokens.delete(value) && !accessTokens.delete(value)) {
      sendJson(response, 400, { error: 'invalid_token', error_description: 'Token is not valid.' });
      return;
    }
    for (const [access, entry] of accessTokens) if (entry.refreshToken === value) accessTokens.delete(access);
    log('Revoke: a refresh token is revoked.');
    sendJson(response, 200, {});
  };

  /** POST /emulator/refresh: `answer=invalid_grant` makes each refresh fail as after a revocation; `answer=ok` not. */
  const setRefresh = async (request, response) => {
    const answer = (await readForm(request)).get('answer') ?? '';
    if (!REFRESH_CHOICES.has(answer)) {
      sendJson(response, 400, { error: 'answer must be ok or invalid_grant' });
      return;
    }
    controls.refresh = answer;
    sendJson(response, 200, { refresh: answer });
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
        case `POST ${GMAIL_SEND_PATH}`:
          await gmailSend(request, response);
          return;
        case 'POST /revoke':
          await revoke(request, response);
          return;
        case 'GET /emulator/messages':
          sendJson(response, 200, { messages });
          return;
        case 'POST /emulator/refresh':
          await setRefresh(request, response);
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
    /** The records of the fake Gmail sends. */
    messages,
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
    console.log('');
    console.log(`Low-gas alerts: the Gmail scope consent is "${options.gmailScope}" by default.`);
    console.log(`  Sent messages: GET ${origin}/emulator/messages`);
    console.log(`  Refresh fails: curl -X POST -d answer=invalid_grant ${origin}/emulator/refresh`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The emulator did not start');
    process.exitCode = 1;
  }
}
