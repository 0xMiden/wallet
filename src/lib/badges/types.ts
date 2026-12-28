export const BADGE_IDS = [
  'first-deposit',
  'first-receive',
  'first-send',
  'first-swap',
  'recovery-checked',
  'miniapp-explorer'
] as const;

export type BadgeId = (typeof BADGE_IDS)[number];
export const BADGE_STORAGE_KEY = 'wallet_badges:v1:mainnet';
export const BADGE_SEEN_STORAGE_KEY = 'wallet_badges_seen:v1:mainnet';

export const BADGE_BRIDGE_PROVIDERS = ['epoch', 'agglayer', 'usdcx'] as const;
export type BadgeBridgeProvider = (typeof BADGE_BRIDGE_PROVIDERS)[number];

export interface BadgeSwapWitness {
  orderId: string;
  offeredFaucetId: string;
  requestedFaucetId: string;
}

/**
 * Minimal private evidence references retained inside the Vault and encrypted
 * wallet-api backup so restored devices can mint verifiable credentials later
 * without re-executing Mainnet transactions.
 */
export interface BadgeWitness {
  transactionIds: string[];
  swap?: BadgeSwapWitness;
  bridgeProvider?: BadgeBridgeProvider;
  verifiedAt?: number;
}

/** Vault-encrypted (`this.vaultKey`) witness + credential state; never stored in plaintext storage. */
export interface BadgeSyncPrivateRecord {
  v: 1;
  witnesses: Partial<Record<BadgeId, BadgeWitness>>;
  credentials: Record<string, unknown>;
}

/** Synced ciphertext payload inside wallet-api feature `badges` (entry `badges:v1:mainnet`). */
export interface BadgeSyncEnvelope {
  v: 1;
  earned: BadgeId[];
  seen: BadgeId[] | null;
  witnesses: Partial<Record<BadgeId, BadgeWitness>>;
  credentials: Record<string, unknown>;
}

const HEX64_TX_PATTERN = /^(?:0x)?([0-9a-f]{64})$/i;
const MAX_WITNESS_TX_IDS = 16;
const MAX_WITNESS_FIELD_LENGTH = 128;
const MAX_CREDENTIAL_KEYS = 32;
const MAX_CREDENTIAL_KEY_LENGTH = 64;
const MAX_CREDENTIALS_JSON_BYTES = 2048;
const MAX_CREDENTIAL_DEPTH = 8;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBoundedString(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : null;
}

function readBridgeProvider(value: unknown): BadgeBridgeProvider | undefined {
  return typeof value === 'string' && (BADGE_BRIDGE_PROVIDERS as readonly string[]).includes(value)
    ? (value as BadgeBridgeProvider)
    : undefined;
}

function readSwapWitness(value: unknown): BadgeSwapWitness | undefined {
  if (!isPlainRecord(value)) return undefined;
  const orderId = readBoundedString(value.orderId, MAX_WITNESS_FIELD_LENGTH);
  const offeredFaucetId = readBoundedString(value.offeredFaucetId, MAX_WITNESS_FIELD_LENGTH);
  const requestedFaucetId = readBoundedString(value.requestedFaucetId, MAX_WITNESS_FIELD_LENGTH);
  if (!orderId || !offeredFaucetId || !requestedFaucetId) return undefined;
  return { orderId, offeredFaucetId, requestedFaucetId };
}

function readVerifiedAt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function sanitizeJsonValue(value: unknown, depth = 0, seen?: Set<object>): unknown {
  if (depth > MAX_CREDENTIAL_DEPTH) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'object') return undefined;
  const active = seen ?? new Set<object>();
  if (active.has(value)) return undefined;
  active.add(value);
  try {
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) {
        const clean = sanitizeJsonValue(item, depth + 1, active);
        if (clean !== undefined) items.push(clean);
      }
      return items;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (UNSAFE_OBJECT_KEYS.has(key)) continue;
      const clean = sanitizeJsonValue((value as Record<string, unknown>)[key], depth + 1, active);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  } finally {
    active.delete(value);
  }
}

