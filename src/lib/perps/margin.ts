import BigNumber from 'bignumber.js';

import { formatPerpsDecimal } from './precision';
import type { MarginTableTier, OneWayPreview, PerpsHealthState } from './types';

export function maintenanceMarginRateFor(
  maxLeverage: number,
  notionalUsd = 0,
  marginTable?: MarginTableTier[]
): number {
  let effectiveMaxLev = maxLeverage;
  if (marginTable && marginTable.length > 0) {
    for (const tier of marginTable) {
      const lb = Number(tier.lowerBound);
      if (Number.isFinite(lb) && notionalUsd >= lb) {
        effectiveMaxLev = tier.maxLeverage;
      }
    }
  }
  if (!Number.isFinite(effectiveMaxLev) || effectiveMaxLev <= 0) {
    throw new RangeError(`Invalid maxLeverage: ${String(effectiveMaxLev)}`);
  }
  return 1 / (2 * effectiveMaxLev);
}

export function estimateInitialMargin(notionalUsd: BigNumber.Value, leverage: number): BigNumber {
  if (!Number.isFinite(leverage) || leverage < 1) {
    throw new RangeError(`Invalid leverage: ${String(leverage)}`);
  }
  return new BigNumber(notionalUsd).abs().div(leverage);
}

export interface LiquidationPriceInput {
  isLong: boolean;
  entryPrice: BigNumber.Value;
  size: BigNumber.Value;
  leverage: number;
  marginMode: 'cross' | 'isolated';
  isolatedMargin?: BigNumber.Value;
  crossAccountValue?: BigNumber.Value;
  crossTotalMaintenanceMargin?: BigNumber.Value;
  maxLeverage: number;
  marginTable?: MarginTableTier[];
}

export function estimateLiquidationPrice(input: LiquidationPriceInput): BigNumber | null {
  const entry = new BigNumber(input.entryPrice);
  const absSize = new BigNumber(input.size).abs();
  if (!entry.isFinite() || entry.lte(0) || !absSize.isFinite() || absSize.lte(0)) {
    return null;
  }

  const notional = entry.times(absSize);
  const mmr = maintenanceMarginRateFor(input.maxLeverage, notional.toNumber(), input.marginTable);
  const side = input.isLong ? 1 : -1;

  let marginAvailable: BigNumber;
  if (input.marginMode === 'isolated') {
    const iso =
      input.isolatedMargin !== undefined
        ? new BigNumber(input.isolatedMargin)
        : estimateInitialMargin(notional, input.leverage);
    marginAvailable = iso.minus(notional.times(mmr));
  } else {
    const crossVal =
      input.crossAccountValue !== undefined
        ? new BigNumber(input.crossAccountValue)
        : estimateInitialMargin(notional, input.leverage);
    const otherMaint =
      input.crossTotalMaintenanceMargin !== undefined
        ? new BigNumber(input.crossTotalMaintenanceMargin)
        : new BigNumber(0);
    marginAvailable = crossVal.minus(otherMaint).minus(notional.times(mmr));
  }

  const denom = 1 - mmr * side;
  if (denom <= 0) return null;
  const liqPx = entry.minus(marginAvailable.div(absSize).times(side).div(denom));
  if (!liqPx.isFinite() || liqPx.lte(0)) return null;
  return liqPx;
}

export function computeDistanceToLiqPct(
  markPrice: BigNumber.Value,
  liqPrice: BigNumber.Value | null,
  isLong: boolean
): number | null {
  if (liqPrice === null || liqPrice === undefined) return null;
  const mark = new BigNumber(markPrice);
  const liq = new BigNumber(liqPrice);
  if (!mark.isFinite() || !liq.isFinite() || mark.lte(0) || liq.lte(0)) return null;
  const diff = isLong ? mark.minus(liq) : liq.minus(mark);
  return Math.max(0, diff.div(mark).times(100).toNumber());
}

export function classifyPositionHealth(distanceToLiqPct: number | null): PerpsHealthState {
  if (distanceToLiqPct === null) return 'safe';
  if (distanceToLiqPct > 40) return 'safe';
  if (distanceToLiqPct >= 20) return 'moderate';
  if (distanceToLiqPct >= 10) return 'caution';
  return 'danger';
}

/**
 * Resolves a live mid price across candidate coin identifiers by checking exact key,
 * uppercase key, and finally a case-insensitive key scan in candidate priority order.
 */
export function lookupPerpsMid(
  mids: Record<string, string | undefined>,
  ...coins: Array<string | undefined>
): string | undefined {
  const targets: string[] = [];
  for (const coin of coins) {
    if (!coin) continue;
    const exact = mids[coin];
    if (exact !== undefined) return exact;
    const upperKey = coin.toUpperCase();
    const upper = mids[upperKey];
    if (upper !== undefined) return upper;
    if (!targets.includes(upperKey)) targets.push(upperKey);
  }
  if (targets.length === 0) return undefined;
  const entries = Object.entries(mids);
  for (const upperTarget of targets) {
    const matched = entries.find(([k, v]) => v !== undefined && k.toUpperCase() === upperTarget);
    if (matched) return matched[1];
  }
  return undefined;
}

