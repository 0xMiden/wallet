import { handleAdmin, isDashboardRequest, type AdminDeps } from './admin/gate';
import { scheduledAlerts } from './alerts/run';
import { durableAlerts, type AlertStoreClient } from './alerts/store';
import type { ChainReader } from './chain';
import { ConfigError, parseOrigins } from './config';
import { sharedControls, type ControlCache } from './control';
import { durableSettings, type SettingsClient } from './gas-mode';
import { corsHeaders, errorResponse, json, preflight, withHeaders } from './http';
import { createPriceSource, type PriceSource } from './prices';
import { dispatch } from './router';
import { durableSenders, type SenderDirectory } from './sender';
import type { Env, ErrorBody } from './types';

function allowedOrigins(env: Env): Set<string> | null {
  try {
    return parseOrigins(env.ALLOWED_ORIGINS);
  } catch (error) {
    if (error instanceof ConfigError) return null;
    throw error;
  }
}

/**
 * The dashboard gate for an `/admin` path, else the CORS gate, then the dispatch. Every error leaves as a JSON error
 * body. The tests pass a fake reader, Senders and settings over node:sqlite, fake prices, the fakes of the dashboard
 * and a control cache of their own. The public routes and the dashboard share the control cache, so a dashboard write
 * shows at once on the public routes of the same isolate. A null reader is the RPC reader of the env in effect of each
 * route (router.ts).
 */
export async function handleRequest(
  request: Request,
  env: Env,
  reader: ChainReader | null = null,
  senders: SenderDirectory = durableSenders(env),
  prices: PriceSource = createPriceSource(),
  admin: AdminDeps = {},
  controls: ControlCache = sharedControls,
  settings: SettingsClient = durableSettings(env),
  alerts: AlertStoreClient = durableAlerts(env)
): Promise<Response> {
  // Before the CORS gate: the dashboard page calls its API from its own origin, which ALLOWED_ORIGINS does not hold.
  // With the dashboard off, an `/admin` path goes on to the public router and answers like any unknown route.
  if (isDashboardRequest(new URL(request.url).pathname, env)) {
    return handleAdmin(request, env, { senders, prices, controls, settings, alerts }, admin);
  }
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
    response = await dispatch(request, env, { reader, senders, prices, controls, settings });
  } catch (error) {
    response = errorResponse(error);
  }
  return withHeaders(response, headers);
}

/**
 * The cron trigger of wrangler.jsonc (each 5 minutes): the low-gas alerts (src/alerts/run.ts). It never throws to the
 * runtime: each failure is one fixed log line.
 */
export async function handleScheduled(env: Env): Promise<void> {
  const outcome = await scheduledAlerts({
    env,
    settings: durableSettings(env),
    alerts: durableAlerts(env),
    senders: durableSenders(env),
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now()
  });
  // One line for each run that did more than look, so `wrangler tail` shows what the alerts did. The outcome is one of
  // a fixed set of words and holds no value. A failed run already has its own log line.
  switch (outcome) {
    case 'off':
    case 'no_sender':
    case 'quiet':
    case 'failed':
      return;
    default:
      console.log(`evm-relay: the alert run ended: ${outcome}.`);
  }
}

export default {
  // A wrapper, because the runtime passes the execution context as the third argument.
  fetch: (request: Request, env: Env) => handleRequest(request, env),
  scheduled: (_controller: ScheduledController, env: Env) => handleScheduled(env)
} satisfies ExportedHandler<Env>;
