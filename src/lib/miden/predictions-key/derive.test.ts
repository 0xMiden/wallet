import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { hkdfSync } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';

import { derivePerpsBurnerKey } from 'lib/miden/perps-key/derive';

import {
  derivePredictionsBurnerKey,
  MAX_PREDICTIONS_BURNER_INDEX,
  PREDICTIONS_BURNER_GAP_LIMIT,
  PREDICTIONS_BURNER_HKDF_SALT
} from './derive';

// Hardhat account #0 test root key (never a real wallet key).
const TEST_EVM_ROOT = `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80` as const;
const SECP256K1_ORDER = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';

describe('HKDF Predictions burner derivation', () => {
  it('matches Node OpenSSL RFC 5869 HKDF-SHA256 and stays strictly unlinkable from Perps burners', () => {
    const expectedKey0 = `0x${Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(TEST_EVM_ROOT.slice(2), 'hex'),
        Buffer.from(PREDICTIONS_BURNER_HKDF_SALT, 'utf8'),
        Buffer.from('burner:0', 'utf8'),
        32
      )
    ).toString('hex')}`;

    const burner0 = derivePredictionsBurnerKey(TEST_EVM_ROOT, 0);
    const burner1 = derivePredictionsBurnerKey(TEST_EVM_ROOT, 1);
    const perpsBurner0 = derivePerpsBurnerKey(TEST_EVM_ROOT, 0);
    const perpsBurner1 = derivePerpsBurnerKey(TEST_EVM_ROOT, 1);

    expect(PREDICTIONS_BURNER_HKDF_SALT).toBe('Bread predictions burner v1');
    expect(PREDICTIONS_BURNER_GAP_LIMIT).toBe(5);
    expect(MAX_PREDICTIONS_BURNER_INDEX).toBe(19);
    expect(burner0.privateKey).toBe(expectedKey0);
    expect(burner0.address).toBe(privateKeyToAccount(expectedKey0 as `0x${string}`).address);
    expect(burner0.address.toLowerCase()).not.toBe(perpsBurner0.address.toLowerCase());
    expect(burner1.address.toLowerCase()).not.toBe(perpsBurner1.address.toLowerCase());
    expect(burner0.address).not.toBe(burner1.address);
    expect(burner0.privateKey).not.toBe(TEST_EVM_ROOT);
  });

  it('retries deterministically when an HKDF candidate exceeds secp256k1 order and zeroes candidate buffers', () => {
    const candidate0 = hexToBytes(SECP256K1_ORDER);
    const candidate1 = hexToBytes('1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f');
    const expand = jest.fn<Uint8Array, [Uint8Array]>().mockReturnValueOnce(candidate0).mockReturnValueOnce(candidate1);

    const derived = derivePredictionsBurnerKey(TEST_EVM_ROOT, 5, expand);
    expect(derived.privateKey).toBe('0x1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f');
    expect(expand).toHaveBeenCalledTimes(2);
    expect(Buffer.from(expand.mock.calls[0]![0]).toString('utf8')).toBe('burner:5');
    expect(Buffer.from(expand.mock.calls[1]![0]).toString('utf8')).toBe('burner:5:retry:1');
    expect(candidate0.every(b => b === 0)).toBe(true);
    expect(candidate1.every(b => b === 0)).toBe(true);
  });

  it('rejects out-of-range indices, malformed root keys, and caps retries at 3', () => {
    expect(derivePredictionsBurnerKey(TEST_EVM_ROOT, MAX_PREDICTIONS_BURNER_INDEX).index).toBe(
      MAX_PREDICTIONS_BURNER_INDEX
    );
    expect(() => derivePredictionsBurnerKey(TEST_EVM_ROOT, -1)).toThrow(RangeError);
    expect(() => derivePredictionsBurnerKey(TEST_EVM_ROOT, 1.5)).toThrow(RangeError);
    expect(() => derivePredictionsBurnerKey(TEST_EVM_ROOT, MAX_PREDICTIONS_BURNER_INDEX + 1)).toThrow(RangeError);
    expect(() => derivePredictionsBurnerKey('0x1234', 0)).toThrow();
    const zeroExpand = jest.fn(() => hexToBytes(bytesToHex(new Uint8Array(32))));
    expect(() => derivePredictionsBurnerKey(TEST_EVM_ROOT, 0, zeroExpand)).toThrow();
    expect(zeroExpand).toHaveBeenCalledTimes(4);
  });
});
