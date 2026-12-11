import { gcm } from '@noble/ciphers/aes';
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { utf8ToBytes } from '@noble/hashes/utils';

import { concatBytes, fromBase64Url, toBase64Url } from './encoding';

export const ALERTS_PUSH_ENVELOPE_VERSION = 1;
const X25519_KEY_LEN = 32;
const AES_GCM_NONCE_LEN = 12;
const CEK_INFO = utf8ToBytes('miden-alerts:push:v1');
const IV_INFO = utf8ToBytes('miden-alerts:push:v1:iv');

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) acc |= bytes[i]!;
  return acc === 0;
}

const VALID_TEST_SCALAR = new Uint8Array(32).fill(0x40);
VALID_TEST_SCALAR[0] = 0x40;
VALID_TEST_SCALAR[31] = 0x40;

export function isValidX25519PublicKeyB64Url(value: string): boolean {
  try {
    const raw = fromBase64Url(value);
    if (raw.length !== X25519_KEY_LEN || isAllZero(raw)) return false;
    // Reject small-order Curve25519 points whose X25519 DH shared secret collapses to all zeros
    const shared = x25519.getSharedSecret(VALID_TEST_SCALAR, raw);
    try {
      return !isAllZero(shared);
    } finally {
      shared.fill(0);
    }
  } catch {
    return false;
  }
}

export function encryptEnvelopeForDevice(
  plaintext: Record<string, unknown>,
  recipientPublicKeyB64Url: string,
  context: { profileId: string; deviceId: string; eventId: string }
): string {
  const recipientPublicKey = fromBase64Url(recipientPublicKeyB64Url);
  if (recipientPublicKey.length !== X25519_KEY_LEN || isAllZero(recipientPublicKey)) {
    throw new Error('Invalid recipient X25519 public key');
  }
  const eSk = x25519.utils.randomPrivateKey();
  let shared: Uint8Array | undefined;
  let cek: Uint8Array | undefined;
  let iv: Uint8Array | undefined;
  try {
    shared = x25519.getSharedSecret(eSk, recipientPublicKey);
    if (isAllZero(shared)) throw new Error('Rejected degenerate X25519 shared secret');
    const ePk = x25519.getPublicKey(eSk);
    const salt = concatBytes(ePk, recipientPublicKey);
    cek = hkdf(sha256, shared, salt, CEK_INFO, 32);
    iv = hkdf(sha256, shared, salt, IV_INFO, AES_GCM_NONCE_LEN);
    const aad = utf8ToBytes(`${context.profileId}:${context.deviceId}:${context.eventId}`);
    const ciphertext = gcm(cek, iv, aad).encrypt(utf8ToBytes(JSON.stringify(plaintext)));
    return toBase64Url(concatBytes(new Uint8Array([ALERTS_PUSH_ENVELOPE_VERSION]), ePk, ciphertext));
  } finally {
    eSk.fill(0);
    shared?.fill(0);
    cek?.fill(0);
    iv?.fill(0);
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}
