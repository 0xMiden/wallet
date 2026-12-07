import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

// Frozen once shipped: changing salt or info shifts every derived Perps trading address on wallet recovery.
export const PERPS_BURNER_HKDF_SALT = 'Bread perps burner v1';
export const PERPS_BURNER_GAP_LIMIT = 5;
export const MAX_PERPS_BURNER_INDEX = 999;

const SALT_BYTES = utf8ToBytes(PERPS_BURNER_HKDF_SALT);
const ROOT_KEY_HEX = /^0x[0-9a-fA-F]{64}$/;
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const MAX_RETRY_ATTEMPTS = 255;

export interface DerivedPerpsBurnerKey {
  index: number;
  privateKey: Hex;
  address: Address;
}

export interface PerpsBurnerMetadata {
  index: number;
  address: Address;
  alias: string;
  createdAt: number;
  activatedOnHyperCore?: boolean;
}

function isValidSecp256k1Scalar(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const k = BigInt(`0x${bytesToHex(bytes)}`);
  return k > 0n && k < SECP256K1_ORDER;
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
  if (!ROOT_KEY_HEX.test(accountEvmSecretKeyHex)) {
    throw new Error('Invalid account EVM secret key');
  }
  if (!Number.isSafeInteger(burnerIndex) || burnerIndex < 0 || burnerIndex > MAX_PERPS_BURNER_INDEX) {
    throw new RangeError(`Burner index out of range: ${String(burnerIndex)}`);
  }

  const rootBytes = hexToBytes(accountEvmSecretKeyHex.slice(2));
  const expandFn = expand ?? ((info: Uint8Array) => hkdf(sha256, rootBytes, SALT_BYTES, info, 32));

  for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
    const label = attempt === 0 ? `burner:${burnerIndex}` : `burner:${burnerIndex}:retry:${attempt}`;
    const candidate = expandFn(utf8ToBytes(label));
    if (isValidSecp256k1Scalar(candidate)) {
      const privateKey: Hex = `0x${bytesToHex(candidate)}`;
      const account = privateKeyToAccount(privateKey);
      return { index: burnerIndex, privateKey, address: account.address };
    }
  }

  throw new Error('Unable to derive a valid secp256k1 burner key');
}
