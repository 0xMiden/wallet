import { swapAmountErrors, SwapAmountErrorsInput } from './amount-errors';

const base: SwapAmountErrorsInput = {
  feeAssetMissing: false,
  offerExceedsPrecision: false,
  offerExceedsBalance: false,
  requestExceedsPrecision: false,
  requestEdited: false
};
const belowMinimum = { statusMessage: 'too small', statusIsError: true, statusErrorId: 'swapBelowMinimum' as const };
const unlisted = { statusMessage: 'not listed', statusIsError: true, statusErrorId: 'swapPairNotListed' as const };

describe('swapAmountErrors', () => {
  it('says only the balance problem when the amount is also below the minimum', () => {
    expect(swapAmountErrors({ ...base, ...belowMinimum, offerExceedsBalance: true })).toEqual({
      pay: 'amountMustBeLessThanBalance'
    });
  });

  it('puts the minimum under the amount the user typed', () => {
    expect(swapAmountErrors({ ...base, ...belowMinimum })).toEqual({ pay: 'swapBelowMinimum' });
    expect(swapAmountErrors({ ...base, ...belowMinimum, requestEdited: true })).toEqual({
      receive: 'swapBelowMinimum'
    });
  });

  it('ranks the missing fee asset over every amount problem', () => {
    expect(swapAmountErrors({ ...base, ...belowMinimum, feeAssetMissing: true, offerExceedsBalance: true }).pay).toBe(
      'insufficientFeeAsset'
    );
  });

  it('keeps a problem no amount caused in the line under the form, unless an amount error is up', () => {
    expect(swapAmountErrors({ ...base, ...unlisted })).toEqual({ status: 'not listed' });
    expect(swapAmountErrors({ ...base, ...unlisted, offerExceedsBalance: true }).status).toBeUndefined();
  });

  it('keeps a neutral status beside an amount error', () => {
    const errors = swapAmountErrors({ ...base, statusMessage: 'busy', requestExceedsPrecision: true });
    expect(errors).toEqual({ receive: 'amountExceedsTokenDecimals', status: 'busy' });
  });
});
