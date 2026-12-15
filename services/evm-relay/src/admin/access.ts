// Check the Cloudflare Access token of a dashboard request (`/admin`) in the `access` provider. Access signs a JWT for
// each request that passes its login and sends it in the header Cf-Access-Jwt-Assertion. The Worker checks the token
// itself, because its workers.dev URL has no Access in front of it: there, any caller can send any header. The key
// cache and the signature check are in jwt.ts, and use WebCrypto only. No log line holds a token or an email.
import type { AdminAccessConfig } from '../config';
import { ApiError } from '../errors';
import type { Operator } from './contract';
import {
  hasAudience,
  isSeconds,
  KeysUnavailableError,
  sharedSigningKeys,
  TokenError,
  verifiedClaims,
  CLOCK_SKEW_SECONDS,
  type SigningKeys
} from './jwt';

export {
  CLOCK_SKEW_SECONDS,
  KEYS_REFRESH_INTERVAL_MS,
  KEYS_TIMEOUT_MS,
  KEYS_TTL_MS,
  SigningKeys as AccessKeys,
  type KeysFetcher
} from './jwt';

/** The request header that holds the Access token. */
export const ACCESS_TOKEN_HEADER = 'Cf-Access-Jwt-Assertion';
/** The path of the signing keys (a JWKS) under the team domain. */
export const CERTS_PATH = '/cdn-cgi/access/certs';

/** The key cache of the isolate. Each request of the live Worker uses it. */
export const sharedAccessKeys = sharedSigningKeys;

/** One generic answer for each bad token, so the answer tells a caller nothing about the check that failed. */
const unauthorized = (): ApiError => new ApiError(401, 'unauthorized', 'A valid Access token is required.');
const forbidden = (): ApiError => new ApiError(403, 'forbidden', 'The operator email is not allowed.');
const keysUnavailable = (): ApiError =>
  new ApiError(503, 'service_unavailable', 'The Access signing keys are not available. Try again later.');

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
 * are refused. This repeats the Access policy on purpose, so a wrong policy alone does not open the dashboard. The
 * google provider uses the same rule.
 */
export function operatorEmail(email: unknown, emailDomain: string): string {
  if (typeof email !== 'string') throw forbidden();
  const lower = email.toLowerCase();
  const at = lower.indexOf('@');
  if (at <= 0 || at !== lower.lastIndexOf('@') || lower.slice(at + 1) !== emailDomain) throw forbidden();
  return lower;
}

/** The signed claims of the token, or the API error of a bad token. */
async function claimsOf(token: string, access: AdminAccessConfig, keys: SigningKeys): Promise<Record<string, unknown>> {
  try {
    return await verifiedClaims(token, `${access.teamDomain}${CERTS_PATH}`, keys);
  } catch (error) {
    switch (true) {
      case error instanceof TokenError:
        throw unauthorized();
      case error instanceof KeysUnavailableError:
        throw keysUnavailable();
      default:
        throw error;
    }
  }
}

/**
 * Check the Access token of the request and return its operator. A missing or bad token is `401 unauthorized`; a
 * valid token of an email outside the email domain is `403 forbidden`.
 */
export async function verifyAccess(
  request: Request,
  access: AdminAccessConfig,
  keys: SigningKeys = sharedAccessKeys,
  now: () => number = () => Date.now()
): Promise<Operator> {
  const value = request.headers.get(ACCESS_TOKEN_HEADER);
  if (value === null || value === '') throw unauthorized();
  const claims = await claimsOf(value, access, keys);
  checkClaims(claims, access, now());
  return { email: operatorEmail(claims.email, access.emailDomain) };
}
