// The gate of the operator dashboard (`/admin`): the Access check, the write protection, the router of the dashboard
// API and the static files of the page. index.ts sends each `/admin` path here before the CORS gate of the public API,
// because the page calls its API from its own origin, which ALLOWED_ORIGINS does not hold. Dashboard responses get no
// CORS headers. The Worker runs first for every request (`run_worker_first` in wrangler.jsonc), so no file of the page
// leaves without this gate, on any hostname.
import { chainBatch, ChainIntegrityError, RpcUnavailableError } from '../chain';
import { ConfigError, parseAdminAccess, routeConfig, type AdminAccessConfig } from '../config';
import type { ControlCache } from '../control';
import { ApiError, invalidRequest, notConfigured, notFound } from '../errors';
import { errorResponse, withHeaders } from '../http';
import { ParseError } from '../parse';
import { PriceUnavailableError, type PriceSource } from '../prices';
import { relayerAddress } from '../secrets';
import type { SenderDirectory } from '../sender';
import type { Env } from '../types';
import { sharedAccessKeys, verifyAccess, type AccessKeys } from './access';
import type { AdminContext, AdminHandler, Operator, RpcBatch } from './contract';
import { pauseChain, setTargets } from './routes/control';
import { overview } from './routes/overview';
import { swap, swapQuote, swapStatus } from './routes/swap';
import { transactions } from './routes/transactions';

/** The handler of each API route. */
export interface AdminHandlers {
  overview: AdminHandler;
  transactions: AdminHandler;
  swapQuote: AdminHandler;
  swap: AdminHandler;
  swapStatus: AdminHandler;
  pauseChain: AdminHandler;
  setTargets: AdminHandler;
}

const ROUTE_HANDLERS: AdminHandlers = { overview, transactions, swapQuote, swap, swapStatus, pauseChain, setTargets };

/** The dependencies of the gate. Each one has a live default, so the tests need no network. */
export interface AdminDeps {
  /** The route handlers. The gate tests replace them; each handler has its own tests. */
  handlers?: Partial<AdminHandlers>;
  /** The Access signing keys. The default is the cache of the isolate. */
  keys?: AccessKeys;
  /** The JSON-RPC batch of the routes. The default is `chainBatch` of chain.ts. */
  rpc?: RpcBatch;
  /** The clock of the token check and of the routes, in milliseconds. */
  now?: () => number;
}

/** The headers of every dashboard response. */
export const DASHBOARD_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY'
};

/** The content security policy of the static files. The page loads only its own files and calls only its own API. */
export const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** A browser may keep a file of the page, but must ask the gate again before it uses it. */
const PAGE_CACHE = 'private, no-cache';
const API_CACHE = 'private, no-store';
const ADMIN_PREFIX = '/admin';
const API_PREFIX = '/admin/api';
/** The request headers that the static files read: a conditional request can answer 304. */
const PAGE_REQUEST_HEADERS = ['Accept', 'If-None-Match', 'If-Modified-Since'];

type Method = 'GET' | 'POST';

type AdminRoute = { kind: 'redirect' } | { kind: 'page' } | { kind: 'api'; method: Method; handler: AdminHandler };

/** True for `/admin` and each path under `/admin/`. `/administrator` is a public path. */
export function isAdminPath(pathname: string): boolean {
  return pathname === ADMIN_PREFIX || pathname.startsWith(`${ADMIN_PREFIX}/`);
}

/**
 * True when the request goes to the dashboard: an `/admin` path while at least one of the three dashboard variables is
 * set. With none set, the dashboard is off and the path goes to the public router, which answers `404 not_found` as
 * for any unknown route. With only some set, the gate answers `503`.
 */
export function isDashboardRequest(pathname: string, env: Env): boolean {
  if (!isAdminPath(pathname)) return false;
  try {
    return parseAdminAccess(env) !== null;
  } catch (error) {
    if (error instanceof ConfigError) return true;
    throw error;
  }
}

function methodNotAllowed(allow: Method): ApiError {
  return new ApiError(405, 'method_not_allowed', `The route allows only: ${allow}.`, {}, { Allow: allow });
}

function requireMethod(request: Request, allow: Method): void {
  if (request.method !== allow) throw methodNotAllowed(allow);
}

function apiRoute(pathname: string, handlers: AdminHandlers): AdminRoute {
  switch (pathname) {
    case '/admin/api/overview':
      return { kind: 'api', method: 'GET', handler: handlers.overview };
    case '/admin/api/transactions':
      return { kind: 'api', method: 'GET', handler: handlers.transactions };
    case '/admin/api/swap/quote':
      return { kind: 'api', method: 'POST', handler: handlers.swapQuote };
    case '/admin/api/swap':
      return { kind: 'api', method: 'POST', handler: handlers.swap };
    case '/admin/api/swap/status':
      return { kind: 'api', method: 'GET', handler: handlers.swapStatus };
    case '/admin/api/chains/pause':
      return { kind: 'api', method: 'POST', handler: handlers.pauseChain };
    case '/admin/api/chains/targets':
      return { kind: 'api', method: 'POST', handler: handlers.setTargets };
    default:
      throw notFound();
  }
}

function routeOf(pathname: string, handlers: AdminHandlers): AdminRoute {
  if (pathname === ADMIN_PREFIX) return { kind: 'redirect' };
  if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) return apiRoute(pathname, handlers);
  return { kind: 'page' };
}

