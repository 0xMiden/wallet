export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(extraHeaders ?? {})
    }
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    const headers: Record<string, string> = {};
    if (typeof err.retryAfterSec === 'number' && err.retryAfterSec > 0) {
      headers['retry-after'] = String(Math.ceil(err.retryAfterSec));
    }
    return jsonResponse({ error: err.code, message: err.message }, err.status, headers);
  }
  return jsonResponse({ error: 'internal_error', message: 'Unexpected server error' }, 500);
}
