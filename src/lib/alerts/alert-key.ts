/**
 * Dedicated secp256k1 identity key for `services/alerts-push`.
 *
 * Domain separation from Miden accounts, EVM keys, Perps/Predictions keys, and backup `sync-key`:
 *   - SLIP-0010 HMAC label `'miden alerts'` (unique across the wallet)
 *   - SLIP-0010 path `m/44'/5063758'/1001'/0'` (out of account walletType range, 4 levels vs 5)
 * For seedless / hot-key-only wallets, Vault generates and persists a CSPRNG 32-byte scalar.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

import { deriveHardenedPath, mnemonicToSeed } from '@miden/hd-key';

export const ALERTS_KEY_LABEL = 'miden alerts';
export const ALERTS_KEY_PATH = "m/44'/5063758'/1001'/0'";

const ALERTS_SECRET_LENGTH = 32;
const COMPACT_SIGNATURE_LENGTH = 64;

export function isValidAlertsSecretKey(secret: Uint8Array): boolean {
  return secret.length === ALERTS_SECRET_LENGTH && secp256k1.utils.isValidPrivateKey(secret);
}

export function deriveAlertsSecretKey(mnemonic: string): Uint8Array {
  const masterSeed = mnemonicToSeed(mnemonic);
  try {
    const node = deriveHardenedPath(masterSeed, ALERTS_KEY_LABEL, ALERTS_KEY_PATH);
    node.chainCode.fill(0);
    if (!isValidAlertsSecretKey(node.secret)) {
      node.secret.fill(0);
      throw new Error('Alerts key derivation produced an invalid secp256k1 scalar');
    }
    return node.secret;
  } finally {
    masterSeed.fill(0);
  }
}

export function generateRandomAlertsSecretKey(): Uint8Array {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = crypto.getRandomValues(new Uint8Array(ALERTS_SECRET_LENGTH));
    if (isValidAlertsSecretKey(candidate)) return candidate;
    candidate.fill(0);
  }
  throw new Error('Unable to generate a valid secp256k1 alerts secret key');
}

export function alertsPublicKeyHex(secret: Uint8Array): string {
  return bytesToHex(secp256k1.getPublicKey(secret, true));
}

export function signAlertsMessage(secret: Uint8Array, message: string): Uint8Array {
  const digest = sha256(utf8ToBytes(message));
  const signature = secp256k1.sign(digest, secret, { prehash: false, lowS: true }).toCompactRawBytes();
  if (signature.length !== COMPACT_SIGNATURE_LENGTH) {
    throw new Error('Alerts key produced an invalid signature length');
  }
  return signature;
}

export function alertsLoginMessage(nonce: string, publicKey: string): string {
  return `miden-alerts:login:${nonce}:${publicKey}`;
}
