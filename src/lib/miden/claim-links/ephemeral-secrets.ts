import type { IConsumeClaimPacketLink } from './types';

/**
 * In-memory-only holding map for active claim secret words ($K$-derived `NOTE_ARG`).
 * Secrets NEVER hit Dexie, localStorage, sessionStorage, or encrypted history backups.
 * Callers take & consume the secret synchronously right when building the transaction
 * request and purge the map on lock/reset, terminal settlement, or TTL expiry.
 */

const DEFAULT_SECRET_TTL_MS = 4 * 60 * 60 * 1000;

export interface EphemeralClaimFallbackCandidate {
  link: IConsumeClaimPacketLink;
  secretWordBytes32: Uint8Array;
}

interface EphemeralSecretEntry {
  bytes: Uint8Array;
  fallbackCandidates?: EphemeralClaimFallbackCandidate[];
  expiresAt: number;
}

const activeSecrets = new Map<string, EphemeralSecretEntry>();

function copyBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

function zeroize(bytes: Uint8Array): void {
  bytes.fill(0);
}

function zeroizeEntry(entry: EphemeralSecretEntry): void {
  zeroize(entry.bytes);
  if (entry.fallbackCandidates) {
    for (const candidate of entry.fallbackCandidates) {
      zeroize(candidate.secretWordBytes32);
    }
    entry.fallbackCandidates.length = 0;
  }
}

function pruneExpired(now = Date.now()): void {
  for (const [key, entry] of activeSecrets.entries()) {
    if (entry.expiresAt <= now) {
      zeroizeEntry(entry);
      activeSecrets.delete(key);
    }
  }
}

export function setEphemeralClaimSecret(
  tokenId: string,
  secretWordBytes32: Uint8Array,
  ttlMs = DEFAULT_SECRET_TTL_MS,
  fallbackCandidates?: readonly EphemeralClaimFallbackCandidate[]
): void {
  pruneExpired();
  const prev = activeSecrets.get(tokenId);
  if (prev) zeroizeEntry(prev);
  const clonedFallbacks =
    fallbackCandidates && fallbackCandidates.length > 0
      ? fallbackCandidates.map(c => ({
          link: { ...c.link },
          secretWordBytes32: copyBytes(c.secretWordBytes32)
        }))
      : undefined;
  activeSecrets.set(tokenId, {
    bytes: copyBytes(secretWordBytes32),
    fallbackCandidates: clonedFallbacks,
    expiresAt: Date.now() + ttlMs
  });
}

export function takeEphemeralClaimSecret(tokenId: string): Uint8Array | undefined {
  pruneExpired();
  const entry = activeSecrets.get(tokenId);
  if (!entry) return undefined;
  activeSecrets.delete(tokenId);
  const out = copyBytes(entry.bytes);
  zeroizeEntry(entry);
  return out;
}

export function peekEphemeralClaimSecret(tokenId: string): Uint8Array | undefined {
  pruneExpired();
  const entry = activeSecrets.get(tokenId);
  if (!entry) return undefined;
  return copyBytes(entry.bytes);
}

/**
 * Advances a Group packet claim attempt to the next unclaimed slot when the active
 * candidate note was already consumed before submission.
 */
export function popNextEphemeralClaimCandidate(tokenId: string): EphemeralClaimFallbackCandidate | undefined {
  pruneExpired();
  const entry = activeSecrets.get(tokenId);
  const next = entry?.fallbackCandidates?.shift();
  if (!entry || !next) return undefined;
  zeroize(entry.bytes);
  entry.bytes = copyBytes(next.secretWordBytes32);
  const outSecret = copyBytes(next.secretWordBytes32);
  zeroize(next.secretWordBytes32);
  return {
    link: next.link,
    secretWordBytes32: outSecret
  };
}

export function deleteEphemeralClaimSecret(tokenId: string): void {
  const entry = activeSecrets.get(tokenId);
  if (entry) {
    zeroizeEntry(entry);
    activeSecrets.delete(tokenId);
  }
}

export function clearEphemeralClaimSecrets(): void {
  for (const entry of activeSecrets.values()) {
    zeroizeEntry(entry);
  }
  activeSecrets.clear();
}