/** The Access settings. Off is `404`, as for an unknown route. A partial or bad set is `503`. */
function accessOf(env: Env): AdminAccessConfig {
  let access: AdminAccessConfig | null;
  try {
    access = parseAdminAccess(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      // The message names the variable, never a value.
      console.error(`evm-relay: the dashboard config is not valid: ${error.message}`);
      throw notConfigured();
    }
    throw error;
  }
  if (access === null) throw notFound();
  return access;
}

/** The media type of the Content-Type header, lower case, without its parameters. */
function mediaType(request: Request): string {
  const [type = ''] = (request.headers.get('Content-Type') ?? '').split(';');
  return type.trim().toLowerCase();
}

/**
 * A request that is not GET must come from the page itself: an `Origin` equal to the origin of the request URL, and a
 * JSON body. A form of another site cannot send either, so a logged-in operator cannot be made to start a swap.
 */
function checkWrite(request: Request, url: URL): void {
  if (request.method === 'GET') return;
  if (request.headers.get('Origin') !== url.origin || mediaType(request) !== 'application/json') {
    throw new ApiError(403, 'forbidden', 'A dashboard write must come from the dashboard page, with a JSON body.');
  }
}

/** A file of the page, from the static assets. The request to the assets holds no token. */
async function page(request: Request, env: Env): Promise<Response> {
  if (env.ASSETS === undefined) throw notConfigured();
  const headers = new Headers();
  for (const name of PAGE_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const response = await env.ASSETS.fetch(new Request(request.url, { method: 'GET', headers }));
  return withHeaders(response, { 'Content-Security-Policy': PAGE_CSP, 'Cache-Control': PAGE_CACHE });
}

/** The services of the Worker that a dashboard route uses. index.ts gives them. */
interface AdminServices {
  senders: SenderDirectory;
  prices: PriceSource;
  controls: ControlCache;
}

async function api(
  request: Request,
  env: Env,
  url: URL,
  operator: Operator,
  handler: AdminHandler,
  { senders, prices, controls }: AdminServices,
  deps: AdminDeps,
  now: () => number
): Promise<Response> {
  const config = routeConfig(env);
  const relayer = relayerAddress(env);
  if (relayer === null) throw notConfigured();
  const rpc: RpcBatch = deps.rpc ?? ((chainId, calls) => chainBatch(env, chainId, calls));
  const context: AdminContext = { request, env, url, operator, config, relayer, senders, prices, rpc, controls, now };
  return withHeaders(await handler(context), { 'Cache-Control': API_CACHE });
}

async function gate(request: Request, env: Env, services: AdminServices, deps: AdminDeps): Promise<Response> {
  const access = accessOf(env);
  const url = new URL(request.url);
  const now = deps.now ?? (() => Date.now());
  // The token check comes before the route match, so a caller without a token learns nothing about the routes.
  const operator = await verifyAccess(request, access, deps.keys ?? sharedAccessKeys, now);
  checkWrite(request, url);
  const route = routeOf(url.pathname, { ...ROUTE_HANDLERS, ...deps.handlers });
  switch (route.kind) {
    case 'redirect':
      requireMethod(request, 'GET');
      // A relative location, so the redirect also works behind the local Access emulator.
      return new Response(null, { status: 302, headers: { Location: '/admin/', 'Cache-Control': API_CACHE } });
    case 'page':
      requireMethod(request, 'GET');
      return page(request, env);
    case 'api':
      requireMethod(request, route.method);
      return api(request, env, url, operator, route.handler, services, deps, now);
  }
}

/** Map an error of a route to the API error of the public routes. */
function errorOf(error: unknown): Response {
  switch (true) {
    case error instanceof ApiError:
      return errorResponse(error);
    case error instanceof RpcUnavailableError:
      return errorResponse(new ApiError(502, 'rpc_unavailable', 'The chain RPC does not answer.'));
    case error instanceof ChainIntegrityError:
      // A fixed text only: no address, no chain value and no secret.
      console.error(`evm-relay: ${error.message}`);
      return errorResponse(new ApiError(503, 'service_unavailable', 'The service is not available.'));
    case error instanceof PriceUnavailableError:
      return errorResponse(new ApiError(503, 'price_unavailable', 'A price is not available now. Try again later.'));
    case error instanceof ConfigError:
      return errorResponse(notConfigured());
    case error instanceof ParseError:
      return errorResponse(invalidRequest(error.message));
    default:
      // The error name only: a message can hold a value of the request.
      console.error(`evm-relay: a dashboard request failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      return errorResponse(error);
  }
}

/**
 * Answer a dashboard request. Every answer gets DASHBOARD_HEADERS and no CORS header. `controls` is the control cache
 * of the public routes, so a control write shows on them at once in this isolate.
 */
export async function handleAdmin(
  request: Request,
  env: Env,
  senders: SenderDirectory,
  prices: PriceSource,
  controls: ControlCache,
  deps: AdminDeps = {}
): Promise<Response> {
  let response: Response;
  try {
    response = await gate(request, env, { senders, prices, controls }, deps);
  } catch (error) {
    response = errorOf(error);
  }
  return withHeaders(response, DASHBOARD_HEADERS);
}
