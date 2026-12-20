import { keccak256, stringToHex } from 'viem';

/**
 * The Calibur nonce key of the bridge relay: the top 192 bits of `keccak256('miden.relay')`.
 */
export const RELAY_NONCE_KEY = BigInt(keccak256(stringToHex('miden.relay'))) >> 64n;

/** Standard Calibur sequential nonce key used by Burner Shield accounts to avoid relay key fingerprinting. */
export const STANDARD_NONCE_KEY = 0n;

const NONCE_KEY_LIMIT = 1n << 192n;
const SEQUENCE_LIMIT = 1n << 64n;

/**
 * The Calibur batch nonce: `nonceKey << 64 | sequence`. Defaults to `RELAY_NONCE_KEY` for bridge calls;
 * Burner Shield passes `STANDARD_NONCE_KEY` (`0n`).
 */
export function batchNonceOf(sequence: bigint, nonceKey: bigint = RELAY_NONCE_KEY): bigint {
  if (nonceKey < 0n || nonceKey >= NONCE_KEY_LIMIT) throw new Error('The nonce key must be a uint192');
  if (sequence < 0n || sequence >= SEQUENCE_LIMIT) throw new Error('The sequence must be a uint64');
  return (nonceKey << 64n) | sequence;
}

/** Extract the top 192-bit Calibur nonce key from a batch nonce. */
export function nonceKeyOf(batchNonce: bigint): bigint {
  if (batchNonce < 0n) throw new Error('The batch nonce must be non-negative');
  return batchNonce >> 64n;
}

/** True when the key of the batch nonce is the bridge relay key. */
export function isRelayNonce(batchNonce: bigint): boolean {
  return batchNonce >= 0n && batchNonce >> 64n === RELAY_NONCE_KEY;
}

/** True when the key of the batch nonce is either the bridge relay key or standard key `0n`. */
export function isSupportedBatchNonce(batchNonce: bigint): boolean {
  if (batchNonce < 0n || batchNonce >= 1n << 256n) return false;
  const key = batchNonce >> 64n;
  return key === RELAY_NONCE_KEY || key === STANDARD_NONCE_KEY;
}
