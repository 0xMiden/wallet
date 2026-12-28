import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';

export interface SwapAmountErrorsInput {
  feeAssetMissing: boolean;
  offerExceedsPrecision: boolean;
  offerExceedsBalance: boolean;
  requestExceedsPrecision: boolean;
  /** The receive field drives the quote, so a too small swap is that field's to fix. */
  requestEdited?: boolean;
  statusMessage?: string;
  statusIsError?: boolean;
  statusErrorId?: UserErrorId | null;
}

export interface SwapAmountErrors {
  pay?: 'insufficientFeeAsset' | 'amountExceedsTokenDecimals' | 'amountMustBeLessThanBalance' | 'swapBelowMinimum';
  receive?: 'amountExceedsTokenDecimals' | 'swapBelowMinimum';
  /** The line under the form: only what no amount field already says. */
  status?: string;
}

/**
 * One problem at a time on the swap form, under the amount that caused it. Missing the fee asset
 * outranks an over-balance amount: no amount at all is sendable, so telling the user to lower it would
 * send them in a loop. The minimum comes last, once the amount is one the user could pay.
 */
export function swapAmountErrors({
  feeAssetMissing,
  offerExceedsPrecision,
  offerExceedsBalance,
  requestExceedsPrecision,
  requestEdited,
  statusMessage,
  statusIsError,
  statusErrorId
}: SwapAmountErrorsInput): SwapAmountErrors {
  const belowMinimum = statusIsError === true && statusErrorId === 'swapBelowMinimum';
  const receive = requestExceedsPrecision ? 'amountExceedsTokenDecimals' : undefined;
  const pay = feeAssetMissing
    ? 'insufficientFeeAsset'
    : offerExceedsPrecision
      ? 'amountExceedsTokenDecimals'
      : offerExceedsBalance
        ? 'amountMustBeLessThanBalance'
        : undefined;
  if (pay || receive) return { pay, receive, status: statusIsError ? undefined : statusMessage };
  if (belowMinimum) return requestEdited ? { receive: 'swapBelowMinimum' } : { pay: 'swapBelowMinimum' };
  return { status: statusMessage };
}
