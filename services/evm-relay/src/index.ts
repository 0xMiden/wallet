import { createRpcReader, type ChainReader } from './chain';
import { ConfigError, parseOrigins, parsePriceFixtureUrl } from './config';
import { corsHeaders, errorResponse, json, preflight, withHeaders } from './http';
import { PriceUnavailableError, createPriceSource, type PriceSource } from './prices';
import { dispatch } from './router';
import { durableSenders, type SenderDirectory } from './sender';
import type { Env, ErrorBody } from './types';

/**
 * The price source of the env: the local fixture when PRICE_FIXTURE_URL is set, else the production sources. A bad
 * PRICE_FIXTURE_URL gives a source that has no price: each route parses the config first and answers `503
 * service_unavailable`, and the source never falls back to the production sources.
 */
function priceSourceOf(env: Env): PriceSource {
  try {
    return createPriceSource({ fixtureUrl: parsePriceFixtureUrl(env.PRICE_FIXTURE_URL) });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return {
      usdPrices: () => Promise.reject(new PriceUnavailableError('PRICE_FIXTURE_URL is not valid.'))
    };
  }
}

function allowedOrigins(env: Env): Set<string> | null {
  try {
    return parseOrigins(env.ALLOWED_ORIGINS);
  } catch (error) {
    if (error instanceof ConfigError) return null;
    throw error;
  }
}

/**
 * The CORS gate, then the dispatch. Every error leaves as a JSON error body. The tests pass a fake reader, Senders
 * over node:sqlite and fake prices.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  reader: ChainReader = createRpcReader(env),
  senders: SenderDirectory = durableSenders(env),
  prices: PriceSource = priceSourceOf(env)
): Promise<Response> {
  const origins = allowedOrigins(env);
  if (origins === null) {
    return json({ error: 'service_unavailable', message: 'The service is not configured.' } satisfies ErrorBody, 503);
  }
  const origin = request.headers.get('Origin');
  if (origin !== null && !origins.has(origin)) {
    const body: ErrorBody = { error: 'origin_not_allowed', message: 'The origin is not allowed.' };
    return json(body, 403, { Vary: 'Origin' });
  }
  const headers = corsHeaders(origin);
  if (request.method === 'OPTIONS') return withHeaders(preflight(request), headers);
  let response: Response;
  try {
    response = await dispatch(request, env, reader, senders, prices);
  } catch (error) {
    response = errorResponse(error);
  }
  return withHeaders(response, headers);
}

export default {
  // A wrapper, because the runtime passes the execution context as the third argument.
  fetch: (request: Request, env: Env) => handleRequest(request, env)
} satisfies ExportedHandler<Env>;
