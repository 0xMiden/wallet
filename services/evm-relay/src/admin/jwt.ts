// The RS256 token check of the dashboard sign-in, shared by the two providers: the Cloudflare Access token (access.ts)
// and the Google ID token (google.ts). It reads the signing keys from a JWKS URL, keeps them in isolate memory, and
// checks the signature of a compact JWT with WebCrypto. The claims are the business of the caller. No log line holds a
// token or a claim.
import { isRecord } from '../http';
import { base64UrlDecode } from './encoding';

/** The clock difference between the token issuer and the Worker that the time claims allow, in seconds. */
export const CLOCK_SKEW_SECONDS = 60;
/**
 * The time that the isolate keeps the signing keys of one JWKS URL, in milliseconds. Access rotates its key every 6
 * weeks and keeps the previous key in the list for 7 days. Google publishes a new key days before it uses it. So one
 * hour is safe.
 */
export const KEYS_TTL_MS = 60 * 60_000;
/**
 * The shortest time between two reads of the signing keys of one JWKS URL, in milliseconds. A token with an unknown
 * `kid` reads the keys again, but at most once in this interval, so a caller cannot make the Worker read the JWKS URL
 * on each request.
 */
export const KEYS_REFRESH_INTERVAL_MS = 60_000;
/** The time budget of one read of the signing keys, in milliseconds. */
export const KEYS_TIMEOUT_MS = 5_000;

/** The longest token that the parse reads. An Access token and a Google ID token are about 1 KiB. */
const MAX_TOKEN_LENGTH = 16 * 1024;
/** The most keys that the Worker imports from one key list. Access serves two, Google two or three. */
const MAX_KEYS = 16;
const MAX_KID_LENGTH = 256;
const RSA_PKCS1 = 'RSASSA-PKCS1-v1_5';

export type KeysFetcher = (url: string, init: RequestInit) => Promise<Response>;

const defaultFetcher: KeysFetcher = (url, init) => fetch(url, init);

/** A token that fails a check: its form, its key or its signature. The caller maps it to its own answer. */
export class TokenError extends Error {}

/** The Worker has no current key list and cannot read one. */
export class KeysUnavailableError extends Error {}

interface KeySet {
  keys: ReadonlyMap<string, CryptoKey>;
  /** Milliseconds. */
  readAt: number;
}

interface UrlKeys {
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
 * The signing keys of each JWKS URL, kept in isolate memory. The fetcher and the clock are injectable for tests. The
 * URLs come from the config only, never from a request.
 */
export class SigningKeys {
  /** The number of reads of a JWKS URL. The tests read it. */
  reads = 0;
  private readonly urls = new Map<string, UrlKeys>();

  constructor(
    private readonly fetcher: KeysFetcher = defaultFetcher,
    private readonly now: () => number = () => Date.now()
  ) {}

  /**
   * The key of `kid`, or null when the JWKS URL has no such key. Throws KeysUnavailableError when the Worker has no
   * current key list and cannot read one.
   */
  async key(certsUrl: string, kid: string): Promise<CryptoKey | null> {
    const entry = this.entryOf(certsUrl);
    const known = this.currentSet(entry)?.keys.get(kid);
    if (known !== undefined) return known;
    await this.refresh(certsUrl, entry);
    const set = this.currentSet(entry);
    if (set === null) throw new KeysUnavailableError('The signing keys are not available.');
    return set.keys.get(kid) ?? null;
  }

  private entryOf(certsUrl: string): UrlKeys {
    const known = this.urls.get(certsUrl);
    if (known !== undefined) return known;
    const entry: UrlKeys = { set: null, lastRead: null, pending: null };
    this.urls.set(certsUrl, entry);
    return entry;
  }

  /** The key list when it is younger than KEYS_TTL_MS, else null. */
  private currentSet(entry: UrlKeys): KeySet | null {
    if (entry.set === null || this.now() - entry.set.readAt >= KEYS_TTL_MS) return null;
    return entry.set;
  }

