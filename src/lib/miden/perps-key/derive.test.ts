import { hkdfSync } from 'node:crypto';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { privateKeyToAccount } from 'viem/accounts';

import { derivePerpsBurnerKey, MAX_PERPS_BURNER_INDEX, PERPS_BURNER_GAP_LIMIT, PERPS_BURNER_HKDF_SALT } from './derive';

// Hardhat account #0 test root key (never a real wallet key).
const TEST_EVM_ROOT = `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80` as const;
const SECP256K1_ORDER = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';

describe('HKDF Perps burner derivation', () => {
  it('matches Node OpenSSL RFC 5869 HKDF-SHA256 for index 0 and 1 and pins deterministic golden vectors', () => {
    const expectedKey0 = `0x${Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(TEST_EVM_ROOT.slice(2), 'hex'),
        Buffer.from(PERPS_BURNER_HKDF_SALT, 'utf8'),
        Buffer.from('burner:0', 'utf8'),
        32
      )
    ).toString('hex')}`;
    const expectedKey1 = `0x${Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(TEST_EVM_ROOT.slice(2), 'hex'),
        Buffer.from(PERPS_BURNER_HKDF_SALT, 'utf8'),
        Buffer.from('burner:1', 'utf8'),
        32
      )
    ).toString('hex')}`;

    const burner0 = derivePerpsBurnerKey(TEST_EVM_ROOT, 0);
    const burner1 = derivePerpsBurnerKey(TEST_EVM_ROOT, 1);

    expect(burner0.privateKey).toBe(expectedKey0);
    expect(burner0.address).toBe(privateKeyToAccount(expectedKey0 as `0x${string}`).address);
    expect(burner1.privateKey).toBe(expectedKey1);
    expect(burner1.address).toBe(privateKeyToAccount(expectedKey1 as `0x${string}`).address);
    expect(burner0.address).not.toBe(burner1.address);
    expect(burner0.privateKey).not.toBe(TEST_EVM_ROOT);

    // Pinned golden output: if salt or info format ever shifts, wallet recovery would break!
    expect(burner0.privateKey).toBe('0x44c7660f693dbd39a7c1c200c54bdaf64a8714e063e7c190f4e634de7a33994f');
    expect(burner0.address).toBe('0xf923665D8200C191F19317F0CD447d9fdeF0114d');
    expect(PERPS_BURNER_GAP_LIMIT).toBe(5);
  });

  it('retries deterministically when an HKDF candidate exceeds secp256k1 order', () => {
    const expand = jest
      .fn<Uint8Array, [Uint8Array]>()
      .mockReturnValueOnce(hexToBytes(SECP256K1_ORDER))
      .mockReturnValueOnce(hexToBytes('1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f'));

    const derived = derivePerpsBurnerKey(TEST_EVM_ROOT, 7, expand);
    expect(derived.privateKey).toBe('0x1772fe91fd5a0e606a5fed77763cffebdf7d0a44f86be481c60319286db10e6f');
    expect(expand).toHaveBeenCalledTimes(2);
    expect(Buffer.from(expand.mock.calls[0]![0]).toString('utf8')).toBe('burner:7');
    expect(Buffer.from(expand.mock.calls[1]![0]).toString('utf8')).toBe('burner:7:retry:1');
  });

  it('rejects out-of-range indices and malformed root keys', () => {
    expect(() => derivePerpsBurnerKey(TEST_EVM_ROOT, -1)).toThrow();
    expect(() => derivePerpsBurnerKey(TEST_EVM_ROOT, 1.5)).toThrow();
    expect(() => derivePerpsBurnerKey(TEST_EVM_ROOT, MAX_PERPS_BURNER_INDEX + 1)).toThrow();
    expect(() => derivePerpsBurnerKey('0x1234', 0)).toThrow();
    const zeroExpand = jest.fn(() => hexToBytes(bytesToHex(new Uint8Array(32))));
    expect(() => derivePerpsBurnerKey(TEST_EVM_ROOT, 0, zeroExpand)).toThrow();
  });
});
