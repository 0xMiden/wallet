// Check the Cloudflare Access token of a dashboard request (`/admin`). Access signs a JWT for each request that passes
// its login and sends it in the header Cf-Access-Jwt-Assertion. The Worker checks the token itself, because its
// workers.dev URL has no Access in front of it: there, any caller can send any header. The check uses WebCrypto only.
// No log line holds a token or an email.
import type { AdminAccessConfig } from '../config';
import { ApiError } from '../errors';
import { isRecord } from '../http';
import type { Operator } from './contract';

/** The request header that holds the Access token. */
export const ACCESS_TOKEN_HEADER = 'Cf-Access-Jwt-Assertion';
/** The clock difference between Access and the Worker that `exp` and `nbf` allow, in seconds. */
export const CLOCK_SKEW_SECONDS = 60;
/**
 * The time that the isolate keeps the signing keys of a team domain, in milliseconds. Access rotates its key every 6
 * weeks and keeps the previous key in the list for 7 days, so one hour is safe.
 */
export const KEYS_TTL_MS = 60 * 60_000;
/**
 * The shortest time between two reads of the signing keys of one team domain, in milliseconds. A token with an unknown
 * `kid` reads the keys again, but at most once in this interval, so a caller cannot make the Worker read the certs
 * endpoint on each request.
 */
export const KEYS_REFRESH_INTERVAL_MS = 60_000;
/** The time budget of one read of the signing keys, in milliseconds. */
export const KEYS_TIMEOUT_MS = 5_000;
/** The path of the signing keys (a JWKS) under the team domain. */
export const CERTS_PATH = '/cdn-cgi/access/certs';

/** The longest token that the parse reads. An Access token is about 1 KiB. */
const MAX_TOKEN_LENGTH = 16 * 1024;
/** The most keys that the Worker imports from one key list. Access serves two. */
const MAX_KEYS = 16;
const MAX_KID_LENGTH = 256;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const RSA_PKCS1 = 'RSASSA-PKCS1-v1_5';

export type KeysFetcher = (url: string, init: RequestInit) => Promise<Response>;

const defaultFetcher: KeysFetcher = (url, init) => fetch(url, init);

/** One generic answer for each bad token, so the answer tells a caller nothing about the check that failed. */
const unauthorized = (): ApiError => new ApiError(401, 'unauthorized', 'A valid Access token is required.');
const forbidden = (): ApiError => new ApiError(403, 'forbidden', 'The operator email is not allowed.');
const keysUnavailable = (): ApiError =>
  new ApiError(503, 'service_unavailable', 'The Access signing keys are not available. Try again later.');

interface KeySet {
  keys: ReadonlyMap<string, CryptoKey>;
  /** Milliseconds. */
  readAt: number;
}

interface TeamKeys {
  set: KeySet | null;
  /** The time of the last read, also of a failed one, in milliseconds. */
  lastRead: number | null;
  /** The read in progress. Concurrent requests wait for it, and do not start a second read. */
  pending: Promise<void> | null;
}

/** The RSA public key of one JWKS entry, or null for an entry that is not an RS256 signing key. */
function rsaKeyOf(entry: unknown): { kid: string; jwk: JsonWebKey } | null {
  if (!isRecord(entry)) return null;
  const { kid, kty, alg, use, n, e } = entry;
  if (typeof kid !== 'string' || kid === '' || kty !== 'RSA' || typeof n !== 'string' || typeof e !== 'string') {
    return null;
  }
  if ((alg !== undefined && alg !== 'RS256') || (use !== undefined && use !== 'sig')) return null;
  return { kid, jwk: { kty: 'RSA', n, e, alg: 'RS256', ext: true } };
}

