import { setTimeout as wait } from 'node:timers/promises';

function advertisedDelay(response) {
  const retryAfter = response.headers?.get('retry-after');
  const delay = retryAfter == null ? undefined : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Infinity;
  if (response.status === 429 || response.status === 403) {
    if (response.headers?.get('x-ratelimit-remaining') === '0') {
      const reset = response.headers.get('x-ratelimit-reset');
      if (!reset || !/^\d+$/.test(reset)) return Infinity;
      const serverDate = Date.parse(response.headers.get('date') ?? '');
      const now = Number.isFinite(serverDate) ? serverDate : Date.now();
      return Math.max(delay ?? 0, Number(reset) * 1000 - now);
    }
    return delay ?? (response.status === 429 ? 60_000 : Infinity);
  }
  return response.status >= 500 ? (delay ?? 0) : Infinity;
}

export async function readMainnetJson(url, { fetchImpl = fetch, headers, label, timeoutMs, delays, withDate = false }) {
  const largestDelay = Math.max(0, ...delays);
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) {
        const body = await response.json();
        if (!withDate) return body;
        const date = Date.parse(response.headers?.get('date') ?? '');
        if (!Number.isSafeInteger(date)) throw new Error(`${label} response has no server date`);
        return { body, date };
      }
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`${label} returned invalid JSON`, { cause: error });
      if (!(error instanceof TypeError || error?.name === 'AbortError' || error?.name === 'TimeoutError')) throw error;
      if (attempt === delays.length) throw new Error(`${label} transport failed`, { cause: error });
    }
    const minimumDelay = response?.ok || !response ? 0 : advertisedDelay(response);
    if (!Number.isFinite(minimumDelay) || minimumDelay > largestDelay || attempt === delays.length) {
      throw new Error(`${label} failed: HTTP ${response.status}`);
    }
    await wait(Math.max(delays[attempt], minimumDelay));
  }
}
