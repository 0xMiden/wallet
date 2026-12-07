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

export function formatSignedPct(value: number | string, decimals = 2): string {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '0.00%';
  const sign = num >= 0 ? '+' : '-';
  return `${sign}${Math.abs(num).toFixed(decimals)}%`;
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
