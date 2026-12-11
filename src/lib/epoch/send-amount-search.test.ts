import { convertUnits } from './send-amount-search';

describe('convertUnits', () => {
  it.each<[bigint, number, number, 'down' | 'up', bigint]>([
    [1_500_000n, 6, 18, 'down', 1_500_000_000_000_000_000n],
    [1_500_000_000_000_000_001n, 18, 6, 'down', 1_500_000n],
    [1_500_000_000_000_000_001n, 18, 6, 'up', 1_500_001n],
    [1_500_000_000_000_000_000n, 18, 6, 'up', 1_500_000n],
    [42n, 6, 6, 'up', 42n]
  ])('converts %s from %s to %s decimals (%s)', (units, from, to, rounding, expected) => {
    expect(convertUnits(units, from, to, rounding)).toBe(expected);
  });

  it('refuses decimals that are not valid', () => {
    expect(() => convertUnits(1n, -1, 6, 'down')).toThrow(TypeError);
    expect(() => convertUnits(1n, 6, 1.5, 'down')).toThrow(TypeError);
  });
});
