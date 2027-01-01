/**
 * @jest-environment node
 */
import type { Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { PERPS_BURNER_HKDF_SALT } from 'lib/miden/perps-key/derive';
import { SHIELD_BURNER_HKDF_SALT } from 'lib/miden/shield-key/derive';

import {
  BORROW_LOAN_HKDF_SALT,
  deriveBorrowLoanKey,
  MAX_BORROW_LOAN_INDEX,
  MAX_BORROW_LOAN_RETRY_ATTEMPTS
} from './derive';

const ROOT_KEY: Hex = '0x1111111111111111111111111111111111111111111111111111111111111111';
const OTHER_ROOT_KEY: Hex = '0x2222222222222222222222222222222222222222222222222222222222222222';

// The private keys come from a separate RFC 5869 program (Python `hmac`), not from this code. A change here means that
// the wallet cannot find the money of an open loan. Never update these values.
const KNOWN: ReadonlyArray<[root: Hex, loanIndex: number, privateKey: Hex, address: Hex]> = [
  [
    ROOT_KEY,
    0,
    '0x29a1141f5fc7e76c7cdf9b69eed23a892cb0e90c3ad865552670465e625d1487',
    '0xa1C8F38799A3656eE042A32BD9bb4C540c599EE4'
  ],
  [
    ROOT_KEY,
    1,
    '0x51e2dbdb9036e932ad7d6122a9b8c8e3e54ffa2116757c5a8937eecc0724d45c',
    '0x828261Ff5c83a79e1EB32710018A45eeA2E67C64'
  ],
  [
    ROOT_KEY,
    10_000,
    '0x7a6a759a3ab9f972b9617c6da1835b62fc57e80fde89f2a6364fba7cf8891d71',
    '0xB6A7D4193398616BA6864D9E30461463F94490C0'
  ],
  [
    OTHER_ROOT_KEY,
    0,
    '0x23e0d1ae3a4ff8d2461e319bb3f7660b505d0fdce72390336de93b4de5633918',
    '0x736c5cB3008Ccf70b1d97147DB7cC408648DE86d'
  ],
  [
    OTHER_ROOT_KEY,
    1,
    '0x95c1a22634de742e74c9bb82e45f79e4b76925a4d441101ddd46db009f0efb89',
    '0x75A574AB5C72E0Ed4aED59495C86B91d2d023e08'
  ]
];

describe('borrow-key derivation', () => {
  it('has a frozen salt that no other derived key uses', () => {
    expect(BORROW_LOAN_HKDF_SALT).toBe('Bread borrow loan v1');
    expect(new Set([BORROW_LOAN_HKDF_SALT, PERPS_BURNER_HKDF_SALT, SHIELD_BURNER_HKDF_SALT]).size).toBe(3);
  });

  it.each(KNOWN)('gives the frozen key of root %s, loan %i', (root, loanIndex, privateKey, address) => {
    expect(deriveBorrowLoanKey(root, loanIndex)).toEqual({ loanIndex, retry: 0, privateKey, address });
    expect(privateKeyToAddress(privateKey)).toBe(address);
  });

  it('gives each loan its own address, which is not the address of the account', () => {
    const addresses = Array.from({ length: 50 }, (_, index) => deriveBorrowLoanKey(ROOT_KEY, index).address);
    expect(new Set([...addresses, privateKeyToAddress(ROOT_KEY)]).size).toBe(51);
  });

  it('tries the next info when the bytes are not a valid key, and zeroes each buffer', () => {
    const infos: string[] = [];
    const buffers: Uint8Array[] = [];
    const key = deriveBorrowLoanKey(ROOT_KEY, 3, info => {
      infos.push(Buffer.from(info).toString('utf8'));
      const bytes = new Uint8Array(32).fill(infos.length === 1 ? 0xff : 0x2a);
      buffers.push(bytes);
      return bytes;
    });
    expect(infos).toEqual(['v1\0loan:3:retry:0', 'v1\0loan:3:retry:1']);
    expect(key.retry).toBe(1);
    expect(key.privateKey).toBe(`0x${'2a'.repeat(32)}`);
    expect(buffers.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  });

  it.each([-1, 0.5, NaN, MAX_BORROW_LOAN_INDEX + 1])('refuses the loan index %p', loanIndex => {
    expect(() => deriveBorrowLoanKey(ROOT_KEY, loanIndex)).toThrow(RangeError);
  });

  it('refuses a bad root key, and stops after the last retry', () => {
    expect(() => deriveBorrowLoanKey('0x1234', 0)).toThrow('Invalid Borrow root EVM private key');
    expect(() => deriveBorrowLoanKey(ROOT_KEY, 0, () => new Uint8Array(32))).toThrow(
      `Unable to derive valid secp256k1 Borrow key within ${MAX_BORROW_LOAN_RETRY_ATTEMPTS} retries`
    );
  });
});
