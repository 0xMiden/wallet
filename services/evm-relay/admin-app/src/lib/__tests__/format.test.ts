// The formats and the parsers of the page. Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import {
  absoluteTime,
  ADDRESS_RE,
  explorerUrl,
  formatAmount,
  formatBps,
  formatExact,
  formatFixed,
  formatPoolFee,
  formatUsd,
  HASH_RE,
  meterPosition,
  MINUS,
  nativePriceText,
  parseAmount,
  relativeTime,
  relaysFor,
  shortHex,
  toBigInt,
  usdCents
} from '../format';

describe('format', () => {
  test('toBigInt reads only a decimal string of base units', () => {
    expect(toBigInt('123')).toBe(123n);
    expect(toBigInt('0')).toBe(0n);
    const max = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
    expect(toBigInt(max)).toBe(2n ** 256n - 1n);
    for (const bad of ['', '-1', '1.5', '1e3', ' 1', '0x10', 12, null, undefined, '9'.repeat(79)]) {
      expect(toBigInt(bad)).toBeNull();
    }
  });

  test('parseAmount converts typed text to base units without a float', () => {
    expect(parseAmount('412.180044', 6)).toEqual({ ok: true, value: 412_180_044n });
    expect(parseAmount(' 5 ', 6)).toEqual({ ok: true, value: 5_000_000n });
    expect(parseAmount('.5', 6)).toEqual({ ok: true, value: 500_000n });
    expect(parseAmount('7.', 6)).toEqual({ ok: true, value: 7_000_000n });
    // 0.1 + 0.2 is not 0.3 in a float; in base units it is exact.
    expect(parseAmount('0.3', 18)).toEqual({ ok: true, value: 300_000_000_000_000_000n });
    expect(parseAmount('', 6)).toEqual({ ok: false, reason: 'empty' });
    expect(parseAmount('1.2345678', 6)).toEqual({ ok: false, reason: 'precision' });
    for (const bad of ['1,5', '1.2.3', '.', 'abc', '-1', '1e6', '+2']) {
      expect(parseAmount(bad, 6)).toEqual({ ok: false, reason: 'format' });
    }
  });

  test('formatExact round-trips with parseAmount', () => {
    for (const value of [0n, 1n, 5_000_000n, 412_180_044n, 1_842_316_512n, 10n ** 30n + 7n]) {
      expect(parseAmount(formatExact(value, 6), 6)).toEqual({ ok: true, value });
    }
    expect(formatExact(412_180_044n, 6)).toBe('412.180044');
    expect(formatExact(5_000_000n, 6)).toBe('5');
  });

  test('formatFixed rounds down and groups the whole part', () => {
    expect(formatFixed(1_842_316_512n, 6, 2)).toBe('1,842.31');
    expect(formatFixed(1_999_999n, 6, 2)).toBe('1.99');
    expect(formatFixed(115_000_000_000_000n, 18, 6)).toBe('0.000115');
    expect(formatFixed(-1_500_000n, 6, 1)).toBe(`${MINUS}1.5`);
    expect(formatFixed(1_500_000n, 6, 4, { trim: true })).toBe('1.5');
  });

  test('formatAmount keeps significant digits for small values and marks dust', () => {
    expect(formatAmount(318_460_000_000_000_000n, 18)).toBe('0.3184');
    expect(formatAmount(2_141_000_000_000_000n, 18)).toBe('0.002141');
    expect(formatAmount(412_551_000_000_000_000_000n, 18, { significant: 5 })).toBe('412.55');
    expect(formatAmount(1_842_316_512n, 6, { significant: 6, maxFraction: 2, minFraction: 2 })).toBe('1,842.31');
    expect(formatAmount(5_000_000n, 6, { maxFraction: 2, minFraction: 2 })).toBe('5.00');
    expect(formatAmount(0n, 6, { minFraction: 2 })).toBe('0.00');
    expect(formatAmount(3n, 18)).toBe('< 0.000001');
  });

  test('usdCents uses BigInt math and rounds down', () => {
    expect(usdCents(318_460_000_000_000_000n, 18, '3412.55')).toBe(108_676n);
    expect(usdCents(1n, 18, '3412.55')).toBe(0n);
    expect(usdCents(10n ** 18n, 18, '1')).toBe(100n);
    expect(usdCents(10n ** 18n, 18, null)).toBeNull();
    expect(usdCents(10n ** 18n, 18, '-5')).toBeNull();
    expect(usdCents(10n ** 18n, 18, '1e3')).toBeNull();
  });

  test('formatUsd shows cents, a sign on request, and nothing without a price', () => {
    expect(formatUsd(108_676n)).toBe('$1,086.76');
    expect(formatUsd(108_676n, { approximate: true })).toBe('≈ $1,086.76');
    expect(formatUsd(-1_205n)).toBe(`${MINUS}$12.05`);
    expect(formatUsd(3n, { signed: true })).toBe('+$0.03');
    expect(formatUsd(0n, { signed: true })).toBe('$0.00');
    expect(formatUsd(null)).toBe('');
  });

  test('formatBps and formatPoolFee', () => {
    expect(formatBps(-18)).toBe(`${MINUS}0.18%`);
    expect(formatBps(250)).toBe('+2.50%');
    expect(formatBps(0)).toBe('0.00%');
    expect(formatBps(1.5)).toBe('');
    expect(formatPoolFee(500)).toBe('0.05%');
    expect(formatPoolFee(3000)).toBe('0.3%');
    expect(formatPoolFee(100)).toBe('0.01%');
    expect(formatPoolFee(10000)).toBe('1%');
  });

  test('nativePriceText gives the price of one native coin in the stable token', () => {
    // 412.18 USDC for 0.12071 ETH is about 3,414.63 USDC per ETH.
    expect(nativePriceText(412_180_000n, 6, 120_710_000_000_000_000n, 18)).toBe('3,414.63');
    expect(nativePriceText(1n, 6, 0n, 18)).toBeNull();
  });

  test('relaysFor rounds down and refuses an unknown cost', () => {
    expect(relaysFor(2_141_000_000_000_000n, 117_900_000_000_000n)).toBe(18n);
    expect(relaysFor(10n, null)).toBeNull();
    expect(relaysFor(10n, 0n)).toBeNull();
  });

  test('relativeTime', () => {
    const now = 1_800_000_000_000;
    expect(relativeTime(now - 2_000, now)).toBe('just now');
    expect(relativeTime(now - 12_000, now)).toBe('12 s ago');
    expect(relativeTime(now - 4 * 60_000, now)).toBe('4 min ago');
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3 h ago');
    expect(relativeTime(now - 3 * 86_400_000, now)).toBe('3 d ago');
    expect(relativeTime(now + 60_000, now)).toBe('just now');
  });

  test('absoluteTime gives a local date and time', () => {
    expect(absoluteTime(1_800_000_000_000)).toMatch(/\d/);
  });

  test('shortHex keeps both ends', () => {
    expect(shortHex('0x7a3f2c19be5d4c0a8e61f2b7d93c5e04a1b891c2', 6, 4)).toBe('0x7a3f2c…91c2');
    expect(shortHex('0x1234')).toBe('0x1234');
  });

  test('explorerUrl accepts only an https base and a value that matches the pattern', () => {
    const hash = `0x${'ab'.repeat(32)}`;
    const address = `0x${'cd'.repeat(20)}`;
    expect(explorerUrl('https://basescan.org/tx/', hash, HASH_RE)).toBe(`https://basescan.org/tx/${hash}`);
    const addressBase = 'https://basescan.org/address/';
    expect(explorerUrl(addressBase, address, ADDRESS_RE)).toBe(`${addressBase}${address}`);
    expect(explorerUrl(null, hash, HASH_RE)).toBeNull();
    expect(explorerUrl('javascript:alert(1)//', hash, HASH_RE)).toBeNull();
    expect(explorerUrl('http://basescan.org/tx/', hash, HASH_RE)).toBeNull();
    expect(explorerUrl('https://basescan.org/tx', hash, HASH_RE)).toBeNull();
    expect(explorerUrl('https://basescan.org/tx/', `${hash}/../x`, HASH_RE)).toBeNull();
    expect(explorerUrl('https://basescan.org/tx/', address, HASH_RE)).toBeNull();
  });

  test('meterPosition puts the thresholds on fixed marks', () => {
    expect(meterPosition(25, 100)).toBe(0.25);
    expect(meterPosition(100, 100)).toBe(0.5);
    expect(meterPosition(400, 100)).toBe(1);
    expect(meterPosition(10_000, 100)).toBe(1);
    expect(meterPosition(0, 100)).toBe(0);
  });
});
