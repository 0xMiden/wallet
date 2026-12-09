/**
 * End-to-end encrypted push payload envelope (v1):
 *   0x01 || ephemeral X25519 pubkey (32B) || AES-256-GCM(ciphertext || tag)
 *
 * Keys are derived via X25519 + HKDF-SHA256 bound to AAD `${profileId}:${deviceId}:${eventId}`,
 * so Apple APNs, Google FCM, and the push broker never observe position sizes, balances, or notes.
 */
import { gcm } from '@noble/ciphers/aes';
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils';

export const ALERTS_PUSH_ENVELOPE_VERSION = 1;
const X25519_KEY_LEN = 32;
const AES_GCM_NONCE_LEN = 12;
const CEK_INFO = utf8ToBytes('miden-alerts:push:v1');
const IV_INFO = utf8ToBytes('miden-alerts:push:v1:iv');

export interface AlertsE2eeKeyPair {
  publicKeyB64: string;
  privateKeyB64: string;
}

function u8ToB64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function b64ToU8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function generateAlertsE2eeSecretKey(): Uint8Array {
  return x25519.utils.randomPrivateKey();
}

export function isValidAlertsE2eeSecretKey(secret: Uint8Array): boolean {
  return secret.length === X25519_KEY_LEN && !isAllZero(secret);
}

export function alertsE2eePublicKeyFromSecret(secret: Uint8Array): string {
  return toBase64Url(x25519.getPublicKey(secret));
}

export function toBase64Url(bytes: Uint8Array): string {
  return u8ToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
    throw new Error('Invalid base64url string');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  return b64ToU8(padded);
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc |= bytes[i]!;
  }
  return acc === 0;
}

function deriveKeyAndIv(
  sharedSecret: Uint8Array,
  ephemeralPublicKey: Uint8Array,
  recipientPublicKey: Uint8Array
): { cek: Uint8Array; iv: Uint8Array } {
  const salt = concatBytes(ephemeralPublicKey, recipientPublicKey);
  const cek = hkdf(sha256, sharedSecret, salt, CEK_INFO, 32);
  const iv = hkdf(sha256, sharedSecret, salt, IV_INFO, AES_GCM_NONCE_LEN);
  return { cek, iv };
}

export function generateAlertsE2eeKeyPair(): AlertsE2eeKeyPair {
  const privateKey = x25519.utils.randomPrivateKey();
  try {
    const publicKey = x25519.getPublicKey(privateKey);
    return {
      publicKeyB64: u8ToB64(publicKey),
      privateKeyB64: u8ToB64(privateKey)
    };
  } finally {
    privateKey.fill(0);
  }
}

export function encryptAlertPayloadEnvelope(
  plaintext: Record<string, unknown>,
  recipientPublicKey: Uint8Array,
  context: { profileId: string; deviceId: string; eventId: string },
  ephemeralPrivateKey?: Uint8Array
): string {
  if (recipientPublicKey.length !== X25519_KEY_LEN || isAllZero(recipientPublicKey)) {
    throw new Error('Invalid recipient X25519 public key');
  }
  const eSk = ephemeralPrivateKey ? new Uint8Array(ephemeralPrivateKey) : x25519.utils.randomPrivateKey();
  let shared: Uint8Array | undefined;
  let cek: Uint8Array | undefined;
  let iv: Uint8Array | undefined;
  try {
    shared = x25519.getSharedSecret(eSk, recipientPublicKey);
    if (isAllZero(shared)) {
      throw new Error('Rejected degenerate X25519 shared secret');
    }
    const ePk = x25519.getPublicKey(eSk);
    const derived = deriveKeyAndIv(shared, ePk, recipientPublicKey);
    cek = derived.cek;
    iv = derived.iv;
    const aad = utf8ToBytes(`${context.profileId}:${context.deviceId}:${context.eventId}`);
    const bodyBytes = utf8ToBytes(JSON.stringify(plaintext));
    const ciphertext = gcm(cek, iv, aad).encrypt(bodyBytes);
    const wire = concatBytes(new Uint8Array([ALERTS_PUSH_ENVELOPE_VERSION]), ePk, ciphertext);
    return toBase64Url(wire);
  } finally {
    eSk.fill(0);
    shared?.fill(0);
    cek?.fill(0);
    iv?.fill(0);
  }
}

export function decryptAlertPayloadEnvelope(
  envelopeB64Url: string,
  recipientPrivateKey: Uint8Array,
  context: { profileId: string; deviceId: string; eventId: string }
): Record<string, unknown> {
  if (recipientPrivateKey.length !== X25519_KEY_LEN || isAllZero(recipientPrivateKey)) {
    throw new Error('Invalid recipient X25519 private key');
  }
  const raw = fromBase64Url(envelopeB64Url);
  if (raw.length < 1 + X25519_KEY_LEN + 16 || raw[0] !== ALERTS_PUSH_ENVELOPE_VERSION) {
    throw new Error('Unsupported alerts E2EE envelope');
  }
  const ePk = raw.subarray(1, 1 + X25519_KEY_LEN);
  const ciphertext = raw.subarray(1 + X25519_KEY_LEN);
  const recipientPub = x25519.getPublicKey(recipientPrivateKey);
  const shared = x25519.getSharedSecret(recipientPrivateKey, ePk);
  let cek: Uint8Array | undefined;
  let iv: Uint8Array | undefined;
  try {
    if (isAllZero(shared)) {
      throw new Error('Rejected degenerate X25519 shared secret');
    }
    const derived = deriveKeyAndIv(shared, ePk, recipientPub);
    cek = derived.cek;
    iv = derived.iv;
    const aad = utf8ToBytes(`${context.profileId}:${context.deviceId}:${context.eventId}`);
    const plainBytes = gcm(cek, iv, aad).decrypt(ciphertext);
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(plainBytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid decrypted alert payload');
    }
    return parsed as Record<string, unknown>;
  } finally {
    shared.fill(0);
    cek?.fill(0);
    iv?.fill(0);
  }
}
