import { formatAmountDisplay } from 'lib/i18n/amount-display';

/** Display only. Never use this result as order input. */
export function swapPayEstimate(amount: string): string {
  return formatAmountDisplay(amount, { minimumFractionDigits: 8 });
}

/** How a swap's receipts show both amounts: four decimals, so a small amount received reads 0.0215 and not 0.02. */
export function swapReceiptAmount(amount: bigint | string, decimals: number | undefined, rounding: 'up' | 'down') {
  return formatAmountDisplay(amount, { decimals, rounding, minimumFractionDigits: 4 });
}
