import { throwIfAborted } from 'lib/perps/lock';

export const USER_ROLE_WINDOW_MS = 15_000;
export const USER_ROLE_MAX_CALLS_PER_WINDOW = 2;

export function throwIfScanAborted(signal?: AbortSignal): void {
  throwIfAborted(signal, message => {
    const err = new Error(/abort/i.test(message) ? message : `Scan aborted: ${message}`);
    err.name = 'AbortError';
    return err;
  });
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfScanAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try {
        throwIfScanAborted(signal);
      } catch (err) {
        reject(err);
      }
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function awaitSleep(sleep: (ms: number) => Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  throwIfScanAborted(signal);
  if (!signal) {
    await sleep(ms);
    return;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      try {
        throwIfScanAborted(signal);
      } catch (err) {
        reject(err);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(ms), abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

const sharedUserRoleCallTimestamps: number[] = [];

/** Clears the shared Perps + Predictions $0 `userRole` sliding window for unit tests. */
export function resetUserRoleRateLimiterForTests(): void {
  sharedUserRoleCallTimestamps.length = 0;
}

function pruneExpiredTimestamps(timestamps: number[], nowMs: number): void {
  while (timestamps.length > 0 && (nowMs < timestamps[0]! || nowMs - timestamps[0]! >= USER_ROLE_WINDOW_MS)) {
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
  sleep?: (ms: number) => Promise<void>,
  signal?: AbortSignal
): () => Promise<void> {
  const useSharedClock = now === undefined && sleep === undefined;
  const timestamps = useSharedClock ? sharedUserRoleCallTimestamps : [];
  const getNow = now ?? (() => Date.now());
  const wait = sleep ?? (ms => defaultSleep(ms, signal));

  return async () => {
    throwIfScanAborted(signal);
    while (true) {
      const current = getNow();
      pruneExpiredTimestamps(timestamps, current);
      if (timestamps.length < USER_ROLE_MAX_CALLS_PER_WINDOW) {
        throwIfScanAborted(signal);
        timestamps.push(getNow());
        return;
      }
      const earliest = timestamps[0]!;
      const waitMs = Math.max(1, USER_ROLE_WINDOW_MS - (current - earliest) + 1);
      await awaitSleep(wait, waitMs, signal);
      throwIfScanAborted(signal);
      if (sleep !== undefined && getNow() <= current) {
        // Custom mock `sleep` without a synthetic clock may resolve without advancing `now()`.
        timestamps.shift();
      }
    }
  };
}
