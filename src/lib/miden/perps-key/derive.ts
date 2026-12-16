import { utf8ToBytes } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';

import { deriveHkdfSecp256k1Key } from 'lib/miden/hkdf-secp256k1';

// Frozen once shipped: changing salt or info shifts every derived Perps trading address on wallet recovery.
export const PERPS_BURNER_HKDF_SALT = 'Bread perps burner v1';
export const PERPS_BURNER_GAP_LIMIT = 5;
export const MAX_PERPS_BURNER_INDEX = 999;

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

  const { privateKey, address } = deriveHkdfSecp256k1Key({
    rootEvmPrivateKey,
    saltBytes: spec.saltBytes,
    formatInfo: retry => (retry === 0 ? `burner:${index}` : `burner:${index}:retry:${retry}`),
    maxRetryAttempts: spec.maxRetryAttempts,
    invalidRootMessage: `Invalid ${spec.domainLabel} root EVM private key`,
    retryExhaustedMessage: `Unable to derive a valid secp256k1 ${spec.domainLabel} burner key`,
    expandOverride
  });
  return { index, privateKey, address };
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
