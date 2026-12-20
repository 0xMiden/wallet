import { utf8ToBytes } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';

import { deriveHkdfSecp256k1Key } from 'lib/miden/hkdf-secp256k1';

// Frozen once shipped: changing salt or info shifts every derived Burner Shield address on wallet recovery.
export const SHIELD_BURNER_HKDF_SALT = 'Bread shield burner v1';
export const MAX_SHIELD_SITE_INDEX = 10_000;
export const MAX_SHIELD_EPOCH = 10_000;
export const MAX_SHIELD_RETRY_ATTEMPTS = 255;

const SALT_BYTES = utf8ToBytes(SHIELD_BURNER_HKDF_SALT);

export interface DerivedShieldBurnerKey {
  siteIndex: number;
  epoch: number;
  retry: number;
  privateKey: Hex;
  address: Address;
  burnerId: string;
}

/** Deterministic local identifier for a derived site+epoch burner without leaking raw origin. */
export function shieldBurnerId(address: Address, siteIndex: number, epoch: number): string {
  return `shield:${siteIndex}:${epoch}:${address.toLowerCase()}`;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Canonicalizes web origins to scheme + hostname (+ non-default port) for storage and cross-link guards. */
export function normalizeShieldOrigin(input: string): string {
  const url = new URL(input);
  if (url.protocol === 'https:') {
    return url.origin.toLowerCase();
  }
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    return url.origin.toLowerCase();
  }
  throw new TypeError(`Unsupported origin protocol: ${url.protocol}`);
}

/**
 * Derives a deterministic integer-indexed secp256k1 Burner Shield key from a stored 32-byte
 * `AccEvmSecretKey` via RFC 5869 HKDF-SHA256 using salt `'Bread shield burner v1'` and
 * info `'v1\0site:<siteIndex>:epoch:<epoch>:retry:<retry>'`. Zeroes sensitive byte buffers in `finally`.
 */
export function deriveShieldBurnerKey(
  accountEvmSecretKeyHex: Hex,
  siteIndex: number,
  epoch: number,
  expandOverride?: (info: Uint8Array) => Uint8Array
): DerivedShieldBurnerKey {
  if (!Number.isSafeInteger(siteIndex) || siteIndex < 0 || siteIndex > MAX_SHIELD_SITE_INDEX) {
    throw new RangeError(`Shield siteIndex out of bounds: ${String(siteIndex)}`);
  }
  if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > MAX_SHIELD_EPOCH) {
    throw new RangeError(`Shield epoch out of bounds: ${String(epoch)}`);
  }

  const { retry, privateKey, address } = deriveHkdfSecp256k1Key({
    rootEvmPrivateKey: accountEvmSecretKeyHex,
    saltBytes: SALT_BYTES,
    formatInfo: retryAttempt => `v1\0site:${siteIndex}:epoch:${epoch}:retry:${retryAttempt}`,
    maxRetryAttempts: MAX_SHIELD_RETRY_ATTEMPTS,
    invalidRootMessage: 'Invalid Shield root EVM private key',
    retryExhaustedMessage: `Unable to derive valid secp256k1 Shield key within ${MAX_SHIELD_RETRY_ATTEMPTS} retries`,
    expandOverride
  });
  return {
    siteIndex,
    epoch,
    retry,
    privateKey,
    address,
    burnerId: shieldBurnerId(address, siteIndex, epoch)
  };
}
