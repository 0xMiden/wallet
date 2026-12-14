import { classifyPredictionsError, PredictionsError } from './errors';
import {
  computeBinaryPayoutSummary,
  computeImpliedScalarValue,
  computeMaxBuyShares,
  computeOrderReservationUsd,
  computeOutcomeMarketLimitCap,
  computeScalarSettleFraction,
  estimateBookDepthFill,
  invertYesBookToNoLevels
} from './math';
import {
  complementPrice,
  formatOutcomePrice,
  isValidOutcomePriceString,
  quantizeOutcomePrice,
  quantizeOutcomeShares
} from './precision';

describe('Predictions precision, math, and error classification', () => {
  it('validates and quantizes HIP-4 prices strictly in (0, 1) with integer shares', () => {
    expect(isValidOutcomePriceString('0.625')).toBe(true);
    expect(isValidOutcomePriceString('0.0001')).toBe(true);
    expect(isValidOutcomePriceString('0.99999')).toBe(true);
    expect(isValidOutcomePriceString('0.50')).toBe(false);
    expect(isValidOutcomePriceString('1')).toBe(false);
    expect(isValidOutcomePriceString('0')).toBe(false);

    expect(quantizeOutcomePrice('0')).toBe('0.0001');
    expect(quantizeOutcomePrice('1')).toBe('0.9999');
    expect(quantizeOutcomePrice('0.625439', 'down')).toBe('0.62543');
    expect(quantizeOutcomeShares('12.9')).toBe('12');
    expect(complementPrice('0.625')).toBe('0.375');
    expect(complementPrice('1')).toBeNull();
  });

  it('formats outcome prices cleanly with Intl.NumberFormat fallback for de/es/pl/pt/tr missing from cldrjs', () => {
    expect(formatOutcomePrice('0.625', { locale: 'en' })).toBe('62.5¢');
    for (const loc of ['de', 'es', 'pl', 'pt', 'tr']) {
      expect(formatOutcomePrice('0.625', { locale: loc })).toBe('62,5¢');
      expect(formatOutcomePrice('0.62', { mode: 'usd', locale: loc })).toBe('$0,62');
    }
  });

  it('computes Spot-reservation-accurate Max buy shares strictly within available balance', () => {
    const cap = computeOutcomeMarketLimitCap('0.62', true, 100); // ~0.6262 up
    const avail = '25.00';
    const maxShares = computeMaxBuyShares(avail, cap, 10);
    expect(maxShares).toBeGreaterThan(0);
    expect(computeOrderReservationUsd(maxShares, cap, 10).lte(avail)).toBe(true);
    expect(computeOrderReservationUsd(maxShares + 1, cap, 10).gt(avail)).toBe(true);
  });

  it('keeps Max within budget when division rounds up near a whole share or exceeds a safe integer', () => {
    expect(computeMaxBuyShares('0.9999999999999999999999999', '0.5')).toBe(1);
    expect(computeMaxBuyShares('9007199254740992', '0.5')).toBe(0);
  });

  it('shows a zero payout for an empty position and no fee when no builder fee is supplied', () => {
    expect(computeBinaryPayoutSummary({ shares: 0, avgPrice: '0.25' })).toEqual({
      costUsd: 0,
      feeUsd: 0,
      totalUsd: 0,
      maxPayoutUsd: 0,
      netProfitUsd: 0,
      returnPct: 0,
      impliedProbPct: 0
    });
    expect(computeBinaryPayoutSummary({ shares: 8, avgPrice: '0.25' })).toMatchObject({
      costUsd: 2,
      feeUsd: 0,
      maxPayoutUsd: 8,
      netProfitUsd: 6
    });
  });

  it('computes binary payout, scalar settlement fractions, depth walk, and NO book inversion', () => {
    const summary = computeBinaryPayoutSummary({ shares: 20, avgPrice: '0.5', builderFeeBps: 10 });
    expect(summary.costUsd).toBeCloseTo(10, 6);
    expect(summary.feeUsd).toBeCloseTo(0.01, 6);
    expect(summary.maxPayoutUsd).toBe(20);
    expect(summary.impliedProbPct).toBeCloseTo(50, 6);

    expect(computeScalarSettleFraction(4000, 2000, 6000)).toBeCloseTo(0.5, 6);
    expect(computeScalarSettleFraction(9000, 2000, 6000)).toBe(1);
    expect(computeScalarSettleFraction(1000, 2000, 6000)).toBe(0);
    expect(computeImpliedScalarValue(0.25, 2000, 6000)).toBeCloseTo(3000, 6);

    const depth = estimateBookDepthFill(
      [
        { px: '0.6', sz: '5', n: 1 },
        { px: '0.7', sz: '15', n: 1 }
      ],
      10,
      '0.55'
    );
    expect(depth.filledShares).toBe(10);
    expect(depth.insufficientDepth).toBe(false);
    expect(depth.avgFillPrice).toBe('0.65');

    const inverted = invertYesBookToNoLevels([{ px: '0.6', sz: '10', n: 1 }], [{ px: '0.65', sz: '8', n: 1 }]);
    expect(inverted.noBids).toEqual([{ px: '0.35', sz: '8', n: 1 }]);
    expect(inverted.noAsks).toEqual([{ px: '0.4', sz: '10', n: 1 }]);
  });

  it('maps errors onto contracted Predictions telemetry keys', () => {
    expect(classifyPredictionsError('PREDICTIONS_CLOSE_ONLY').userErrorId).toBe('predictionsPositionActionFailed');
    expect(classifyPredictionsError('Minimum value at least $10')).toBeInstanceOf(PredictionsError);
    expect(classifyPredictionsError('Minimum value at least $10').userErrorId).toBe('predictionsOrderValidationError');
    expect(classifyPredictionsError('HTTP 429 Too Many Requests').userErrorId).toBe('predictionsOrderSubmitFailed');
  });

  it('handles edge bounds, non-finite inputs, empty order books, and precision rounding limits', () => {
    expect(() => quantizeOutcomePrice('NaN')).toThrow(RangeError);
    expect(() => quantizeOutcomeShares('-1')).toThrow(RangeError);
    expect(complementPrice('bad')).toBeNull();
    expect(complementPrice('0.00001')).toBe('0.99999');
    expect(formatOutcomePrice('bad')).toBe('—');
    expect(formatOutcomePrice('0.625', { mode: 'usd', decimals: 3, locale: 'en_US' })).toBe('$0.625');
    expect(formatOutcomePrice('0.5', { locale: 'invalid@@locale' })).toBe('50¢');

    expect(computeOrderReservationUsd(0, '0.5', 10).toNumber()).toBe(0);
    expect(computeOrderReservationUsd(10, '0', 10).toNumber()).toBe(0);
    expect(computeMaxBuyShares('0', '0.5', 10)).toBe(0);
    expect(computeMaxBuyShares('10', 'bad', 10)).toBe(0);
    expect(computeOutcomeMarketLimitCap('2', true, 100)).toBe('0.9999');
    expect(computeOutcomeMarketLimitCap('-1', false, 100)).toBe('0.0001');

    expect(computeScalarSettleFraction(5000, 5000, 5000)).toBe(0);
    expect(computeScalarSettleFraction(Number.NaN, 1000, 5000)).toBe(0);
    expect(computeImpliedScalarValue(Number.NaN, 1000, 5000)).toBe(1000);
    expect(computeImpliedScalarValue(2, 1000, 5000)).toBe(5000);
    expect(computeImpliedScalarValue(-1, 1000, 5000)).toBe(1000);

    expect(estimateBookDepthFill([], 10)).toMatchObject({
      insufficientDepth: true,
      filledShares: 0,
      avgFillPrice: null
    });
    expect(
      estimateBookDepthFill(
        [
          { px: 'bad', sz: '10', n: 1 },
          { px: '0.5', sz: '0', n: 1 }
        ],
        5
      )
    ).toMatchObject({ insufficientDepth: true, filledShares: 0 });
    expect(estimateBookDepthFill([{ px: '0.6', sz: '3', n: 1 }], 10, '0')).toMatchObject({
      insufficientDepth: true,
      filledShares: 3,
      avgFillPrice: '0.6'
    });
    expect(
      estimateBookDepthFill(
        [
          { px: '0.50', sz: '10', n: 1 },
          { px: '0.60', sz: '10', n: 1 }
        ],
        15
      )
    ).toMatchObject({
      insufficientDepth: false,
      filledShares: 15,
      worstFillPrice: '0.60'
    });
    expect(
      estimateBookDepthFill(
        [
          { px: '0.5', sz: '0', n: 1 },
          { px: '0.7', sz: '10', n: 1 }
        ],
        5
      )
    ).toMatchObject({
      insufficientDepth: false,
      filledShares: 5,
      avgFillPrice: '0.7',
      slippagePct: 0
    });

    const inv = invertYesBookToNoLevels(
      [
        { px: '0', sz: '10', n: 1 },
        { px: '0.4', sz: '10', n: 1 }
      ],
      [
        { px: '1', sz: '10', n: 1 },
        { px: '0.6', sz: '5', n: 1 }
      ]
    );
    expect(inv.noBids).toEqual([{ px: '0.4', sz: '5', n: 1 }]);
    expect(inv.noAsks).toEqual([{ px: '0.6', sz: '10', n: 1 }]);
  });
});
