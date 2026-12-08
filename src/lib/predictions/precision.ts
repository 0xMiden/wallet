import BigNumber from 'bignumber.js';

import cldrjsLocales from 'lib/i18n/cldrjs-locales.json';
import { getCurrentLocale, getNumberSymbols } from 'lib/i18n/core';
import { formatPerpsDecimal } from 'lib/perps/precision';

import { PREDICTIONS_MAX_PRICE_DECIMALS } from './config';

export { formatPerpsDecimal as formatPredictionsDecimal };

const HIP4_PRICE_REGEX = /^0\.\d{0,4}[1-9]$/;
const HIP4_MIN_PRICE = '0.0001';
const HIP4_MAX_PRICE = '0.9999';

export function isValidOutcomePriceString(value: string): boolean {
  return HIP4_PRICE_REGEX.test(value);
}

/**
 * Quantizes an outcome probability price strictly inside `(0, 1)` with up to 5 decimals
 * and zero trailing zeros so both `p` and `1 - p` stay within 5 significant figures.
 */
export function quantizeOutcomePrice(
  price: BigNumber.Value,
  rounding: 'up' | 'down' | 'nearest' = 'nearest'
): string {
  const bn = new BigNumber(price);
  if (!bn.isFinite()) {
    throw new RangeError(`Non-finite outcome price: ${String(price)}`);
  }
  const rm =
    rounding === 'up'
      ? BigNumber.ROUND_UP
      : rounding === 'down'
        ? BigNumber.ROUND_DOWN
        : BigNumber.ROUND_HALF_UP;
  let rounded = bn.decimalPlaces(PREDICTIONS_MAX_PRICE_DECIMALS, rm);
  if (rounded.lte(0)) {
    rounded = new BigNumber(HIP4_MIN_PRICE);
  } else if (rounded.gte(1)) {
    rounded = new BigNumber(HIP4_MAX_PRICE);
  }
  return formatPerpsDecimal(rounded);
}

/**
 * Floors a share quantity down to whole integer shares (`szDecimals = 0`).
 */
export function quantizeOutcomeShares(shares: BigNumber.Value): string {
  const bn = new BigNumber(shares);
  if (!bn.isFinite() || bn.lt(0)) {
    throw new RangeError(`Outcome shares must be non-negative: ${String(shares)}`);
  }
  return formatPerpsDecimal(bn.integerValue(BigNumber.ROUND_DOWN));
}

/**
 * Computes `1 - px` for YES/NO book inversion, stripping trailing zeros and
 * returning `null` if the complement falls outside `(0, 1)`.
 */
export function complementPrice(px: BigNumber.Value): string | null {
  const bn = new BigNumber(px);
  if (!bn.isFinite()) return null;
  const comp = new BigNumber(1).minus(bn);
  if (comp.lte(0) || comp.gte(1)) return null;
  const formatted = formatPerpsDecimal(comp.decimalPlaces(PREDICTIONS_MAX_PRICE_DECIMALS, BigNumber.ROUND_HALF_UP));
  return isValidOutcomePriceString(formatted) ? formatted : null;
}

function resolveLocaleDecimalSeparator(locale?: string): string {
  const active = locale ?? getCurrentLocale();
  const hasCldrLocale = Object.prototype.hasOwnProperty.call(cldrjsLocales, active);
  if (!locale && hasCldrLocale) {
    return getNumberSymbols().decimal;
  }
  try {
    const parts = new Intl.NumberFormat(active.replace('_', '-')).formatToParts(1.1);
    const dec = parts.find(p => p.type === 'decimal')?.value;
    if (dec) return dec;
  } catch {
    // Fall back to active CLDR decimal symbol below.
  }
  return getNumberSymbols().decimal;
}

/**
 * Formats an outcome probability price for display (`0.625` -> `62.5¢` or `$0.63`),
 * falling back to `Intl.NumberFormat(locale).formatToParts(1.1)` when `locale`
 * (`de`, `es`, `pl`, `pt`, `tr`) is absent from `cldrjs-locales.json`.
 */
export function formatOutcomePrice(
  price: BigNumber.Value,
  opts: { mode?: 'cents' | 'usd'; decimals?: number; locale?: string } = {}
): string {
  const bn = new BigNumber(price);
  if (!bn.isFinite()) return '—';
  const clamped = BigNumber.min(new BigNumber(1), BigNumber.max(new BigNumber(0), bn));
  const sep = resolveLocaleDecimalSeparator(opts.locale);
  if (opts.mode === 'usd') {
    const d = opts.decimals ?? 2;
    return `$${clamped.toFixed(d).replace('.', sep)}`;
  }
  const cents = clamped.times(100);
  const d = opts.decimals ?? (cents.integerValue().eq(cents) ? 0 : 1);
  const raw = cents.toFixed(d).replace(/\.0+$/, '');
  return `${raw.replace('.', sep)}¢`;
}
