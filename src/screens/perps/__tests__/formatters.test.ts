import {
  formatCandleTooltipTime,
  formatCompactUsd,
  formatFlooredUsd,
  formatNegativeUsd,
  formatSignedPct,
  formatSignedUsd
} from '../formatters';

describe('Perps formatters', () => {
  it('floors USD balances down without rounding up', () => {
    expect(formatFlooredUsd('4.646032')).toBe('$4.64');
    expect(formatFlooredUsd(1.546032)).toBe('$1.54');
  });
  it('retains the sign and precision of signed PnL and return figures', () => {
    expect(formatSignedUsd('-12.30')).toBe('-$12.30');
    expect(formatSignedPct('3.25')).toBe('+3.25%');
    expect(formatSignedPct('-3.25', 1)).toBe('-3.3%');
    expect(formatSignedPct(Number.NaN)).toBe('0.00%');
  });

  it.each([
    [9999, '$9,999.00'],
    [10_000, '$10.00K'],
    [-1_000_000, '-$1.00M'],
    ['1000000000', '$1.00B'],
    ['invalid', '$0.00']
  ])('formats a market volume of %s as %s', (value, expected) => {
    expect(formatCompactUsd(value)).toBe(expected);
  });

  it('displays fees as deductions and keeps a zero fee unsigned', () => {
    expect(formatNegativeUsd(0.25)).toBe('-$0.25');
    expect(formatNegativeUsd('0')).toBe('$0.00');
  });

  it('renders the same candle time from a Unix timestamp in seconds or milliseconds', () => {
    const label = formatCandleTooltipTime(1_700_000_000_000);
    expect(label).not.toBe('');
    expect(formatCandleTooltipTime('1700000000')).toBe(label);
    expect(formatCandleTooltipTime(0)).toBe('');
    expect(formatCandleTooltipTime('invalid')).toBe('');
  });
});
