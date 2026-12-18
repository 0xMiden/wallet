// The price check of a rebalance, in integers only. A stable token counts as 1 USD, so `amountIn` of it is worth
// `amountIn / 10^decimals` USD. The reference output is the native amount that this USD buys at the Worker's own price
// of the native coin (src/prices.ts):
//
//   referenceOut = amountIn × 10^18 × 10^priceScale ÷ (10^decimals × priceUnits)    (wei, rounded down)
//
// No step uses a float.
import { MAX_PRICE_DEVIATION_BPS, SWAP_SLIPPAGE_BPS } from './contract';
import { NATIVE_DECIMALS, type Decimal } from '../fee';

const BPS = 10_000n;

/** The native amount, in wei, that `amountIn` base units of a stable token buy at the native price. */
export function referenceOut(amountIn: bigint, tokenDecimals: number, nativePrice: Decimal): bigint {
  const numerator = amountIn * 10n ** BigInt(NATIVE_DECIMALS + nativePrice.scale);
  const denominator = 10n ** BigInt(tokenDecimals) * nativePrice.units;
  return numerator / denominator;
}

/**
 * The lowest output that the Worker accepts: `referenceOut` less MAX_PRICE_DEVIATION_BPS, rounded up. A quote under it
 * fails the price check, and a swap request with a lower `minAmountOut` is refused.
 */
export function priceFloor(reference: bigint): bigint {
  const top = reference * (BPS - MAX_PRICE_DEVIATION_BPS);
  return (top + BPS - 1n) / BPS;
}

/** True when the quoted output is at least the price floor. */
export function passesPriceCheck(amountOut: bigint, reference: bigint): boolean {
  return reference > 0n && amountOut >= priceFloor(reference);
}

/** `amountOut` against `reference`, in basis points, rounded toward zero. Negative: the pool pays less. */
export function deviationBps(amountOut: bigint, reference: bigint): number {
  return Number(((amountOut - reference) * BPS) / reference);
}

/**
 * The `minAmountOut` of a quote: `amountOut` less SWAP_SLIPPAGE_BPS, rounded down, but never under the price floor. A
 * quote near the floor would otherwise give a `minAmountOut` that the swap request then refuses. The floor is at most
 * `amountOut`, because the quote passed the price check.
 */
export function quotedMinAmountOut(amountOut: bigint, reference: bigint): bigint {
  const slipped = (amountOut * (BPS - SWAP_SLIPPAGE_BPS)) / BPS;
  const floor = priceFloor(reference);
  return slipped > floor ? slipped : floor;
}
