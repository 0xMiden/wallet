// The front Worker: the origins, the routes, the rate limits and the cheap checks. It has 10 ms of CPU on the Free plan,
// so it uses no WebAssembly.
import { preflight, requireOrigin, withCors } from './cors';
import { ApiError, methodNotAllowed, notConfigured, notFound, rateLimited } from './errors';
import { errorResponse, json, readJson } from './http';
import { isReleaseId, parseReleaseBody } from './parse';
import { hasPayloadKey } from './payload-crypto';
import type { Outcome, PutOutcome } from './release';
import { MAX_DELAY_MS } from './state';
import type { Env, ReleaseBody, ReleaseView } from './types';
import artifact from '../contracts/passthrough.testnet.json';

const RELEASE_PATH = /^\/v1\/releases\/([^/]+)$/;

/** One release as the front Worker sees it. The tests give a fake. */
export interface ReleaseClient {
  put(body: ReleaseBody): Promise<Outcome<PutOutcome>>;
  get(): Promise<Outcome<ReleaseView>>;
  cancel(): Promise<Outcome<ReleaseView>>;
}

export type ReleaseDirectory = (id: string) => ReleaseClient;

function durableReleases(env: Env): ReleaseDirectory {
  return id => {
    const stub = env.RELEASE.get(env.RELEASE.idFromName(id));
    return { put: body => stub.put(body), get: () => stub.get(), cancel: () => stub.cancel() };
  };
}

function valueOf<T>(outcome: Outcome<T>): T {
  if (outcome.ok) return outcome.value;
  // The 429 of a busy Releaser has the same header as the 429 of a rate limit.
  if (outcome.code === 'rate_limited') throw rateLimited();
  throw new ApiError(outcome.status, outcome.code, outcome.message);
}

/** A cancel has its own count, so a caller with too many PUT requests can still cancel. */
function limitOf(method: string, env: Env): { readonly limit: RateLimit; readonly name: string } {
  switch (method) {
    case 'PUT':
      return { limit: env.WRITE_RATE_LIMIT, name: 'put' };
    case 'DELETE':
      return { limit: env.WRITE_RATE_LIMIT, name: 'cancel' };
    default:
      return { limit: env.READ_RATE_LIMIT, name: 'read' };
  }
}

async function charge(request: Request, env: Env): Promise<void> {
  const { limit, name } = limitOf(request.method, env);
  const { success } = await limit.limit({ key: `${name}:${request.headers.get('CF-Connecting-IP') ?? 'unknown'}` });
  if (!success) throw rateLimited();
}

function healthz(request: Request): Response {
  if (request.method !== 'GET') throw methodNotAllowed('GET');
  return json({ status: 'ok', network: artifact.network, passthroughId: artifact.passthroughId });
}

async function put(request: Request, env: Env, release: ReleaseClient): Promise<Response> {
  if (!hasPayloadKey({ current: env.PAYLOAD_KEY, previous: env.PAYLOAD_KEY_PREVIOUS })) {
    throw notConfigured();
  }
  const body = parseReleaseBody(await readJson(request), Date.now() + MAX_DELAY_MS);
  const { created, view } = valueOf(await release.put(body));
  return json(view, created ? 201 : 200);
}

async function route(request: Request, env: Env, releases: ReleaseDirectory): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/healthz') return healthz(request);
  await charge(request, env);
  const id = RELEASE_PATH.exec(pathname)?.[1];
  if (id === undefined || !isReleaseId(id)) throw notFound();
  const release = releases(id);
  switch (request.method) {
    case 'PUT':
      return put(request, env, release);
    case 'GET':
      return json(valueOf(await release.get()));
    case 'DELETE': {
      valueOf(await release.cancel());
      return json({ status: 'cancelled' });
    }
    default:
      throw methodNotAllowed('PUT, GET, DELETE');
  }
}

export async function handleRequest(
  request: Request,
  env: Env,
  releases: ReleaseDirectory = durableReleases(env)
): Promise<Response> {
  let origin: string | null = null;
  try {
    origin = requireOrigin(request, env.ALLOWED_ORIGINS);
    const response = request.method === 'OPTIONS' ? preflight(request) : await route(request, env, releases);
    return withCors(response, origin);
  } catch (error) {
    return withCors(errorResponse(error), origin);
  }
}

export default {
  // A wrapper, because the runtime passes the execution context as the third argument.
  fetch: (request: Request, env: Env) => handleRequest(request, env)
} satisfies ExportedHandler<Env>;
