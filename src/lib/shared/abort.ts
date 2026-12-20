/**
 * Returns true when `error` is an `Error` or `DOMException` carrying the standard `AbortError` name.
 */
export function isAbortError(error: unknown): boolean {
  return (error instanceof Error || error instanceof DOMException) && error.name === 'AbortError';
}

/**
 * Builds a normalized `AbortError` preserving any string or `Error` reason from `signal`.
 */
export function toAbortError(signal?: AbortSignal, toError?: (message: string) => Error): Error {
  const reason = signal?.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : 'Operation aborted';
  if (toError) {
    return toError(message);
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Throws immediately if `signal` has already been aborted.
 */
export function throwIfAborted(signal?: AbortSignal, toError?: (message: string) => Error): void {
  if (!signal?.aborted) return;
  throw toAbortError(signal, toError);
}

/**
 * Awaits `promise` while aborting immediately when `signal` fires, leaving `promise` intact for sibling readers.
 */
export function awaitWithAbort<T>(
  promise: Promise<T> | T,
  signal?: AbortSignal,
  toError?: (message: string) => Error
): Promise<T> {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) {
    void Promise.resolve(promise).catch(() => {});
    return Promise.reject(toAbortError(signal, toError));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toAbortError(signal, toError));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}
