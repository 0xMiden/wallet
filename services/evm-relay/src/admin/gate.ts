// The gate of the operator dashboard (`/admin`): the sign-in check, the write protection, the router of the dashboard
// API and the static files of the page. index.ts sends each `/admin` path here before the CORS gate of the public API,
// because the page calls its API from its own origin, which ALLOWED_ORIGINS does not hold. Dashboard responses get no
// CORS headers. The Worker runs first for every request (`run_worker_first` in wrangler.jsonc), so no file of the page
// leaves without this gate, on any hostname.
//
// Two sign-in providers (parseAdminAuth in config.ts):
// - `access`: each request holds a Cloudflare Access token (access.ts).
// - `google`: the Worker signs the operator in with Google (google.ts) and keeps a signed session cookie (session.ts).
//   The dashboard answers only on ADMIN_ORIGIN. The sign-in page, its two files and the auth routes are public, but
//   for GET /admin/auth/sender/login (the connection of the alert sender, sender-flow.ts), which needs a session.
import type { AlertStoreClient } from '../alerts/store';
import { chainBatch, ChainIntegrityError, RpcUnavailableError } from '../chain';
import {
  ConfigError,
  parseAdminAuth,
  routeConfig,
  type AdminAccessAuth,
  type AdminAuthConfig,
  type AdminGoogleAuth
} from '../config';
import type { ControlCache } from '../control';
import { ApiError, invalidRequest, notConfigured, notFound } from '../errors';
import type { SettingsClient } from '../gas-mode';
import { errorResponse, withHeaders } from '../http';
import { ParseError } from '../parse';
import { PriceUnavailableError, type PriceSource } from '../prices';
import { envInEffect } from '../rpc-settings';
import { relayerAddress } from '../secrets';
import type { SenderDirectory } from '../sender';
import type { Env } from '../types';
import { sharedAccessKeys, verifyAccess } from './access';
import type { AdminAuthProvider, AdminContext, AdminHandler, Operator, RpcBatch } from './contract';
import {
  CALLBACK_PATH,
  callback,
  defaultRandom,
  defaultTokenFetcher,
  login,
  LOGIN_PATH,
  logout,
  LOGOUT_PATH,
  PUBLIC_FILES,
  SENDER_LOGIN_PATH,
  SIGNIN_PATH,
  SIGNIN_SCRIPT_PATH,
  signinRedirect,
  TOKEN_TIMEOUT_MS,
  type RandomSource,
  type TokenFetcher
} from './google';
import type { SigningKeys } from './jwt';
import { defaultNearFetch, type NearFetch } from './near';
import { setAlerts, setAlertsSender, testAlert } from './routes/alerts';
import { audit } from './routes/audit';
import { bridge, bridgeQuote, bridgeStatus } from './routes/bridge';
import { pauseChain, setTargets } from './routes/control';
import { setGasMode } from './routes/gas-mode';
import { overview } from './routes/overview';
import { setRpc } from './routes/rpc';
import { swap, swapQuote, swapStatus } from './routes/swap';
import { transactions } from './routes/transactions';
import { senderCallback, senderFlowOf, senderLogin, type SenderFlowDeps } from './sender-flow';
import { readSession } from './session';

/** The handler of each API route. */
export interface AdminHandlers {
  overview: AdminHandler;
  transactions: AdminHandler;
  swapQuote: AdminHandler;
  swap: AdminHandler;
  swapStatus: AdminHandler;
  bridgeQuote: AdminHandler;
  bridge: AdminHandler;
  bridgeStatus: AdminHandler;
  pauseChain: AdminHandler;
  setTargets: AdminHandler;
  setGasMode: AdminHandler;
  setRpc: AdminHandler;
  audit: AdminHandler;
  setAlerts: AdminHandler;
  setAlertsSender: AdminHandler;
  testAlert: AdminHandler;
}

const ROUTE_HANDLERS: AdminHandlers = {
  overview,
  transactions,
  swapQuote,
  swap,
  swapStatus,
  bridgeQuote,
  bridge,
  bridgeStatus,
  pauseChain,
  setTargets,
  setGasMode,
  setRpc,
  audit,
  setAlerts,
  setAlertsSender,
  testAlert
};

