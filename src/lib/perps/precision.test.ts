import {
  computeMarketLimitPrice,
  formatPerpsDecimal,
  isAboveMinNotional,
  quantizePerpsPrice,
  quantizePerpsSize,
  validatePriceTick
} from './precision';

describe('perps precision', () => {
  it('formats canonical decimals without trailing zeros, scientific notation, or negative zero', () => {
    expect(formatPerpsDecimal('-0')).toBe('0');
    expect(formatPerpsDecimal('-0.0000')).toBe('0');
    expect(formatPerpsDecimal('123.45000')).toBe('123.45');
    expect(formatPerpsDecimal('100.00')).toBe('100');
    expect(formatPerpsDecimal('1e-6')).toBe('0.000001');
  });

  it('enforces max 5 significant figures and (6 - szDecimals) fractional decimals with integer exemption', () => {
    // BTC szDecimals=5 => max 1 decimal place
    expect(quantizePerpsPrice('95123.456', 5, 'nearest')).toBe('95123');
    // Price <= 5 sig figs AND <= 1 decimal place
    expect(quantizePerpsPrice('9512.4', 5, 'nearest')).toBe('9512.4');
    // Hyperliquid integer-price exemption: >5 integer digits keep full integer precision!
    expect(quantizePerpsPrice('100001', 5, 'nearest')).toBe('100001');
    expect(quantizePerpsPrice('123456.7', 5, 'down')).toBe('123456');

    // ETH szDecimals=4 => max 2 decimal places
    expect(quantizePerpsPrice('3456.789', 4, 'down')).toBe('3456.7');
    expect(quantizePerpsPrice('123.456', 4, 'nearest')).toBe('123.46');

    // DOGE szDecimals=0 => max 6 decimal places, 5 sig figs
    expect(quantizePerpsPrice('0.1234567', 0, 'down')).toBe('0.12345');
    expect(quantizePerpsPrice('0.00123456', 0, 'down')).toBe('0.001234');
  });

  it('always rounds order sizes down to szDecimals and checks $10 min notional', () => {
    expect(quantizePerpsSize('1.23499', 3)).toBe('1.234');
    expect(quantizePerpsSize('0.0099', 2)).toBe('0');
    expect(isAboveMinNotional('100', '0.1')).toBe(true);
    expect(isAboveMinNotional('100', '0.0999')).toBe(false);
  });

  it('rejects non-finite values and unsupported asset precision before quoting', () => {
    expect(() => formatPerpsDecimal('Infinity')).toThrow(RangeError);
    expect(() => quantizePerpsPrice('NaN', 3)).toThrow(RangeError);
    expect(() => quantizePerpsPrice('0', 3)).toThrow(RangeError);
    expect(() => quantizePerpsPrice('100', 7)).toThrow(RangeError);
    expect(() => quantizePerpsSize('-1', 3)).toThrow(RangeError);
    expect(() => quantizePerpsSize('Infinity', 3)).toThrow(RangeError);
    expect(() => quantizePerpsSize('1', -1)).toThrow(RangeError);
    expect(() => computeMarketLimitPrice('0', true, 50, 2)).toThrow(RangeError);
    expect(isAboveMinNotional('0', '1')).toBe(false);
    expect(isAboveMinNotional('100', '0')).toBe(false);
    expect(isAboveMinNotional('100', 'NaN')).toBe(false);
    expect(validatePriceTick('1e-3', 2)).toBe(false);
  });

  it('computes directional slippage-adjusted market limit prices and validates ticks', () => {
    const buyCap = computeMarketLimitPrice('100', true, 50, 2); // +0.5% => 100.5
    const sellFloor = computeMarketLimitPrice('100', false, 50, 2); // -0.5% => 99.5
    expect(buyCap).toBe('100.5');
    expect(sellFloor).toBe('99.5');

    expect(validatePriceTick('100001', 5)).toBe(true);
    expect(validatePriceTick('123.456', 4)).toBe(false);
    expect(validatePriceTick('123.45', 4)).toBe(true);
    expect(validatePriceTick('0', 4)).toBe(false);
  });
});
