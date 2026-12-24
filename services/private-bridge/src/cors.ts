// The CORS rules. They are the same as in services/evm-relay, but for PUT and DELETE. They stop other web pages only: a
// program that is not a browser can send any Origin header, or none.
import { notConfigured, originNotAllowed } from './errors';
import { NO_STORE } from './http';

const PREFLIGHT_METHODS: ReadonlySet<string> = new Set(['GET', 'PUT', 'DELETE']);
const PREFLIGHT_HEADERS: ReadonlySet<string> = new Set(['content-type']);

/** The exact allowed origins of the JSON array ALLOWED_ORIGINS. A wildcard is a configuration error. */
function parseOrigins(allowedOrigins: string | undefined): ReadonlySet<string> {
  let values: unknown;
  try {
    values = JSON.parse(allowedOrigins ?? '[]');
  } catch {
    throw notConfigured();
  }
  if (!Array.isArray(values)) throw notConfigured();
  const origins = new Set<string>();
  values.forEach((value: unknown) => {
    if (typeof value !== 'string' || !value || value.includes('*')) throw notConfigured();
    origins.add(value);
  });
  return origins;
}

/** Give the origin of the request. Null means that it has none: the browser sends no Origin with an extension GET. */
export function requireOrigin(request: Request, allowedOrigins: string | undefined): string | null {
  const origins = parseOrigins(allowedOrigins);
  const origin = request.headers.get('Origin');
  if (origin !== null && !origins.has(origin)) throw originNotAllowed('The origin is not allowed.');
  return origin;
}

/** Add the CORS headers for an allowed origin, or only Vary for a request with no origin. */
export function withCors(response: Response, origin: string | null): Response {
  const headers = new Headers(response.headers);
  headers.set('Vary', 'Origin');
  if (origin !== null) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Expose-Headers', 'Retry-After');
  }
  return new Response(response.body, { status: response.status, headers });
}

/** Answer a CORS preflight. Allow only the methods and headers that the API uses. */
export function preflight(request: Request): Response {
  const method = request.headers.get('Access-Control-Request-Method') ?? '';
  const requested = (request.headers.get('Access-Control-Request-Headers') ?? '')
    .split(',')
    .map(name => name.trim().toLowerCase())
    .filter(name => name.length > 0);
  if (!PREFLIGHT_METHODS.has(method) || requested.some(name => !PREFLIGHT_HEADERS.has(name))) {
    throw originNotAllowed('The preflight asks for a method or header that the API does not allow.');
  }
  return new Response(null, {
    status: 204,
    headers: {
      ...NO_STORE,
      'Access-Control-Allow-Methods': [...PREFLIGHT_METHODS].join(', '),
      'Access-Control-Allow-Headers': [...PREFLIGHT_HEADERS].join(', '),
      'Access-Control-Max-Age': '600'
    }
  });
}
