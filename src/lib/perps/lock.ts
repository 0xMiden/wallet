const localQueues = new Map<string, Promise<void>>();
let webLocksDisabled = false;

export function __resetWebLocksSupportForTests(): void {
  webLocksDisabled = false;
  localQueues.clear();
}

function isWebLockUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name: unknown }).name) : '';
  return name === 'SecurityError' || name === 'NotSupportedError' || name === 'TypeError';
}

async function runInLocalQueue<T>(key: string, fn: () => Promise<T>, timeoutMs: number): Promise<T> {
  const prev = localQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  localQueues.set(key, chained);

  await prev;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Perps lock "${key}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      fn().then(resolve, reject);
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
    release();
    if (localQueues.get(key) === chained) {
      localQueues.delete(key);
    }
  }
}

/**
 * Acquires a per-key mutually exclusive execution slot. Uses browser Web Locks when available,
 * automatically falling back to an in-process FIFO queue when WKWebView throws `SecurityError`.
 */
export async function withPerpsMutex<T>(key: string, fn: () => Promise<T>, timeoutMs = 15_000): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator?.locks : undefined;
  if (webLocksDisabled || !locks || typeof locks.request !== 'function') {
    return runInLocalQueue(key, fn, timeoutMs);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Perps lock "${key}" timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  let entered = false;
  let result!: T;
  try {
    await locks.request(key, { signal: controller.signal }, async () => {
      entered = true;
      result = await fn();
    });
    return result;
  } catch (err) {
    if (!entered && isWebLockUnsupportedError(err)) {
      webLocksDisabled = true;
      clearTimeout(timer);
      return runInLocalQueue(key, fn, timeoutMs);
    }
    if (controller.signal.aborted) {
      throw new Error(`Perps lock "${key}" timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
