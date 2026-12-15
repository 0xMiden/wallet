import BigNumber from 'bignumber.js';

import { complementPrice, quantizeOutcomePrice } from './precision';
import type { L2BookLevel } from './types';

export const BUILDER_FEE_DENOMINATOR = 10_000;

/**
 * Computes exact Spot USDC reservation required by HyperCore for a BUY order:
 * `shares * orderLimitCapPx * (1 + builderFeeBps / 10_000)`.
 */
export function computeOrderReservationUsd(
  shares: BigNumber.Value,
  orderLimitCapPx: BigNumber.Value,
  builderFeeBps = 0
): BigNumber {
  const sh = new BigNumber(shares);
  const px = new BigNumber(orderLimitCapPx);
  if (!sh.isFinite() || !px.isFinite() || sh.lte(0) || px.lte(0)) {
    return new BigNumber(0);
  }
  const feeMult = new BigNumber(1).plus(new BigNumber(Math.max(0, builderFeeBps)).div(BUILDER_FEE_DENOMINATOR));
  return sh.times(px).times(feeMult);
}

/**
 * Floors Spot-reservation-accurate maximum integer shares purchasable so tapping
 * Max is ALWAYS submittable inside `availableUsd` after limit slippage cap + builder fee.
 */
export function computeMaxBuyShares(
  availableUsd: BigNumber.Value,
  orderLimitCapPx: BigNumber.Value,
  builderFeeBps = 0
): number {
  const avail = new BigNumber(availableUsd);
  const px = new BigNumber(orderLimitCapPx);
  if (!avail.isFinite() || !px.isFinite() || avail.lte(0) || px.lte(0)) {
    return 0;
  }
  const unitReservation = px.times(
    new BigNumber(1).plus(new BigNumber(Math.max(0, builderFeeBps)).div(BUILDER_FEE_DENOMINATOR))
  );
  if (unitReservation.lte(0)) return 0;
  let candidate = avail.div(unitReservation).integerValue(BigNumber.ROUND_DOWN).toNumber();
  if (!Number.isSafeInteger(candidate) || candidate <= 0) return 0;
  while (candidate > 0 && computeOrderReservationUsd(candidate, px, builderFeeBps).gt(avail)) {
    candidate -= 1;
  }
  return candidate;
}

/**
 * Computes aggressive IOC limit cap price from best bid/ask and user slippage bps,
 * strictly quantized to valid HIP-4 `(0, 1)` bounds.
 */
export function computeOutcomeMarketLimitCap(
  referencePrice: BigNumber.Value,
  isBuy: boolean,
  slippageBps: number
): string {
  const ref = new BigNumber(referencePrice);
  if (!ref.isFinite() || ref.lte(0) || ref.gte(1)) {
    return quantizeOutcomePrice(isBuy ? '0.9999' : '0.0001', isBuy ? 'up' : 'down');
  }
  const delta = new BigNumber(Math.max(0, slippageBps)).div(10_000);
  const shifted = isBuy ? ref.times(new BigNumber(1).plus(delta)) : ref.times(new BigNumber(1).minus(delta));
  return quantizeOutcomePrice(shifted, isBuy ? 'up' : 'down');
}

/**
 * Clamps scalar settlement fraction `clamp((final - low) / (high - low), 0, 1)`.
 */
export function computeScalarSettleFraction(finalValue: number, low: number, high: number): number {
  if (!Number.isFinite(finalValue) || !Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
    return 0;
  }
  return Math.min(1, Math.max(0, (finalValue - low) / (high - low)));
}

/**
 * Maps side-0 Yes probability `p` in `[0, 1]` into an implied scalar index value `low + p * (high - low)`.
 */
export function computeImpliedScalarValue(probability: number, low: number, high: number): number {
  if (!Number.isFinite(probability) || !Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
    return low;
  }
  const p = Math.min(1, Math.max(0, probability));
  return low + p * (high - low);
}

