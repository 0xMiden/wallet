import { createRpcReader, type ChainReader } from './chain';
import type { ControlCache } from './control';
import { ApiError, notFound } from './errors';
import type { SettingsClient } from './gas-mode';
import type { Hex } from './parse';
import type { PriceSource } from './prices';
import { limitRead, limitRelay, limitSimulate } from './rate-limit';
import { account } from './routes/account';
import { chains } from './routes/chains';
import { healthz } from './routes/health';
import { estimate, quote } from './routes/quote';
import { relay } from './routes/relay';
import { relayStatus } from './routes/relay-status';
import { simulate } from './routes/simulate';
import { envInEffect } from './rpc-settings';
import type { SenderDirectory } from './sender';
import type { Env, Handler, RequestContext } from './types';

const RELAY_STATUS_PATH = /^\/v1\/relay\/([^/]+)$/;
/** A relay id: the EIP-712 digest of the batch. */
const RELAY_ID = /^0x[0-9a-fA-F]{64}$/;

type Route =
  | { name: 'healthz' | 'chains' | 'account' | 'quote' | 'estimate' | 'simulate' | 'relay' }
  | { name: 'relayStatus'; id: Hex };

const ALLOWED_METHODS: Readonly<Record<Route['name'], string>> = {
  healthz: 'GET',
  chains: 'GET',
  account: 'GET',
  quote: 'POST',
  estimate: 'POST',
  simulate: 'POST',
  relay: 'POST',
  relayStatus: 'GET'
};

function matchRelayStatus(pathname: string): Route {
  const id = RELAY_STATUS_PATH.exec(pathname)?.[1];
  if (id === undefined || !RELAY_ID.test(id)) throw notFound();
  return { name: 'relayStatus', id: `0x${id.slice(2).toLowerCase()}` };
}

function matchRoute(pathname: string): Route {
  switch (pathname) {
    case '/healthz':
      return { name: 'healthz' };
    case '/v1/chains':
      return { name: 'chains' };
    case '/v1/account':
      return { name: 'account' };
    case '/v1/quote':
      return { name: 'quote' };
    case '/v1/estimate':
      return { name: 'estimate' };
    case '/v1/simulate':
      return { name: 'simulate' };
    case '/v1/relay':
      return { name: 'relay' };
    default:
      return matchRelayStatus(pathname);
  }
}

/**
 * The context of a route in the env in effect: the deploy env with the RPC endpoints of the dashboard on top
 * (rpc-settings.ts), from the settings in the cache of the isolate (one Durable Object read at most, which the gas mode
 * of `configInEffect` then shares). The chain reader reads the same env. Without settings and with no earlier value,
 * `503 service_unavailable`: the deploy endpoints never take the place of the dashboard endpoints.
 */
async function inEffect(context: RequestContext, reader: ChainReader | null): Promise<RequestContext> {
  const record = await context.controls.settings(context.settings);
  const env = envInEffect(context.env, record.rpc);
  return { ...context, env, reader: reader ?? createRpcReader(env) };
}

/** Run the rate limit, then the handler in the env in effect. */
function limited(limit: (context: RequestContext) => Promise<void>, handler: Handler, reader: ChainReader | null) {
  return async (context: RequestContext): Promise<Response> => {
    await limit(context);
    return handler(await inEffect(context, reader));
  };
}

/** The handler of the route. `reader` is the reader of the tests, or null for the RPC reader of the env in effect. */
function handlerFor(route: Route, reader: ChainReader | null): Handler {
  switch (route.name) {
    // The deploy env only, and no Durable Object call.
    case 'healthz':
      return healthz;
    case 'chains':
      return limited(limitRead, chains, reader);
    case 'account':
      return limited(limitRead, account, reader);
    // A quote and an estimate read the chain like an account read, so they have the same limits: the caller IP here,
    // the address in the route.
    case 'quote':
      return limited(limitRead, quote, reader);
    case 'estimate':
      return limited(limitRead, estimate, reader);
    case 'simulate':
      return limited(limitSimulate, simulate, reader);
    case 'relay':
      return limited(limitRelay, relay, reader);
    case 'relayStatus': {
      const { id } = route;
      return limited(limitRead, context => relayStatus(context, id), reader);
    }
  }
}

/** The services of the Worker that a public route uses. index.ts gives them. */
export interface PublicServices {
  /** Null: each route reads the chain with the RPC reader of its env in effect. The tests give a fake. */
  reader: ChainReader | null;
  senders: SenderDirectory;
  prices: PriceSource;
  controls: ControlCache;
  settings: SettingsClient;
}

/** Match the route, check the method, and run the handler. */
export async function dispatch(request: Request, env: Env, services: PublicServices): Promise<Response> {
  const url = new URL(request.url);
  const route = matchRoute(url.pathname);
  const allow = ALLOWED_METHODS[route.name];
  if (request.method !== allow) {
    throw new ApiError(405, 'method_not_allowed', `The route allows only: ${allow}.`, {}, { Allow: allow });
  }
  const { reader, senders, prices, controls, settings } = services;
  // `/healthz` keeps the deploy reader: it reads no chain.
  const context: RequestContext = {
    request,
    env,
    url,
    reader: reader ?? createRpcReader(env),
    senders,
    prices,
    controls,
    settings
  };
  return handlerFor(route, reader)(context);
}
