// The signed cookies of the dashboard sign-in. The Worker keeps no session store: each cookie holds its
// own facts and an HMAC-SHA256 of them, with the key ADMIN_SESSION_SECRET.
//
// - The session cookie holds `{ v: 1, email, iat, exp }`: the operator, for SESSION_SECONDS.
// - The sign-in cookie holds `{ v: 1, state, nonce, verifier, iat, exp }`: the values of one sign-in, for
//   SIGNIN_SECONDS, from `/admin/auth/login` to `/admin/auth/callback`.
// - The sender cookie holds `{ v: 1, state, nonce, verifier, email, iat, exp }`: the values of one connection of the
//   alert sender (sender-flow.ts), for SIGNIN_SECONDS, from `/admin/auth/sender/login` to `/admin/auth/callback`.
//   `email` is the operator of the session that started it.
//
// A cookie value is `<base64url(JSON payload)>.<base64url(HMAC)>`. The HMAC input starts with a purpose label, so a
// cookie of one purpose is never a valid cookie of another purpose: a sign-in cookie never starts a sender
// connection, and the reverse. A cookie that fails any check is the same as no cookie. A stateless session cannot be
// revoked by itself: a new ADMIN_SESSION_SECRET ends every session.
import type { AdminGoogleAuth } from '../config';
import { isRecord } from '../http';
import { shape } from '../parse';
import type { Operator } from './contract';
import { base64UrlDecode, base64UrlEncode } from './encoding';
import { CLOCK_SKEW_SECONDS } from './jwt';

/** The lifetime of a session, in seconds: 12 hours. */
export const SESSION_SECONDS = 12 * 60 * 60;
/** The lifetime of a sign-in cookie, in seconds: 10 minutes. */
export const SIGNIN_SECONDS = 10 * 60;
/** The version of the cookie payloads. A cookie of another version is refused. */
export const COOKIE_VERSION = 1;

/**
 * The cookie names on a deployed (`https:`) origin. `__Host-`: the browser takes them only with Secure, Path=/ and no
 * Domain, so a subdomain cannot set them.
 */
export const SESSION_COOKIE = '__Host-relay_admin';
export const SIGNIN_COOKIE = '__Host-relay_signin';
export const SENDER_COOKIE = '__Host-relay_sender';
/** The cookie names on a loopback `http:` origin (local development), where a `__Host-` cookie cannot be set. */
export const LOCAL_SESSION_COOKIE = 'relay_admin';
export const LOCAL_SIGNIN_COOKIE = 'relay_signin';
export const LOCAL_SENDER_COOKIE = 'relay_sender';

/** The longest cookie value that the Worker reads. A session cookie is about 150 bytes. */
const MAX_COOKIE_VALUE = 2048;
/** A 32-byte value in base64url, with no padding: 43 characters. */
const RANDOM_VALUE = /^[A-Za-z0-9_-]{43}$/;
const HMAC = { name: 'HMAC', hash: 'SHA-256' };

export type CookiePurpose = 'session' | 'signin' | 'sender';

/** The label at the start of the HMAC input of each purpose. */
const PURPOSE_LABELS: Readonly<Record<CookiePurpose, string>> = {
  session: 'evm-relay-admin-session',
  signin: 'evm-relay-admin-signin',
  sender: 'evm-relay-admin-sender'
};

/** The values of one sign-in: each one is 32 random bytes in base64url. */
export interface SigninValues {
  state: string;
  nonce: string;
  /** The PKCE code verifier. */
  verifier: string;
}

/**
 * The operator email in lower case, or null. It must be a text that ends in `@` and the email domain exactly: a
 * subdomain and a lookalike domain are refused.
 */
export function operatorEmail(email: unknown, emailDomain: string): string | null {
  if (typeof email !== 'string') return null;
  const lower = email.toLowerCase();
  const at = lower.indexOf('@');
  if (at <= 0 || at !== lower.lastIndexOf('@') || lower.slice(at + 1) !== emailDomain) return null;
  return lower;
}

/** The name of the cookie of a purpose. */
export function cookieName(auth: AdminGoogleAuth, purpose: CookiePurpose): string {
  switch (purpose) {
    case 'session':
      return auth.loopback ? LOCAL_SESSION_COOKIE : SESSION_COOKIE;
    case 'signin':
      return auth.loopback ? LOCAL_SIGNIN_COOKIE : SIGNIN_COOKIE;
    case 'sender':
      return auth.loopback ? LOCAL_SENDER_COOKIE : SENDER_COOKIE;
  }
}

