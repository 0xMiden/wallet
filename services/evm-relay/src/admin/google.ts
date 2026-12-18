// The `google` provider of the dashboard: the OAuth 2.0 authorization code flow with PKCE (S256), `state` and `nonce`,
// done by the Worker, then the Worker's own signed session cookie (session.ts).
//
// GET  /admin/auth/login     Make state, nonce and the PKCE verifier, keep them in the signed sign-in cookie, and
//                            redirect to the authorization endpoint.
// GET  /admin/auth/callback  Check state, send the code to the token endpoint, check the ID token, set the session.
// POST /admin/auth/logout    Remove the session cookie.
//
// The connection of the alert sender (sender-flow.ts) uses the same client, the same callback path and the helpers
// below, with a cookie of its own purpose (session.ts). The gate sends a callback to that flow only when the sender
// cookie holds the `state` of the query.
//
// Every redirect of the Worker goes to a fixed relative location, and the sign-in page gets only a fixed error code
// (SigninError). No answer holds a value of the request, and no log line holds a code, a token or an email.
import { GOOGLE_CALLBACK_PATH, type AdminGoogleAuth } from '../config';
import { isRecord } from '../http';
import { operatorEmail } from './access';
import { base64UrlEncode, sameText } from './encoding';
import { CLOCK_SKEW_SECONDS, isSeconds, verifiedClaims, type SigningKeys } from './jwt';
import { clearCookie, readSignin, sessionCookie, signinCookie, type SigninValues } from './session';

export const SIGNIN_PATH = '/admin/signin';
export const SIGNIN_SCRIPT_PATH = '/admin/signin.js';
export const STYLE_PATH = '/admin/style.css';
export const LOGIN_PATH = '/admin/auth/login';
export const CALLBACK_PATH = GOOGLE_CALLBACK_PATH;
export const LOGOUT_PATH = '/admin/auth/logout';
/** The start of the connection of the alert sender (sender-flow.ts). It needs a session. */
export const SENDER_LOGIN_PATH = '/admin/auth/sender/login';

/** The static files that a caller without a session can read: the sign-in page and its two files. */
export const PUBLIC_FILES: ReadonlySet<string> = new Set([SIGNIN_PATH, SIGNIN_SCRIPT_PATH, STYLE_PATH]);

/** The scopes of the sign-in: only the identity and the email. */
export const SCOPES = 'openid email';
/** The time budget of the code exchange, in milliseconds. */
export const TOKEN_TIMEOUT_MS = 5_000;
/** The size of state, nonce and the PKCE verifier, in random bytes. */
export const RANDOM_BYTES = 32;

/**
 * The error codes that the sign-in page can show. `denied`: Google gave an error (for example, the operator cancelled).
 * `state`: the sign-in cookie is missing, expired or does not match. `failed`: the code exchange or the ID token check
 * failed. `domain`: a valid Google account that is not of the Workspace domain, or whose email is not verified.
 */
export type SigninError = 'denied' | 'state' | 'failed' | 'domain';

/** A source of random bytes. The tests give a fixed one. */
export type RandomSource = (length: number) => Uint8Array;
/** The fetch of the token endpoint. The tests give a fake one. */
export type TokenFetcher = (url: string, init: RequestInit) => Promise<Response>;

export const defaultRandom: RandomSource = length => crypto.getRandomValues(new Uint8Array(length));
export const defaultTokenFetcher: TokenFetcher = (url, init) => fetch(url, init);

/** The dependencies of the flow. The gate gives the live ones; the tests give fakes. */
export interface GoogleDeps {
  keys: SigningKeys;
  fetcher: TokenFetcher;
  random: RandomSource;
  /** Milliseconds. */
  now: () => number;
  tokenTimeoutMs: number;
  /**
   * Record the operator of a new session for the low-gas alerts (src/alerts/store.ts). A failure is one fixed log line:
   * it never stops the sign-in.
   */
  recordOperator?: (email: string) => Promise<void>;
}

const NO_STORE = 'private, no-store';
/** The longest `code` that the callback accepts. A Google code is about 75 characters. */
export const MAX_CODE_LENGTH = 2048;
/** The longest answer of the token endpoint that the Worker reads. */
const MAX_TOKEN_ANSWER = 64 * 1024;
/** The longest refresh token that the Worker accepts. A Google refresh token is about 100 characters. */
const MAX_REFRESH_TOKEN = 2048;
/** The longest `scope` of a token answer that the Worker reads. */
const MAX_SCOPE = 4096;
/** Visible ASCII only: the form of a refresh token. */
const TOKEN_TEXT = /^[\x21-\x7e]+$/;

