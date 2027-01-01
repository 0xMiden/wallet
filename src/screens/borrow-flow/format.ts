import { BORROW_ETH_DECIMALS, BORROW_PRICE_DECIMALS, BORROW_USDC_DECIMALS } from 'lib/borrow/types';
import { type AmountRounding, formatAmountDisplay, formatUsdDisplay } from 'lib/i18n/amount-display';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import { depositNetworkName } from 'screens/deposit-flow/pending-deposit-route';

/** A whole percent. Room is cut down, so a page never shows more room than there is. */
export const percentText = (bps: bigint): string => `${bps < 0n ? 0n : bps / 100n}%`;

/** A market's name and its chain. A name of the config document can end with the chain, which then shows one time. */
export const marketTitle = ({ name, chainId }: Pick<BorrowMarketConfig, 'name' | 'chainId'>) => {
  const chain = depositNetworkName(chainId);
  return { market: name.replace(new RegExp(` on ${chain}$`), ''), chain };
};

/** A yearly rate: 0.0466 is "4.66%". */
export const rateText = (rate: number): string => `${(rate * 100).toFixed(2)}%`;

export const usdcText = (units: bigint, rounding: AmountRounding = 'nearest'): string =>
  `${formatAmountDisplay(units, {
    decimals: BORROW_USDC_DECIMALS,
    grouping: true,
    rounding,
    minimumFractionDigits: 2
  })} USDC`;

/** At least 4 decimals: a small amount of ETH is worth much. */
export const ethText = (wei: bigint, rounding: AmountRounding = 'nearest'): string =>
  `${formatAmountDisplay(wei, {
    decimals: BORROW_ETH_DECIMALS,
    grouping: true,
    rounding,
    minimumFractionDigits: 4
  })} ETH`;

/** A USD value with the 8 decimals of an Aave price. */
export const usdText = (value: bigint, rounding: AmountRounding = 'nearest'): string =>
  formatUsdDisplay(value, { decimals: BORROW_PRICE_DECIMALS, rounding });

/** An ETH price. It rounds up, so a page never names a sale price that is too low. */
export const priceText = (price: bigint): string =>
  formatUsdDisplay(price, {
    decimals: BORROW_PRICE_DECIMALS,
    minimumFractionDigits: 0,
    trimTrailingZeros: true,
    rounding: 'up'
  });

/** Exact text for an amount field: no groups, no symbol. */
export const inputText = (units: bigint, decimals: number): string =>
  formatAmountDisplay(units, { decimals, formatting: 'exact' });
