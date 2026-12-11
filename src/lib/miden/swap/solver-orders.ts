import { getBridgeConfigSnapshot, initBridgeConfig } from 'lib/remote-config/runtime';
import { getPrivateSwapOrdersEnabled } from 'lib/remote-config/values';
import { readCappedText, withRequestTimeout } from 'lib/remote-json';
import { isRecord } from 'lib/update/guards';

import { SOLVER_ORDER_MAX_BYTES } from './order-note-type';

/**
 * The client of the solver's Wallet Orders API. The API is on the origin of the document's `swap.etaUrl`, the same
 * service that gives the swap quote. It has no key.
 *
 * - `GET /v1/orders` tells if the solver takes orders now.
 * - `POST /v1/orders` sends the order note (`Note.serialize()`). The post is idempotent: a second post of the same
 *   note is the status check.
 *
 * Both calls hold no WASM lock: they are plain HTTP.
 */

/** The largest order note the API takes, in bytes. It lives with the pre-submit check that reads it. */
export { SOLVER_ORDER_MAX_BYTES };
/** The time limit of one request, its body read included. */
export const SOLVER_ORDERS_TIMEOUT_MS = 15_000;
/** The wait the API asks for when an answer that can be retried has no `Retry-After` header. */
export const DEFAULT_RETRY_AFTER_SECONDS = 2;
/** The longest `Retry-After` the wallet obeys. A larger value is cut to this one. */
const MAX_RETRY_AFTER_SECONDS = 3600;
/** The largest answer body the wallet reads. The API answers are small JSON objects. */
const MAX_ANSWER_BYTES = 64 * 1024;

export type OrdersOpenAnswer = { open: true } | { open: false; reason: string };

/** The states of an accepted order. `done`: filled or spent on chain, a reclaim included. */
export type SolverOrderState = 'live' | 'settling' | 'done';

/** The refusals that a second post of the same bytes cannot change. */
export type SolverOrderRefusal = 'invalid' | 'pair_not_traded' | 'too_large' | 'content_type';

export type PostOrderAnswer =
  /** HTTP 200: the solver has the order. */
  | { kind: 'accepted'; noteId: string; state: SolverOrderState }
  /**
   * The post did not get an answer the wallet can keep: 409 (`not_in_block`), 429, 503, 403, 408, 502, 504, an
   * unexpected status, a 400, 413, 415 or 422 without the API's own `error` body, a network failure, a timeout or a
   * body that is not the API's. Post again after `retryAfterSeconds`.
   */
  | { kind: 'retry'; status: number | null; reason: string; retryAfterSeconds: number; noteId?: string }
  /**
   * HTTP 400, 413, 415 or 422 with the API's own `error` value: the solver will never take these bytes. Do not post
   * them again.
   */
  | { kind: 'rejected'; status: number | null; error: SolverOrderRefusal; reason: string; noteId?: string };

const SOLVER_ORDER_STATES: readonly SolverOrderState[] = ['live', 'settling', 'done'];

const SOLVER_ORDER_REFUSALS: readonly SolverOrderRefusal[] = [
  'invalid',
  'pair_not_traded',
  'too_large',
  'content_type'
];

const isSolverOrderRefusal = (value: string | undefined): value is SolverOrderRefusal =>
  value !== undefined && SOLVER_ORDER_REFUSALS.some(refusal => refusal === value);

const isSolverOrderState = (value: unknown): value is SolverOrderState =>
  typeof value === 'string' && SOLVER_ORDER_STATES.some(state => state === value);

/**
 * The URL of the Wallet Orders API: `/v1/orders` on the origin of the document's `swap.etaUrl`. Null while no
 * document is accepted, while the document names no solver, or while its URL does not parse.
 */
export function solverOrdersUrl(): string | null {
  const etaUrl = getBridgeConfigSnapshot().config?.swap?.etaUrl;
  if (etaUrl === undefined) return null;
  try {
    return `${new URL(etaUrl).origin}/v1/orders`;
  } catch {
    return null;
  }
}

/**
 * The seconds in a `Retry-After` header: a count of seconds, or an HTTP date. Null when the header is absent or does
 * not parse. A value above one hour is cut to one hour.
 */
export function parseRetryAfter(header: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (header == null) return null;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Math.min(Number(text), MAX_RETRY_AFTER_SECONDS);
  // An HTTP date always ends in GMT. Other text is not parsed, because `Date.parse` takes many loose forms.
  if (!/ GMT$/.test(text)) return null;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(0, Math.ceil((at - nowMs) / 1000)), MAX_RETRY_AFTER_SECONDS);
}

/** The JSON body of an answer, or undefined when the body is empty or is not JSON. */
async function readJsonBody(response: Response): Promise<unknown> {
  let text: string | null;
  try {
    text = await readCappedText(response, MAX_ANSWER_BYTES);
  } catch {
    return undefined;
  }
  if (text === null || text.trim() === '') return undefined;
  try {
    const body: unknown = JSON.parse(text);
    return body;
  } catch {
    return undefined;
  }
}

