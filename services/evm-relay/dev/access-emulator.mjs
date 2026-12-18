// A local stand-in for the Cloudflare Access edge, so a developer can run the real dashboard gate (src/admin/gate.ts)
// on `wrangler dev` with no Cloudflare account. It has no dependency.
//
// It does what Access does for a self-hosted application with the One-time PIN login:
// - It makes an RSA key pair in memory at start, and serves the public key as a JWKS at /cdn-cgi/access/certs.
// - It shows a login page. The operator types an email of the allowed domain, then a 6-digit code. The emulator prints
//   the code in this terminal in place of an email. A code is single-use and expires after 10 minutes.
// - It keeps a session cookie, and proxies every other request to the Worker with the header Cf-Access-Jwt-Assertion:
//   a token that it signs (`iss` its own URL, `aud` local-dev, `email`, `exp`).
//
// Run:   node dev/access-emulator.mjs [--port 8790] [--upstream http://127.0.0.1:8788] [--email-domain miden.team]
// Or set ACCESS_EMULATOR_PORT, ACCESS_EMULATOR_UPSTREAM and ACCESS_EMULATOR_EMAIL_DOMAIN.
// It binds to 127.0.0.1 only. Never use it in front of a deployed Worker: anyone who can reach it can read the codes.
import { createSign, generateKeyPairSync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_PORT = 8790;
export const DEFAULT_UPSTREAM = 'http://127.0.0.1:8788';
export const DEFAULT_EMAIL_DOMAIN = 'miden.team';
/** The AUD of the emulated Access application. The Worker's ACCESS_AUD must be the same. */
export const AUDIENCE = 'local-dev';
/** A code is valid for 10 minutes and for one use, as the One-time PIN of Access. */
const CODE_TTL_MS = 10 * 60_000;
/** Wrong codes that end a login. */
const MAX_CODE_ATTEMPTS = 5;
/** The session lifetime: the default session duration of an Access application. */
const SESSION_TTL_MS = 24 * 60 * 60_000;
/** The lifetime of each signed token. The emulator signs a new one for each request. */
const TOKEN_TTL_SECONDS = 10 * 60;
const SESSION_COOKIE = 'CF_Authorization_emulator';
const MAX_FORM_BYTES = 8 * 1024;
const TOKEN_HEADER = 'cf-access-jwt-assertion';
/** Headers that belong to one connection, and that a proxy must not forward. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);
const EMAIL_DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};

const base64Url = value => Buffer.from(value).toString('base64url');

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** Read the options from the flags, then the env, then the defaults. Throw on a bad value. */
export function readOptions(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string' },
      upstream: { type: 'string' },
      'email-domain': { type: 'string' }
    },
    strict: true
  });
  const port = Number(values.port ?? env.ACCESS_EMULATOR_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port must be an integer 1 to 65535');
  const upstream = new URL(values.upstream ?? env.ACCESS_EMULATOR_UPSTREAM ?? DEFAULT_UPSTREAM);
  if (upstream.protocol !== 'http:' || upstream.pathname !== '/' || upstream.search || upstream.username) {
    throw new Error('The upstream must be an http origin, for example http://127.0.0.1:8788');
  }
  const emailDomain = values['email-domain'] ?? env.ACCESS_EMULATOR_EMAIL_DOMAIN ?? DEFAULT_EMAIL_DOMAIN;
  if (!EMAIL_DOMAIN.test(emailDomain)) throw new Error('The email domain must be a lower-case domain, without @');
  return { port, upstream, emailDomain };
}

/** True when the email, in lower case, ends in `@` and the domain exactly. The rule of the Worker. */
export function emailAllowed(email, emailDomain) {
  const lower = email.toLowerCase();
  const at = lower.indexOf('@');
  return at > 0 && at === lower.lastIndexOf('@') && lower.slice(at + 1) === emailDomain;
}

/** A local path to return to after the login: a path of this host, never `//host` or a URL. */
function returnPath(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')
    ? value
    : '/admin/';
}

