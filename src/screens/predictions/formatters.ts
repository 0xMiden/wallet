import BigNumber from 'bignumber.js';

import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PREDICTIONS_MAX_PRICE_DECIMALS } from 'lib/predictions/config';
import { formatOutcomePrice } from 'lib/predictions/precision';

/** Formats an outcome price (`0..1`) in localized cents (`64¢` or `64.5¢`). */
export function formatOutcomeCents(px: string | number | undefined, locale?: string): string {
  if (px === undefined || px === null || px === '') return '—';
  return formatOutcomePrice(px, { mode: 'cents', locale });
}

/** Keeps the venue's full tick precision for order-book prices and spreads. */
export function formatOutcomeBookCents(px: string | number, locale?: string): string {
  const price = new BigNumber(px).decimalPlaces(PREDICTIONS_MAX_PRICE_DECIMALS);
  const decimals = Math.max(0, (price.decimalPlaces() ?? 0) - 2);
  const cents = formatOutcomePrice(price.abs(), { mode: 'cents', decimals, locale });
  return price.lt(0) ? `-${cents}` : cents;
}

/** Formats an outcome price (`0..1`) as a rounded percentage string (`64%`). */
export function formatProbabilityPct(px: string | number | undefined): string {
  const num = Number(px);
  if (!Number.isFinite(num)) return '—';
  const pct = Math.min(100, Math.max(0, num * 100));
  return `${Math.round(pct)}%`;
}

/** Formats a signed USD amount (`+$12.50` / `-$4.20`), preserving adaptive precision without `-0` sign prefixes. */
export function formatSignedUsd(value: number): string {
  if (!Number.isFinite(value) || value === 0 || Object.is(value, -0)) {
    return formatUsdDisplay(0);
  }
  const formatted = formatUsdDisplay(value);
  if (formatted === formatUsdDisplay(0)) return formatted;
  if (value > 0) {
    if (formatted.startsWith('$')) return `+${formatted}`;
    if (formatted.startsWith('<$')) return `<+${formatted.slice(1)}`;
  }
  return formatted;
}

/** Formats a signed percentage (`+4.2%` / `-1.8%`). */
export function formatSignedPct(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return '0.0%';
  const prefix = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${prefix}${Math.abs(value).toFixed(decimals)}%`;
}

/** Formats notional volume compactly (`$1.4M`, `$320K`, `$840`). */
export function formatCompactVolume(value: string | number | undefined): string {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return '$0';
  if (num >= 1_000_000_000) return `$${(num / 1_000_000_000).toFixed(1)}B`;
  if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `$${(num / 1_000).toFixed(1)}K`;
  return `$${Math.round(num)}`;
}

/** Formats integer/fractional share counts concisely without float artifacts. */
export function formatSharesCount(shares: string | number): string {
  try {
    const bn = new BigNumber(shares);
    if (!bn.isFinite() || bn.lt(0)) return '0';
    if (bn.integerValue().eq(bn)) return bn.toFormat(0);
    return bn.decimalPlaces(2, BigNumber.ROUND_DOWN).toFormat();
  } catch {
    return String(shares);
  }
}

/** Formats a scalar contract value with its unit (`$98,400` or `98,400 USD`). */
export function formatScalarValue(value: number, unit?: string): string {
  if (!Number.isFinite(value)) return '—';
  const formatted = new Intl.NumberFormat('en-US', {
    maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2
  }).format(value);
  const cleanUnit = unit?.trim();
  if (!cleanUnit || cleanUnit === '$' || cleanUnit.toUpperCase() === 'USD') {
    return `$${formatted}`;
  }
  return `${formatted} ${cleanUnit}`;
}

/** Formats remaining time until `closeTime` (`2d 4h`, `4h 20m`, `<1m`) or short date. */
export function formatExpiryCountdown(closeTimeMs?: number, nowMs = Date.now()): string | null {
  if (!closeTimeMs || !Number.isFinite(closeTimeMs)) return null;
  const diff = closeTimeMs - nowMs;
  if (diff <= 0) return null;
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days <= 14) return `${days}d`;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(closeTimeMs));
}

/** Formats a signed cent tick increment (`-1¢` / `+1¢`). */
export function formatCentStep(delta: number): string {
  return `${delta > 0 ? '+' : ''}${delta}¢`;
}
