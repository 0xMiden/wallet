import type { ErrorCode } from './types';

/** An error that maps to one API error response. The message is fixed text: it contains no data of a release. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly headers: Record<string, string>;

  constructor(status: number, code: ErrorCode, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

/** The seconds that a refused caller waits. */
const RETRY_AFTER_S = '60';

export const invalidRequest = (message: string): ApiError => new ApiError(400, 'invalid_request', message);
export const originNotAllowed = (message: string): ApiError => new ApiError(403, 'origin_not_allowed', message);
export const notFound = (): ApiError => new ApiError(404, 'not_found', 'The route or the release does not exist.');
export const methodNotAllowed = (allow: string): ApiError =>
  new ApiError(405, 'method_not_allowed', `The route allows only: ${allow}.`, { Allow: allow });
export const conflict = (): ApiError => new ApiError(409, 'conflict', 'A different release has this ID.');
export const notCancellable = (): ApiError =>
  new ApiError(409, 'not_cancellable', 'The release started or is final. It cannot be cancelled.');
export const tooLarge = (): ApiError => new ApiError(413, 'payload_too_large', 'The request body is too large.');
export const rateLimited = (): ApiError =>
  new ApiError(429, 'rate_limited', 'Too many requests. Try again later.', { 'Retry-After': RETRY_AFTER_S });
export const internalError = (): ApiError => new ApiError(500, 'internal_error', 'The request failed.');
export const notConfigured = (): ApiError => new ApiError(503, 'service_unavailable', 'The service is not configured.');
