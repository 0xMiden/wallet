import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const ROOT_KEY_HEX = /^0x[0-9a-fA-F]{64}$/;
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export interface DeriveHkdfSecp256k1KeyParams {
  rootEvmPrivateKey: Hex;
  saltBytes: Uint8Array;
  formatInfo: (retry: number) => string;
  maxRetryAttempts: number;
  invalidRootMessage: string;
  retryExhaustedMessage: string;
  expandOverride?: (info: Uint8Array) => Uint8Array;
}

export interface DerivedHkdfSecp256k1Key {
  retry: number;
  privateKey: Hex;
  address: Address;
}

function isValidSecp256k1Scalar(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const scalar = BigInt(`0x${bytesToHex(bytes)}`);
  return scalar > 0n && scalar < SECP256K1_ORDER;
}

/**
 * Derives a deterministic secp256k1 key from a 32-byte `rootEvmPrivateKey` via RFC 5869 HKDF-SHA256,
 * retrying up to `maxRetryAttempts` until a valid curve scalar is produced and zeroing root and
 * candidate key material in `finally`.
 */
export function deriveHkdfSecp256k1Key({
  rootEvmPrivateKey,
  saltBytes,
  formatInfo,
  maxRetryAttempts,
  invalidRootMessage,
  retryExhaustedMessage,
  expandOverride
}: DeriveHkdfSecp256k1KeyParams): DerivedHkdfSecp256k1Key {
  if (!ROOT_KEY_HEX.test(rootEvmPrivateKey)) {
    throw new Error(invalidRootMessage);
  }

  const rootBytes = hexToBytes(rootEvmPrivateKey.slice(2));
  const expand = expandOverride ?? ((info: Uint8Array) => hkdf(sha256, rootBytes, saltBytes, info, 32));

  try {
    for (let retry = 0; retry <= maxRetryAttempts; retry += 1) {
      const okm = expand(utf8ToBytes(formatInfo(retry)));
      try {
        if (!isValidSecp256k1Scalar(okm)) continue;
        const privateKey: Hex = `0x${bytesToHex(okm)}`;
        const account = privateKeyToAccount(privateKey);
        return { retry, privateKey, address: account.address };
      } finally {
        okm.fill(0);
      }
    }
    throw new Error(retryExhaustedMessage);
  } finally {
    rootBytes.fill(0);
  }
}