/** Import the RS256 keys of a JWKS body. An entry that does not import is skipped. */
async function importKeys(body: unknown): Promise<Map<string, CryptoKey>> {
  if (!isRecord(body) || !Array.isArray(body.keys)) throw new Error('The key list is not a JWKS.');
  const entries: unknown[] = body.keys;
  const keys = new Map<string, CryptoKey>();
  for (const entry of entries.slice(0, MAX_KEYS)) {
    const key = rsaKeyOf(entry);
    if (key === null) continue;
    try {
      keys.set(
        key.kid,
        await crypto.subtle.importKey('jwk', key.jwk, { name: RSA_PKCS1, hash: 'SHA-256' }, false, ['verify'])
      );
    } catch {
      // A key that WebCrypto refuses verifies no token.
    }
  }
  return keys;
}

/**
 * The signing keys of each team domain, kept in isolate memory. The fetcher and the clock are injectable for tests.
 */
export class AccessKeys {
  /** The number of reads of a certs endpoint. The tests read it. */
  reads = 0;
  private readonly teams = new Map<string, TeamKeys>();

  constructor(
    private readonly fetcher: KeysFetcher = defaultFetcher,
    private readonly now: () => number = () => Date.now()
  ) {}

  /**
   * The key of `kid`, or null when the team domain has no such key. Throws `503 service_unavailable` when the Worker
   * has no current key list and cannot read one.
   */
  async key(teamDomain: string, kid: string): Promise<CryptoKey | null> {
    const team = this.teamOf(teamDomain);
    const known = this.currentSet(team)?.keys.get(kid);
    if (known !== undefined) return known;
    await this.refresh(teamDomain, team);
    const set = this.currentSet(team);
    if (set === null) throw keysUnavailable();
    return set.keys.get(kid) ?? null;
  }

  private teamOf(teamDomain: string): TeamKeys {
    const known = this.teams.get(teamDomain);
    if (known !== undefined) return known;
    const team: TeamKeys = { set: null, lastRead: null, pending: null };
    this.teams.set(teamDomain, team);
    return team;
  }

  /** The key list when it is younger than KEYS_TTL_MS, else null. */
  private currentSet(team: TeamKeys): KeySet | null {
    if (team.set === null || this.now() - team.set.readAt >= KEYS_TTL_MS) return null;
    return team.set;
  }

  /** Read the key list again, unless a read is in progress or the last read is younger than the interval. */
  private refresh(teamDomain: string, team: TeamKeys): Promise<void> {
    if (team.pending !== null) return team.pending;
    if (team.lastRead !== null && this.now() - team.lastRead < KEYS_REFRESH_INTERVAL_MS) return Promise.resolve();
    team.lastRead = this.now();
    team.pending = this.read(teamDomain)
      .then(
        keys => {
          team.set = { keys, readAt: this.now() };
        },
        () => {
          // A fixed text: the team domain is not secret, but the line needs no value.
          console.warn('evm-relay: the Access signing keys could not be read.');
        }
      )
      .finally(() => {
        team.pending = null;
      });
    return team.pending;
  }

  private async read(teamDomain: string): Promise<Map<string, CryptoKey>> {
    this.reads += 1;
    // `manual`: a redirect is not `ok`, so the Worker never takes keys from another host.
    const response = await this.fetcher(`${teamDomain}${CERTS_PATH}`, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(KEYS_TIMEOUT_MS)
    });
    if (!response.ok) throw new Error('The certs endpoint did not answer 200.');
    const body: unknown = await response.json();
    return importKeys(body);
  }
}

/** The key cache of the isolate. Each request of the live Worker uses it. */
export const sharedAccessKeys = new AccessKeys();

/** Decode one base64url part of a compact JWT. No padding is allowed. */
function base64UrlBytes(part: string): Uint8Array {
  if (!BASE64URL.test(part) || part.length % 4 === 1) throw unauthorized();
  const base64 = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw unauthorized();
  }
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

/** The JSON object of one base64url part. */
function jsonPart(part: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(base64UrlBytes(part)));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw unauthorized();
  }
  if (!isRecord(value)) throw unauthorized();
  return value;
}