/** A redirect to a location of the config or a fixed path, with no-store and the cookies to set. */
export function redirect(location: string, cookies: readonly string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': NO_STORE });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

/** A redirect to the sign-in page with a fixed error code. */
function signinError(error: SigninError, cookies: readonly string[]): Response {
  return redirect(`${SIGNIN_PATH}?error=${error}`, cookies);
}

/** The redirect of `/admin` and `/admin/` for a caller with no session. */
export function signinRedirect(): Response {
  return redirect(SIGNIN_PATH);
}

/** The base64url SHA-256 of the PKCE verifier: the S256 code challenge (RFC 7636). */
export async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/** 32 random bytes in base64url: a state, a nonce or a PKCE verifier. */
export function randomValue(random: RandomSource): string {
  const bytes = random(RANDOM_BYTES);
  if (bytes.length !== RANDOM_BYTES) throw new Error('The random source gave a wrong length.');
  return base64UrlEncode(bytes);
}

/** GET /admin/auth/login: start a sign-in. */
export async function login(auth: AdminGoogleAuth, deps: GoogleDeps): Promise<Response> {
  const values: SigninValues = {
    state: randomValue(deps.random),
    nonce: randomValue(deps.random),
    verifier: randomValue(deps.random)
  };
  const query = new URLSearchParams({
    client_id: auth.clientId,
    redirect_uri: auth.redirectUri,
    response_type: 'code',
    scope: SCOPES,
    state: values.state,
    nonce: values.nonce,
    code_challenge: await codeChallenge(values.verifier),
    code_challenge_method: 'S256',
    // A hint only: Google shows the accounts of the domain. The callback checks the `hd` claim itself.
    hd: auth.emailDomain,
    prompt: 'select_account'
  });
  return redirect(`${auth.oidc.authorize}?${query.toString()}`, [await signinCookie(auth, values, deps.now())]);
}

/** The one value of a query parameter, or null when it is missing, empty or in the query more than one time. */
export function oneParam(url: URL, name: string): string | null {
  const values = url.searchParams.getAll(name);
  const [value] = values;
  return values.length === 1 && value !== undefined && value !== '' ? value : null;
}

/** The fields of a token answer that the Worker reads. */
export interface TokenAnswer {
  idToken: string;
  /** Null when the answer has no refresh token, or one that is not a short visible ASCII text. */
  refreshToken: string | null;
  /** The granted scopes, separated by spaces. Null when the answer has no `scope` text. */
  scope: string | null;
}

/** The refresh token of a token answer, or null. */
function refreshTokenOf(value: unknown): string | null {
  return typeof value === 'string' && value.length <= MAX_REFRESH_TOKEN && TOKEN_TEXT.test(value) ? value : null;
}

/**
 * Send the code to the token endpoint and return the fields of its answer, or null on any failure. The answer is never
 * logged: it holds tokens. The sign-in reads only the ID token; the sender connection (sender-flow.ts) also reads the
 * refresh token and the scope.
 */
export async function exchangeCode(
  code: string,
  signin: SigninValues,
  auth: AdminGoogleAuth,
  deps: GoogleDeps
): Promise<TokenAnswer | null> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: auth.clientId,
    client_secret: auth.clientSecret,
    redirect_uri: auth.redirectUri,
    code_verifier: signin.verifier
  });
  try {
    // `manual`: a redirect is not `ok`, so the Worker never sends the code to another host.
    const response = await deps.fetcher(auth.oidc.token, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(deps.tokenTimeoutMs)
    });
    if (!response.ok) {
      // The status only: the body of an error can hold a value of the request.
      console.warn(`evm-relay: the Google code exchange answered ${response.status}.`);
      await response.body?.cancel();
      return null;
    }
    const text = await response.text();
    if (text.length > MAX_TOKEN_ANSWER) return null;
    const answer: unknown = JSON.parse(text);
    if (!isRecord(answer) || typeof answer.id_token !== 'string' || answer.id_token === '') return null;
    const { scope } = answer;
    return {
      idToken: answer.id_token,
      refreshToken: refreshTokenOf(answer.refresh_token),
      scope: typeof scope === 'string' && scope.length <= MAX_SCOPE ? scope : null
    };
  } catch (error) {
    // The error name only, for example TimeoutError.
    console.warn(`evm-relay: the Google code exchange failed: ${error instanceof Error ? error.name : 'unknown'}.`);
    return null;
  }
}

