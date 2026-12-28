/**
 * @jest-environment node
 */
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import type { Hex } from 'viem';

import { PERPS_BURNER_HKDF_SALT } from 'lib/miden/perps-key/derive';

import {
  MAX_SHIELD_EPOCH,
  MAX_SHIELD_RETRY_ATTEMPTS,
  MAX_SHIELD_SITE_INDEX,
  SHIELD_BURNER_HKDF_SALT,
  deriveShieldBurnerKey,
  normalizeShieldOrigin,
  shieldBurnerId
} from './derive';

const ROOT_KEY: Hex = '0x1111111111111111111111111111111111111111111111111111111111111111';
const OTHER_ROOT_KEY: Hex = '0x2222222222222222222222222222222222222222222222222222222222222222';

describe('shield-key HKDF derivation', () => {
  it('uses an explicit domain-separated frozen salt disjoint from Perps', () => {
    expect(SHIELD_BURNER_HKDF_SALT).toBe('Bread shield burner v1');
    expect(SHIELD_BURNER_HKDF_SALT).not.toBe(PERPS_BURNER_HKDF_SALT);
  });

  it('derives deterministic integer-indexed keys matching raw HKDF-SHA256', () => {
    const key = deriveShieldBurnerKey(ROOT_KEY, 4, 2);
    const expectedOkm = hkdf(
      sha256,
      hexToBytes(ROOT_KEY.slice(2)),
      utf8ToBytes('Bread shield burner v1'),
      utf8ToBytes('v1\0site:4:epoch:2:retry:0'),
      32
    );
    expect(key.privateKey).toBe(`0x${Buffer.from(expectedOkm).toString('hex')}`);
    expect(key.siteIndex).toBe(4);
    expect(key.epoch).toBe(2);
    expect(key.retry).toBe(0);
    expect(key.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(key.burnerId).toBe(shieldBurnerId(key.address, 4, 2));
  });

  it('isolates keys across siteIndex, epoch, and root key', () => {
    const a = deriveShieldBurnerKey(ROOT_KEY, 0, 0);
    const b = deriveShieldBurnerKey(ROOT_KEY, 1, 0);
    const c = deriveShieldBurnerKey(ROOT_KEY, 0, 1);
    const d = deriveShieldBurnerKey(OTHER_ROOT_KEY, 0, 0);
    expect(new Set([a.address, b.address, c.address, d.address]).size).toBe(4);
  });

  it('retries safely on invalid secp256k1 scalars and zeroes candidate buffers', () => {
    const seenInfos: string[] = [];
    const leakedBuffers: Uint8Array[] = [];
    const expandMock = (info: Uint8Array): Uint8Array => {
      seenInfos.push(Buffer.from(info).toString('utf8'));
      const buf = new Uint8Array(32);
      if (seenInfos.length === 1) {
        buf.fill(0xff); // >= SECP256K1_ORDER -> reject and retry
      } else {
        buf.fill(0x2a);
      }
      leakedBuffers.push(buf);
      return buf;
    };
    const key = deriveShieldBurnerKey(ROOT_KEY, 3, 1, expandMock);
    expect(seenInfos).toEqual(['v1\0site:3:epoch:1:retry:0', 'v1\0site:3:epoch:1:retry:1']);
    expect(key.retry).toBe(1);
    expect(leakedBuffers.every(buf => buf.every(byte => byte === 0))).toBe(true);
  });

  it('rejects out-of-bounds indices, retries past max attempts, and bad root keys', () => {
    expect(() => deriveShieldBurnerKey(ROOT_KEY, -1, 0)).toThrow(RangeError);
    expect(() => deriveShieldBurnerKey(ROOT_KEY, MAX_SHIELD_SITE_INDEX + 1, 0)).toThrow(RangeError);
    expect(() => deriveShieldBurnerKey(ROOT_KEY, 0, -1)).toThrow(RangeError);
    expect(() => deriveShieldBurnerKey(ROOT_KEY, 0, MAX_SHIELD_EPOCH + 1)).toThrow(RangeError);
    expect(() => deriveShieldBurnerKey('0x1234' as Hex, 0, 0)).toThrow('Invalid Shield root EVM private key');
    expect(() => deriveShieldBurnerKey(ROOT_KEY, 0, 0, () => new Uint8Array(32))).toThrow(
      `Unable to derive valid secp256k1 Shield key within ${MAX_SHIELD_RETRY_ATTEMPTS} retries`
    );
  });

  it('normalizes origins to lowercase scheme + host + optional non-default port and restricts http to loopback', () => {
    expect(normalizeShieldOrigin('https://App.Uniswap.org/swap?chain=base')).toBe('https://app.uniswap.org');
    expect(normalizeShieldOrigin('http://localhost:3100/dapp')).toBe('http://localhost:3100');
    expect(normalizeShieldOrigin('http://127.0.0.1:8080/app')).toBe('http://127.0.0.1:8080');
    expect(normalizeShieldOrigin('http://[::1]:3000/test')).toBe('http://[::1]:3000');
    expect(normalizeShieldOrigin('https://example.com:443/foo')).toBe('https://example.com');
    expect(() => normalizeShieldOrigin('http://example.com')).toThrow();
    expect(() => normalizeShieldOrigin('http://uniswap.org/swap')).toThrow();
    expect(() => normalizeShieldOrigin(['javascript', 'alert(1)'].join(':'))).toThrow();
    expect(() => normalizeShieldOrigin('not a url')).toThrow();
  });
});