  /** Read the key list again, unless a read is in progress or the last read is younger than the interval. */
  private refresh(certsUrl: string, entry: UrlKeys): Promise<void> {
    if (entry.pending !== null) return entry.pending;
    if (entry.lastRead !== null && this.now() - entry.lastRead < KEYS_REFRESH_INTERVAL_MS) return Promise.resolve();
    entry.lastRead = this.now();
    entry.pending = this.read(certsUrl)
      .then(
        keys => {
          entry.set = { keys, readAt: this.now() };
        },
        () => {
          // A fixed text: the URL is not secret, but the line needs no value.
          console.warn('evm-relay: the signing keys of the dashboard sign-in could not be read.');
        }
      )
      .finally(() => {
        entry.pending = null;
      });
    return entry.pending;
  }

  private async read(certsUrl: string): Promise<Map<string, CryptoKey>> {
    this.reads += 1;
    // `manual`: a redirect is not `ok`, so the Worker never takes keys from another host.
    const response = await this.fetcher(certsUrl, {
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

/** The key cache of the isolate. Each request of the live Worker uses it, for each provider. */
export const sharedSigningKeys = new SigningKeys();

/** Decode one base64url part of a compact JWT. No padding is allowed. */
function base64UrlBytes(part: string): Uint8Array {
  const bytes = base64UrlDecode(part);
  if (bytes === null) throw new TokenError('A token part is not base64url.');
  return bytes;
}

/** The JSON object of one base64url part. */
function jsonPart(part: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(base64UrlBytes(part)));
  } catch {
    throw new TokenError('A token part is not JSON.');
  }
  if (!isRecord(value)) throw new TokenError('A token part is not a JSON object.');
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
  if (token.length > MAX_TOKEN_LENGTH) throw new TokenError('The token is too long.');
  const [header, payload, signature, ...rest] = token.split('.');
  if (header === undefined || payload === undefined || signature === undefined || rest.length > 0) {
    throw new TokenError('The token does not have three parts.');
  }
  const fields = jsonPart(header);
  const { alg, kid, typ, crit } = fields;
  if (alg !== 'RS256' || typeof kid !== 'string' || kid === '' || kid.length > MAX_KID_LENGTH) {
    throw new TokenError('The token header is not RS256 with a key id.');
  }
  if ((typ !== undefined && typ !== 'JWT') || crit !== undefined) throw new TokenError('The token header is refused.');
  return {
    kid,
    signingInput: new TextEncoder().encode(`${header}.${payload}`),
    signature: base64UrlBytes(signature),
    payload
  };
}

async function signatureIsValid(key: CryptoKey, token: CompactToken): Promise<boolean> {
  try {
    return await crypto.subtle.verify(RSA_PKCS1, key, token.signature, token.signingInput);
  } catch {
    return false;
  }
}

/**
 * The claims of a compact RS256 JWT whose signature a key of `certsUrl` verifies. The parse comes before the key read,
 * so a malformed token reads no keys. Throws TokenError for a bad token and KeysUnavailableError when no key list is
 * available. The caller checks the claims.
 */
export async function verifiedClaims(
  token: string,
  certsUrl: string,
  keys: SigningKeys
): Promise<Record<string, unknown>> {
  const parsed = parseToken(token);
  const key = await keys.key(certsUrl, parsed.kid);
  if (key === null || !(await signatureIsValid(key, parsed))) throw new TokenError('The token signature is not valid.');
  return jsonPart(parsed.payload);
}

/** True when `aud` is the audience, or a list of strings that holds it. */
export function hasAudience(aud: unknown, audience: string): boolean {
  if (typeof aud === 'string') return aud === audience;
  if (!Array.isArray(aud)) return false;
  const values: unknown[] = aud;
  return values.every(value => typeof value === 'string') && values.includes(audience);
}

/** True for a finite number of seconds. */
export const isSeconds = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
