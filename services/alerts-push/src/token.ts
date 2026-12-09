import { fromBase64Url, timingSafeEqualBytes, toBase64Url } from './encoding';

export const TOKEN_TTL_SEC = 15 * 60;

export interface JwtClaims {
  sub: string;
  gen: number;
  iat: number;
  exp: number;
}

const encoder = new TextEncoder();

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify'
  ]);
}

export async function issueAccessToken(
  secret: string,
  profileId: string,
  generation: number,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<{ token: string; expiresIn: number }> {
  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const claims: JwtClaims = {
    sub: profileId,
    gen: generation,
    iat: nowSec,
    exp: nowSec + TOKEN_TTL_SEC
  };
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput));
  return {
    token: `${signingInput}.${toBase64Url(new Uint8Array(sig))}`,
    expiresIn: TOKEN_TTL_SEC
  };
}

export async function verifyAccessToken(
  secret: string,
  token: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<JwtClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  let header: unknown;
  let claims: unknown;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64Url(headerB64)));
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch {
    return null;
  }
  if (!header || typeof header !== 'object' || (header as { alg?: string }).alg !== 'HS256') {
    return null;
  }

  const key = await importHmacKey(secret);
  const expectedSig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(`${headerB64}.${payloadB64}`))
  );
  let actualSig: Uint8Array;
  try {
    actualSig = fromBase64Url(sigB64);
  } catch {
    return null;
  }
  if (!timingSafeEqualBytes(expectedSig, actualSig)) return null;

  if (!claims || typeof claims !== 'object') return null;
  const c = claims as Partial<JwtClaims>;
  if (
    typeof c.sub !== 'string' ||
    !c.sub ||
    typeof c.gen !== 'number' ||
    !Number.isInteger(c.gen) ||
    typeof c.exp !== 'number' ||
    c.exp <= nowSec
  ) {
    return null;
  }
  return c as JwtClaims;
}