/** The dependencies of the gate. Each one has a live default, so the tests need no network. */
export interface AdminDeps {
  /** The route handlers. The gate tests replace them; each handler has its own tests. */
  handlers?: Partial<AdminHandlers>;
  /** The signing keys of the Access token and of the Google ID token. The default is the cache of the isolate. */
  keys?: SigningKeys;
  /** The JSON-RPC batch of the routes. The default is `chainBatch` of chain.ts. */
  rpc?: RpcBatch;
  /** The clock of the token check, of the cookies and of the routes, in milliseconds. */
  now?: () => number;
  /**
   * The fetch of the Google token endpoint, and of the Google endpoints of the alerts (token refresh, Gmail send,
   * revocation). The default is the global fetch.
   */
  tokenFetch?: TokenFetcher;
  /** The random source of state, nonce and the PKCE verifier. The default is `crypto.getRandomValues`. */
  random?: RandomSource;
  /** The time budget of the code exchange, in milliseconds. The default is TOKEN_TIMEOUT_MS. */
  tokenTimeoutMs?: number;
  /** The fetch of the NEAR Intents 1Click requests of the gas bridge. The default is the global fetch. */
  nearFetch?: NearFetch;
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
 * True when the request goes to the dashboard: an `/admin` path while at least one of the dashboard variables is set.
 * With none set, the dashboard is off and the path goes to the public router, which answers `404 not_found` as for any
 * unknown route. With a partial or bad set, the gate answers `503`.
 */
export function isDashboardRequest(pathname: string, env: Env): boolean {
  if (!isAdminPath(pathname)) return false;
  try {
    return parseAdminAuth(env) !== null;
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
    case '/admin/api/bridge/quote':
      return { kind: 'api', method: 'POST', handler: handlers.bridgeQuote };
    case '/admin/api/bridge':
      return { kind: 'api', method: 'POST', handler: handlers.bridge };
    case '/admin/api/bridge/status':
      return { kind: 'api', method: 'GET', handler: handlers.bridgeStatus };
    case '/admin/api/chains/pause':
      return { kind: 'api', method: 'POST', handler: handlers.pauseChain };
    case '/admin/api/chains/targets':
      return { kind: 'api', method: 'POST', handler: handlers.setTargets };
    case '/admin/api/gas-mode':
      return { kind: 'api', method: 'POST', handler: handlers.setGasMode };
    case '/admin/api/rpc':
      return { kind: 'api', method: 'POST', handler: handlers.setRpc };
    case '/admin/api/audit':
      return { kind: 'api', method: 'GET', handler: handlers.audit };
    case '/admin/api/alerts':
      return { kind: 'api', method: 'POST', handler: handlers.setAlerts };
    case '/admin/api/alerts/sender':
      return { kind: 'api', method: 'POST', handler: handlers.setAlertsSender };
    case '/admin/api/alerts/test':
      return { kind: 'api', method: 'POST', handler: handlers.testAlert };
    default:
      throw notFound();
  }
}

function routeOf(pathname: string, handlers: AdminHandlers): AdminRoute {
  if (pathname === ADMIN_PREFIX) return { kind: 'redirect' };
  if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) return apiRoute(pathname, handlers);
  return { kind: 'page' };
}

/** The sign-in settings. Off is `404`, as for an unknown route. A partial or bad set is `503`. */
function authOf(env: Env): AdminAuthConfig {
  let auth: AdminAuthConfig | null;
  try {
    auth = parseAdminAuth(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      // The message names the variable, never a value.
      console.error(`evm-relay: the dashboard config is not valid: ${error.message}`);
      throw notConfigured();
    }
    throw error;
  }
  if (auth === null) throw notFound();
  return auth;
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
export interface AdminServices {
  senders: SenderDirectory;
  prices: PriceSource;
  /** The cache of the public routes: the controls of each chain and the gas mode. */
  controls: ControlCache;
  /** The store of the global settings: the gas mode that an operator set. */
  settings: SettingsClient;
  /** The storage of the low-gas alerts, in the settings instance. */
  alerts: AlertStoreClient;
}

/** The facts of a request that passed the sign-in check. */
interface SignedIn {
  request: Request;
  env: Env;
  url: URL;
  operator: Operator;
  provider: AdminAuthProvider;
  /** The settings of the `google` provider, or null with `access`. */
  google: AdminGoogleAuth | null;
  services: AdminServices;
  deps: AdminDeps;
  now: () => number;
}

/**
 * Run a route in the env in effect: the deploy env with the RPC endpoints of the dashboard on top. The read of the
 * settings ignores the age of the cached value, so the operator works on the stored endpoints. When it fails, the last
 * value of the isolate applies; with none, `503 service_unavailable`.
 */
async function api(signedIn: SignedIn, handler: AdminHandler): Promise<Response> {
  const { request, env: deployEnv, url, operator, provider, google, services, deps, now } = signedIn;
  const { senders, prices, controls, settings, alerts } = services;
  const record = await controls.freshSettings(settings);
  const env = envInEffect(deployEnv, record.rpc);
  const config = routeConfig(env);
  const relayer = relayerAddress(env);
  if (relayer === null) throw notConfigured();
  const rpc: RpcBatch = deps.rpc ?? ((chainId, calls) => chainBatch(env, chainId, calls));
  const context: AdminContext = {
    request,
    env,
    url,
    operator,
    auth: { provider },
    config,
    relayer,
    senders,
    prices,
    rpc,
    controls,
    settings,
    deployEnv,
    alerts,
    google,
    googleFetch: deps.tokenFetch ?? defaultTokenFetcher,
    nearFetch: deps.nearFetch ?? defaultNearFetch,
    now
  };
  return withHeaders(await handler(context), { 'Cache-Control': API_CACHE });
}

/** The write check, then the route of a request that passed the sign-in check. */
async function routed(signedIn: SignedIn): Promise<Response> {
  const { request, env, url, deps } = signedIn;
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
      return api(signedIn, route.handler);
  }
}

