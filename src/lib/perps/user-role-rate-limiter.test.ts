import {
  createUserRoleRateLimiter,
  resetUserRoleRateLimiterForTests,
  tryAcquireUserRoleSlot,
  USER_ROLE_WINDOW_MS
} from './user-role-rate-limiter';

describe('shared HyperCore userRole rate limiter', () => {
  beforeEach(() => {
    resetUserRoleRateLimiterForTests();
  });

  it('caps combined non-blocking slots at 2 per 15s window and evicts after expiry', () => {
    const t0 = 1_000_000;
    expect(tryAcquireUserRoleSlot(t0)).toBe(true);
    expect(tryAcquireUserRoleSlot(t0 + 100)).toBe(true);
    expect(tryAcquireUserRoleSlot(t0 + 200)).toBe(false);
    expect(tryAcquireUserRoleSlot(t0 + USER_ROLE_WINDOW_MS - 1)).toBe(false);
    expect(tryAcquireUserRoleSlot(t0 + USER_ROLE_WINDOW_MS)).toBe(true);
  });

  it('waits using injected sleep when scanner rate-limit budget is exhausted', async () => {
    let now = 5_000_000;
    const sleeps: number[] = [];
    const throttle = createUserRoleRateLimiter(
      () => now,
      async ms => {
        sleeps.push(ms);
        now += ms;
      }
    );

    await throttle();
    await throttle();
    expect(sleeps).toHaveLength(0);
    await throttle();
    expect(sleeps).toEqual([USER_ROLE_WINDOW_MS + 1]);
  });
});
