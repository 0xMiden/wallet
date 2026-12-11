/**
 * The backoff of one relay submit (`submit.ts`): which failures can pass with time, and how long the submitter waits
 * before it tries again. The module is pure: it reads no clock and starts no timer.
 */
import { RelayApiError, RelayStillPendingError, RelayUnavailableError, RelayUnknownOutcomeError } from './errors';

/** The most tries of one relay submit, the first try included. */
export const RELAY_RETRY_ATTEMPTS = 10;
/** The wait before the first retry. Each retry doubles the wait, up to `RELAY_RETRY_MAX_DELAY_MS`. */
export const RELAY_RETRY_BASE_DELAY_MS = 5_000;
/** The longest wait between two tries, unless the relay asks for a longer one (`retryAfter`). */
export const RELAY_RETRY_MAX_DELAY_MS = 60_000;
/** The longest `retryAfter` that the series waits for. A longer one ends the series, and the failure shows. */
export const RELAY_RETRY_MAX_RETRY_AFTER_MS = 5 * 60_000;

/** The most links of a cause chain that `passingRelayFailureOf` reads. */
const MAX_CAUSE_LINKS = 16;

/**
 * The first relay service error (`RelayApiError`, `RelayUnavailableError`) in the cause chain of `error`, the error
 * itself included. viem keeps a provider error as a `cause`. The walk stops at a job that can still execute
 * (`RelayUnknownOutcomeError`, `RelayStillPendingError`): its cause tells nothing about a new try. It also stops after
 * 16 links and at a link that it already read.
 */
export function relayServiceErrorOf(error: unknown): RelayApiError | RelayUnavailableError | undefined {
  const seen = new Set<unknown>();
  let link: unknown = error;
  while (link !== null && typeof link === 'object' && !seen.has(link) && seen.size < MAX_CAUSE_LINKS) {
    if (link instanceof RelayUnknownOutcomeError || link instanceof RelayStillPendingError) return undefined;
    if (link instanceof RelayApiError || link instanceof RelayUnavailableError) return link;
    seen.add(link);
    link = Reflect.get(link, 'cause');
  }
  return undefined;
}

/** True for an error code of the relay that can pass with time. */
function isPassingCode(failure: RelayApiError): boolean {
  switch (failure.code) {
    case 'relayer_unfunded':
    case 'busy':
    case 'rate_limited':
    case 'rpc_unavailable':
    case 'service_unavailable':
    case 'price_unavailable':
    case 'internal_error':
      return true;
    case 'unknown_error':
      // A code from a newer service: its status tells a passing failure from a refusal.
      return failure.status === 429 || failure.status >= 500;
    default:
      return false;
  }
}

/**
 * The relay failure in the cause chain of `error` that can pass with time, or undefined. Passing failures: no answer
 * (a network failure, a timeout, an answer that does not parse), and the codes `relayer_unfunded`, `busy`,
 * `rate_limited`, `rpc_unavailable`, `service_unavailable`, `price_unavailable`, `internal_error`, and a code that
 * this build does not know with a status of 429 or 5xx. A missing base URL (`not_configured`) and every other code
 * cannot pass with time.
 */
export function passingRelayFailureOf(error: unknown): RelayApiError | RelayUnavailableError | undefined {
  const failure = relayServiceErrorOf(error);
  if (failure === undefined) return undefined;
  if (failure instanceof RelayUnavailableError) return failure.reason === 'not_configured' ? undefined : failure;
  return isPassingCode(failure) ? failure : undefined;
}

/** The wait before retry `retry` without a `retryAfter`: 5 s, 10 s, 20 s, 40 s, then 60 s. */
export function relayBackoffMs(retry: number): number {
  return Math.min(RELAY_RETRY_BASE_DELAY_MS * 2 ** (retry - 1), RELAY_RETRY_MAX_DELAY_MS);
}

/**
 * The wait in ms before retry `retry` (1 is the first retry, the second try) after `error`, or null when the submit
 * must not try again: the error cannot pass with time, the series used its `RELAY_RETRY_ATTEMPTS` tries, or the relay
 * asks for a wait longer than `RELAY_RETRY_MAX_RETRY_AFTER_MS`. The wait is never shorter than the `retryAfter` of
 * the relay.
 */
export function relayRetryDelayMs(retry: number, error: unknown): number | null {
  if (!Number.isSafeInteger(retry) || retry < 1 || retry >= RELAY_RETRY_ATTEMPTS) return null;
  const failure = passingRelayFailureOf(error);
  if (failure === undefined) return null;
  const retryAfterMs =
    failure instanceof RelayApiError && failure.retryAfter !== undefined ? failure.retryAfter * 1000 : 0;
  if (retryAfterMs > RELAY_RETRY_MAX_RETRY_AFTER_MS) return null;
  return Math.max(relayBackoffMs(retry), retryAfterMs);
}

/** The retries of one submit. All tries of the submit share one series. */
export interface RelayRetrySeries {
  /** The wait before the next try after `error`, or null: the submit stops and gives the error to the caller. */
  next(error: unknown): number | null;
}

export function createRelayRetrySeries(): RelayRetrySeries {
  let retries = 0;
  return {
    next(error) {
      const delay = relayRetryDelayMs(retries + 1, error);
      if (delay !== null) retries += 1;
      return delay;
    }
  };
}
