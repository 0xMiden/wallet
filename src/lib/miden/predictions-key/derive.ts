import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/**
 * Frozen HKDF-SHA256 domain separation salt for Predictions burner addresses.
 * Strictly distinct from `PERPS_BURNER_HKDF_SALT` so Predictions and Perps
 * addresses never collide or link across HyperCore ledgers.
 */
export const PREDICTIONS_BURNER_HKDF_SALT = 'Bread predictions burner v1';
export const PREDICTIONS_BURNER_GAP_LIMIT = 5;
export const MAX_PREDICTIONS_BURNER_INDEX = 19;

const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SALT_BYTES = new TextEncoder().encode(PREDICTIONS_BURNER_HKDF_SALT);

export interface DerivedPredictionsBurner {
  index: number;
  privateKey: Hex;
  address: Address;
}

export interface PredictionsBurnerMetadata {
  index: number;
  address: Address;
  alias: string;
  createdAt: number;
  /** Set once confirmed on HyperCore so cold restores can mark empty activated burners. */
  activatedOnHyperCore?: boolean;
}

function isValidSecp256k1Scalar(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const scalar = BigInt(`0x${bytesToHex(bytes)}`);
  return scalar > 0n && scalar < SECP256K1_ORDER;
}

/**
 * Deterministically derives Predictions burner `index` from a root EVM private key
 * via RFC 5869 HKDF-SHA256. Never falls back to BIP-39 so keys remain unlinkable.
 */
export function derivePredictionsBurnerKey(
  rootEvmPrivateKey: Hex,
  index: number,
  expandOverride?: (info: Uint8Array) => Uint8Array
): DerivedPredictionsBurner {
  if (!Number.isSafeInteger(index) || index < 0 || index > MAX_PREDICTIONS_BURNER_INDEX) {
    throw new RangeError(`Predictions burner index out of bounds: ${index}`);
  }
  const cleanHex = rootEvmPrivateKey.startsWith('0x') ? rootEvmPrivateKey.slice(2) : rootEvmPrivateKey;
  if (!/^[0-9a-fA-F]{64}$/.test(cleanHex)) {
    throw new Error('Root EVM private key must be a 32-byte hex string');
  }
  const rootBytes = hexToBytes(cleanHex);
  const expand = expandOverride ?? ((info: Uint8Array) => hkdf(sha256, rootBytes, SALT_BYTES, info, 32));

  try {
    const encoder = new TextEncoder();
    for (let retry = 0; retry < 4; retry += 1) {
      const info = encoder.encode(retry === 0 ? `burner:${index}` : `burner:${index}:retry:${retry}`);
      const okm = expand(info);
      try {
        if (!isValidSecp256k1Scalar(okm)) continue;
        const privateKey: Hex = `0x${bytesToHex(okm)}`;
        const account = privateKeyToAccount(privateKey);
        return {
          index,
          privateKey,
          address: account.address
        };
      } finally {
        okm.fill(0);
      }
    }
    throw new Error('Failed to derive valid secp256k1 Predictions burner scalar');
  } finally {
    rootBytes.fill(0);
  }
}
