// node --test services/evm-relay/test-ui/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ADDRESS_RE,
  HASH_RE,
  explorerUrl,
  formatAmount,
  formatBps,
  formatExact,
  formatFixed,
  formatPoolFee,
  formatUsd,
  meterPosition,
  nativePriceText,
  parseAmount,
  relativeTime,
  relaysFor,
  shortHex,
  toBigInt,
  usdCents
} from '../admin-ui/admin/format.js';

const MINUS = '−';

test('toBigInt reads only a decimal string of base units', () => {
  assert.equal(toBigInt('123'), 123n);
  assert.equal(toBigInt('0'), 0n);
  const max = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
  assert.equal(toBigInt(max), 2n ** 256n - 1n);
  for (const bad of ['', '-1', '1.5', '1e3', ' 1', '0x10', 12, null, undefined, '9'.repeat(79)]) {
    assert.equal(toBigInt(bad), null, String(bad));
  }
});

test('parseAmount converts typed text to base units without a float', () => {
  assert.deepEqual(parseAmount('412.180044', 6), { ok: true, value: 412_180_044n });
  assert.deepEqual(parseAmount(' 5 ', 6), { ok: true, value: 5_000_000n });
  assert.deepEqual(parseAmount('.5', 6), { ok: true, value: 500_000n });
  assert.deepEqual(parseAmount('7.', 6), { ok: true, value: 7_000_000n });
  // 0.1 + 0.2 is not 0.3 in a float; in base units it is exact.
  assert.deepEqual(parseAmount('0.3', 18), { ok: true, value: 300_000_000_000_000_000n });
  assert.deepEqual(parseAmount('', 6), { ok: false, reason: 'empty' });
  assert.deepEqual(parseAmount('1.2345678', 6), { ok: false, reason: 'precision' });
  for (const bad of ['1,5', '1.2.3', '.', 'abc', '-1', '1e6', '+2']) {
    assert.deepEqual(parseAmount(bad, 6), { ok: false, reason: 'format' }, bad);
  }
});

test('formatExact round-trips with parseAmount', () => {
  for (const value of [0n, 1n, 5_000_000n, 412_180_044n, 1_842_316_512n, 10n ** 30n + 7n]) {
    const text = formatExact(value, 6);
    assert.deepEqual(parseAmount(text, 6), { ok: true, value }, text);
  }
  assert.equal(formatExact(412_180_044n, 6), '412.180044');
  assert.equal(formatExact(5_000_000n, 6), '5');
});

test('formatFixed rounds down and groups the whole part', () => {
  assert.equal(formatFixed(1_842_316_512n, 6, 2), '1,842.31');
  assert.equal(formatFixed(1_999_999n, 6, 2), '1.99');
  assert.equal(formatFixed(115_000_000_000_000n, 18, 6), '0.000115');
  assert.equal(formatFixed(-1_500_000n, 6, 1), `${MINUS}1.5`);
  assert.equal(formatFixed(1_500_000n, 6, 4, { trim: true }), '1.5');
});

test('formatAmount keeps significant digits for small values and marks dust', () => {
  assert.equal(formatAmount(318_460_000_000_000_000n, 18), '0.3184');
  assert.equal(formatAmount(2_141_000_000_000_000n, 18), '0.002141');
  assert.equal(formatAmount(412_551_000_000_000_000_000n, 18, { significant: 5 }), '412.55');
  assert.equal(formatAmount(1_842_316_512n, 6, { significant: 6, maxFraction: 2, minFraction: 2 }), '1,842.31');
  assert.equal(formatAmount(5_000_000n, 6, { maxFraction: 2, minFraction: 2 }), '5.00');
  assert.equal(formatAmount(0n, 6, { minFraction: 2 }), '0.00');
  assert.equal(formatAmount(3n, 18), '< 0.000001');
});

test('usdCents uses BigInt math and rounds down', () => {
  assert.equal(usdCents(318_460_000_000_000_000n, 18, '3412.55'), 108_676n);
  assert.equal(usdCents(1n, 18, '3412.55'), 0n);
  assert.equal(usdCents(10n ** 18n, 18, '1'), 100n);
  assert.equal(usdCents(10n ** 18n, 18, null), null);
  assert.equal(usdCents(10n ** 18n, 18, '-5'), null);
  assert.equal(usdCents(10n ** 18n, 18, '1e3'), null);
});

