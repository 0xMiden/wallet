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

  it('caps concurrent shared-clock callers plus tryAcquireUserRoleSlot at 2 per 15s window', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(2_000_000);
    try {
      expect(tryAcquireUserRoleSlot(Date.now())).toBe(true);
      const limiter = createUserRoleRateLimiter();
      const admittedAt: number[] = [];

      const p1 = limiter().then(() => admittedAt.push(Date.now()));
      const p2 = limiter().then(() => admittedAt.push(Date.now()));

      await Promise.resolve();
      await Promise.resolve();
      expect(admittedAt).toEqual([2_000_000]);

      await jest.advanceTimersByTimeAsync(USER_ROLE_WINDOW_MS - 1);
      expect(admittedAt).toEqual([2_000_000]);

      await jest.advanceTimersByTimeAsync(2);
      await Promise.all([p1, p2]);
      expect(admittedAt).toEqual([2_000_000, 2_000_000 + USER_ROLE_WINDOW_MS + 1]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('prevents concurrent custom-clock waiters from exceeding 2 calls in a staggered window', async () => {
    let now = 1_000_000;
    const admittedAt: number[] = [];
    const pendingWaits: Array<{ wakeAt: number; resolve: () => void }> = [];
    const advanceTo = async (target: number) => {
      now = Math.max(now, target);
      pendingWaits.sort((a, b) => a.wakeAt - b.wakeAt);
      while (pendingWaits.length > 0 && pendingWaits[0]!.wakeAt <= now) {
        pendingWaits.shift()!.resolve();
      }
      await Promise.resolve();
      await Promise.resolve();
    };
    const throttle = createUserRoleRateLimiter(
      () => now,
      ms =>
        new Promise<void>(resolve => {
          pendingWaits.push({ wakeAt: now + ms, resolve });
        })
    );

    await throttle();
    admittedAt.push(now);
    now = 1_000_500;
    await throttle();
    admittedAt.push(now);

    const p3 = throttle().then(() => admittedAt.push(now));
    const p4 = throttle().then(() => admittedAt.push(now));
    await Promise.resolve();
    expect(admittedAt).toEqual([1_000_000, 1_000_500]);

    // At t0 + 15_001 only the first call (at 1_000_000) has expired; the second (at 1_000_500) is still active.
    await advanceTo(1_000_000 + USER_ROLE_WINDOW_MS + 1);
    expect(admittedAt).toEqual([1_000_000, 1_000_500, 1_000_000 + USER_ROLE_WINDOW_MS + 1]);

    await advanceTo(1_000_500 + USER_ROLE_WINDOW_MS + 1);
    await Promise.all([p3, p4]);
    expect(admittedAt).toEqual([
      1_000_000,
      1_000_500,
      1_000_000 + USER_ROLE_WINDOW_MS + 1,
      1_000_500 + USER_ROLE_WINDOW_MS + 1
    ]);
  });

  it('terminates when custom sleep resolves without advancing now()', async () => {
    const sleep = jest.fn(async () => {});
    const throttle = createUserRoleRateLimiter(() => 1_000, sleep);

    await throttle();
    await throttle();
    await throttle();

    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(USER_ROLE_WINDOW_MS + 1);
  });
});
