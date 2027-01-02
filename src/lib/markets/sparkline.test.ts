import {
  classifyMarketDelta,
  compareFiniteValues,
  deltaTextToneClass,
  downsampleSparkline,
  EMPTY_METRIC_DASH,
  FLAT_MOVE_PERCENT,
  FLAT_SPARKLINE_POINTS,
  formatCentsOrDash,
  formatPriceOrDash,
  formatSignedDeltaPct,
  parseFiniteNumber,
  resolveSparklineSeries,
  SPARKLINE_BUCKETS,
  SPARKLINE_MIN_RANGE_SHARE,
  venueDotClass
} from './sparkline';

describe('markets sparkline helpers', () => {
  it('classifies market deltas around FLAT_MOVE_PERCENT threshold', () => {
    expect(FLAT_MOVE_PERCENT).toBe(0.1);
    expect(classifyMarketDelta(undefined)).toBeNull();
    expect(classifyMarketDelta(Number.NaN)).toBeNull();
    expect(classifyMarketDelta(Number.POSITIVE_INFINITY)).toBeNull();
    expect(classifyMarketDelta(0)).toBe('neutral');
    expect(classifyMarketDelta(0.09)).toBe('neutral');
    expect(classifyMarketDelta(-0.09)).toBe('neutral');
    expect(classifyMarketDelta(0.1)).toBe('positive');
    expect(classifyMarketDelta(4.25)).toBe('positive');
    expect(classifyMarketDelta(-0.1)).toBe('negative');
    expect(classifyMarketDelta(-3.5)).toBe('negative');
  });

  it('returns semantic delta tone and venue dot classes', () => {
    expect(deltaTextToneClass(2.5)).toBe('text-positive-ink');
    expect(deltaTextToneClass(-2.5)).toBe('text-negative-ink');
    expect(deltaTextToneClass(0.01)).toBe('text-muted');
    expect(deltaTextToneClass(undefined)).toBe('text-muted');

    expect(venueDotClass('spot')).toBe('bg-accent-primary');
    expect(venueDotClass('perps')).toBe('bg-accent-perps');
    expect(venueDotClass('predictions')).toBe('bg-accent-predictions');
  });

  it('formats signed percentages, USD prices, and cents or dash fallbacks', () => {
    expect(formatSignedDeltaPct(undefined)).toBe(EMPTY_METRIC_DASH);
    expect(formatSignedDeltaPct(Number.NaN)).toBe(EMPTY_METRIC_DASH);
    expect(formatSignedDeltaPct(5.125, 2)).toBe('+5.13%');
    expect(formatSignedDeltaPct(-3.4, 1)).toBe('-3.4%');
    expect(formatSignedDeltaPct(0, 2)).toBe('0.00%');
    // A move that rounds to zero at the requested precision is flat, with no sign.
    expect(formatSignedDeltaPct(-0.004, 2)).toBe('0.00%');
    expect(formatSignedDeltaPct(0.004, 2)).toBe('0.00%');
    expect(formatSignedDeltaPct(-0.4, 0)).toBe('0%');

    expect(formatPriceOrDash(undefined)).toBe(EMPTY_METRIC_DASH);
    expect(formatPriceOrDash(null as unknown as undefined)).toBe(EMPTY_METRIC_DASH);
    expect(formatPriceOrDash('')).toBe(EMPTY_METRIC_DASH);
    expect(formatPriceOrDash(0)).toBe(EMPTY_METRIC_DASH);
    expect(formatPriceOrDash(-5)).toBe(EMPTY_METRIC_DASH);
    expect(formatPriceOrDash('bad')).toBe(EMPTY_METRIC_DASH);
    expect(formatPriceOrDash(125.5)).toContain('125.5');

    expect(formatCentsOrDash(undefined)).toBe(EMPTY_METRIC_DASH);
    expect(formatCentsOrDash('')).toBe(EMPTY_METRIC_DASH);
    expect(formatCentsOrDash('bad')).toBe(EMPTY_METRIC_DASH);
    expect(formatCentsOrDash('0.64')).toBe('64¢');
    expect(formatCentsOrDash(0.364)).toBe('36¢');
  });

  it('downsamples long series into SPARKLINE_BUCKETS without distorting short series', () => {
    expect(downsampleSparkline([10, 20, 30])).toEqual([10, 20, 30]);

    const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
    const downsampled = downsampleSparkline(twenty);
    expect(downsampled).toHaveLength(SPARKLINE_BUCKETS);
    expect(downsampled[0]).toBe(1.5);
    expect(downsampled[9]).toBe(19.5);
  });

  it('resolves honest sparkline series for missing, neutral, positive, and negative moves', () => {
    const missing = resolveSparklineSeries(undefined, 8.5);
    expect(missing.hasRealPoints).toBe(false);
    expect(missing.points).toEqual([]);
    expect(missing.color).toBe('var(--ds-muted)');
    expect(missing.deltaTone).toBe('text-positive-ink');

    const tooShort = resolveSparklineSeries([10], -4.2);
    expect(tooShort.hasRealPoints).toBe(false);
    expect(tooShort.points).toEqual([]);

    const neutralSeries = resolveSparklineSeries([1.0, 1.0005, 0.9998], 0.01);
    expect(neutralSeries.hasRealPoints).toBe(true);
    expect(neutralSeries.direction).toBe('neutral');
    expect(neutralSeries.points).toEqual(FLAT_SPARKLINE_POINTS);
    expect(neutralSeries.color).toBe('var(--ds-muted)');
    expect(neutralSeries.minRange).toBeCloseTo(SPARKLINE_MIN_RANGE_SHARE);

    const positiveSeries = resolveSparklineSeries([10, 11, 12, 13], 5.2);
    expect(positiveSeries.hasRealPoints).toBe(true);
    expect(positiveSeries.direction).toBe('positive');
    expect(positiveSeries.points).toEqual([10, 11, 12, 13]);
    expect(positiveSeries.color).toBe('var(--ds-positive-ink)');
    expect(positiveSeries.deltaTone).toBe('text-positive-ink');
    expect(positiveSeries.minRange).toBeCloseTo(11.5 * SPARKLINE_MIN_RANGE_SHARE);

    const negativeSeries = resolveSparklineSeries([13, 12, 11, 10], -5.2);
    expect(negativeSeries.hasRealPoints).toBe(true);
    expect(negativeSeries.direction).toBe('negative');
    expect(negativeSeries.color).toBe('var(--ds-negative-ink)');
    expect(negativeSeries.deltaTone).toBe('text-negative-ink');
  });

  it('parses finite numbers and orders nulls last in both directions', () => {
    expect(parseFiniteNumber('')).toBeNull();
    expect(parseFiniteNumber('   ')).toBeNull();
    expect(parseFiniteNumber('Infinity')).toBeNull();
    expect(parseFiniteNumber('invalid')).toBeNull();
    expect(parseFiniteNumber(Number.NaN)).toBeNull();
    expect(parseFiniteNumber('42.5')).toBe(42.5);
    expect(parseFiniteNumber(0)).toBe(0);

    const nums = ['invalid', 'Infinity', '10', '25', '0'].map(v => parseFiniteNumber(v));
    expect([...nums].sort((a, b) => compareFiniteValues(a, b, 'desc'))).toEqual([25, 10, 0, null, null]);
    expect([...nums].sort((a, b) => compareFiniteValues(a, b, 'asc'))).toEqual([0, 10, 25, null, null]);
  });
});
