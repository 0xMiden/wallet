import { classifyPredictionsError, PredictionsError } from './errors';

describe('classifyPredictionsError', () => {
  it('returns PredictionsError instances unchanged and extracts message from varied raw inputs', () => {
    const existing = new PredictionsError('MIN_NOTIONAL', 'predictionsOrderValidationError', 'too small', false, 'raw');
    expect(classifyPredictionsError(existing)).toBe(existing);
    expect(classifyPredictionsError({ message: 'HTTP 502 bad gateway' }).code).toBe('NETWORK');
    expect(classifyPredictionsError(null, 'predictionsWithdrawFailed').userErrorId).toBe('predictionsWithdrawFailed');
  });

  it('classifies close-only, validation, min-notional, balance, stale, agent, rate-limit, and network errors', () => {
    expect(classifyPredictionsError('PREDICTIONS_CLOSE_ONLY: active').code).toBe('CLOSE_ONLY');
    expect(classifyPredictionsError('Invalid price tickSize mismatch').code).toBe('VALIDATION');
    expect(classifyPredictionsError('Order must lie strictly in (0, 1)').code).toBe('VALIDATION');
    expect(classifyPredictionsError('Order minimum value is $10').code).toBe('MIN_NOTIONAL');
    expect(classifyPredictionsError('Order below min notional').code).toBe('MIN_NOTIONAL');
    expect(classifyPredictionsError('Insufficient spot balance for order').code).toBe('INSUFFICIENT_BALANCE');
    expect(classifyPredictionsError('User must deposit before performing actions').code).toBe('INSUFFICIENT_BALANCE');
    expect(classifyPredictionsError(new Error('Stale mid price detected')).retryable).toBe(true);
    expect(classifyPredictionsError('User or API wallet does not exist').code).toBe('AGENT_UNAPPROVED');
    expect(classifyPredictionsError('HTTP 429 too many requests').code).toBe('RATE_LIMITED');
    expect(classifyPredictionsError('Request timed out on fetch').code).toBe('NETWORK');
    expect(classifyPredictionsError('Something weird happened').code).toBe('UNKNOWN');
  });

  it('distinguishes explicit wallet rejections from exchange cancel status messages', () => {
    expect(classifyPredictionsError('User rejected signature request').code).toBe('USER_REJECTED');
    expect(classifyPredictionsError('User denied transaction').code).toBe('USER_REJECTED');
    expect(classifyPredictionsError('User cancelled prompt').code).toBe('USER_REJECTED');
    expect(classifyPredictionsError('User canceled prompt').code).toBe('USER_REJECTED');
    expect(classifyPredictionsError('Transaction declined in device').code).toBe('USER_REJECTED');

    // Exchange rejection containing bare "canceled" must NOT masquerade as USER_REJECTED
    expect(classifyPredictionsError('Order was never placed, already canceled, or filled').code).toBe('UNKNOWN');
  });

  it('classifies WKWebView, HTTP 408, socket, and malformed JSON failures as NETWORK', () => {
    expect(classifyPredictionsError(new TypeError('Load failed')).code).toBe('NETWORK');
    expect(classifyPredictionsError(new Error('HTTP 408 Request Timeout')).code).toBe('NETWORK');
    expect(classifyPredictionsError(new Error('read ECONNRESET')).code).toBe('NETWORK');
    expect(classifyPredictionsError(new SyntaxError('Unexpected end of JSON input')).code).toBe('NETWORK');
    expect(classifyPredictionsError(new SyntaxError('malformed payload')).code).toBe('NETWORK');
    expect(classifyPredictionsError(new Error('Invalid Hyperliquid exchange response')).code).toBe('NETWORK');
  });
});
