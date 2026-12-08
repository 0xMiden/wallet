const localQueues = new Map<string, Promise<void>>();
let webLocksDisabled = false;

export function __resetWebLocksSupportForTests(): void {
  webLocksDisabled = false;
  localQueues.clear();
}

export function throwIfAborted(signal?: AbortSignal, toError?: (message: string) => Error): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : 'Operation aborted';
  if (toError) {
    throw toError(message);
  }
  const err = new Error(message);
  err.name = 'AbortError';
  throw err;
}

/**
 * Links an optional outer `AbortSignal` with an inner lock `AbortSignal` without using `AbortSignal.any`
 * (unsupported on iOS < 17.4). Neither source signal is mutated; listeners are cleaned up on settlement.
 */
export function withLinkedSignal<T>(
  outerSignal: AbortSignal | undefined,
  innerSignal: AbortSignal,
  fn: (linkedSignal: AbortSignal) => Promise<T>
): Promise<T> {
  if (!outerSignal) return fn(innerSignal);
  const controller = new AbortController();
  const abortFrom = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };
  if (outerSignal.aborted) abortFrom(outerSignal);
  if (innerSignal.aborted) abortFrom(innerSignal);
  const onOuterAbort = () => abortFrom(outerSignal);
  const onInnerAbort = () => abortFrom(innerSignal);
  if (!controller.signal.aborted) {
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    innerSignal.addEventListener('abort', onInnerAbort, { once: true });
  }
  return (async () => {
    try {
      return await fn(controller.signal);
    } finally {
      outerSignal.removeEventListener('abort', onOuterAbort);
      innerSignal.removeEventListener('abort', onInnerAbort);
    }
  })();
}

function isWebLockUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name: unknown }).name) : '';
  return name === 'SecurityError' || name === 'NotSupportedError' || name === 'TypeError';
}

async function runInLocalQueue<T>(key: string, fn: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const prev = localQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  localQueues.set(key, chained);

  const controller = new AbortController();
  const timeoutError = () => new Error(`Perps lock "${key}" timed out after ${timeoutMs}ms`);
  const deadline = Date.now() + timeoutMs;

  const cleanup = () => {
    release();
    if (localQueues.get(key) === chained) {
      localQueues.delete(key);
    }
  };

  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      prev,
      new Promise<never>((_, reject) => {
        waitTimer = setTimeout(
          () => {
            reject(timeoutError());
          },
          Math.max(0, deadline - Date.now())
        );
      })
    ]);
  } catch (err) {
    void prev.finally(cleanup);
    throw err;
  } finally {
    if (waitTimer !== null) clearTimeout(waitTimer);
  }

  let fnPromise: Promise<T>;
  try {
    fnPromise = Promise.resolve(fn(controller.signal));
  } catch (err) {
    fnPromise = Promise.reject(err);
  }
  void fnPromise.finally(cleanup).catch(() => undefined);

  let runTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      fnPromise,
      new Promise<never>((_, reject) => {
        runTimer = setTimeout(
          () => {
            const err = timeoutError();
            controller.abort(err);
            reject(err);
          },
          Math.max(0, deadline - Date.now())
        );
      })
    ]);
  } finally {
    if (runTimer !== null) clearTimeout(runTimer);
  }
}

/**
 * Acquires a per-key mutually exclusive execution slot. Uses browser Web Locks when available,
 * automatically falling back to an in-process FIFO queue when WKWebView throws `SecurityError`.
 */
export async function withPerpsMutex<T>(
  key: string,
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 15_000
): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator?.locks : undefined;
  if (webLocksDisabled || !locks || typeof locks.request !== 'function') {
    return runInLocalQueue(key, fn, timeoutMs);
  }

  const timeoutError = () => new Error(`Perps lock "${key}" timed out after ${timeoutMs}ms`);
  const controller = new AbortController();
  let entered = false;
  let timedOut = false;
  let rejectTimeout!: (err: Error) => void;
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    const err = timeoutError();
    controller.abort(err);
    rejectTimeout(err);
  }, timeoutMs);

  const requestPromise = (async (): Promise<T> => {
    let result!: T;
    await locks.request(key, { signal: controller.signal }, async () => {
      if (timedOut || controller.signal.aborted) {
        throw timeoutError();
      }
      entered = true;
      result = await fn(controller.signal);
    });
    return result;
  })();

  void requestPromise.catch(() => undefined);

  try {
    return await Promise.race([requestPromise, timeoutPromise]);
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
