import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { utf8ToBytes } from '@noble/hashes/utils';

import { sha256Hex } from './crypto';
import { hexToBytes, toBase64Url } from './encoding';
import { HttpError } from './errors';
import { enforceRateLimit } from './rate-limit';
import { issueAccessToken, verifyAccessToken } from './token';
import type { AuthContext, Env } from './types';
import { validateSecp256k1PublicKeyHex } from './validation';

const NONCE_TTL_MS = 5 * 60 * 1000;
const MIN_JWT_SECRET_LEN = 32;

export function getJwtSecret(env: Env): string {
  const secret = env.JWT_SECRET?.trim() ?? '';
  if (secret.length < MIN_JWT_SECRET_LEN) {
    throw new HttpError(500, 'misconfigured_server', 'JWT_SECRET must be at least 32 characters');
  }
  return secret;
}

export function clientIpFromRequest(req?: Request): string {
  const cfIp = req?.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xff = req?.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return xff || 'unknown';
}

export async function handleAuthNonce(
  db: D1Database,
  rawBody: unknown,
  nowMs = Date.now(),
  clientIp = 'unknown'
): Promise<{ nonce: string }> {
  await enforceRateLimit(db, `nonce:ip:${clientIp}`, 60, 60, nowMs);
  const pubHex = validateSecp256k1PublicKeyHex(
    rawBody && typeof rawBody === 'object' ? (rawBody as { publicKey?: unknown }).publicKey : undefined
  );
  await enforceRateLimit(db, `nonce:${pubHex}`, 30, 60, nowMs);

  // Bounded sweep so unbounded expired rows cannot stall an auth call
  await db
    .prepare(
      'DELETE FROM auth_nonces WHERE rowid IN (SELECT rowid FROM auth_nonces WHERE expires_at <= ? LIMIT 200)'
    )
    .bind(nowMs)
    .run();

  const nonceBytes = crypto.getRandomValues(new Uint8Array(16));
  const nonce = toBase64Url(nonceBytes);
  await db
    .prepare('INSERT INTO auth_nonces (public_key, nonce, expires_at) VALUES (?, ?, ?)')
    .bind(pubHex, nonce, nowMs + NONCE_TTL_MS)
    .run();

  return { nonce };
}

export async function handleAuthLogin(
  db: D1Database,
  env: Env,
  rawBody: unknown,
  nowMs = Date.now(),
  clientIp = 'unknown'
): Promise<{ accessToken: string; expiresIn: number; profileId: string }> {
  await enforceRateLimit(db, `login:ip:${clientIp}`, 30, 60, nowMs);
  if (!rawBody || typeof rawBody !== 'object') {
    throw new HttpError(400, 'invalid_body', 'Login payload required');
  }
  const obj = rawBody as Record<string, unknown>;
  const pubHex = validateSecp256k1PublicKeyHex(obj.publicKey);
  await enforceRateLimit(db, `login:${pubHex}`, 20, 60, nowMs);

  const message = typeof obj.message === 'string' ? obj.message : '';
  const sigHex = typeof obj.signature === 'string' ? obj.signature.trim().toLowerCase() : '';
  const expectedPrefix = 'miden-alerts:login:';
  if (!message.startsWith(expectedPrefix) || message.length > 256 || !/^[0-9a-f]{128}$/.test(sigHex)) {
    throw new HttpError(401, 'invalid_signature', 'Invalid login signature payload');
  }

  const parts = message.split(':');
  if (parts.length !== 4 || parts[3] !== pubHex || !/^[A-Za-z0-9_-]{16,64}$/.test(parts[2] ?? '')) {
    throw new HttpError(401, 'invalid_signature', 'Challenge message does not match public key');
  }
  const nonce = parts[2]!;

  const deleted = await db
    .prepare('DELETE FROM auth_nonces WHERE public_key = ? AND nonce = ? AND expires_at > ?')
    .bind(pubHex, nonce, nowMs)
    .run();
  if ((deleted.meta?.changes ?? 0) === 0) {
    throw new HttpError(401, 'nonce_invalid', 'Nonce is invalid or expired');
  }

  let valid = false;
  try {
    const digest = sha256(utf8ToBytes(message));
    valid = secp256k1.verify(hexToBytes(sigHex), digest, hexToBytes(pubHex), { lowS: true, prehash: false });
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new HttpError(401, 'invalid_signature', 'Signature verification failed');
  }

  const profileId = `prf_${(await sha256Hex(`alerts-profile:${pubHex}`)).slice(0, 32)}`;
  const rand = new Uint32Array(1);
  crypto.getRandomValues(rand);
  const initialGen = 1 + (rand[0]! % 2_000_000_000);

  const upserted = await db
    .prepare(
      `INSERT INTO profiles (profile_id, public_key, generation, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(profile_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
       RETURNING generation`
    )
    .bind(profileId, pubHex, initialGen, nowMs, nowMs)
    .first<{ generation: number }>();

  if (!upserted) {
    throw new HttpError(500, 'profile_upsert_failed', 'Profile upsert returned no row');
  }
  const issued = await issueAccessToken(getJwtSecret(env), profileId, upserted.generation, Math.floor(nowMs / 1000));
  return {
    accessToken: issued.token,
    expiresIn: issued.expiresIn,
    profileId
  };
}

export async function authenticateRequest(
  db: D1Database,
  env: Env,
  req: Request,
  nowMs = Date.now()
): Promise<AuthContext> {
  const authHeader = req.headers.get('authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    throw new HttpError(401, 'unauthorized', 'Bearer token required');
  }
  const token = authHeader.slice('Bearer '.length).trim();
  const claims = await verifyAccessToken(getJwtSecret(env), token, Math.floor(nowMs / 1000));
  if (!claims) {
    throw new HttpError(401, 'unauthorized', 'Invalid or expired access token');
  }

  const profile = await db
    .prepare('SELECT generation FROM profiles WHERE profile_id = ?')
    .bind(claims.sub)
    .first<{ generation: number }>();
  if (!profile || profile.generation !== claims.gen) {
    throw new HttpError(401, 'stale_generation', 'Session invalidated by profile deletion');
  }
  return { profileId: claims.sub, generation: profile.generation };
}
