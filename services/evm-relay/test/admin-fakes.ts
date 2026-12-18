// Shared helpers of the dashboard route tests: a fake JSON-RPC batch and the context of a route. A route test calls
// its handler with this context, so it needs no Access token. The gate has its own tests.
import { FakePrices, TEST_EXECUTOR, TEST_RELAYER_KEY, TEST_RPC_URL, TestSenders, relayConfigOf } from './harness';
import type { AdminAuthProvider, AdminContext } from '../src/admin/contract';
import type { NearFetch } from '../src/admin/near';
import type { GmailFetch } from '../src/alerts/gmail';
import type { RpcCall, RpcOutcome } from '../src/chain';
import { parseConfig, type AdminGoogleAuth } from '../src/config';
import { ControlCache } from '../src/control';
import type { Env } from '../src/types';

export const ADMIN_URL = 'https://relay-admin.test';
export const OPERATOR_EMAIL = 'operator@miden.team';
/** The clock of the fake context, in milliseconds. It is the clock of the test Senders. */
export const ADMIN_NOW = 1_700_000_000_000;

/** Answer one call, or return undefined to let a later responder answer it. */
export type RpcResponder = (chainId: number, call: RpcCall) => RpcOutcome | undefined;

/**
 * A JSON-RPC batch that answers from responders and records each call. The responders run in the order in which a
 * test added them, and the first answer wins. A call that no responder answers fails the test.
 */
export class FakeRpc {
  readonly calls: { chainId: number; call: RpcCall }[] = [];
  /** The number of batches, one per `batch` call. */
  batches = 0;
  /** Thrown by every batch when it is not null, for example an RpcUnavailableError. */
  error: Error | null = null;
  private readonly responders: RpcResponder[] = [];

  /** Add a responder. Responders that a test adds first win. */
  on(responder: RpcResponder): this {
    this.responders.push(responder);
    return this;
  }

  /** Answer every call of the method with the result. */
  onMethod(method: string, result: unknown): this {
    return this.on((_chainId, call) => (call.method === method ? { result } : undefined));
  }

  readonly batch = async (chainId: number, calls: RpcCall[]): Promise<RpcOutcome[]> => {
    this.batches += 1;
    if (this.error !== null) throw this.error;
    return calls.map(call => {
      this.calls.push({ chainId, call });
      for (const responder of this.responders) {
        const outcome = responder(chainId, call);
        if (outcome !== undefined) return outcome;
      }
      throw new Error(`The fake RPC has no answer for ${call.method} on chain ${chainId}.`);
    });
  };
}

export interface AdminFixture {
  context: AdminContext;
  env: Env;
  rpc: FakeRpc;
  /** The Senders of the context. `senders.settings` is the settings of the context. */
  senders: TestSenders;
  prices: FakePrices;
  /** The control cache of the context: the chain controls and the gas mode. Its clock is ADMIN_NOW. */
  controls: ControlCache;
}

export interface AdminFixtureOptions {
  /** The served chains. The default is Base (8453) only. */
  chains?: readonly number[];
  gasMode?: 'sponsor' | 'deduct';
  /** RELAY_CONFIG. The default has the test Calibur pin, no fee recipient and no chain entry. */
  relayConfig?: string;
  method?: string;
  /** The path and query of the request, for example `/admin/api/overview`. */
  path?: string;
  /** The JSON body of a POST request. */
  body?: unknown;
  /** The sign-in provider of the context. The default is `access`, the provider of the env. */
  provider?: AdminAuthProvider;
  /** The settings of the `google` provider. The default is null (the `access` provider). */
  google?: AdminGoogleAuth;
  /** The fetch of the Google endpoints of the alerts. The default fails the call. */
  googleFetch?: GmailFetch;
  /** The fetch of the NEAR Intents 1Click requests of the gas bridge. The default fails the call. */
  nearFetch?: NearFetch;
  /** The Senders and the settings instance, so that two requests share one store. The default is a new one. */
  senders?: TestSenders;
  /** The signed-in operator. The default is OPERATOR_EMAIL. */
  operator?: string;
}

/** The env of a deployment with the dashboard on. The fee recipient is the relayer, as in production. */
function adminEnv(options: AdminFixtureOptions): Env {
  const env: Env = {
    ALLOWED_ORIGINS: '[]',
    DEPLOYMENT_REVISION: 'test-revision',
    GAS_MODE: options.gasMode ?? 'deduct',
    RELAY_CONFIG: options.relayConfig ?? relayConfigOf({}, { feeRecipient: undefined }),
    RELAYER_PRIVATE_KEY: TEST_RELAYER_KEY,
    ACCESS_TEAM_DOMAIN: 'https://miden-test.cloudflareaccess.com',
    ACCESS_AUD: 'test-aud',
    ADMIN_EMAIL_DOMAIN: 'miden.team'
  };
  for (const chainId of options.chains ?? [8453]) Reflect.set(env, `RPC_URL_${chainId}`, TEST_RPC_URL);
  return env;
}

function adminRequest({ method = 'GET', path = '/admin/api/overview', body }: AdminFixtureOptions): Request {
  if (body === undefined) return new Request(`${ADMIN_URL}${path}`, { method });
  return new Request(`${ADMIN_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: ADMIN_URL },
    body: JSON.stringify(body)
  });
}

/** The context of one dashboard request, with real Senders over node:sqlite, fake prices and a fake RPC. */
export function adminFixture(options: AdminFixtureOptions = {}): AdminFixture {
  const env = adminEnv(options);
  const rpc = new FakeRpc();
  const senders = options.senders ?? new TestSenders();
  const prices = new FakePrices();
  const request = adminRequest(options);
  const controls = new ControlCache(() => ADMIN_NOW);
  const context: AdminContext = {
    request,
    env,
    url: new URL(request.url),
    operator: { email: options.operator ?? OPERATOR_EMAIL },
    auth: { provider: options.provider ?? 'access' },
    config: parseConfig(env),
    relayer: TEST_EXECUTOR,
    senders: senders.directory,
    prices,
    rpc: rpc.batch,
    controls,
    settings: senders.settings,
    deployEnv: env,
    alerts: senders.alerts,
    google: options.google ?? null,
    googleFetch:
      options.googleFetch ??
      (async () => {
        throw new Error('The fixture has no Google endpoint.');
      }),
    nearFetch:
      options.nearFetch ??
      (async () => {
        throw new Error('The fixture has no NEAR Intents endpoint.');
      }),
    now: () => ADMIN_NOW
  };
  return { context, env, rpc, senders, prices, controls };
}