export function computeOneWayPreview(
  currentPos: { szi: BigNumber.Value; entryPx: BigNumber.Value } | null,
  orderSide: 'long' | 'short',
  orderSize: BigNumber.Value,
  orderPrice: BigNumber.Value
): OneWayPreview {
  const curSzi = currentPos ? new BigNumber(currentPos.szi) : new BigNumber(0);
  const curEntry = currentPos ? new BigNumber(currentPos.entryPx) : new BigNumber(0);
  const delta = new BigNumber(orderSize).abs().times(orderSide === 'long' ? 1 : -1);
  const px = new BigNumber(orderPrice);
  const nextSzi = curSzi.plus(delta);

  if (curSzi.isZero()) {
    if (nextSzi.isZero()) {
      return {
        effect: 'close',
        resultingSide: null,
        resultingSzi: '0',
        resultingEntryPx: null,
        closedSize: '0',
        estimatedRealizedPnl: '0'
      };
    }
    return {
      effect: 'open',
      resultingSide: nextSzi.gt(0) ? 'long' : 'short',
      resultingSzi: formatPerpsDecimal(nextSzi),
      resultingEntryPx: formatPerpsDecimal(px),
      closedSize: '0',
      estimatedRealizedPnl: '0'
    };
  }

  const sameDirection = curSzi.gt(0) === delta.gt(0);
  if (sameDirection) {
    const absCur = curSzi.abs();
    const absDelta = delta.abs();
    const weightedEntry = absCur.times(curEntry).plus(absDelta.times(px)).div(absCur.plus(absDelta));
    return {
      effect: 'increase',
      resultingSide: nextSzi.gt(0) ? 'long' : 'short',
      resultingSzi: formatPerpsDecimal(nextSzi),
      resultingEntryPx: formatPerpsDecimal(weightedEntry),
      closedSize: '0',
      estimatedRealizedPnl: '0'
    };
  }

  const closedAbs = BigNumber.min(curSzi.abs(), delta.abs());
  const curDirSign = curSzi.gt(0) ? 1 : -1;
  const realizedPnl = px.minus(curEntry).times(curDirSign).times(closedAbs);

  if (nextSzi.isZero()) {
    return {
      effect: 'close',
      resultingSide: null,
      resultingSzi: '0',
      resultingEntryPx: null,
      closedSize: formatPerpsDecimal(closedAbs),
      estimatedRealizedPnl: formatPerpsDecimal(realizedPnl)
    };
  }

  const flipped = curSzi.gt(0) !== nextSzi.gt(0);
  return {
    effect: flipped ? 'flip' : 'reduce',
    resultingSide: nextSzi.gt(0) ? 'long' : 'short',
    resultingSzi: formatPerpsDecimal(nextSzi),
    resultingEntryPx: formatPerpsDecimal(flipped ? px : curEntry),
    closedSize: formatPerpsDecimal(closedAbs),
    estimatedRealizedPnl: formatPerpsDecimal(realizedPnl)
  };
}

export interface ValidateTpSlInput {
  isLong: boolean;
  entryOrMarkPrice: BigNumber.Value;
  liqPrice: BigNumber.Value | null;
  takeProfit?: string;
  stopLoss?: string;
}

export function validateTpSl(input: ValidateTpSlInput): { valid: boolean; tpError?: string; slError?: string } {
  const ref = new BigNumber(input.entryOrMarkPrice);
  const liq = input.liqPrice !== null && input.liqPrice !== undefined ? new BigNumber(input.liqPrice) : null;
  let tpError: string | undefined;
  let slError: string | undefined;

  if (input.takeProfit && input.takeProfit.trim() !== '') {
    const tp = new BigNumber(input.takeProfit);
    if (!tp.isFinite() || tp.lte(0)) {
      tpError = 'perpsErrorInvalidTakeProfit';
    } else if (input.isLong && tp.lte(ref)) {
      tpError = 'perpsErrorTpAboveEntryRequired';
    } else if (!input.isLong && tp.gte(ref)) {
      tpError = 'perpsErrorTpBelowEntryRequired';
    }
  }

  if (input.stopLoss && input.stopLoss.trim() !== '') {
    const sl = new BigNumber(input.stopLoss);
    if (!sl.isFinite() || sl.lte(0)) {
      slError = 'perpsErrorInvalidStopLoss';
    } else if (input.isLong) {
      if (sl.gte(ref)) {
        slError = 'perpsErrorSlBelowEntryRequired';
      } else if (liq && liq.isFinite() && liq.gt(0) && sl.lte(liq)) {
        slError = 'perpsErrorSlPastLiquidation';
      }
    } else {
      if (sl.lte(ref)) {
        slError = 'perpsErrorSlAboveEntryRequired';
      } else if (liq && liq.isFinite() && liq.gt(0) && sl.gte(liq)) {
        slError = 'perpsErrorSlPastLiquidation';
      }
    }
  }

  return {
    valid: !tpError && !slError,
    ...(tpError ? { tpError } : {}),
    ...(slError ? { slError } : {})
  };
}
