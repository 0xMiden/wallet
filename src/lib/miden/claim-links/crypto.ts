import { ClaimPacketPayloadError } from './errors';
import { MAX_RED_PACKET_SLOTS } from './note-script-roots';
import type { ClaimPacketDistribution, DerivedSlotMaterial } from './types';

/** Miden VM Goldilocks prime p = 2^64 - 2^32 + 1. */
export const GOLDILOCKS_PRIME = 0xffff_ffff_0000_0001n;

const SIXTY_TWO_BIT_MASK = 0x3fff_ffff_ffff_ffffn;
const MASTER_KEY_BYTE_LENGTH = 16;

const encoder = new TextEncoder();

export function generateMasterKey(): Uint8Array {
  const key = new Uint8Array(MASTER_KEY_BYTE_LENGTH);
  crypto.getRandomValues(key);
  return key;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new ClaimPacketPayloadError('Malformed hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Normalize an AccountId / FaucetId hex string (`0x` + 30 hex chars = 15 bytes). */
export function normalizeAccountHex15(hex: string): string {
  const clean = (hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex).toLowerCase();
  if (!/^[0-9a-f]{1,30}$/.test(clean)) {
    throw new ClaimPacketPayloadError(`Invalid 15-byte Miden account/faucet hex: ${hex}`);
  }
  return `0x${clean.padStart(30, '0')}`;
}

export function accountHex15ToBytes(hex: string): Uint8Array {
  return hexToBytes(normalizeAccountHex15(hex));
}

export function bytesToAccountHex15(bytes: Uint8Array): string {
  if (bytes.length !== 15) {
    throw new ClaimPacketPayloadError(`Expected 15-byte account id, got ${bytes.length}`);
  }
  return `0x${bytesToHex(bytes)}`;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return new Uint8Array(digest);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encodeSlotIndexBE(slotIndex: number): Uint8Array {
  const buf = new Uint8Array(2);
  buf[0] = (slotIndex >> 8) & 0xff;
  buf[1] = slotIndex & 0xff;
  return buf;
}

/**
 * Converts a 32-byte digest into four 62-bit Goldilocks felts (< 0xffff_ffff_0000_0001n).
 * Preserves ~248 bits of entropy per word while avoiding modulo bias cleanly.
 */
export function bytesToFourGoldilocksFelts(digest: Uint8Array): [bigint, bigint, bigint, bigint] {
  if (digest.length !== 32) {
    throw new ClaimPacketPayloadError(`Expected 32 bytes for 4 felts, got ${digest.length}`);
  }
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  return [
    view.getBigUint64(0, false) & SIXTY_TWO_BIT_MASK,
    view.getBigUint64(8, false) & SIXTY_TWO_BIT_MASK,
    view.getBigUint64(16, false) & SIXTY_TWO_BIT_MASK,
    view.getBigUint64(24, false) & SIXTY_TWO_BIT_MASK
  ];
}

export function limbsToBytes32(limbs: readonly [bigint, bigint, bigint, bigint]): Uint8Array {
  const out = new Uint8Array(32);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) {
    const val = limbs[i] ?? 0n;
    if (val < 0n || val >= GOLDILOCKS_PRIME) {
      throw new ClaimPacketPayloadError(`Felt limb out of Goldilocks field range: ${val.toString()}`);
    }
    view.setBigUint64(i * 8, val, false);
  }
  return out;
}

export function bytes32ToLimbs(bytes: Uint8Array): [bigint, bigint, bigint, bigint] {
  if (bytes.length !== 32) {
    throw new ClaimPacketPayloadError(`Expected 32-byte word encoding, got ${bytes.length}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const limbs: [bigint, bigint, bigint, bigint] = [
    view.getBigUint64(0, false),
    view.getBigUint64(8, false),
    view.getBigUint64(16, false),
    view.getBigUint64(24, false)
  ];
  for (const val of limbs) {
    if (val >= GOLDILOCKS_PRIME) {
      throw new ClaimPacketPayloadError(`Felt limb exceeds Goldilocks field: ${val.toString()}`);
    }
  }
  return limbs;
}

/**
 * Derive per-slot note secret, serial word, and local NoteTag deterministically from master key $K$.
 */
export async function deriveSlotMaterial(keyBytes: Uint8Array, slotIndex: number): Promise<DerivedSlotMaterial> {
  if (keyBytes.length !== MASTER_KEY_BYTE_LENGTH) {
    throw new ClaimPacketPayloadError(`Master key must be ${MASTER_KEY_BYTE_LENGTH} bytes`);
  }
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= MAX_RED_PACKET_SLOTS) {
    throw new ClaimPacketPayloadError(`slotIndex must be in 0..${MAX_RED_PACKET_SLOTS - 1}, got ${slotIndex}`);
  }

  const indexBytes = encodeSlotIndexBE(slotIndex);
  const [secretHash, serialHash, tagHash] = await Promise.all([
    sha256(concatBytes(encoder.encode('bread-claim-v1:secret'), keyBytes, indexBytes)),
    sha256(concatBytes(encoder.encode('bread-claim-v1:serial'), keyBytes, indexBytes)),
    sha256(concatBytes(encoder.encode('bread-claim-v1:tag'), keyBytes, indexBytes))
  ]);

  const tagView = new DataView(tagHash.buffer, tagHash.byteOffset, tagHash.byteLength);
  // Keep bit 31 clear to avoid private tag namespace surprises if needed, while keeping 31 bits of collision resistance.
  const tag = tagView.getUint32(0, false) & 0x7fff_ffff;

  return {
    slotIndex,
    secretLimbs: bytesToFourGoldilocksFelts(secretHash),
    serialLimbs: bytesToFourGoldilocksFelts(serialHash),
    tag
  };
}

/** Derive a deterministic non-secret packId from sorted noteIds (never derived from $K$). */
export async function computePackId(noteIds: readonly string[]): Promise<string> {
  if (noteIds.length === 0) {
    throw new ClaimPacketPayloadError('Cannot compute packId for empty note list');
  }
  const sorted = [...noteIds].map(id => id.trim().toLowerCase()).sort();
  const digest = await sha256(encoder.encode(`bread-claim-v1:packId:${sorted.join(',')}`));
  return bytesToHex(digest.subarray(0, 16));
}

function defaultCryptoUnitRandom(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return (buf[0] ?? 0) / 0x1_0000_0000;
}

/**
 * Splits `totalAmount` across `slotCount` recipients with exact integer conservation:
 * `sum(result) === totalAmount` and every slot receives at least `1n`.
 */
export function splitPacketAmount(
  totalAmount: bigint,
  slotCount: number,
  distribution: ClaimPacketDistribution,
  rng: () => number = defaultCryptoUnitRandom
): bigint[] {
  if (!Number.isInteger(slotCount) || slotCount < 1 || slotCount > MAX_RED_PACKET_SLOTS) {
    throw new ClaimPacketPayloadError(`slotCount must be in 1..${MAX_RED_PACKET_SLOTS}, got ${slotCount}`);
  }
  if (totalAmount < BigInt(slotCount)) {
    throw new ClaimPacketPayloadError(
      `totalAmount (${totalAmount.toString()}) must be at least 1 base unit per slot (${slotCount})`
    );
  }

  const count = BigInt(slotCount);
  if (distribution === 'equal' || slotCount === 1) {
    const base = totalAmount / count;
    const remainder = Number(totalAmount % count);
    return Array.from({ length: slotCount }, (_, idx) => base + (idx < remainder ? 1n : 0n));
  }

  // Double-average lucky split guarantees every slot >= 1n and exact total conservation.
  let remaining = totalAmount;
  const result: bigint[] = [];
  for (let i = 0; i < slotCount - 1; i++) {
    const slotsLeft = BigInt(slotCount - i);
    const maxSafe = remaining - (slotsLeft - 1n);
    const avg = remaining / slotsLeft;
    const ceiling = avg * 2n < maxSafe ? avg * 2n : maxSafe;
    const span = ceiling > 1n ? ceiling - 1n : 0n;
    const unit = Math.min(0.999999999999, Math.max(0, rng()));
    const raw = 1n + BigInt(Math.floor(Number(span <= 1_000_000_000n ? span : 1_000_000_000n) * unit));
    const share = span > 1_000_000_000n ? 1n + ((span * raw) / 1_000_000_000n) : raw;
    const clamped = share < 1n ? 1n : share > maxSafe ? maxSafe : share;
    result.push(clamped);
    remaining -= clamped;
  }
  result.push(remaining);
  return result;
}
