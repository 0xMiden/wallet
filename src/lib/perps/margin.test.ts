import {
  classifyPositionHealth,
  computeDistanceToLiqPct,
  computeOneWayPreview,
  estimateInitialMargin,
  estimateLiquidationPrice,
  lookupPerpsMid,
  maintenanceMarginRateFor,
  validateTpSl
} from './margin';

describe('perps margin & One-Way risk math', () => {
  it('computes maintenance margin rate with default 1/(2*maxLev) and tiered marginTable', () => {
    expect(maintenanceMarginRateFor(50)).toBeCloseTo(0.01);
    expect(maintenanceMarginRateFor(20)).toBeCloseTo(0.025);
    const tiered = [
      { lowerBound: 0, maxLeverage: 50 },
      { lowerBound: 1_000_000, maxLeverage: 20 }
    ];
    expect(maintenanceMarginRateFor(50, 500_000, tiered)).toBeCloseTo(0.01);
    expect(maintenanceMarginRateFor(50, 1_500_000, tiered)).toBeCloseTo(0.025);
    const stringTiered = [
      { lowerBound: '0.0', maxLeverage: 40 },
      { lowerBound: '10000.0', maxLeverage: 25 }
    ];
    expect(maintenanceMarginRateFor(40, 5_000, stringTiered)).toBeCloseTo(1 / 80);
    expect(maintenanceMarginRateFor(40, 25_000, stringTiered)).toBeCloseTo(1 / 50);
    expect(estimateInitialMargin('10000', 10).toNumber()).toBe(1000);
  });

  it('estimates Long/Short liquidation prices, distance %, and 4-state health tiers', () => {
    const longLiq = estimateLiquidationPrice({
      isLong: true,
      entryPrice: '100',
      size: '10',
      leverage: 10,
      marginMode: 'isolated',
      isolatedMargin: '100',
      maxLeverage: 50
    });
    expect(longLiq).not.toBeNull();
    expect(longLiq!.toNumber()).toBeGreaterThan(88);
    expect(longLiq!.toNumber()).toBeLessThan(92);

    const shortLiq = estimateLiquidationPrice({
      isLong: false,
      entryPrice: '100',
      size: '10',
      leverage: 10,
      marginMode: 'isolated',
      isolatedMargin: '100',
      maxLeverage: 50
    });
    expect(shortLiq!.toNumber()).toBeGreaterThan(108);
    expect(shortLiq!.toNumber()).toBeLessThan(112);

    expect(computeDistanceToLiqPct('100', '55', true)).toBeCloseTo(45);
    expect(classifyPositionHealth(45)).toBe('safe');
    expect(classifyPositionHealth(30)).toBe('moderate');
    expect(classifyPositionHealth(15)).toBe('caution');
    expect(classifyPositionHealth(5)).toBe('danger');
  });

  it('deducts other cross-maintenance margin and rejects unusable liquidation inputs', () => {
    const cross = {
      isLong: true,
      entryPrice: '100',
      size: '10',
      leverage: 10,
      marginMode: 'cross' as const,
      maxLeverage: 50
    };
    expect(estimateLiquidationPrice(cross)?.toNumber()).toBeCloseTo(90.91, 2);
    expect(
      estimateLiquidationPrice({ ...cross, crossAccountValue: '100', crossTotalMaintenanceMargin: '20' })?.toNumber()
    ).toBeCloseTo(92.93, 2);
    expect(estimateLiquidationPrice({ ...cross, entryPrice: '0' })).toBeNull();
    expect(estimateLiquidationPrice({ ...cross, size: 'NaN' })).toBeNull();
    expect(estimateLiquidationPrice({ ...cross, size: '0' })).toBeNull();
    expect(computeDistanceToLiqPct('0', '90', true)).toBeNull();
    expect(computeDistanceToLiqPct('100', null, true)).toBeNull();
    expect(() => estimateInitialMargin('100', 0)).toThrow(RangeError);
    expect(() => maintenanceMarginRateFor(0)).toThrow(RangeError);
  });

  it('computes One-Way position previews across open, increase, reduce, close, and flip', () => {
    const open = computeOneWayPreview(null, 'long', '2', '100');
    expect(open.effect).toBe('open');
    expect(open.resultingSzi).toBe('2');

    const inc = computeOneWayPreview({ szi: '2', entryPx: '100' }, 'long', '2', '120');
    expect(inc.effect).toBe('increase');
    expect(inc.resultingSzi).toBe('4');
    expect(Number(inc.resultingEntryPx)).toBeCloseTo(110);

    const red = computeOneWayPreview({ szi: '4', entryPx: '100' }, 'short', '1.5', '120');
    expect(red.effect).toBe('reduce');
    expect(red.resultingSzi).toBe('2.5');
    expect(Number(red.estimatedRealizedPnl)).toBeCloseTo(30);

    const close = computeOneWayPreview({ szi: '2', entryPx: '100' }, 'short', '2', '90');
    expect(close.effect).toBe('close');
    expect(close.resultingSzi).toBe('0');
    expect(Number(close.estimatedRealizedPnl)).toBeCloseTo(-20);

    const flip = computeOneWayPreview({ szi: '2', entryPx: '100' }, 'short', '5', '110');
    expect(flip.effect).toBe('flip');
    expect(flip.resultingSide).toBe('short');
    expect(flip.resultingSzi).toBe('-3');
    expect(flip.resultingEntryPx).toBe('110');
    expect(Number(flip.estimatedRealizedPnl)).toBeCloseTo(20);
  });

  it('preserves a flat preview for a zero-size order and calculates short-side changes', () => {
    expect(computeOneWayPreview(null, 'short', '0', '100')).toMatchObject({
      resultingSide: null,
      resultingSzi: '0',
      resultingEntryPx: null,
      estimatedRealizedPnl: '0'
    });
    expect(computeOneWayPreview(null, 'short', '2', '100')).toMatchObject({
      effect: 'open',
      resultingSide: 'short',
      resultingSzi: '-2'
    });
    expect(computeOneWayPreview({ szi: '-2', entryPx: '100' }, 'short', '2', '120')).toMatchObject({
      effect: 'increase',
      resultingSide: 'short',
      resultingSzi: '-4',
      resultingEntryPx: '110'
    });
    expect(computeOneWayPreview({ szi: '-2', entryPx: '100' }, 'long', '2', '90')).toMatchObject({
      effect: 'close',
      estimatedRealizedPnl: '20'
    });
  });

  it('rejects SL past liquidation price for both Long and Short positions', () => {
    expect(
      validateTpSl({
        isLong: true,
        entryOrMarkPrice: '100',
        liqPrice: '90',
        takeProfit: '120',
        stopLoss: '88'
      })
    ).toEqual(expect.objectContaining({ valid: false, slError: expect.any(String) }));

    expect(
      validateTpSl({
        isLong: false,
        entryOrMarkPrice: '100',
        liqPrice: '110',
        takeProfit: '80',
        stopLoss: '112'
      })
    ).toEqual(expect.objectContaining({ valid: false, slError: expect.any(String) }));

    expect(
      validateTpSl({
        isLong: true,
        entryOrMarkPrice: '100',
        liqPrice: '90',
        takeProfit: '120',
        stopLoss: '95'
      })
    ).toEqual({ valid: true });
  });

  it('looks up perps mids by exact, uppercase, and case-insensitive fallback in candidate priority order', () => {
    expect(lookupPerpsMid({ kPEPE: '0.015', KPEPE: '0.020' }, 'kPEPE', 'KPEPE')).toBe('0.015');
    expect(lookupPerpsMid({ kPEPE: '0.015', KPEPE: '0.020' }, 'kpepe')).toBe('0.020');
    expect(lookupPerpsMid({ kPEPE: '0.0123', BTC: '90000' }, 'KPEPE')).toBe('0.0123');
    expect(lookupPerpsMid({ kPEPE: '0.0123', BTC: '90000' }, undefined, 'btc', 'KPEPE')).toBe('90000');
    expect(lookupPerpsMid({ kPEPE: '0.0123' }, '', undefined)).toBeUndefined();
    expect(lookupPerpsMid({ kPEPE: '0.0123' }, 'DOGE')).toBeUndefined();
  });

  it('reports the directional take-profit and stop-loss errors independently', () => {
    const base = { entryOrMarkPrice: '100', liqPrice: null };
    expect(validateTpSl({ ...base, isLong: false, takeProfit: '110', stopLoss: '95' })).toEqual({
      valid: false,
      tpError: 'perpsErrorTpBelowEntryRequired',
      slError: 'perpsErrorSlAboveEntryRequired'
    });
    expect(validateTpSl({ ...base, isLong: true, takeProfit: 'invalid', stopLoss: '0' })).toEqual({
      valid: false,
      tpError: 'perpsErrorInvalidTakeProfit',
      slError: 'perpsErrorInvalidStopLoss'
    });
  });
});
