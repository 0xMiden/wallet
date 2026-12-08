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

    const inverted = invertYesBookToNoLevels(
      [{ px: '0.6', sz: '10', n: 1 }],
      [{ px: '0.65', sz: '8', n: 1 }]
    );
    expect(inverted.noBids).toEqual([{ px: '0.35', sz: '8', n: 1 }]);
    expect(inverted.noAsks).toEqual([{ px: '0.4', sz: '10', n: 1 }]);
  });

  it('maps errors onto contracted Predictions telemetry keys', () => {
    expect(classifyPredictionsError('PREDICTIONS_CLOSE_ONLY').userErrorId).toBe('predictionsPositionActionFailed');
    expect(classifyPredictionsError('Minimum value at least $10')).toBeInstanceOf(PredictionsError);
    expect(classifyPredictionsError('Minimum value at least $10').userErrorId).toBe('predictionsOrderValidationError');
    expect(classifyPredictionsError('HTTP 429 Too Many Requests').userErrorId).toBe('predictionsOrderSubmitFailed');
  });
});