const stringField = (body: unknown, key: string): string | undefined => {
  if (!isRecord(body)) return undefined;
  const value = body[key];
  return typeof value === 'string' ? value : undefined;
};

/**
 * Asks the solver if it takes orders now. Every failure (no solver in the document, no network, a timeout, a status
 * other than 200, a body that is not the API's) gives `{ open: false }` with a reason: `disabled` while the feature
 * is off, `unreachable` for the other failures.
 */
export async function fetchOrdersOpen(): Promise<OrdersOpenAnswer> {
  await initBridgeConfig();
  const url = getPrivateSwapOrdersEnabled() ? solverOrdersUrl() : null;
  if (url === null) return { open: false, reason: 'disabled' };
  try {
    return await withRequestTimeout(SOLVER_ORDERS_TIMEOUT_MS, async signal => {
      const response = await fetch(url, { method: 'GET', cache: 'no-store', signal });
      if (response.status !== 200) return { open: false, reason: 'unreachable' };
      const body = await readJsonBody(response);
      if (!isRecord(body)) return { open: false, reason: 'unreachable' };
      if (body.open === true) return { open: true };
      const reason = stringField(body, 'reason');
      if (body.open === false && reason !== undefined) return { open: false, reason };
      return { open: false, reason: 'unreachable' };
    });
  } catch {
    return { open: false, reason: 'unreachable' };
  }
}

/** Turns one HTTP answer of `POST /v1/orders` into a `PostOrderAnswer`. */
function readPostAnswer(status: number, retryAfter: number | null, body: unknown): PostOrderAnswer {
  const noteId = stringField(body, 'noteId');
  const error = stringField(body, 'error');
  const reason = stringField(body, 'reason');
  const withNoteId = noteId === undefined ? {} : { noteId };
  const retry = (why: string): PostOrderAnswer => ({
    kind: 'retry',
    status,
    reason: why,
    retryAfterSeconds: retryAfter ?? DEFAULT_RETRY_AFTER_SECONDS,
    ...withNoteId
  });
  const rejected = (refusal: SolverOrderRefusal, why: string): PostOrderAnswer => ({
    kind: 'rejected',
    status,
    error: refusal,
    reason: why,
    ...withNoteId
  });
  switch (status) {
    case 200: {
      const state = isRecord(body) ? body.state : undefined;
      if (noteId !== undefined && isSolverOrderState(state)) return { kind: 'accepted', noteId, state };
      return retry('bad_answer');
    }
    // A proxy, a CDN or a firewall in front of the solver can also answer 400, 413, 415 or 422. Only a body with the
    // API's own `error` value is a refusal; any other body gets a retry, so a private order is not cancelled for it.
    case 400:
      return isSolverOrderRefusal(error) ? rejected('invalid', reason ?? error) : retry(`http_${status}`);
    case 413:
      return isSolverOrderRefusal(error) ? rejected('too_large', reason ?? 'too_large') : retry(`http_${status}`);
    case 415:
      return isSolverOrderRefusal(error) ? rejected('content_type', reason ?? 'content_type') : retry(`http_${status}`);
    case 422:
      return isSolverOrderRefusal(error) ? rejected('pair_not_traded', reason ?? error) : retry(`http_${status}`);
    case 409:
    case 429:
    case 503:
      return retry(error ?? `http_${status}`);
    case 403:
    case 408:
    case 502:
    case 504:
      return retry(`http_${status}`);
    default:
      // A status the API does not name (a 404 before the API is deployed, a 500) is not a refusal of the order. The
      // wallet posts again later and does not cancel the order for it.
      return retry(`http_${status}`);
  }
}

/**
 * Posts the order note to the solver. The post is idempotent, so the same call is the status check of an accepted
 * order. It never throws: every failure is a `retry` or a `rejected` answer.
 */
export async function postOrderNote(bytes: Uint8Array): Promise<PostOrderAnswer> {
  if (bytes.byteLength > SOLVER_ORDER_MAX_BYTES) {
    return { kind: 'rejected', status: null, error: 'too_large', reason: 'too_large' };
  }
  await initBridgeConfig();
  const url = solverOrdersUrl();
  if (url === null) {
    return { kind: 'retry', status: null, reason: 'no_service', retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS };
  }
  try {
    return await withRequestTimeout(SOLVER_ORDERS_TIMEOUT_MS, async signal => {
      const response = await fetch(url, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/octet-stream' },
        // A copy on its own ArrayBuffer, which is the body type `fetch` takes.
        body: bytes.slice(),
        signal
      });
      const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
      const body = await readJsonBody(response);
      return readPostAnswer(response.status, retryAfter, body);
    });
  } catch (error) {
    const timedOut = error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      kind: 'retry',
      status: null,
      reason: timedOut ? 'timeout' : 'network',
      retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS
    };
  }
}
