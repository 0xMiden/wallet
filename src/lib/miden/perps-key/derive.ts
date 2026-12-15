import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

// Frozen once shipped: changing salt or info shifts every derived Perps trading address on wallet recovery.
export const PERPS_BURNER_HKDF_SALT = 'Bread perps burner v1';
export const PERPS_BURNER_GAP_LIMIT = 5;
export const MAX_PERPS_BURNER_INDEX = 999;

const ROOT_KEY_HEX = /^0x[0-9a-fA-F]{64}$/;
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const MAX_PERPS_RETRY_ATTEMPTS = 255;

export interface DerivedHyperCoreBurnerKey {
  index: number;
  privateKey: Hex;
  address: Address;
}

export interface HyperCoreBurnerMetadata {
  index: number;
  address: Address;
  alias: string;
  createdAt: number;
  /** Set once confirmed on HyperCore so cold restores can mark empty activated burners. */
  activatedOnHyperCore?: boolean;
}

export interface HyperCoreBurnerDeriveSpec {
  domainLabel: string;
  saltBytes: Uint8Array;
  maxIndex: number;
  maxRetryAttempts: number;
}

export type DerivedPerpsBurnerKey = DerivedHyperCoreBurnerKey;
export type PerpsBurnerMetadata = HyperCoreBurnerMetadata;

const PERPS_BURNER_DERIVE_SPEC: HyperCoreBurnerDeriveSpec = {
  domainLabel: 'Perps',
  saltBytes: utf8ToBytes(PERPS_BURNER_HKDF_SALT),
  maxIndex: MAX_PERPS_BURNER_INDEX,
  maxRetryAttempts: MAX_PERPS_RETRY_ATTEMPTS
};

function isValidSecp256k1Scalar(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const k = BigInt(`0x${bytesToHex(bytes)}`);
  return k > 0n && k < SECP256K1_ORDER;
}

/**
 * Derives a deterministic secp256k1 HyperCore burner key for `index` from a 32-byte `rootEvmPrivateKey`
 * via RFC 5869 HKDF-SHA256 using `spec`, zeroing decoded root and candidate key material in `finally`.
 * `expandOverride` is injectable for tests only to exercise curve-order retries and buffer zeroing.
 */
export function deriveHyperCoreBurnerKey(
  rootEvmPrivateKey: Hex,
  index: number,
  spec: HyperCoreBurnerDeriveSpec,
  expandOverride?: (info: Uint8Array) => Uint8Array
): DerivedHyperCoreBurnerKey {
  if (!Number.isSafeInteger(index) || index < 0 || index > spec.maxIndex) {
    throw new RangeError(`${spec.domainLabel} burner index out of bounds: ${String(index)}`);
  }
  if (!ROOT_KEY_HEX.test(rootEvmPrivateKey)) {
    throw new Error(`Invalid ${spec.domainLabel} root EVM private key`);
  }

  const rootBytes = hexToBytes(rootEvmPrivateKey.slice(2));
  const expandFn = expandOverride ?? ((info: Uint8Array) => hkdf(sha256, rootBytes, spec.saltBytes, info, 32));

  try {
    for (let retry = 0; retry <= spec.maxRetryAttempts; retry += 1) {
      const label = retry === 0 ? `burner:${index}` : `burner:${index}:retry:${retry}`;
      const okm = expandFn(utf8ToBytes(label));
      try {
        if (!isValidSecp256k1Scalar(okm)) continue;
        const privateKey: Hex = `0x${bytesToHex(okm)}`;
        const account = privateKeyToAccount(privateKey);
        return { index, privateKey, address: account.address };
      } finally {
        okm.fill(0);
      }
    }
    throw new Error(`Unable to derive a valid secp256k1 ${spec.domainLabel} burner key`);
  } finally {
    rootBytes.fill(0);
  }
}

/**
 * Derives a deterministic secp256k1 EVM trading key and checksummed address for `burnerIndex`
 * from an account's stored 32-byte `AccEvmSecretKey` via RFC 5869 HKDF-SHA256.
 * `expand` is injectable for tests only to exercise curve-order retries.
 */
export function derivePerpsBurnerKey(
  accountEvmSecretKeyHex: Hex,
  burnerIndex: number,
  expand?: (info: Uint8Array) => Uint8Array
): DerivedPerpsBurnerKey {
  return deriveHyperCoreBurnerKey(accountEvmSecretKeyHex, burnerIndex, PERPS_BURNER_DERIVE_SPEC, expand);
}
