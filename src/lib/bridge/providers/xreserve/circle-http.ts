// Adapted from bridge-portal@cb52c470 src/bridge/providers/xreserve/circle-http.server.ts (MIT).
import { fetchBoundedJson } from 'lib/remote-json';

export class CircleStatusUnavailableError extends Error {
  constructor(readonly status?: number) {
    super(status === undefined ? 'Circle status unavailable' : `Circle status unavailable: HTTP ${status}`);
    this.name = 'CircleStatusUnavailableError';
  }
}

export async function getCircleJson(url: string, timeoutMs: number): Promise<unknown> {
  let status: number | undefined;
  try {
    return await fetchBoundedJson(
      async (endpoint, init) => {
        const response = await fetch(endpoint, { ...init, redirect: 'error' });
        if (!response.ok) status = response.status;
        return response;
      },
      url,
      { maxBytes: 262144, timeoutMs }
    );
  } catch {
    throw new CircleStatusUnavailableError(status);
  }
}

/** Public configured Circle endpoints only; no portal deployment, credentials or raw provider diagnostics. */
export async function postCircleJson(
  url: string,
  body: unknown,
  timeoutMs = 15000,
  signal?: AbortSignal
): Promise<unknown> {
  signal?.throwIfAborted();
  const controller = signal ? new AbortController() : undefined;
  const onAbort = () => controller?.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let cleanupTimeout: (() => void) | undefined;
  try {
    const result = await fetchBoundedJson(
      (endpoint, init) => {
        let fetchSignal = init.signal;
        if (controller) {
          fetchSignal = controller.signal;
          const onTimeout = () => controller.abort(init.signal.reason);
          if (init.signal.aborted) controller.abort(init.signal.reason);
          else {
            init.signal.addEventListener('abort', onTimeout, { once: true });
            cleanupTimeout = () => init.signal.removeEventListener('abort', onTimeout);
          }
        }
        return fetch(endpoint, {
          ...init,
          signal: fetchSignal,
          method: 'POST',
          redirect: 'error',
          headers: { ...init.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
      },
      url,
      { maxBytes: 262144, timeoutMs }
    );
    signal?.throwIfAborted();
    return result;
  } catch {
    if (signal?.aborted) throw signal.reason;
    throw new Error('Circle request unavailable');
  } finally {
    cleanupTimeout?.();
    signal?.removeEventListener('abort', onAbort);
  }
}
