import { classifyHyperliquidError, PerpsError } from './errors';

describe('perps errors', () => {
  it('maps Hyperliquid rejection reasons and transport failures to stable codes and i18n keys', () => {
    const marginErr = classifyHyperliquidError('Insufficient margin to open order');
    expect(marginErr).toBeInstanceOf(PerpsError);
    expect(marginErr.code).toBe('INSUFFICIENT_MARGIN');
    expect(marginErr.retryable).toBe(false);

    expect(classifyHyperliquidError('Order would immediately match').code).toBe('WOULD_MATCH');
    expect(classifyHyperliquidError('Invalid price tick').code).toBe('INVALID_TICK');
    expect(classifyHyperliquidError('User or API Wallet does not exist').code).toBe('AGENT_UNAPPROVED');
    expect(classifyHyperliquidError('PERPS_CLOSE_ONLY').code).toBe('CLOSE_ONLY');
    expect(classifyHyperliquidError(new Error('HTTP 429 too many requests'))).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true
    });
    expect(classifyHyperliquidError(new Error('Request aborted'))).toMatchObject({
      code: 'NETWORK',
      retryable: true
    });
  });

  it.each([
    ['Stale price', 'STALE_PRICE', 'perpsErrorStalePrice', true],
    ['Minimum value is $10', 'MIN_NOTIONAL', 'perpsErrorMinNotional', false],
    ['Price too far from oracle', 'ORACLE_BAND', 'perpsErrorOracleBand', false],
    ['Nonce rejected', 'NONCE_REJECTED', 'perpsErrorNonceRejected', false],
    ['User rejected', 'USER_REJECTED', 'perpsErrorUserRejected', false],
    ['Insufficient balance for withdrawal.', 'INSUFFICIENT_MARGIN', 'perpsErrorInsufficientMargin', false],
    [
      'Insufficient HyperCore USDC balance for Perps withdrawal',
      'INSUFFICIENT_MARGIN',
      'perpsErrorInsufficientMargin',
      false
    ],
    ['Insufficient withdrawable balance', 'INSUFFICIENT_MARGIN', 'perpsErrorInsufficientMargin', false],
    ['Insufficient spot balance', 'INSUFFICIENT_MARGIN', 'perpsErrorInsufficientMargin', false],
    ['Insufficient withdrawable perp margin', 'INSUFFICIENT_MARGIN', 'perpsErrorInsufficientMargin', false],
    ['Insufficient spot USDC', 'INSUFFICIENT_MARGIN', 'perpsErrorInsufficientMargin', false]
  ])('maps an error envelope containing %s', (message, code, i18nKey, retryable) => {
    expect(classifyHyperliquidError({ message })).toMatchObject({ code, i18nKey, retryable });
  });
});
