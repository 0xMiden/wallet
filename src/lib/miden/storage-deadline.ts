import { setRunningTimeout } from 'lib/mobile/background-time';

/** Default running-time deadline for one storage operation that can lose its native reply (#2518). */
export const DEFAULT_STORAGE_DEADLINE_MS = 10_000;

export class StorageTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`Storage work "${label}" timed out after ${ms}ms`);
    this.name = 'StorageTimeoutError';
  }
}

/**
 * Runs work that waits for storage, and rejects with a `StorageTimeoutError` when it takes more than `ms`.
 *
 * On iOS and Android, the reply of a native storage call can be lost, and its promise then never settles (#2518).
 * The work is abandoned, not cancelled: a slow reply can still continue it. `isLive` is false from that time, so
 * the work must check it after each wait and before each side effect.
 */
export function withStorageDeadline<T>(
  work: (isLive: () => boolean) => Promise<T>,
  label: string,
  ms: number
): Promise<T> {
  let live = true;
  return new Promise<T>((resolve, reject) => {
    const cancelTimer = setRunningTimeout(() => {
      live = false;
      reject(new StorageTimeoutError(label, ms));
    }, ms);
    let pending: Promise<T>;
    try {
      pending = work(() => live);
    } catch (error) {
      cancelTimer();
      reject(error);
      return;
    }
    pending.then(
      value => {
        cancelTimer();
        resolve(value);
      },
      error => {
        cancelTimer();
        reject(error);
      }
    );
  });
}
