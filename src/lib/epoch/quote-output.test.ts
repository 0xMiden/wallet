import { parseEpochTokenOutBaseUnits } from './quote-output';

describe('parseEpochTokenOutBaseUnits', () => {
  it.each([
    ['0', 6, 0n],
    ['1', 6, 1n],
    ['991700', 6, 991700n],
    ['0.9917', 6, 991700n],
    ['1.5', 6, 1500000n],
    ['0.000250', 6, 250n],
    ['1500000000000000000', 18, 1500000000000000000n],
    ['42', 0, 42n]
  ])('parses valid output %p with %i decimals as %s', (output, decimals, expected) => {
    expect(parseEpochTokenOutBaseUnits(output, decimals)).toBe(expected);
  });

  it.each<[unknown, number]>([
    [undefined, 6],
    [null, 6],
    [123, 6],
    ['', 6],
    ['abc', 6],
    ['-1', 6],
    ['01', 6],
    ['00.5', 6],
    ['1.', 6],
    ['.5', 6],
    ['0.1234567', 6],
    ['1.1', 0],
    ['100', -1],
    ['100', 256],
    ['100', 1.5],
    ['100', Number.NaN]
  ])('returns null for invalid (%p, %p)', (output, decimals) => {
    expect(parseEpochTokenOutBaseUnits(output, decimals)).toBeNull();
  });
});