export function computeBinaryPayoutSummary(input: {
  shares: BigNumber.Value;
  avgPrice: BigNumber.Value;
  builderFeeBps?: number;
}): {
  costUsd: number;
  feeUsd: number;
  totalUsd: number;
  maxPayoutUsd: number;
  netProfitUsd: number;
  returnPct: number;
  impliedProbPct: number;
} {
  const sh = new BigNumber(input.shares);
  const px = new BigNumber(input.avgPrice);
  const feeBps = Math.max(0, input.builderFeeBps ?? 0);
  if (!sh.isFinite() || !px.isFinite() || sh.lte(0) || px.lte(0)) {
    return { costUsd: 0, feeUsd: 0, totalUsd: 0, maxPayoutUsd: 0, netProfitUsd: 0, returnPct: 0, impliedProbPct: 0 };
  }
  const cost = sh.times(px);
  const fee = cost.times(feeBps).div(BUILDER_FEE_DENOMINATOR);
  const total = cost.plus(fee);
  const maxPayout = sh;
  const netProfit = maxPayout.minus(total);
  const returnPct = total.gt(0) ? netProfit.div(total).times(100).toNumber() : 0;
  return {
    costUsd: cost.toNumber(),
    feeUsd: fee.toNumber(),
    totalUsd: total.toNumber(),
    maxPayoutUsd: maxPayout.toNumber(),
    netProfitUsd: netProfit.toNumber(),
    returnPct,
    impliedProbPct: px.times(100).toNumber()
  };
}

export interface DepthEstimate {
  avgFillPrice: string | null;
  worstFillPrice: string | null;
  filledShares: number;
  insufficientDepth: boolean;
  slippagePct: number;
}

/**
 * Walks sorted L2 levels (asks ascending for BUY, bids descending for SELL) for `shares`.
 */
export function estimateBookDepthFill(levels: L2BookLevel[], shares: number, fallbackMid?: string): DepthEstimate {
  if (!Number.isFinite(shares) || shares <= 0 || levels.length === 0) {
    return {
      avgFillPrice: null,
      worstFillPrice: null,
      filledShares: 0,
      insufficientDepth: true,
      slippagePct: 0
    };
  }
  let remaining = shares;
  let totalNotional = new BigNumber(0);
  let filled = 0;
  let firstValidPx: number | null = null;
  let worstPx: string | null = null;

  for (const level of levels) {
    const lvSz = Number(level.sz);
    const lvPx = level.px;
    const lvPxNum = Number(lvPx);
    if (!Number.isFinite(lvSz) || lvSz <= 0 || !Number.isFinite(lvPxNum) || lvPxNum <= 0 || lvPxNum >= 1) continue;
    if (firstValidPx === null) firstValidPx = lvPxNum;
    const take = Math.min(remaining, lvSz);
    totalNotional = totalNotional.plus(new BigNumber(take).times(lvPx));
    filled += take;
    remaining -= take;
    worstPx = lvPx;
    if (remaining <= 0) break;
  }

  if (filled <= 0) {
    return {
      avgFillPrice: null,
      worstFillPrice: null,
      filledShares: 0,
      insufficientDepth: true,
      slippagePct: 0
    };
  }
  const avg = quantizeOutcomePrice(totalNotional.div(filled), 'nearest');
  const fallbackNum = fallbackMid !== undefined ? Number(fallbackMid) : Number.NaN;
  const midRef = Number.isFinite(fallbackNum) && fallbackNum > 0 ? fallbackNum : (firstValidPx ?? Number(avg));
  const slippagePct = midRef > 0 ? Math.abs(((Number(avg) - midRef) / midRef) * 100) : 0;

  return {
    avgFillPrice: avg,
    worstFillPrice: worstPx,
    filledShares: filled,
    insufficientDepth: remaining > 0,
    slippagePct
  };
}

/**
 * Inverts a YES-side L2 book (`bids` descending, `asks` ascending) into paired NO-side levels:
 * NO bids = inverted YES asks sorted descending; NO asks = inverted YES bids sorted ascending.
 */
export function invertYesBookToNoLevels(
  yesBids: L2BookLevel[],
  yesAsks: L2BookLevel[]
): { noBids: L2BookLevel[]; noAsks: L2BookLevel[] } {
  const noBids: L2BookLevel[] = [];
  for (const ask of yesAsks) {
    const px = complementPrice(ask.px);
    if (!px) continue;
    noBids.push({ px, sz: ask.sz, n: ask.n });
  }
  noBids.sort((a, b) => Number(b.px) - Number(a.px));

  const noAsks: L2BookLevel[] = [];
  for (const bid of yesBids) {
    const px = complementPrice(bid.px);
    if (!px) continue;
    noAsks.push({ px, sz: bid.sz, n: bid.n });
  }
  noAsks.sort((a, b) => Number(a.px) - Number(b.px));

  return { noBids, noAsks };
}
