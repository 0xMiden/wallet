import BigNumber from 'bignumber.js';

import { PERPS_MAX_PRICE_DECIMALS, PERPS_MAX_PRICE_SIG_FIGS, PERPS_MIN_ORDER_NOTIONAL_USD } from './config';

export type PriceRounding = 'up' | 'down' | 'nearest' | 'buy' | 'sell';

function resolveRoundingMode(rounding: PriceRounding): BigNumber.RoundingMode {
  switch (rounding) {
    case 'up':
    case 'buy':
      return BigNumber.ROUND_UP;
    case 'down':
    case 'sell':
      return BigNumber.ROUND_DOWN;
    case 'nearest':
      return BigNumber.ROUND_HALF_UP;
  }
}

export function formatPerpsDecimal(value: BigNumber.Value): string {
  const bn = new BigNumber(value);
  if (!bn.isFinite()) {
    throw new RangeError(`Non-finite decimal value: ${String(value)}`);
  }
  if (bn.isZero()) return '0';
  const raw = bn.toFixed();
  if (!raw.includes('.')) return raw === '-0' ? '0' : raw;
  const trimmed = raw.replace(/\.?0+$/, '');
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

function allowedDecimalsForPrice(bn: BigNumber, szDecimals: number): number {
  const maxDecimals = Math.max(0, PERPS_MAX_PRICE_DECIMALS - szDecimals);
  if (bn.isZero()) return maxDecimals;
  const exp = bn.e ?? 0;
  // Hyperliquid allows integers with arbitrarily many integer digits, while any number
  // with a fractional part is bounded by BOTH 5 significant figures and (6 - szDecimals) decimals.
  const sigDecimals = Math.max(0, PERPS_MAX_PRICE_SIG_FIGS - 1 - exp);
  return Math.min(maxDecimals, sigDecimals);
}

export function quantizePerpsPrice(
  price: BigNumber.Value,
  szDecimals: number,
  rounding: PriceRounding = 'nearest'
): string {
  const bn = new BigNumber(price);
  if (!bn.isFinite() || bn.lte(0)) {
    throw new RangeError(`Perps price must be positive: ${String(price)}`);
  }
  if (!Number.isSafeInteger(szDecimals) || szDecimals < 0 || szDecimals > PERPS_MAX_PRICE_DECIMALS) {
    throw new RangeError(`Invalid szDecimals: ${String(szDecimals)}`);
  }
  const rm = resolveRoundingMode(rounding);
  const decimals = allowedDecimalsForPrice(bn, szDecimals);
  const quantized = bn.decimalPlaces(decimals, rm);
  return formatPerpsDecimal(quantized);
}

export function quantizePerpsSize(size: BigNumber.Value, szDecimals: number): string {
  const bn = new BigNumber(size);
  if (!bn.isFinite() || bn.lt(0)) {
    throw new RangeError(`Perps size must be non-negative: ${String(size)}`);
  }
  if (!Number.isSafeInteger(szDecimals) || szDecimals < 0) {
    throw new RangeError(`Invalid szDecimals: ${String(szDecimals)}`);
  }
  return formatPerpsDecimal(bn.decimalPlaces(szDecimals, BigNumber.ROUND_DOWN));
}

export function computeMarketLimitPrice(
  referencePrice: BigNumber.Value,
  isBuy: boolean,
  slippageBps: number,
  szDecimals: number
): string {
  const ref = new BigNumber(referencePrice);
  if (!ref.isFinite() || ref.lte(0)) {
    throw new RangeError(`Reference price must be positive: ${String(referencePrice)}`);
  }
  const slippageFactor = new BigNumber(slippageBps).div(10_000);
  const adjusted = isBuy
    ? ref.times(new BigNumber(1).plus(slippageFactor))
    : ref.times(new BigNumber(1).minus(slippageFactor));
  return quantizePerpsPrice(adjusted, szDecimals, isBuy ? 'up' : 'down');
}

export function isAboveMinNotional(price: BigNumber.Value, size: BigNumber.Value): boolean {
  const p = new BigNumber(price);
  const s = new BigNumber(size);
  if (!p.isFinite() || !s.isFinite() || p.lte(0) || s.lte(0)) return false;
  return p.times(s).gte(PERPS_MIN_ORDER_NOTIONAL_USD);
}

export function validatePriceTick(priceStr: string, szDecimals: number): boolean {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(priceStr)) return false;
  const bn = new BigNumber(priceStr);
  if (!bn.isFinite() || bn.lte(0)) return false;
  const parts = priceStr.split('.');
  const fracLen = parts[1]?.length ?? 0;
  if (fracLen === 0) return true; // Hyperliquid integer-price exemption
  const maxDecimals = Math.max(0, PERPS_MAX_PRICE_DECIMALS - szDecimals);
  if (fracLen > maxDecimals) return false;
  const sigDigits = priceStr.replace('.', '').replace(/^0+/, '').replace(/0+$/, '');
  return sigDigits.length <= PERPS_MAX_PRICE_SIG_FIGS;
}