/** Normalizes a 32-byte Miden transaction hash to 64 lowercase hex characters without `0x`. */
export function normalizeBadgeTxId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = HEX64_TX_PATTERN.exec(value.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

export function normalizeWitnessTxIds(values: readonly unknown[]): string[] {
  const unique = new Set<string>();
  for (const raw of values) {
    const id = normalizeBadgeTxId(raw);
    if (id !== null) unique.add(id);
  }
  return [...unique].sort().slice(0, MAX_WITNESS_TX_IDS);
}

/** Validates an untrusted badge witness object, returning null if it contains no valid tx IDs. */
export function readBadgeWitness(value: unknown): BadgeWitness | null {
  if (!isPlainRecord(value) || !Array.isArray(value.transactionIds)) return null;
  const transactionIds = normalizeWitnessTxIds(value.transactionIds);
  if (!transactionIds.length) return null;
  const witness: BadgeWitness = { transactionIds };
  const swap = readSwapWitness(value.swap);
  if (swap) witness.swap = swap;
  const bridgeProvider = readBridgeProvider(value.bridgeProvider);
  if (bridgeProvider) witness.bridgeProvider = bridgeProvider;
  const verifiedAt = readVerifiedAt(value.verifiedAt);
  if (verifiedAt !== undefined) witness.verifiedAt = verifiedAt;
  return witness;
}

/** Extracts validated per-badge witnesses keyed in canonical `BADGE_IDS` order. */
export function readBadgeWitnessMap(value: unknown): Partial<Record<BadgeId, BadgeWitness>> {
  if (!isPlainRecord(value)) return {};
  const result: Partial<Record<BadgeId, BadgeWitness>> = {};
  for (const id of BADGE_IDS) {
    const parsed = readBadgeWitness(value[id]);
    if (parsed) result[id] = parsed;
  }
  return result;
}

/** Extracts forward-compatible credential entries with strict prototype and byte-budget guards. */
export function readBadgeCredentials(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value) || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (Object.keys(result).length >= MAX_CREDENTIAL_KEYS) break;
    if (UNSAFE_OBJECT_KEYS.has(key) || !readBoundedString(key, MAX_CREDENTIAL_KEY_LENGTH)) continue;
    const clean = sanitizeJsonValue(value[key]);
    if (clean === undefined) continue;
    const candidate = { ...result, [key]: clean };
    if (utf8ByteLength(JSON.stringify(candidate)) <= MAX_CREDENTIALS_JSON_BYTES) {
      result[key] = clean;
    }
  }
  return result;
}

export function emptyBadgeSyncPrivateRecord(): BadgeSyncPrivateRecord {
  return { v: 1, witnesses: {}, credentials: {} };
}

/** Parses stored private badge sync metadata with safe empty fallback on absent or malformed input. */
export function readBadgeSyncPrivateRecord(value: unknown): BadgeSyncPrivateRecord {
  if (!isPlainRecord(value)) return emptyBadgeSyncPrivateRecord();
  return {
    v: 1,
    witnesses: readBadgeWitnessMap(value.witnesses),
    credentials: readBadgeCredentials(value.credentials)
  };
}

export function hasAnyBadgeWitness(witnesses: Partial<Record<BadgeId, BadgeWitness>> | undefined): boolean {
  if (!witnesses) return false;
  return BADGE_IDS.some(id => Boolean(witnesses[id]));
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sanitizeJsonValue(value));
}

function pickCanonicalValue<T>(a: T | undefined, b: T | undefined): T | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return canonicalJson(a) <= canonicalJson(b) ? a : b;
}

export function mergeBadgeWitness(
  local: BadgeWitness | undefined,
  remote: BadgeWitness | undefined
): BadgeWitness | undefined {
  const cleanLocal = local ? readBadgeWitness(local) : null;
  const cleanRemote = remote ? readBadgeWitness(remote) : null;
  if (!cleanLocal) return cleanRemote ?? undefined;
  if (!cleanRemote) return cleanLocal;
  const transactionIds = normalizeWitnessTxIds([...cleanLocal.transactionIds, ...cleanRemote.transactionIds]);
  if (!transactionIds.length) return undefined;
  const merged: BadgeWitness = { transactionIds };
  const swap = pickCanonicalValue(cleanLocal.swap, cleanRemote.swap);
  if (swap) merged.swap = { ...swap };
  const bridgeProvider = pickCanonicalValue(cleanLocal.bridgeProvider, cleanRemote.bridgeProvider);
  if (bridgeProvider) merged.bridgeProvider = bridgeProvider;
  const times = [cleanLocal.verifiedAt, cleanRemote.verifiedAt].filter((t): t is number => t !== undefined);
  if (times.length) merged.verifiedAt = Math.min(...times);
  return merged;
}

export function mergeBadgeSyncPrivateRecords(
  local: BadgeSyncPrivateRecord,
  remote: BadgeSyncPrivateRecord
): BadgeSyncPrivateRecord {
  const cleanLocal = readBadgeSyncPrivateRecord(local);
  const cleanRemote = readBadgeSyncPrivateRecord(remote);
  const witnesses: Partial<Record<BadgeId, BadgeWitness>> = {};
  for (const id of BADGE_IDS) {
    const merged = mergeBadgeWitness(cleanLocal.witnesses[id], cleanRemote.witnesses[id]);
    if (merged) witnesses[id] = merged;
  }
  const combinedCredentials: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(cleanLocal.credentials), ...Object.keys(cleanRemote.credentials)]);
  for (const key of [...keys].sort()) {
    const picked = pickCanonicalValue(cleanLocal.credentials[key], cleanRemote.credentials[key]);
    if (picked !== undefined) combinedCredentials[key] = picked;
  }
  const credentials = readBadgeCredentials(combinedCredentials);
  return { v: 1, witnesses, credentials };
}

export function sameBadgeSyncPrivateRecord(a: BadgeSyncPrivateRecord, b: BadgeSyncPrivateRecord): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Only identifiers, never financial payloads, addresses, secrets or transaction references. */
export function readEarnedBadges(value: unknown): BadgeId[] {
  if (!Array.isArray(value)) return [];
  return BADGE_IDS.filter(id => value.includes(id));
}
