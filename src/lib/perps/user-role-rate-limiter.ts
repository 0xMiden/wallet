export const USER_ROLE_WINDOW_MS = 15_000;
export const USER_ROLE_MAX_CALLS_PER_WINDOW = 2;

const sharedUserRoleCallTimestamps: number[] = [];

/** Clears the shared Perps + Predictions $0 `userRole` sliding window for unit tests. */
export function resetUserRoleRateLimiterForTests(): void {
  sharedUserRoleCallTimestamps.length = 0;
}

function pruneExpiredTimestamps(timestamps: number[], nowMs: number): void {
  while (
    timestamps.length > 0 &&
    (nowMs < timestamps[0]! || nowMs - timestamps[0]! >= USER_ROLE_WINDOW_MS)
  ) {
    timestamps.shift();
  }
}

/**
 * Non-blocking shared slot acquisition across Perps and Predictions exposure bootstraps.
 * Caps total `$0 userRole` calls at 2 per 15s across both features.
 */
export function tryAcquireUserRoleSlot(now = Date.now()): boolean {
  pruneExpiredTimestamps(sharedUserRoleCallTimestamps, now);
  if (sharedUserRoleCallTimestamps.length >= USER_ROLE_MAX_CALLS_PER_WINDOW) {
    return false;
  }
  sharedUserRoleCallTimestamps.push(now);
  return true;
}

/**
 * Async throttling gate for recovery scanners, sharing the global Perps + Predictions
 * 2 calls / 15s `userRole` sliding window when running with the real wall clock.
 */
export function createUserRoleRateLimiter(
  now?: () => number,
  sleep?: (ms: number) => Promise<void>
): () => Promise<void> {
  const useSharedClock = now === undefined && sleep === undefined;
  const timestamps = useSharedClock ? sharedUserRoleCallTimestamps : [];
  const getNow = now ?? (() => Date.now());
  const wait = sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));

  return async () => {
    if (useSharedClock) {
      while (true) {
        const current = getNow();
        pruneExpiredTimestamps(timestamps, current);
        if (timestamps.length < USER_ROLE_MAX_CALLS_PER_WINDOW) {
          timestamps.push(current);
          return;
        }
        const earliest = timestamps[0]!;
        const waitMs = Math.max(1, USER_ROLE_WINDOW_MS - (current - earliest) + 1);
        await wait(waitMs);
      }
    }

    const current = getNow();
    pruneExpiredTimestamps(timestamps, current);
    if (timestamps.length >= USER_ROLE_MAX_CALLS_PER_WINDOW) {
      const earliest = timestamps[0]!;
      const waitMs = Math.max(0, USER_ROLE_WINDOW_MS - (current - earliest) + 1);
      if (waitMs > 0) await wait(waitMs);
      const after = getNow();
      pruneExpiredTimestamps(timestamps, after);
      if (timestamps.length >= USER_ROLE_MAX_CALLS_PER_WINDOW) {
        // Custom mock `sleep` without a synthetic clock may resolve without advancing `now()`.
        timestamps.shift();
      }
    }
    timestamps.push(getNow());
  };
}