test('formatUsd shows cents, a sign on request, and nothing without a price', () => {
  assert.equal(formatUsd(108_676n), '$1,086.76');
  assert.equal(formatUsd(108_676n, { approximate: true }), '≈ $1,086.76');
  assert.equal(formatUsd(-1_205n), `${MINUS}$12.05`);
  assert.equal(formatUsd(3n, { signed: true }), '+$0.03');
  assert.equal(formatUsd(0n, { signed: true }), '$0.00');
  assert.equal(formatUsd(null), '');
});

test('formatBps and formatPoolFee', () => {
  assert.equal(formatBps(-18), `${MINUS}0.18%`);
  assert.equal(formatBps(250), '+2.50%');
  assert.equal(formatBps(0), '0.00%');
  assert.equal(formatBps(1.5), '');
  assert.equal(formatPoolFee(500), '0.05%');
  assert.equal(formatPoolFee(3000), '0.3%');
  assert.equal(formatPoolFee(100), '0.01%');
  assert.equal(formatPoolFee(10000), '1%');
});

test('nativePriceText gives the price of one native coin in the stable token', () => {
  // 412.18 USDC for 0.12071 ETH is about 3,414.63 USDC per ETH.
  assert.equal(nativePriceText(412_180_000n, 6, 120_710_000_000_000_000n, 18), '3,414.63');
  assert.equal(nativePriceText(1n, 6, 0n, 18), null);
});

test('relaysFor rounds down and refuses an unknown cost', () => {
  assert.equal(relaysFor(2_141_000_000_000_000n, 117_900_000_000_000n), 18n);
  assert.equal(relaysFor(10n, null), null);
  assert.equal(relaysFor(10n, 0n), null);
});

test('relativeTime', () => {
  const now = 1_800_000_000_000;
  assert.equal(relativeTime(now - 2_000, now), 'just now');
  assert.equal(relativeTime(now - 12_000, now), '12 s ago');
  assert.equal(relativeTime(now - 4 * 60_000, now), '4 min ago');
  assert.equal(relativeTime(now - 3 * 3_600_000, now), '3 h ago');
  assert.equal(relativeTime(now - 3 * 86_400_000, now), '3 d ago');
  assert.equal(relativeTime(now + 60_000, now), 'just now');
});

test('shortHex keeps both ends', () => {
  assert.equal(shortHex('0x7a3f2c19be5d4c0a8e61f2b7d93c5e04a1b891c2', 6, 4), '0x7a3f2c…91c2');
  assert.equal(shortHex('0x1234'), '0x1234');
});

test('explorerUrl accepts only an https base and a value that matches the pattern', () => {
  const hash = `0x${'ab'.repeat(32)}`;
  const address = `0x${'cd'.repeat(20)}`;
  assert.equal(explorerUrl('https://basescan.org/tx/', hash, HASH_RE), `https://basescan.org/tx/${hash}`);
  const addressBase = 'https://basescan.org/address/';
  assert.equal(explorerUrl(addressBase, address, ADDRESS_RE), `${addressBase}${address}`);
  assert.equal(explorerUrl(null, hash, HASH_RE), null);
  assert.equal(explorerUrl('javascript:alert(1)//', hash, HASH_RE), null);
  assert.equal(explorerUrl('http://basescan.org/tx/', hash, HASH_RE), null);
  assert.equal(explorerUrl('https://basescan.org/tx', hash, HASH_RE), null);
  assert.equal(explorerUrl('https://basescan.org/tx/', `${hash}/../x`, HASH_RE), null);
  assert.equal(explorerUrl('https://basescan.org/tx/', address, HASH_RE), null);
});

test('meterPosition puts the thresholds on fixed marks', () => {
  assert.equal(meterPosition(25, 100), 0.25);
  assert.equal(meterPosition(100, 100), 0.5);
  assert.equal(meterPosition(400, 100), 1);
  assert.equal(meterPosition(10_000, 100), 1);
  assert.equal(meterPosition(0, 100), 0);
});
