import { gcm } from '@noble/ciphers/aes';

import { encryptAlertPayloadEnvelope, generateAlertsE2eeKeyPair } from './__tests__/e2ee-test-helper';
import { ALERTS_STORE_STORAGE_KEY } from './constants';
import * as cryptoModule from './crypto';
import {
  alertsE2eePublicKeyFromSecret,
  decryptAlertPayloadEnvelope,
  fromBase64Url,
  generateAlertsE2eeSecretKey,
  isValidAlertsE2eeSecretKey,
  toBase64Url
} from './crypto';

jest.mock('@noble/ciphers/aes', () => {
  const actual = jest.requireActual<typeof import('@noble/ciphers/aes')>('@noble/ciphers/aes');
  return { ...actual, gcm: jest.fn(actual.gcm) };
});

function decodeB64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

describe('alerts E2EE X25519-HKDF-AES-256-GCM envelope', () => {
  const ctx = {
    profileId: 'prof_123',
    deviceId: 'dev_456',
    eventId: 'evt_789'
  };

  it('encrypts and decrypts payloads cleanly using ephemeral X25519 + HKDF-SHA256 + AES-256-GCM', () => {
    const kp = generateAlertsE2eeKeyPair();
    const pub = decodeB64(kp.publicKeyB64);
    const priv = decodeB64(kp.privateKeyB64);
    const payload = {
      detailedTitle: 'BTC liquidation caution (11.2% away)',
      detailedBody: 'Tap to add margin.',
      route: '/perps/position/BTC?action=add-margin'
    };

    const envelope = encryptAlertPayloadEnvelope(payload, pub, ctx);
    const decrypted = decryptAlertPayloadEnvelope(envelope, priv, ctx);
    expect(decrypted).toEqual(payload);
    expect(ALERTS_STORE_STORAGE_KEY).toBeTruthy();
  });

  it('decodes valid Unicode and rejects invalid UTF-8 after authentication', () => {
    const key = generateAlertsE2eeSecretKey();
    const payload = { detailedTitle: 'Café' };
    const envelope = encryptAlertPayloadEnvelope(payload, fromBase64Url(alertsE2eePublicKeyFromSecret(key)), ctx);
    const validPlaintext = new TextEncoder().encode(JSON.stringify(payload));
    const invalidPlaintext = new TextEncoder().encode('{"detailedTitle":"?"}');
    invalidPlaintext[invalidPlaintext.indexOf(0x3f)] = 0xff;

    const opened = jest.fn().mockReturnValueOnce(validPlaintext).mockReturnValueOnce(invalidPlaintext);
    jest.mocked(gcm).mockReturnValueOnce({ encrypt: jest.fn(), decrypt: opened });
    expect(decryptAlertPayloadEnvelope(envelope, key, ctx)).toEqual(payload);
    jest.mocked(gcm).mockReturnValueOnce({ encrypt: jest.fn(), decrypt: opened });
    expect(() => decryptAlertPayloadEnvelope(envelope, key, ctx)).toThrow(/utf-8/i);
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it('fails closed on tampered ciphertext, wrong context AAD, wrong key, malformed envelope, or degenerate keys', () => {
    const alice = generateAlertsE2eeKeyPair();
    const mallory = generateAlertsE2eeKeyPair();
    const envelope = encryptAlertPayloadEnvelope({ ok: true }, decodeB64(alice.publicKeyB64), ctx);

    expect(() => decryptAlertPayloadEnvelope(envelope, decodeB64(mallory.privateKeyB64), ctx)).toThrow();
    expect(() =>
      decryptAlertPayloadEnvelope(envelope, decodeB64(alice.privateKeyB64), { ...ctx, eventId: 'evt_other' })
    ).toThrow();

    const raw = fromBase64Url(envelope);
    const lastIdx = raw.length - 1;
    raw[lastIdx] = (raw[lastIdx] ?? 0) ^ 0xff;
    expect(() => decryptAlertPayloadEnvelope(toBase64Url(raw), decodeB64(alice.privateKeyB64), ctx)).toThrow();

    expect(() => encryptAlertPayloadEnvelope({ a: 1 }, new Uint8Array(32), ctx)).toThrow(
      'Invalid recipient X25519 public key'
    );
    expect(() => decryptAlertPayloadEnvelope('AA', decodeB64(alice.privateKeyB64), ctx)).toThrow(
      'Unsupported alerts E2EE envelope'
    );
    const unknownVersion = fromBase64Url(envelope);
    unknownVersion[0] = 255;
    expect(() => decryptAlertPayloadEnvelope(toBase64Url(unknownVersion), decodeB64(alice.privateKeyB64), ctx)).toThrow(
      'Unsupported alerts E2EE envelope'
    );
    expect(() => decryptAlertPayloadEnvelope(envelope, new Uint8Array(32), ctx)).toThrow(
      'Invalid recipient X25519 private key'
    );

    const eph = new Uint8Array(32).fill(7);
    expect(() => {
      encryptAlertPayloadEnvelope({ x: 1 }, new Uint8Array(31), ctx, eph);
    }).toThrow();

    const sk = generateAlertsE2eeSecretKey();
    expect(isValidAlertsE2eeSecretKey(sk)).toBe(true);
    expect(isValidAlertsE2eeSecretKey(new Uint8Array(32))).toBe(false);
    const pubB64Url = alertsE2eePublicKeyFromSecret(sk);
    expect(() => fromBase64Url('bad!chars')).toThrow('Invalid base64url string');

    // Array decrypted JSON should throw Invalid decrypted alert payload
    const arrayEnv = encryptAlertPayloadEnvelope(
      [1, 2, 3] as unknown as Record<string, unknown>,
      fromBase64Url(pubB64Url),
      ctx
    );
    expect(() => decryptAlertPayloadEnvelope(arrayEnv, sk, ctx)).toThrow('Invalid decrypted alert payload');

    expect('generateAlertsE2eeKeyPair' in cryptoModule).toBe(false);
    expect('encryptAlertPayloadEnvelope' in cryptoModule).toBe(false);
  });
});
