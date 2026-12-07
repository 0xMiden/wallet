/**
 * Formatting helpers for Perps USD amounts and signed percentages, extracted outside JSX so
 * i18n literal checks never misclassify numeric sign prefixes.
 */

export function formatUsd(value: number | string, decimals = 2): string {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return '$0.00';
  return `$${num.toFixed(decimals)}`;
}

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