/** The paths of the `google` provider. The `access` provider has none of them: they answer `404` there. */
function isGoogleOnlyPath(pathname: string): boolean {
  switch (pathname) {
    case SIGNIN_PATH:
    case SIGNIN_SCRIPT_PATH:
    case LOGIN_PATH:
    case CALLBACK_PATH:
    case LOGOUT_PATH:
    case SENDER_LOGIN_PATH:
      return true;
    default:
      return false;
  }
}

/** The `access` provider: the Access token of each request. */
async function accessGate(
  request: Request,
  env: Env,
  url: URL,
  auth: AdminAccessAuth,
  services: AdminServices,
  deps: AdminDeps,
  now: () => number
): Promise<Response> {
  // The token check comes before the route match, so a caller without a token learns nothing about the routes.
  const operator = await verifyAccess(request, auth, deps.keys ?? sharedAccessKeys, now);
  if (isGoogleOnlyPath(url.pathname)) throw notFound();
  return routed({ request, env, url, operator, provider: 'access', google: null, services, deps, now });
}

/** A caller of the `google` provider with no valid session. */
const sessionRequired = (): ApiError => new ApiError(401, 'unauthorized', 'A valid session is required.');

/** The `google` provider: the public sign-in routes, then the session cookie of each other request. */
async function googleGate(
  request: Request,
  env: Env,
  url: URL,
  auth: AdminGoogleAuth,
  services: AdminServices,
  deps: AdminDeps,
  now: () => number
): Promise<Response> {
  // One origin only: the cookies and the redirect URI belong to it. The workers.dev URL of the wallet gets 404.
  if (url.origin !== auth.origin) throw notFound();
  const google: SenderFlowDeps = {
    keys: deps.keys ?? sharedAccessKeys,
    fetcher: deps.tokenFetch ?? defaultTokenFetcher,
    random: deps.random ?? defaultRandom,
    now,
    tokenTimeoutMs: deps.tokenTimeoutMs ?? TOKEN_TIMEOUT_MS,
    recordOperator: email => services.alerts.recordOperator(email),
    alerts: services.alerts
  };
  const { pathname } = url;
  if (PUBLIC_FILES.has(pathname)) {
    checkWrite(request, url);
    requireMethod(request, 'GET');
    return page(request, env);
  }
  switch (pathname) {
    case LOGIN_PATH:
      checkWrite(request, url);
      requireMethod(request, 'GET');
      return login(auth, google);
    case CALLBACK_PATH: {
      checkWrite(request, url);
      requireMethod(request, 'GET');
      // A sender connection only when the sender cookie holds the state of the query; else the sign-in.
      const flow = await senderFlowOf(request, url, auth, now());
      return flow === null ? callback(request, url, auth, google) : senderCallback(request, url, auth, flow, google);
    }
    case LOGOUT_PATH:
      checkWrite(request, url);
      requireMethod(request, 'POST');
      return logout(auth);
  }
  // The session check comes before the route match, so a caller without a session learns nothing about the routes.
  const operator = await readSession(request, auth, now());
  if (operator === null) {
    const isPageRoot = pathname === '/admin' || pathname === '/admin/';
    if (isPageRoot && request.method === 'GET') return signinRedirect();
    throw sessionRequired();
  }
  if (pathname === SENDER_LOGIN_PATH) {
    checkWrite(request, url);
    requireMethod(request, 'GET');
    return senderLogin(auth, operator, google);
  }
  return routed({ request, env, url, operator, provider: 'google', google: auth, services, deps, now });
}

async function gate(request: Request, env: Env, services: AdminServices, deps: AdminDeps): Promise<Response> {
  const auth = authOf(env);
  const url = new URL(request.url);
  const now = deps.now ?? (() => Date.now());
  switch (auth.provider) {
    case 'access':
      return accessGate(request, env, url, auth, services, deps, now);
    case 'google':
      return googleGate(request, env, url, auth, services, deps, now);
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
 * Answer a dashboard request. Every answer gets DASHBOARD_HEADERS and no CORS header. `services.controls` is the
 * control cache of the public routes, so a control write or a gas mode write shows on them at once in this isolate.
 */
export async function handleAdmin(
  request: Request,
  env: Env,
  services: AdminServices,
  deps: AdminDeps = {}
): Promise<Response> {
  let response: Response;
  try {
    response = await gate(request, env, services, deps);
  } catch (error) {
    response = errorOf(error);
  }
  return withHeaders(response, DASHBOARD_HEADERS);
}
