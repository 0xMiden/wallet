import { setTimeout as wait } from 'node:timers/promises';

const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;

function parseHttpDate(value) {
  if (value == null) return NaN;
  if (IMF_FIXDATE.test(value)) {
    const timestamp = Date.parse(value);
    return new Date(timestamp).toUTCString() === value ? timestamp : NaN;
  }
  if (RFC850_DATE.test(value)) return Date.parse(value);
  // RFC 9110 assigns UTC to the asctime form.
  return ASCTIME_DATE.test(value) ? Date.parse(`${value} GMT`) : NaN;
}

function retryAfterDelay(value, now) {
  if (value == null) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return Math.max(0, parseHttpDate(value) - now);
}

function advertisedDelay(response) {
  const serverDate = parseHttpDate(response.headers?.get('date'));
  const now = Number.isFinite(serverDate) ? serverDate : Date.now();
  const delay = retryAfterDelay(response.headers?.get('retry-after'), now);
  if (response.status === 429 || response.status === 403) {
    if (response.headers?.get('x-ratelimit-remaining') === '0') {
      const reset = response.headers.get('x-ratelimit-reset');
      if (!reset || !/^\d+$/.test(reset)) return Infinity;
      return Math.max(delay ?? 0, Number(reset) * 1000 - now);
    }
    return delay ?? (response.status === 429 ? 60_000 : Infinity);
  }
  return response.status >= 500 ? (delay ?? 0) : Infinity;
}

/**
 * @param {string | URL} url
 * @param {{ fetchImpl?: typeof fetch, headers?: HeadersInit, label: string,
 *   timeoutMs: number, delays: readonly number[], withDate?: boolean }} options
 */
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
