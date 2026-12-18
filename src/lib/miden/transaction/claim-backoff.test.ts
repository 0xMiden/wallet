import { MAX_RETRY_BACKOFF_SEC, RETRY_COOLDOWN_SEC, unattendedClaimBackoffSec } from './claim-backoff';

describe('unattendedClaimBackoffSec', () => {
  it('waits 15 minutes after the first failure', () => {
    expect(RETRY_COOLDOWN_SEC).toBe(15 * 60);
    expect(unattendedClaimBackoffSec(1)).toBe(15 * 60);
  });

  it('doubles the wait with each failure', () => {
    expect(unattendedClaimBackoffSec(2)).toBe(30 * 60);
    expect(unattendedClaimBackoffSec(3)).toBe(60 * 60);
    expect(unattendedClaimBackoffSec(4)).toBe(2 * 60 * 60);
    expect(unattendedClaimBackoffSec(7)).toBe(16 * 60 * 60);
  });

  it('stops at 24 hours', () => {
    expect(MAX_RETRY_BACKOFF_SEC).toBe(24 * 60 * 60);
    // 15 min * 2^7 = 32 h, above the cap.
    expect(unattendedClaimBackoffSec(8)).toBe(MAX_RETRY_BACKOFF_SEC);
    expect(unattendedClaimBackoffSec(1000)).toBe(MAX_RETRY_BACKOFF_SEC);
  });

  it('reads a count below 1 as 1', () => {
    expect(unattendedClaimBackoffSec(0)).toBe(RETRY_COOLDOWN_SEC);
    expect(unattendedClaimBackoffSec(-3)).toBe(RETRY_COOLDOWN_SEC);
  });

  it('reads a fractional count as its whole part', () => {
    expect(unattendedClaimBackoffSec(2.9)).toBe(30 * 60);
  });
});