function cookieOf(request, name) {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

/** The Cookie header without the session cookie: the Worker needs no emulator secret. */
function cookiesWithoutSession(header) {
  const kept = (header ?? '')
    .split(';')
    .map(part => part.trim())
    .filter(part => part.length > 0 && !part.startsWith(`${SESSION_COOKIE}=`));
  return kept.length > 0 ? kept.join('; ') : null;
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
<style>body{font:16px system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem}
input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.25rem 0}
.note{color:#666;font-size:14px}.error{color:#b00020}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}
<p class="note">Local Access emulator. This is not Cloudflare.</p></body></html>`;
}

function sendPage(response, status, title, body, headers = {}) {
  response.writeHead(status, { ...PAGE_HEADERS, ...headers });
  response.end(page(title, body));
}

function emailForm(redirect, error = '') {
  return `${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/cdn-cgi/access/login">
<input type="hidden" name="redirect" value="${escapeHtml(redirect)}">
<label>Email<input type="email" name="email" required autofocus></label>
<button type="submit">Send me a code</button></form>`;
}

function codeForm(challenge, email, error = '') {
  return `${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<p>A code for <b>${escapeHtml(email)}</b> is in the terminal of the emulator.</p>
<form method="post" action="/cdn-cgi/access/verify">
<input type="hidden" name="challenge" value="${escapeHtml(challenge)}">
<label>Code<input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autofocus></label>
<button type="submit">Sign in</button></form>`;
}

/**
 * Start the emulator. Returns the server, its origin and a close function. `log` prints the codes; the tests pass
 * their own.
 */
export function startEmulator({
  port = DEFAULT_PORT,
  upstream = new URL(DEFAULT_UPSTREAM),
  emailDomain = DEFAULT_EMAIL_DOMAIN,
  log = console.log,
  now = () => Date.now()
} = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomBytes(16).toString('hex');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  /** Login challenges by id: the email, the code, the expiry and the wrong attempts. */
  const challenges = new Map();
  /** Sessions by cookie value: the email and the expiry. */
  const sessions = new Map();
  const server = createServer();
  let origin = '';
  let ownOrigins = new Set();
  const upstreamOrigin = upstream.origin;

  const signToken = email => {
    const seconds = Math.floor(now() / 1000);
    const header = base64Url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
    const payload = base64Url(
      JSON.stringify({
        iss: origin,
        aud: [AUDIENCE],
        email,
        sub: `local-${email}`,
        type: 'app',
        iat: seconds,
        nbf: seconds,
        exp: seconds + TOKEN_TTL_SECONDS
      })
    );
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
  };

  const sessionOf = request => {
    const id = cookieOf(request, SESSION_COOKIE);
    if (id === null) return null;
    const session = sessions.get(id);
    if (session === undefined) return null;
    if (session.expiresAt <= now()) {
      sessions.delete(id);
      return null;
    }
    return session;
  };

  const startLogin = async (request, response) => {
    const form = await readForm(request);
    const redirect = returnPath(form.get('redirect'));
    const email = (form.get('email') ?? '').trim();
    if (!emailAllowed(email, emailDomain)) {
      sendPage(
        response,
        403,
        'Sign in',
        emailForm(redirect, `Only an email that ends in @${emailDomain} can sign in.`)
      );
      return;
    }
    const challenge = randomBytes(16).toString('hex');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    challenges.set(challenge, { email: email.toLowerCase(), code, redirect, expiresAt: now() + CODE_TTL_MS, wrong: 0 });
    log(`[access-emulator] One-time PIN for ${email.toLowerCase()}: ${code} (single use, expires in 10 minutes)`);
    sendPage(response, 200, 'Enter the code', codeForm(challenge, email.toLowerCase()));
  };

  const verifyLogin = async (request, response) => {
    const form = await readForm(request);
    const id = form.get('challenge') ?? '';
    const challenge = challenges.get(id);
    if (challenge === undefined || challenge.expiresAt <= now()) {
      challenges.delete(id);
      sendPage(response, 401, 'Sign in', emailForm('/admin/', 'The code expired or was used. Ask for a new code.'));
      return;
    }
    if (!sameText(form.get('code') ?? '', challenge.code)) {
      challenge.wrong += 1;
      if (challenge.wrong >= MAX_CODE_ATTEMPTS) {
        challenges.delete(id);
        sendPage(response, 401, 'Sign in', emailForm(challenge.redirect, 'Too many wrong codes. Ask for a new code.'));
        return;
      }
      sendPage(response, 401, 'Enter the code', codeForm(id, challenge.email, 'The code is wrong.'));
      return;
    }
    // Single use: the code goes away on its first success.
    challenges.delete(id);
    const session = randomBytes(32).toString('hex');
    sessions.set(session, { email: challenge.email, expiresAt: now() + SESSION_TTL_MS });
    response.writeHead(302, {
      Location: challenge.redirect,
      'Cache-Control': 'no-store',
      'Set-Cookie': `${SESSION_COOKIE}=${session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`
    });
    response.end();
  };

  const proxy = (request, response, session) => {
    const headers = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (HOP_BY_HOP.has(name) || name === 'host' || name === 'cookie' || name === TOKEN_HEADER) continue;
      headers[name] = value;
    }
    const cookies = cookiesWithoutSession(request.headers.cookie);
    if (cookies !== null) headers.cookie = cookies;
    // The Worker builds the request URL from the Host header, and its write check needs Origin to equal the origin of
    // that URL (gate.ts). So Host is the upstream host, and the Origin of this emulator's own page becomes the upstream
    // origin. A foreign Origin passes as it is, so the Worker still refuses a write from another site.
    headers.host = upstream.host;
    if (typeof request.headers.origin === 'string' && ownOrigins.has(request.headers.origin)) {
      headers.origin = upstreamOrigin;
    }
    // The browser can send any header: only the token that this emulator signs reaches the Worker.
    headers[TOKEN_HEADER] = signToken(session.email);
    const forward = httpRequest(
      new URL(request.url ?? '/', upstreamOrigin),
      { method: request.method, headers },
      upstreamResponse => {
        const answer = { ...upstreamResponse.headers };
        for (const name of HOP_BY_HOP) delete answer[name];
        // A redirect of the Worker to its own absolute URL comes back to this emulator.
        if (typeof answer.location === 'string' && answer.location.startsWith(upstreamOrigin)) {
          answer.location = `${origin}${answer.location.slice(upstreamOrigin.length)}`;
        }
        response.writeHead(upstreamResponse.statusCode ?? 502, answer);
        upstreamResponse.pipe(response);
      }
    );
    forward.on('error', () => {
      if (!response.headersSent) {
        sendPage(response, 502, 'Worker not reachable', `<p>Start the Worker at ${escapeHtml(upstreamOrigin)}.</p>`);
      } else {
        response.destroy();
      }
    });
    request.pipe(forward);
  };

  server.on('request', (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    const route = `${request.method} ${url.pathname}`;
    const handle = async () => {
      switch (route) {
        case 'GET /cdn-cgi/access/certs':
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          response.end(JSON.stringify({ keys: [jwk] }));
          return;
        case 'GET /cdn-cgi/access/login':
          sendPage(response, 200, 'Sign in', emailForm(returnPath(url.searchParams.get('redirect'))));
          return;
        case 'POST /cdn-cgi/access/login':
          await startLogin(request, response);
          return;
        case 'POST /cdn-cgi/access/verify':
          await verifyLogin(request, response);
          return;
        case 'GET /cdn-cgi/access/logout': {
          const id = cookieOf(request, SESSION_COOKIE);
          if (id !== null) sessions.delete(id);
          response.writeHead(302, {
            Location: '/cdn-cgi/access/login',
            'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
          });
          response.end();
          return;
        }
        default: {
          const session = sessionOf(request);
          if (session === null) {
            const target = `/cdn-cgi/access/login?redirect=${encodeURIComponent(`${url.pathname}${url.search}`)}`;
            response.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
            response.end();
            return;
          }
          proxy(request, response, session);
        }
      }
    };
    handle().catch(() => {
      if (!response.headersSent) sendPage(response, 400, 'Bad request', '<p>The request could not be read.</p>');
    });
  });

  const ready = new Promise((resolveReady, reject) => {
    server.once('error', reject);
    // 127.0.0.1 only: the emulator prints the codes, so no other host may reach it.
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const bound = typeof address === 'object' && address !== null ? address.port : port;
      origin = `http://127.0.0.1:${bound}`;
      ownOrigins = new Set([origin, `http://localhost:${bound}`]);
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
    console.log('Local Access emulator is running. Add these lines to services/evm-relay/.dev.vars:');
    console.log('');
    console.log(`ACCESS_TEAM_DOMAIN=${origin}`);
    console.log(`ACCESS_AUD=${AUDIENCE}`);
    console.log(`ADMIN_EMAIL_DOMAIN=${options.emailDomain}`);
    console.log('');
    console.log(`Worker (upstream): ${options.upstream.origin}. Start it with \`yarn dev\` after you edit .dev.vars.`);
    console.log(`Open ${origin}/admin/ and sign in with an email that ends in @${options.emailDomain}.`);
    console.log('The one-time codes show here.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The emulator did not start');
    process.exitCode = 1;
  }
}
