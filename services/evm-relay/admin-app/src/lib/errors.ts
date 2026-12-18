// The errors of the dashboard API and the words that the page shows for them. No DOM access.

/**
 * `api`: the Worker answered with an ErrorBody. `network`: no answer. `shape`: an answer that the page cannot read.
 * `session`: the session ended (401, 403, or a redirect to a login page). This is the same for both sign-in providers.
 */
export type ErrorKind = 'api' | 'network' | 'shape' | 'session';

export interface ApiErrorInit {
  kind: ErrorKind;
  status?: number;
  code?: string;
  message?: string;
  retryAfter?: number;
  id?: string;
}

export class ApiError extends Error {
  readonly kind: ErrorKind;
  /** The HTTP status, or 0 when there was no answer. */
  readonly status: number;
  /** The `error` code of the ErrorBody, or an empty string. */
  readonly code: string;
  /** The `message` of the ErrorBody, or an empty string. */
  readonly detail: string;
  /** Whole seconds, or null. */
  readonly retryAfter: number | null;
  /** The job id of a `409 busy` answer, or null. */
  readonly id: string | null;

  constructor(init: ApiErrorInit) {
    super(init.message ?? init.code ?? init.kind);
    this.name = 'ApiError';
    this.kind = init.kind;
    this.status = init.status ?? 0;
    this.code = init.code ?? '';
    this.detail = init.message ?? '';
    this.retryAfter = init.retryAfter ?? null;
    this.id = init.id ?? null;
  }
}

/** True when the error means that the session ended: the page stops its reads and offers a new sign-in. */
export function isSessionError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.kind === 'session' || error.code === 'unauthorized' || error.code === 'forbidden';
}

export const SESSION_TEXT = 'Your session ended. Sign in again to continue.';

/**
 * Where the page sends the operator after the session ended. Both providers start a new sign-in at the dashboard:
 * Cloudflare Access catches the request, and the Worker sends a request with no Google session to its sign-in page.
 */
export const SIGN_IN_PATH = '/admin/';

/** The label of the action that starts a new sign-in after the session ended. */
export const SIGN_IN_LABEL = 'Sign in again';

export interface ErrorTextContext {
  minSwapUsd?: number;
  maxDeviationBps?: number;
}

/** The text of an error for the operator: what happened and what to do next. */
export function errorText(error: unknown, context: ErrorTextContext = {}): string {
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
    case 'email_failed':
      // The Worker's own sentence for an unknown failure is the same as the first sentence here: do not say it twice.
      return error.detail && error.detail !== 'The email was not sent.'
        ? `The email was not sent. ${error.detail}`
        : 'The email was not sent. Try again later.';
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
