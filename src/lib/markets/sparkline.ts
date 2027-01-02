import { formatUsdDisplay } from 'lib/i18n/amount-display';

import type { MarketKind } from './types';

export const FLAT_MOVE_PERCENT = 0.1;
export const SPARKLINE_BUCKETS = 10;
export const SPARKLINE_MIN_RANGE_SHARE = 0.002;
export const FLAT_SPARKLINE_POINTS: readonly number[] = [1, 1];
export const EMPTY_METRIC_DASH = '—';

export type MarketDeltaDirection = 'positive' | 'negative' | 'neutral';

export function classifyMarketDelta(deltaPct: number | undefined): MarketDeltaDirection | null {
  if (typeof deltaPct !== 'number' || !Number.isFinite(deltaPct)) return null;
  if (Math.abs(deltaPct) < FLAT_MOVE_PERCENT) return 'neutral';
  return deltaPct > 0 ? 'positive' : 'negative';
}

export function deltaTextToneClass(deltaPct: number | undefined): string {
  const direction = classifyMarketDelta(deltaPct);
  if (direction === 'positive') return 'text-positive-ink';
  if (direction === 'negative') return 'text-negative-ink';
  return 'text-muted';
}

export function venueDotClass(kind: MarketKind): string {
  if (kind === 'spot') return 'bg-accent-primary';
  if (kind === 'perps') return 'bg-accent-perps';
  return 'bg-accent-predictions';
}

export function formatSignedDeltaPct(deltaPct: number | undefined, digits = 2): string {
  if (typeof deltaPct !== 'number' || !Number.isFinite(deltaPct)) return EMPTY_METRIC_DASH;
  const fixed = deltaPct.toFixed(digits);
  // `toFixed` keeps the sign of a value that rounds to zero at this precision, so a
  // tiny move printed "-0.00%" (and a tiny gain "+0.00%"). A delta that renders as
  // zero is flat: drop the sign, matching the plain `0` case and the existing
  // negative-zero guard in `formatPerpsDecimal`.
  if (Number(fixed) === 0) return `${fixed.replace('-', '')}%`;
  const prefix = deltaPct > 0 ? '+' : '';
  return `${prefix}${fixed}%`;
}

export function formatPriceOrDash(price: number | string | undefined): string {
  if (price === undefined || price === null || price === '') return EMPTY_METRIC_DASH;
  const num = typeof price === 'number' ? price : Number(price);
  if (!Number.isFinite(num) || num <= 0) return EMPTY_METRIC_DASH;
  return formatUsdDisplay(price);
}

export function formatCentsOrDash(px: string | number | undefined): string {
  if (px === undefined || px === null || px === '') return EMPTY_METRIC_DASH;
  const cents = Math.round(Number(px) * 100);
  return Number.isFinite(cents) ? `${cents}¢` : EMPTY_METRIC_DASH;
}

/** Parse a numeric input into a finite number, or null when missing, blank, or non-finite. */
export function parseFiniteNumber(raw: number | string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    if (raw.trim() === '') return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Total-order comparator over nullable finite numbers.
 * Non-finite and missing (`null`) values always sort after finite values in both directions.
 */
export function compareFiniteValues(a: number | null, b: number | null, direction: 'asc' | 'desc' = 'desc'): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (a === b) return 0;
  return direction === 'asc' ? (a < b ? -1 : 1) : a > b ? -1 : 1;
}

export function downsampleSparkline(values: readonly number[], buckets = SPARKLINE_BUCKETS): number[] {
  if (values.length <= buckets) return [...values];
  const size = values.length / buckets;
  return Array.from({ length: buckets }, (_, b) => {
    const slice = values.slice(Math.floor(b * size), Math.floor((b + 1) * size));
    return slice.reduce((sum, v) => sum + v, 0) / slice.length;
  });
}

export function resolveSparklineSeries(
  rawValues: readonly number[] | undefined,
  deltaPct?: number
): {
  points: number[];
  minRange: number;
  color: string;
  hasRealPoints: boolean;
  direction: MarketDeltaDirection | null;
  deltaTone: string;
} {
  const hasRealPoints = Boolean(rawValues && rawValues.length >= 2);
  const direction = classifyMarketDelta(deltaPct);
  const deltaTone = deltaTextToneClass(deltaPct);
  const points = !hasRealPoints
    ? []
    : direction === 'neutral'
      ? [...FLAT_SPARKLINE_POINTS]
      : downsampleSparkline(rawValues!, SPARKLINE_BUCKETS);
  const avg = points.length > 0 ? points.reduce((sum, v) => sum + v, 0) / points.length : 1;
  const minRange = avg * SPARKLINE_MIN_RANGE_SHARE;
  const color = !hasRealPoints
    ? 'var(--ds-muted)'
    : direction === 'positive'
      ? 'var(--ds-positive-ink)'
      : direction === 'negative'
        ? 'var(--ds-negative-ink)'
        : 'var(--ds-muted)';
  return { points, minRange, color, hasRealPoints, direction, deltaTone };
}
