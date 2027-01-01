import type { BorrowFeeLine, BorrowQuoteErrorCode } from 'lib/borrow/quote';
import { formatUsdDisplay } from 'lib/i18n/amount-display';

import type { QuoteProblem } from './useBorrowQuote';

const MICRO_USD_DECIMALS = 6;

export const feeText = (microUsd: bigint): string =>
  formatUsdDisplay(microUsd, { decimals: MICRO_USD_DECIMALS, rounding: 'up' });

/** The most that the relay takes for all the batches of a quote: each `network` line is the maximum of its batch. */
export const networkMaximum = ({ fees }: { fees: readonly BorrowFeeLine[] }): bigint =>
  fees.reduce((sum, line) => (line.kind === 'network' ? sum + line.microUsd : sum), 0n);

const problemKey = (code: BorrowQuoteErrorCode | 'changed'): string => {
  switch (code) {
    case 'above-fast-limit':
      return 'borrowQuoteAboveLimit';
    case 'below-minimum':
      return 'borrowQuoteTooSmall';
    case 'no-route':
      return 'borrowQuoteNoRoute';
    case 'fee-too-high':
      return 'borrowQuoteFeeHigh';
    case 'unavailable':
      return 'borrowQuoteUnavailable';
    // The sell page names the new limit itself.
    case 'above-sale-limit':
    case 'changed':
      return 'borrowQuoteChanged';
  }
};

/** The i18n key and the values of a quote that did not come. */
export const problemText = (
  { code, feeMicroUsd }: QuoteProblem,
  chain: string
): [key: string, values: Record<string, string>] => [
  problemKey(code),
  { chain, fee: feeMicroUsd === undefined ? '—' : feeText(feeMicroUsd) }
];
