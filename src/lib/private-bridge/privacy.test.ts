import { canBridgePrivately, crowdAt, crowdLevel, isRoundBridgeAmount, rounderBridgeAmounts } from './privacy';
import { CONFIG } from './testing/fixtures';

const usdcx = (amount: number) => BigInt(Math.round(amount * 1_000_000));

it('refuses a public account', () => {
  expect(canBridgePrivately({ isPublic: true })).toBe(false);
  expect(canBridgePrivately({ isPublic: false })).toBe(true);
});

describe('crowdAt', () => {
  it.each([
    [1, 10, 4],
    [5, 30, 10],
    [3, 20, 7],
    // 10 + 20 / 4 is 15; 4 + 6 / 4 is 5.5, and it is rounded down.
    [2, 15, 5],
    [24, 60, 30],
    [72, 60, 30],
    [0.5, 5, 2],
    [0, 0, 0],
    [-1, 0, 0]
  ])('after %s hours is %s and %s', (hours, typical, quiet) => {
    expect(crowdAt(CONFIG.crowd, hours)).toEqual({ typical, quiet });
  });

  it('never goes down with a longer wait', () => {
    const line = Array.from({ length: 73 }, (_, hours) => crowdAt(CONFIG.crowd, hours).typical);
    expect(line).toEqual([...line].sort((left, right) => left - right));
  });
});

it.each([
  [0, 'low'],
  [19, 'low'],
  [20, 'good'],
  [49, 'good'],
  [50, 'strong'],
  [900, 'strong']
])('a crowd of %s is %s', (typical, level) => {
  expect(crowdLevel(typical)).toBe(level);
});

it.each([
  [50, true],
  [100, true],
  [1250, true],
  [0, false],
  [25, false],
  [50.01, false],
  [1283.47, false]
])('%s USDCx round: %s', (amount, round) => {
  expect(isRoundBridgeAmount(usdcx(amount))).toBe(round);
});

it.each<[number, number[]]>([
  [1283.47, [1250, 1000]],
  [1250, [1000]],
  [1000, []],
  [87.5, [80]],
  [87.6, [87.5, 80]],
  [312, [310, 300]],
  [7.31, [7.3, 7]],
  [0.99, []]
])('suggests rounder amounts for %s', (amount, expected) => {
  expect(rounderBridgeAmounts(usdcx(amount))).toEqual(expected.map(usdcx));
});
