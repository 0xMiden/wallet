// Shared helpers of the dashboard route tests: a fake JSON-RPC batch and the context of a route. A route test calls
// its handler with this context, so it needs no session. The gate has its own tests.
import { GOOGLE_VARS, googleAuth } from './admin-auth-fakes';
import { FakePrices, TEST_EXECUTOR, TEST_RELAYER_KEY, TEST_RPC_URL, TestSenders, relayConfigOf } from './harness';
import type { AdminContext } from '../src/admin/contract';
import type { RpcCall, RpcOutcome } from '../src/chain';
import { parseConfig } from '../src/config';
import type { Env } from '../src/types';

const ADMIN_URL = 'https://relay-admin.test';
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
  private readonly responders: RpcResponder[] = [];

  /** Add a responder. Responders that a test adds first win. */
  on(responder: RpcResponder): this {
    this.responders.push(responder);
    return this;
  }

  readonly batch = async (chainId: number, calls: RpcCall[]): Promise<RpcOutcome[]> => {
    this.batches += 1;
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
  rpc: FakeRpc;
  /** The Senders of the context. */
  senders: TestSenders;
  prices: FakePrices;
}

interface AdminFixtureOptions {
  /** The served chains. The default is Base (8453) only. */
  chains?: readonly number[];
  /** RELAY_CONFIG. The default has the test Calibur pin, no fee recipient and no chain entry. */
  relayConfig?: string;
  /** The path and query of the request, for example `/admin/api/overview`. */
  path?: string;
}

/** The env of a deployment with the dashboard on. The fee recipient is the relayer, as in production. */
function adminEnv(options: AdminFixtureOptions): Env {
  const env: Env = {
    ALLOWED_ORIGINS: '[]',
    DEPLOYMENT_REVISION: 'test-revision',
    GAS_MODE: 'deduct',
    RELAY_CONFIG: options.relayConfig ?? relayConfigOf({}, { feeRecipient: undefined }),
    RELAYER_PRIVATE_KEY: TEST_RELAYER_KEY,
    ...GOOGLE_VARS
  };
  for (const chainId of options.chains ?? [8453]) Reflect.set(env, `RPC_URL_${chainId}`, TEST_RPC_URL);
  return env;
}

/** The context of one dashboard request, with real Senders over node:sqlite, fake prices and a fake RPC. */
export function adminFixture(options: AdminFixtureOptions = {}): AdminFixture {
  const env = adminEnv(options);
  const rpc = new FakeRpc();
  const senders = new TestSenders();
  const prices = new FakePrices();
  const context: AdminContext = {
    env,
    url: new URL(`${ADMIN_URL}${options.path ?? '/admin/api/overview'}`),
    operator: { email: OPERATOR_EMAIL },
    config: parseConfig(env),
    relayer: TEST_EXECUTOR,
    senders: senders.directory,
    prices,
    rpc: rpc.batch,
    google: googleAuth(),
    now: () => ADMIN_NOW
  };
  return { context, rpc, senders, prices };
}
