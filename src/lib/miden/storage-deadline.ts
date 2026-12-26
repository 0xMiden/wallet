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
    const timer = setTimeout(() => {
      live = false;
      reject(new StorageTimeoutError(label, ms));
    }, ms);
    work(() => live)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}
