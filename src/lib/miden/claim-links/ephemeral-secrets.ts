/**
 * In-memory-only holding map for active claim secret words ($K$-derived `NOTE_ARG`).
 * Secrets NEVER hit Dexie, localStorage, sessionStorage, or encrypted history backups.
 * Callers take & consume the secret synchronously right when building the transaction
 * request and purge the map on lock/reset or TTL expiry.
 */

const DEFAULT_SECRET_TTL_MS = 15 * 60 * 1000;

interface EphemeralSecretEntry {
  bytes: Uint8Array;
  expiresAt: number;
}

const activeSecrets = new Map<string, EphemeralSecretEntry>();

function zeroize(bytes: Uint8Array): void {
  bytes.fill(0);
}

function pruneExpired(now = Date.now()): void {
  for (const [key, entry] of activeSecrets.entries()) {
    if (entry.expiresAt <= now) {
      zeroize(entry.bytes);
      activeSecrets.delete(key);
    }
  }
}

export function setEphemeralClaimSecret(
  tokenId: string,
  secretWordBytes32: Uint8Array,
  ttlMs = DEFAULT_SECRET_TTL_MS
): void {
  pruneExpired();
  const prev = activeSecrets.get(tokenId);
  if (prev) zeroize(prev.bytes);
  const copy = new Uint8Array(secretWordBytes32.length);
  copy.set(secretWordBytes32);
  activeSecrets.set(tokenId, {
    bytes: copy,
    expiresAt: Date.now() + ttlMs
  });
}

export function takeEphemeralClaimSecret(tokenId: string): Uint8Array | undefined {
  pruneExpired();
  const entry = activeSecrets.get(tokenId);
  if (!entry) return undefined;
  activeSecrets.delete(tokenId);
  const out = new Uint8Array(entry.bytes.length);
  out.set(entry.bytes);
  zeroize(entry.bytes);
  return out;
}

export function peekEphemeralClaimSecret(tokenId: string): Uint8Array | undefined {
  pruneExpired();
  const entry = activeSecrets.get(tokenId);
  if (!entry) return undefined;
  const out = new Uint8Array(entry.bytes.length);
  out.set(entry.bytes);
  return out;
}

export function deleteEphemeralClaimSecret(tokenId: string): void {
  const entry = activeSecrets.get(tokenId);
  if (entry) {
    zeroize(entry.bytes);
    activeSecrets.delete(tokenId);
  }
}

export function clearEphemeralClaimSecrets(): void {
  for (const entry of activeSecrets.values()) {
    zeroize(entry.bytes);
  }
  activeSecrets.clear();
}
