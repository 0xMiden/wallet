import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

// Frozen once shipped: changing salt or info shifts every derived Burner Shield address on wallet recovery.
export const SHIELD_BURNER_HKDF_SALT = 'Bread shield burner v1';
export const MAX_SHIELD_SITE_INDEX = 10_000;
export const MAX_SHIELD_EPOCH = 10_000;
export const MAX_SHIELD_RETRY_ATTEMPTS = 255;

const ROOT_KEY_HEX = /^0x[0-9a-fA-F]{64}$/;
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SALT_BYTES = utf8ToBytes(SHIELD_BURNER_HKDF_SALT);

export interface DerivedShieldBurnerKey {
  siteIndex: number;
  epoch: number;
  retry: number;
  privateKey: Hex;
  address: Address;
  burnerId: string;
}

function isValidSecp256k1Scalar(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const scalar = BigInt(`0x${bytesToHex(bytes)}`);
  return scalar > 0n && scalar < SECP256K1_ORDER;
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
  if (!ROOT_KEY_HEX.test(accountEvmSecretKeyHex)) {
    throw new Error('Invalid Shield root EVM private key');
  }

  const rootBytes = hexToBytes(accountEvmSecretKeyHex.slice(2));
  const expand = expandOverride ?? ((info: Uint8Array) => hkdf(sha256, rootBytes, SALT_BYTES, info, 32));

  try {
    for (let retry = 0; retry <= MAX_SHIELD_RETRY_ATTEMPTS; retry += 1) {
      const info = utf8ToBytes(`v1\0site:${siteIndex}:epoch:${epoch}:retry:${retry}`);
      const okm = expand(info);
      try {
        if (!isValidSecp256k1Scalar(okm)) continue;
        const privateKey: Hex = `0x${bytesToHex(okm)}`;
        const account = privateKeyToAccount(privateKey);
        return {
          siteIndex,
          epoch,
          retry,
          privateKey,
          address: account.address,
          burnerId: shieldBurnerId(account.address, siteIndex, epoch)
        };
      } finally {
        okm.fill(0);
      }
    }
    throw new Error(`Unable to derive valid secp256k1 Shield key within ${MAX_SHIELD_RETRY_ATTEMPTS} retries`);
  } finally {
    rootBytes.fill(0);
  }
}
