import { type DisplayAmount, formatUsdDisplay } from 'lib/i18n/amount-display';

const FLOOR_USD_OPTIONS = { rounding: 'down' } as const;

/** Format a Perps USD balance string floored down to two decimal places without rounding up. */
export function formatFlooredUsd(value: DisplayAmount): string {
  return formatUsdDisplay(value, FLOOR_USD_OPTIONS);
}

/**
 * Formatting helpers for Perps signed metrics and numeric badges, extracted outside JSX so
 * i18n literal checks never misclassify numeric sign prefixes.
 */

export function formatSignedUsd(value: number | string, decimals = 2): string {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '$0.00';
  const sign = num >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(num).toFixed(decimals)}`;
}

export function formatGroupedSignedUsd(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const sign = value >= 0 ? '+' : '-';
  return `${sign}${formatUsdDisplay(Math.abs(value).toFixed(2), { formatting: 'fixed' })}`;
}

export function formatSignedPct(value: number | string, decimals = 2): string {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '0.00%';
  const sign = num >= 0 ? '+' : '-';
  return `${sign}${Math.abs(num).toFixed(decimals)}%`;
}

export function formatCompactUsd(value: number | string): string {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '$0.00';
  const sign = num < 0 ? '-' : '';
  const abs = Math.abs(num);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${sign}$${(abs / 1e3).toFixed(2)}K`;
  return formatUsdDisplay(num);
}

export function formatCandleTooltipTime(ts: number | string): string {
  const raw = typeof ts === 'number' ? ts : Number(ts);
  if (!Number.isFinite(raw) || raw <= 0) return '';
  const ms = raw < 1e12 ? raw * 1000 : raw;
  return new Date(ms).toLocaleTimeString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function formatPctBadge(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

export function formatLeverageBadge(leverage: number): string {
  return `${leverage}x`;
}

export function formatNegativeUsd(value: number | string, decimals = 2): string {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num === 0) return '$0.00';
  return `-$${Math.abs(num).toFixed(decimals)}`;
}

export function formatBurnerIndexBadge(index: number): string {
  return `#${index + 1}`;
}