/** The result of the ID token check: the operator email, or the error code of the sign-in page. */
export type IdTokenResult = { ok: true; email: string } | { ok: false; error: 'failed' | 'domain' };

const FAILED: IdTokenResult = { ok: false, error: 'failed' };
const DOMAIN: IdTokenResult = { ok: false, error: 'domain' };

/**
 * Check the ID token. A token that fails the signature, `iss`, `aud`, `azp`, the time claims or `nonce` is `failed`. A
 * valid token whose email is not verified, whose `hd` is not ADMIN_EMAIL_DOMAIN, or whose email is not of that domain
 * is `domain`. Both checks of the domain apply: `hd` proves a Workspace account, and the email names the operator.
 */
export async function verifyIdToken(
  token: string,
  auth: AdminGoogleAuth,
  nonce: string,
  keys: SigningKeys,
  nowMs: number
): Promise<IdTokenResult> {
  let claims: Record<string, unknown>;
  try {
    claims = await verifiedClaims(token, auth.oidc.certs, keys);
  } catch {
    return FAILED;
  }
  const now = nowMs / 1000;
  const { iss, aud, azp, exp, iat, nbf } = claims;
  switch (true) {
    case typeof iss !== 'string' || !auth.oidc.issuers.includes(iss):
    case aud !== auth.clientId:
    case azp !== undefined && azp !== auth.clientId:
    case !isSeconds(exp) || exp + CLOCK_SKEW_SECONDS <= now:
    case !isSeconds(iat) || iat - CLOCK_SKEW_SECONDS > now:
    case nbf !== undefined && (!isSeconds(nbf) || nbf - CLOCK_SKEW_SECONDS > now):
    case typeof claims.nonce !== 'string' || !sameText(claims.nonce, nonce):
      return FAILED;
    case claims.email_verified !== true:
    case typeof claims.hd !== 'string' || claims.hd.toLowerCase() !== auth.emailDomain:
      return DOMAIN;
  }
  try {
    return { ok: true, email: operatorEmail(claims.email, auth.emailDomain) };
  } catch {
    return DOMAIN;
  }
}

/** GET /admin/auth/callback: finish a sign-in. Each answer removes the sign-in cookie. */
export async function callback(request: Request, url: URL, auth: AdminGoogleAuth, deps: GoogleDeps): Promise<Response> {
  const clearSignin = clearCookie(auth, 'signin');
  if (url.searchParams.has('error')) return signinError('denied', [clearSignin]);
  const signin = await readSignin(request, auth, deps.now());
  const state = oneParam(url, 'state');
  if (signin === null || state === null || !sameText(state, signin.state)) return signinError('state', [clearSignin]);
  const code = oneParam(url, 'code');
  if (code === null || code.length > MAX_CODE_LENGTH) return signinError('failed', [clearSignin]);
  const answer = await exchangeCode(code, signin, auth, deps);
  if (answer === null) return signinError('failed', [clearSignin]);
  const result = await verifyIdToken(answer.idToken, auth, signin.nonce, deps.keys, deps.now());
  if (!result.ok) return signinError(result.error, [clearSignin]);
  await recordOperator(deps, result.email);
  return redirect('/admin/', [clearSignin, await sessionCookie(auth, result.email, deps.now())]);
}

/** Record the operator of a new session for the alerts. It never throws. */
async function recordOperator(deps: GoogleDeps, email: string): Promise<void> {
  if (deps.recordOperator === undefined) return;
  try {
    await deps.recordOperator(email);
  } catch {
    // A fixed text only: never the email.
    console.error('evm-relay: the operator of a new session could not be recorded for the alerts.');
  }
}

/** POST /admin/auth/logout: remove the session cookie. It answers the same with or without a session. */
export function logout(auth: AdminGoogleAuth): Response {
  const headers = new Headers({ 'Cache-Control': NO_STORE });
  headers.append('Set-Cookie', clearCookie(auth, 'session'));
  return new Response(null, { status: 204, headers });
}
