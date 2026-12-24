// The client of the release Worker. `README.md` defines the API.
import crypto from 'node:crypto';

const FINAL_STATUSES = new Set(['released', 'failed', 'cancelled']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_FAILED_READS = 10;

/**
 * @typedef {object} ReleaseBody
 * @property {string} note The private note in hex.
 * @property {string} burn The burn note in hex.
 * @property {string} sponsorship The fee sponsorship note in hex.
 * @property {{ commitment: string, felts: string[] }[]} attachments
 * @property {number} releaseAt A time in milliseconds.
 */

/**
 * @typedef {object} ReleaseState
 * @property {string} status
 * @property {number} releaseAt
 * @property {string} [failure]
 */

/** An answer of the Worker that is not a success. */
export class ReleaseError extends Error {
  /**
   * @param {number} httpStatus
   * @param {string} code
   * @param {string} message
   */
  constructor(httpStatus, code, message) {
    super(`${httpStatus} ${code}: ${message}`);
    this.name = 'ReleaseError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

/** Makes the secret ID of a release: 32 random bytes in lowercase hex. */
export const newReleaseId = () => crypto.randomBytes(32).toString('hex');

/** @param {string} status */
export const isFinal = status => FINAL_STATUSES.has(status);

/** @param {number} ms */
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Reads the URL of the Worker from the environment. */
export function workerUrl() {
  const { PRIVATE_BRIDGE_URL: url } = process.env;
  if (!url) throw new Error('Set PRIVATE_BRIDGE_URL.');
  return url;
}

/**
 * Makes the client.
 * @param {string} url
 * @param {(text: string, headers: Headers) => void} [onResponse]
 *   `onResponse` receives the text of each answer. The failure check uses it to look for private data.
 */
export function makeReleaseClient(url, onResponse) {
  const base = new URL(url);
  // The body contains the note details, so only a local Worker can use HTTP.
  if (base.protocol !== 'https:' && !LOCAL_HOSTS.has(base.hostname)) throw new Error('Use HTTPS for a remote Worker.');

  /**
   * Sends one request and gives the raw answer. It does not throw for an error status.
   * @param {string} method
   * @param {string} path
   * @param {{ body?: string, origin?: string }} [options] Without `origin`, the request has no Origin header.
   */
  async function raw(method, path, { body, origin } = {}) {
    const headers = new Headers();
    if (origin !== undefined) headers.set('origin', origin);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await fetch(new URL(path, base), {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const text = await response.text();
    onResponse?.(text, response.headers);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // The caller sees `json: null` and the HTTP status.
    }
    return { status: response.status, json, text };
  }

  /**
   * Sends one request and throws a `ReleaseError` for an error status.
   * @param {string} method
   * @param {string} path
   * @param {string} [body]
   */
  async function call(method, path, body) {
    const { status, json } = await raw(method, path, { body });
    if (status >= 200 && status < 300 && json !== null) return { httpStatus: status, ...json };
    throw new ReleaseError(status, json?.error ?? 'no_code', json?.message ?? 'The answer is not the expected JSON.');
  }

  const pathOf = id => `/v1/releases/${id}`;

  const client = {
    raw,
    health: () => call('GET', '/healthz'),
    /**
     * @param {string} id
     * @param {ReleaseBody} body
     */
    put: (id, body) => call('PUT', pathOf(id), JSON.stringify(body)),
    /** @param {string} id */
    get: id => call('GET', pathOf(id)),
    /** @param {string} id */
    cancel: id => call('DELETE', pathOf(id)),
    /**
     * Polls until the status is final. A short outage of the Worker does not stop the wait.
     * @param {string} id
     * @param {{ timeoutMs: number, intervalMs?: number, onChange?: (state: ReleaseState) => void }} options
     * @returns {Promise<ReleaseState>} The final state, or the last state when the time is over.
     */
    async waitForFinal(id, { timeoutMs, intervalMs = 3_000, onChange }) {
      const end = Date.now() + timeoutMs;
      let last = null;
      let failedReads = 0;
      while (true) {
        try {
          const state = await client.get(id);
          failedReads = 0;
          if (state.status !== last?.status) onChange?.(state);
          last = state;
        } catch (error) {
          const permanent = error instanceof ReleaseError && error.httpStatus < 500 && error.httpStatus !== 429;
          failedReads += 1;
          if (permanent || failedReads > MAX_FAILED_READS) throw error;
        }
        if (last && isFinal(last.status)) return last;
        if (Date.now() >= end) {
          if (last) return last;
          throw new Error('The Worker gave no status in time.');
        }
        await sleep(intervalMs);
      }
    }
  };
  return client;
}