/** The attributes of each cookie. `Lax`: the callback arrives from a cross-site redirect of Google. */
function attributes(auth: AdminGoogleAuth, maxAge: number): string {
  const secure = auth.loopback ? '' : ' Secure;';
  return `Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=${maxAge}`;
}

/** The Set-Cookie value that removes the cookie of a purpose. */
export function clearCookie(auth: AdminGoogleAuth, purpose: CookiePurpose): string {
  return `${cookieName(auth, purpose)}=; ${attributes(auth, 0)}`;
}

/**
 * The value of the cookie `name` in a Cookie header, or null. The parse is strict: a name that is in the header two
 * times gives null, because the Worker cannot know which value the browser means.
 */
export function cookieValue(header: string | null, name: string): string | null {
  if (header === null) return null;
  const values: string[] = [];
  for (const part of header.split(';')) {
    const pair = part.trim();
    const equals = pair.indexOf('=');
    if (equals <= 0) continue;
    if (pair.slice(0, equals).trim() === name) values.push(pair.slice(equals + 1).trim());
  }
  const [value] = values;
  return values.length === 1 && value !== undefined && value !== '' ? value : null;
}

function hmacKey(auth: AdminGoogleAuth, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', auth.sessionSecret, HMAC, false, [usage]);
}

/** The HMAC input of a payload: the purpose label, a dot, and the base64url payload. */
function macInput(purpose: CookiePurpose, payload: string): Uint8Array {
  return new TextEncoder().encode(`${PURPOSE_LABELS[purpose]}.${payload}`);
}

/** The signed cookie value of a payload. */
async function signCookie(
  auth: AdminGoogleAuth,
  purpose: CookiePurpose,
  payload: Record<string, unknown>
): Promise<string> {
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(auth, 'sign'), macInput(purpose, encoded));
  return `${encoded}.${base64UrlEncode(new Uint8Array(mac))}`;
}

/**
 * The payload of a cookie whose HMAC is valid for the purpose, or null. `crypto.subtle.verify` compares in constant
 * time. The JSON parse comes only after the HMAC check.
 */
async function verifiedPayload(
  auth: AdminGoogleAuth,
  purpose: CookiePurpose,
  value: string | null
): Promise<Record<string, unknown> | null> {
  if (value === null || value.length > MAX_COOKIE_VALUE) return null;
  const [payload, mac, ...rest] = value.split('.');
  if (payload === undefined || mac === undefined || rest.length > 0) return null;
  const macBytes = base64UrlDecode(mac);
  const payloadBytes = base64UrlDecode(payload);
  if (macBytes === null || payloadBytes === null) return null;
  let valid: boolean;
  try {
    valid = await crypto.subtle.verify('HMAC', await hmacKey(auth, 'verify'), macBytes, macInput(purpose, payload));
  } catch {
    return null;
  }
  if (!valid) return null;
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(payloadBytes)
    );
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const isWholeSeconds = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

/**
 * True when the version is right and the time window is open now: `iat` not in the future (past the clock skew),
 * `exp` after now, and `exp - iat` at most the lifetime of the purpose.
 */
function isCurrent(fields: Record<string, unknown>, lifetime: number, nowSeconds: number): boolean {
  const { v, iat, exp } = fields;
  return (
    v === COOKIE_VERSION &&
    isWholeSeconds(iat) &&
    isWholeSeconds(exp) &&
    iat - CLOCK_SKEW_SECONDS <= nowSeconds &&
    exp > nowSeconds &&
    exp > iat &&
    exp - iat <= lifetime
  );
}

