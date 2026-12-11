import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';

import { deriveSyncSecretKey, syncPublicKeyHex } from 'lib/backup/sync-key';

import {
  ALERTS_KEY_LABEL,
  ALERTS_KEY_PATH,
  alertsLoginMessage,
  alertsPublicKeyHex,
  deriveAlertsSecretKey,
  generateRandomAlertsSecretKey,
  isValidAlertsSecretKey,
  signAlertsMessage
} from './alert-key';

const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const EXPECTED_ALERTS_PUBLIC_KEY = '035d44006f08d7091f5e1acff3b2666880c351a6e3fca3ce73f507ee8c52f57783';

describe('alerts identity key derivation and signing', () => {
  it('derives a deterministic secp256k1 key domain-separated from the backup sync key', () => {
    expect(ALERTS_KEY_LABEL).toBe('miden alerts');
    expect(ALERTS_KEY_PATH).toBe("m/44'/5063758'/1001'/0'");

    const sk1 = deriveAlertsSecretKey(TEST_MNEMONIC);
    const sk2 = deriveAlertsSecretKey(TEST_MNEMONIC);
    const syncSk = deriveSyncSecretKey(TEST_MNEMONIC);

    expect(isValidAlertsSecretKey(sk1)).toBe(true);
    expect(Buffer.from(sk1)).toEqual(Buffer.from(sk2));
    expect(alertsPublicKeyHex(sk1)).toBe(EXPECTED_ALERTS_PUBLIC_KEY);
    expect(alertsPublicKeyHex(sk1)).not.toBe(syncPublicKeyHex(syncSk));
  });

  it('produces verifiable compact low-S secp256k1 signatures for login challenges', () => {
    const sk = deriveAlertsSecretKey(TEST_MNEMONIC);
    const pubHex = alertsPublicKeyHex(sk);
    const msg = alertsLoginMessage('nonce-123', pubHex);
    expect(msg).toBe(`miden-alerts:login:nonce-123:${pubHex}`);

    const sig = signAlertsMessage(sk, msg);
    const digest = sha256(utf8ToBytes(msg));
    expect(secp256k1.verify(sig, digest, hexToBytes(pubHex), { lowS: true })).toBe(true);
    expect(secp256k1.verify(sig, sha256(utf8ToBytes('tampered')), hexToBytes(pubHex))).toBe(false);
    expect(bytesToHex(sig)).toHaveLength(128);
  });

  it('supports CSPRNG key generation fallback for seedless hot-key wallets', () => {
    const randomSk = generateRandomAlertsSecretKey();
    expect(isValidAlertsSecretKey(randomSk)).toBe(true);
    expect(isValidAlertsSecretKey(new Uint8Array(32))).toBe(false);

    const origRandom = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
    const spy = jest
      .spyOn(globalThis.crypto, 'getRandomValues')
      .mockImplementationOnce(arr => {
        new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).fill(0);
        return arr;
      })
      .mockImplementationOnce(arr => {
        origRandom(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
        return arr;
      });
    expect(isValidAlertsSecretKey(generateRandomAlertsSecretKey())).toBe(true);
    spy.mockRestore();

    const failSpy = jest.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(arr => {
      new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).fill(0);
      return arr;
    });
    expect(() => generateRandomAlertsSecretKey()).toThrow('Unable to generate');
    failSpy.mockRestore();
  });
});
