/**
 * The HTTP client of the release service (`services/private-bridge`). It uses the `fetch` of the realm on each platform,
 * as the other service clients do. It keeps no state, logs nothing, and does not try again itself: the caller uses
 * `canRetryRelease` and `ReleaseApiError.retryAfter`. An abort of the caller gives an `AbortError`.
 */
import { initBridgeConfig } from 'lib/remote-config/runtime';
import { getPrivateBridgeConfig } from 'lib/remote-config/values';
import { type JsonResponse, readCappedText, withRequestTimeout } from 'lib/remote-json';
import { throwIfAborted, toAbortError } from 'lib/shared/abort';
import { isRecord } from 'lib/update/guards';

import { RELEASE_ERROR_CODES, ReleaseApiError, ReleaseUnavailableError } from './errors';
import { isReleaseId, type JsonValue, parseReleaseState, type ReleaseBody, type ReleaseState } from './release';

/** A PUT can wait for the check of the notes in the service. */
export const RELEASE_TIMEOUT_MS = 30_000;
export const MAX_RELEASE_RESPONSE_BYTES = 16 * 1024;
/** The longest wait that the wallet takes from the service. */
export const MAX_RETRY_AFTER_SECONDS = 3600;

type ReleaseMethod = 'PUT' | 'GET' | 'DELETE';

export interface ReleaseRequestInit {
  method: ReleaseMethod;
  headers: Record<string, string>;
  body?: string;
  cache: 'no-store';
  credentials: 'omit';
  redirect: 'error';
  signal: AbortSignal;
}

export type ReleaseResponse = JsonResponse & { status: number; headers: { get(name: string): string | null } };
export type ReleaseFetch = (url: string, init: ReleaseRequestInit) => Promise<ReleaseResponse>;

export interface ReleaseClientOptions {
  /** Tests pass a stub. The default is the global `fetch`. */
  fetch?: ReleaseFetch;
  /**
   * The service that holds the release. The default is the one of the document. A wait can be longer than the life of a
   * document, so a caller with an open release can pass the URL that it stored.
   */
  baseUrl?: string;
  signal?: AbortSignal;
}

const defaultFetch: ReleaseFetch = (url, init) => fetch(url, init);

/** The JSON value of `text`, or undefined when it is not JSON. */
function parseJson(text: string | null): JsonValue | undefined {
  try {
    const value: JsonValue | undefined = text === null ? undefined : JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

/** A proxy in front of the service can answer with a body that is not JSON. The HTTP status still counts then. */
function apiError(response: ReleaseResponse, body: JsonValue | undefined): ReleaseApiError {
  const error = body !== undefined && isRecord(body) ? body.error : undefined;
  const code = RELEASE_ERROR_CODES.find(known => known === error) ?? 'unknown_error';
  const wait = response.headers.get('Retry-After')?.trim() ?? '';
  const retryAfter = /^\d+$/.test(wait) ? Math.min(Number(wait), MAX_RETRY_AFTER_SECONDS) : undefined;
  return new ReleaseApiError(code, response.status, retryAfter);
}

async function request(
  method: ReleaseMethod,
  id: string,
  release: ReleaseBody | undefined,
  options: ReleaseClientOptions
): Promise<JsonValue> {
  if (!isReleaseId(id)) throw new TypeError('private bridge: the release ID is not valid');
  const caller = options.signal;
  // A background path can run before startup reads the stored document. This does not wait for the network.
  if (options.baseUrl === undefined) await initBridgeConfig();
  const base = options.baseUrl ?? getPrivateBridgeConfig()?.baseUrl;
  if (base === undefined) throw new ReleaseUnavailableError('not_configured');
  throwIfAborted(caller);
  const body = release === undefined ? undefined : JSON.stringify(release);
  return withRequestTimeout(RELEASE_TIMEOUT_MS, async timeout => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    timeout.addEventListener('abort', abort);
    caller?.addEventListener('abort', abort);
    let response: ReleaseResponse;
    let text: string | null;
    try {
      response = await (options.fetch ?? defaultFetch)(`${base}/v1/releases/${id}`, {
        method,
        headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body }),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal
      });
      text = await readCappedText(response, MAX_RELEASE_RESPONSE_BYTES);
    } catch {
      // The cause is not kept: it can contain the URL, and the release ID in it is a secret.
      if (caller?.aborted) throw toAbortError(caller);
      throw new ReleaseUnavailableError(timeout.aborted ? 'timeout' : 'network');
    } finally {
      caller?.removeEventListener('abort', abort);
    }
    const value = parseJson(text);
    if (response.status < 200 || response.status > 299) throw apiError(response, value);
    if (value === undefined) throw new ReleaseUnavailableError('bad_response');
    return value;
  });
}

function stateOf(value: JsonValue): ReleaseState {
  const state = parseReleaseState(value);
  if (state === null) throw new ReleaseUnavailableError('bad_response');
  return state;
}

/**
 * Stores a release. The service answers the same ID and body with the current state, so repeat a request with an
 * unknown result with the stored ID and body. A different body for the ID gives the code `conflict`.
 */
export async function putRelease(
  id: string,
  body: ReleaseBody,
  options: ReleaseClientOptions = {}
): Promise<ReleaseState> {
  const state = stateOf(await request('PUT', id, body, options));
  if (state.releaseAt !== body.releaseAt) throw new ReleaseUnavailableError('bad_response');
  return state;
}

/** Reads the state. The service forgets a final release after 24 hours, and then gives the code `not_found`. */
export async function getRelease(id: string, options: ReleaseClientOptions = {}): Promise<ReleaseState> {
  return stateOf(await request('GET', id, undefined, options));
}

/** Cancels a release. After the release starts, the service gives the code `not_cancellable`. */
export async function cancelRelease(id: string, options: ReleaseClientOptions = {}): Promise<void> {
  const value = await request('DELETE', id, undefined, options);
  if (!isRecord(value) || value.status !== 'cancelled') throw new ReleaseUnavailableError('bad_response');
}