interface CompactToken {
  kid: string;
  /** The ASCII bytes of `<header>.<payload>`: the input of the signature. */
  signingInput: Uint8Array;
  signature: Uint8Array;
  /** The base64url payload. The Worker reads it only after the signature check. */
  payload: string;
}

/**
 * Parse a compact JWT strictly: three base64url parts, a JSON header with `alg` RS256 and a `kid`, an optional `typ`
 * of `JWT`, and no `crit` (the Worker knows no header extension).
 */
function parseToken(token: string): CompactToken {
  if (token.length > MAX_TOKEN_LENGTH) throw unauthorized();
  const [header, payload, signature, ...rest] = token.split('.');
  if (header === undefined || payload === undefined || signature === undefined || rest.length > 0) {
    throw unauthorized();
  }
  const fields = jsonPart(header);
  const { alg, kid, typ, crit } = fields;
  if (alg !== 'RS256' || typeof kid !== 'string' || kid === '' || kid.length > MAX_KID_LENGTH) throw unauthorized();
  if ((typ !== undefined && typ !== 'JWT') || crit !== undefined) throw unauthorized();
  return {
    kid,
    signingInput: new TextEncoder().encode(`${header}.${payload}`),
    signature: base64UrlBytes(signature),
    payload
  };
}

/** True when `aud` is the audience, or a list of strings that holds it. */
function hasAudience(aud: unknown, audience: string): boolean {
  if (typeof aud === 'string') return aud === audience;
  if (!Array.isArray(aud)) return false;
  const values: unknown[] = aud;
  return values.every(value => typeof value === 'string') && values.includes(audience);
}

/** True for a finite number of seconds. */
const isSeconds = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Check `iss`, `aud`, `exp` and `nbf`. `nowMs` is the Worker clock. */
function checkClaims(claims: Record<string, unknown>, access: AdminAccessConfig, nowMs: number): void {
  const { iss, aud, exp, nbf } = claims;
  const now = nowMs / 1000;
  if (iss !== access.teamDomain || !hasAudience(aud, access.audience)) throw unauthorized();
  if (!isSeconds(exp) || exp + CLOCK_SKEW_SECONDS <= now) throw unauthorized();
  if (nbf !== undefined && (!isSeconds(nbf) || nbf - CLOCK_SKEW_SECONDS > now)) throw unauthorized();
}

/**
 * The operator email, lower case. It must end in `@` and the email domain exactly: a subdomain and a lookalike domain
 * are refused. This repeats the Access policy on purpose, so a wrong policy alone does not open the dashboard.
 */
export function operatorEmail(email: unknown, emailDomain: string): string {
  if (typeof email !== 'string') throw forbidden();
  const lower = email.toLowerCase();
  const at = lower.indexOf('@');
  if (at <= 0 || at !== lower.lastIndexOf('@') || lower.slice(at + 1) !== emailDomain) throw forbidden();
  return lower;
}

async function signatureIsValid(key: CryptoKey, token: CompactToken): Promise<boolean> {
  try {
    return await crypto.subtle.verify(RSA_PKCS1, key, token.signature, token.signingInput);
  } catch {
    return false;
  }
}

/**
 * Check the Access token of the request and return its operator. A missing or bad token is `401 unauthorized`; a
 * valid token of an email outside the email domain is `403 forbidden`.
 */
export async function verifyAccess(
  request: Request,
  access: AdminAccessConfig,
  keys: AccessKeys = sharedAccessKeys,
  now: () => number = () => Date.now()
): Promise<Operator> {
  const value = request.headers.get(ACCESS_TOKEN_HEADER);
  if (value === null || value === '') throw unauthorized();
  const token = parseToken(value);
  const key = await keys.key(access.teamDomain, token.kid);
  if (key === null || !(await signatureIsValid(key, token))) throw unauthorized();
  const claims = jsonPart(token.payload);
  checkClaims(claims, access, now());
  return { email: operatorEmail(claims.email, access.emailDomain) };
}