/** The exact fields of a payload, or null when it has another field or misses one. */
function fieldsOf(payload: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> | null {
  try {
    return shape(payload, 'cookie', fields);
  } catch {
    return null;
  }
}

const seconds = (nowMs: number): number => Math.floor(nowMs / 1000);

/** The Set-Cookie value of a new session of the operator. */
export async function sessionCookie(auth: AdminGoogleAuth, email: string, nowMs: number): Promise<string> {
  const iat = seconds(nowMs);
  const value = await signCookie(auth, 'session', { v: COOKIE_VERSION, email, iat, exp: iat + SESSION_SECONDS });
  return `${cookieName(auth, 'session')}=${value}; ${attributes(auth, SESSION_SECONDS)}`;
}

/**
 * The operator of the session cookie of the request, or null. The email must still be of ADMIN_EMAIL_DOMAIN, so a
 * change of the domain ends the sessions of the old domain.
 */
export async function readSession(request: Request, auth: AdminGoogleAuth, nowMs: number): Promise<Operator | null> {
  const value = cookieValue(request.headers.get('Cookie'), cookieName(auth, 'session'));
  const payload = await verifiedPayload(auth, 'session', value);
  if (payload === null) return null;
  const fields = fieldsOf(payload, ['v', 'email', 'iat', 'exp']);
  if (fields === null || !isCurrent(fields, SESSION_SECONDS, seconds(nowMs))) return null;
  const operator = operatorEmail(fields.email, auth.emailDomain);
  return operator !== null && operator === fields.email ? { email: operator } : null;
}

/** The Set-Cookie value of a new sign-in. */
export async function signinCookie(auth: AdminGoogleAuth, values: SigninValues, nowMs: number): Promise<string> {
  const iat = seconds(nowMs);
  const value = await signCookie(auth, 'signin', {
    v: COOKIE_VERSION,
    state: values.state,
    nonce: values.nonce,
    verifier: values.verifier,
    iat,
    exp: iat + SIGNIN_SECONDS
  });
  return `${cookieName(auth, 'signin')}=${value}; ${attributes(auth, SIGNIN_SECONDS)}`;
}

/** The values of the sign-in cookie of the request, or null. */
export async function readSignin(request: Request, auth: AdminGoogleAuth, nowMs: number): Promise<SigninValues | null> {
  const value = cookieValue(request.headers.get('Cookie'), cookieName(auth, 'signin'));
  const payload = await verifiedPayload(auth, 'signin', value);
  if (payload === null) return null;
  const fields = fieldsOf(payload, ['v', 'state', 'nonce', 'verifier', 'iat', 'exp']);
  if (fields === null || !isCurrent(fields, SIGNIN_SECONDS, seconds(nowMs))) return null;
  const { state, nonce, verifier } = fields;
  if (!isRandomValue(state) || !isRandomValue(nonce) || !isRandomValue(verifier)) return null;
  return { state, nonce, verifier };
}

/** The values of one connection of the alert sender: the values of a sign-in and the operator who started it. */
export interface SenderFlowValues extends SigninValues {
  email: string;
}

/** The Set-Cookie value of a new connection of the alert sender. */
export async function senderCookie(auth: AdminGoogleAuth, values: SenderFlowValues, nowMs: number): Promise<string> {
  const iat = seconds(nowMs);
  const value = await signCookie(auth, 'sender', {
    v: COOKIE_VERSION,
    state: values.state,
    nonce: values.nonce,
    verifier: values.verifier,
    email: values.email,
    iat,
    exp: iat + SIGNIN_SECONDS
  });
  return `${cookieName(auth, 'sender')}=${value}; ${attributes(auth, SIGNIN_SECONDS)}`;
}

/** The values of the sender cookie of the request, or null. The email must still be of ADMIN_EMAIL_DOMAIN. */
export async function readSenderFlow(
  request: Request,
  auth: AdminGoogleAuth,
  nowMs: number
): Promise<SenderFlowValues | null> {
  const value = cookieValue(request.headers.get('Cookie'), cookieName(auth, 'sender'));
  const payload = await verifiedPayload(auth, 'sender', value);
  if (payload === null) return null;
  const fields = fieldsOf(payload, ['v', 'state', 'nonce', 'verifier', 'email', 'iat', 'exp']);
  if (fields === null || !isCurrent(fields, SIGNIN_SECONDS, seconds(nowMs))) return null;
  const { state, nonce, verifier, email } = fields;
  if (!isRandomValue(state) || !isRandomValue(nonce) || !isRandomValue(verifier)) return null;
  const operator = operatorEmail(email, auth.emailDomain);
  return operator !== null && operator === email ? { state, nonce, verifier, email: operator } : null;
}

/** True for 32 bytes in base64url (43 characters). */
export function isRandomValue(value: unknown): value is string {
  return typeof value === 'string' && RANDOM_VALUE.test(value);
}
