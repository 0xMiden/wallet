import {
  formatCentStep,
  formatCompactVolume,
  formatExpiryCountdown,
  formatOutcomeCents,
  formatProbabilityPct,
  formatScalarValue,
  formatSharesCount,
  formatSignedPct,
  formatSignedUsd
} from '../formatters';

describe('predictions formatters', () => {
  it('formats outcome cents, probability percentages, signed USD/pct, and compact volume', () => {
    expect(formatOutcomeCents(undefined)).toBe('—');
    expect(formatOutcomeCents('')).toBe('—');
    expect(formatOutcomeCents('0.64')).toBe('64¢');

    expect(formatProbabilityPct('bad')).toBe('—');
    expect(formatProbabilityPct('0.645')).toBe('65%');
    expect(formatProbabilityPct('-0.5')).toBe('0%');
    expect(formatProbabilityPct('1.5')).toBe('100%');

    expect(formatSignedUsd(Number.NaN)).toBe('$0.00');
    expect(formatSignedUsd(0)).toBe('$0.00');
    expect(formatSignedUsd(-0)).toBe('$0.00');
    expect(formatSignedUsd(12.5)).toBe('+$12.50');
    expect(formatSignedUsd(-4.2)).toBe('-$4.20');
    expect(formatSignedUsd(0.001)).toBe('+$0.0010');
    expect(formatSignedUsd(-0.001)).toBe('-$0.0010');
    expect(formatSignedUsd(-1e-30)).toBe('>-$0.00000000000000000001');

    expect(formatSignedPct(Number.NaN)).toBe('0.0%');
    expect(formatSignedPct(0)).toBe('0.0%');
    expect(formatSignedPct(4.25, 1)).toBe('+4.3%');
    expect(formatSignedPct(-1.8)).toBe('-1.8%');

    expect(formatCompactVolume(undefined)).toBe('$0');
    expect(formatCompactVolume(0)).toBe('$0');
    expect(formatCompactVolume(2_500_000_000)).toBe('$2.5B');
    expect(formatCompactVolume(1_400_000)).toBe('$1.4M');
    expect(formatCompactVolume(3_200)).toBe('$3.2K');
    expect(formatCompactVolume(840)).toBe('$840');
  });

  it('formats shares, scalar values, countdowns, and cent steps across edge inputs', () => {
    expect(formatSharesCount(-5)).toBe('0');
    expect(formatSharesCount('bad')).toBe('0');
    expect(formatSharesCount('1000')).toBe('1,000');
    expect(formatSharesCount('12.349')).toBe('12.34');

    expect(formatScalarValue(Number.NaN)).toBe('—');
    expect(formatScalarValue(98400, 'USD')).toBe('$98,400');
    expect(formatScalarValue(5.25, '$')).toBe('$5.25');
    expect(formatScalarValue(420, 'bps')).toBe('420 bps');

    const now = 1_700_000_000_000;
    expect(formatExpiryCountdown(undefined, now)).toBeNull();
    expect(formatExpiryCountdown(now - 10, now)).toBeNull();
    expect(formatExpiryCountdown(now + 10_000, now)).toBe('1m');
    expect(formatExpiryCountdown(now + 3 * 3_600_000, now)).toBe('3h');
    expect(formatExpiryCountdown(now + 5 * 86_400_000, now)).toBe('5d');
    expect(formatExpiryCountdown(now + 30 * 86_400_000, now)).toMatch(/[A-Z][a-z]{2} \d+/);

    expect(formatCentStep(1)).toBe('+1¢');
    expect(formatCentStep(-1)).toBe('-1¢');
  });
});
