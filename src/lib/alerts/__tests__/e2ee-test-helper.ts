import { gcm } from '@noble/ciphers/aes';
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils';

import { ALERTS_PUSH_ENVELOPE_VERSION, toBase64Url } from '../crypto';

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

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc |= bytes[i]!;
  }
  return acc === 0;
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
    const salt = concatBytes(ePk, recipientPublicKey);
    cek = hkdf(sha256, shared, salt, CEK_INFO, 32);
    iv = hkdf(sha256, shared, salt, IV_INFO, AES_GCM_NONCE_LEN);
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
