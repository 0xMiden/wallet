import { buildClosedNames, createDiagnosticRateLimiter } from './diagnostic-limit';

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('diagnostic-limit', () => {
  it('expands compound enum names along underscores alongside literal words', () => {
    expect(buildClosedNames(['account_missing_in_store', 'unknown'], ['Wallet', 'storage'])).toEqual(
      new Set(['Wallet', 'storage', 'account_missing_in_store', 'account', 'missing', 'in', 'store', 'unknown'])
    );
  });

  it('does not consume a rate-limit slot on allow until record is called', () => {
    const limiter = createDiagnosticRateLimiter();
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(true);
    limiter.record('k');
    expect(limiter.allow('k')).toBe(false);
    jest.advanceTimersByTime(60_000);
    expect(limiter.allow('k')).toBe(true);
  });

  it('enforces independent 30-per-10-minute budgets per limiter instance and resets cleanly', () => {
    const first = createDiagnosticRateLimiter();
    const second = createDiagnosticRateLimiter();
    for (let i = 0; i < 30; i++) {
      expect(first.admit(`k-${i}`)).toBe(true);
    }
    expect(first.admit('k-overflow')).toBe(false);
    expect(second.admit('k-overflow')).toBe(true);

    first.reset();
    expect(first.admit('k-overflow')).toBe(true);
  });
});
