// The errors of the dashboard API and the words that the page shows for them. No DOM access.

/**
 * @typedef {'api' | 'network' | 'shape' | 'session'} ErrorKind
 * `api`: the Worker answered with an ErrorBody. `network`: no answer. `shape`: an answer that the page cannot read.
 * `session`: the Access session ended (401, 403, or a redirect to the login page).
 */

export class ApiError extends Error {
  /**
   * @param {{ kind: ErrorKind, status?: number, code?: string, message?: string, retryAfter?: number, id?: string }}
   *   init
   */
  constructor(init) {
    super(init.message ?? init.code ?? init.kind);
    this.name = 'ApiError';
    /** @type {ErrorKind} */
    this.kind = init.kind;
    this.status = init.status ?? 0;
    this.code = init.code ?? '';
    this.detail = init.message ?? '';
    this.retryAfter = init.retryAfter ?? null;
    this.id = init.id ?? null;
  }
}

/** @param {unknown} error */
export function isSessionError(error) {
  if (!(error instanceof ApiError)) return false;
  return error.kind === 'session' || error.code === 'unauthorized' || error.code === 'forbidden';
}

export const SESSION_TEXT = 'Your session ended. Reload the page to sign in again.';

/**
 * The text of an error for the operator: what happened and what to do next.
 * @param {unknown} error
 * @param {{ minSwapUsd?: number, maxDeviationBps?: number }} [context]
 * @returns {string}
 */
export function errorText(error, context = {}) {
  if (!(error instanceof ApiError)) return 'Something failed in the page. Reload the page and try again.';
  if (isSessionError(error)) return SESSION_TEXT;
  switch (error.kind) {
    case 'network':
      return 'The Worker did not answer. Check your connection and try again.';
    case 'shape':
      return 'The Worker sent an answer that this page cannot read. Reload the page to get the current version.';
    default:
      break;
  }
  switch (error.code) {
    case 'busy':
      return 'A transaction of this rebalance is still pending. The page follows it.';
    case 'quote_changed':
      return 'The price moved after the quote. Check the new quote, then confirm again.';
    case 'price_check_failed': {
      const limit = context.maxDeviationBps ? ` by more than ${context.maxDeviationBps / 100}%` : '';
      return `The pool pays less than the reference price${limit}. Try a smaller amount, or try again later.`;
    }
    case 'amount_too_low':
      return `The amount is under the minimum of ${context.minSwapUsd ?? 5} USD.`;
    case 'insufficient_balance':
      return 'The relayer does not hold this amount now. Lower the amount.';
    case 'swap_unavailable':
      return 'Rebalance is not available for this token on this chain.';
    case 'no_route':
      return 'Uniswap has no pool for this token and the native coin. Top up the relayer by hand.';
    case 'rate_limited':
      return error.retryAfter
        ? `Too many requests. Try again in ${error.retryAfter} s.`
        : 'Too many requests. Try again in a minute.';
    case 'rpc_unavailable':
      return 'The chain’s RPC did not answer. Try again in a minute.';
    case 'price_unavailable':
      return 'No price source answered, so the Worker cannot check the quote. Try again in a minute.';
    case 'relayer_unfunded':
      return 'The relayer has too little gas to send this transaction. Top up the relayer by hand.';
    case 'not_found':
      return 'The Worker does not know this request. Reload the page.';
    case 'unsupported_chain':
      return 'The Worker does not serve this chain now. Reload the page to see the chains that it serves.';
    case 'invalid_request':
      return error.detail ? `The Worker refused the request: ${error.detail}` : 'The Worker refused the request.';
    case 'service_unavailable':
    case 'internal_error':
      return 'The Worker failed to answer. Try again in a minute.';
    default:
      return error.detail
        ? `The Worker answered ${error.status} ${error.code}: ${error.detail}`
        : `The Worker answered ${error.status} ${error.code}.`;
  }
}
