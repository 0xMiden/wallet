import { classifyHyperliquidError, PerpsError } from './errors';

export interface PostPerpsJsonOptions {
  timeoutMs?: number;
  retryable?: boolean;
  maxAttempts?: number;
  baseBackoffMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onBeforeFetch?: () => void;
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PerpsError('NETWORK', 'perpsErrorNetwork', 'Request aborted', true));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PerpsError('NETWORK', 'perpsErrorNetwork', 'Request aborted', true));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}

/**
 * Sends a JSON POST without `AbortSignal.any` (iOS < 17.4 safe). Only retries idempotent read requests
 * when `retryable === true`; write posts MUST pass `retryable: false` and reconcile via `cloid`.
 */
export async function postPerpsJson<T>(url: string, body: unknown, opts: PostPerpsJsonOptions = {}): Promise<T> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new PerpsError('NETWORK', 'perpsErrorNetwork', 'fetch is unavailable', true);
  }

  const timeoutMs = opts.timeoutMs ?? 12_000;
  const maxAttempts = opts.retryable ? (opts.maxAttempts ?? 3) : 1;
  const baseBackoffMs = opts.baseBackoffMs ?? 250;

  let lastError: PerpsError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (opts.signal?.aborted) {
      throw new PerpsError('NETWORK', 'perpsErrorNetwork', 'Request aborted', true);
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onExternalAbort = () => {
      controller.abort();
    };
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const serializedBody = JSON.stringify(body);
      if (opts.signal?.aborted) {
        throw new PerpsError('NETWORK', 'perpsErrorNetwork', 'Request aborted', true);
      }
      opts.onBeforeFetch?.();
      const response = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: serializedBody,
        signal: controller.signal
      });

      const rawText = await response.text();
      if (!response.ok) {
        const msg = rawText ? `HTTP ${response.status}: ${rawText}` : `HTTP ${response.status}`;
        const err = classifyHyperliquidError(msg);
        if (opts.retryable && isRetryableStatus(response.status) && attempt + 1 < maxAttempts) {
          lastError = err;
          await waitMs(baseBackoffMs * 2 ** attempt, opts.signal);
          continue;
        }
        throw err;
      }

      return (rawText ? JSON.parse(rawText) : null) as T;
    } catch (err) {
      if (err instanceof PerpsError) {
        throw err;
      }
      const message = timedOut
        ? `Request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);
      const classified = classifyHyperliquidError(message);
      if (opts.retryable && classified.retryable && attempt + 1 < maxAttempts && !opts.signal?.aborted) {
        lastError = classified;
        await waitMs(baseBackoffMs * 2 ** attempt, opts.signal);
        continue;
      }
      throw classified;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  throw lastError ?? new PerpsError('NETWORK', 'perpsErrorNetwork', 'Request failed after retries', true);
}
