/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ADMIN_NOW, ADMIN_URL, OPERATOR_EMAIL, adminFixture, type AdminFixture } from './admin-fakes';
import { bodyOf, relayConfigOf } from './harness';
import { MAX_DASHBOARD_RPC, type AdminContext, type RpcView } from '../src/admin/contract';
import { createOverview } from '../src/admin/routes/overview';
import { createSetRpc, type RpcChecker } from '../src/admin/routes/rpc';
import { parseConfig } from '../src/config';
import { checkRpcChainId, envInEffect } from '../src/rpc-settings';
import type { SenderStats } from '../src/sender';

/** A URL whose path and query hold keys. No answer, log line or change log entry may hold them. */
const DASH_URL = 'https://dash.example/v2/dash-secret-key?token=dash-query-key';
const SECRET_PARTS = ['dash-secret-key', 'dash-query-key', '/v2/', 'secret-key'];
const CHANGE = { by: OPERATOR_EMAIL, at: ADMIN_NOW };
const EARLIER = 'earlier@miden.team';
const DEPLOY_VIEW: RpcView = { host: 'rpc.example', source: 'deploy', hasDeploy: true, change: null };

interface RpcFixture extends AdminFixture {
  /** The URL and the chain id of each network check. */
  checks: { url: string; chainId: number }[];
  /** Every console line of the test. */
  lines: unknown[][];
}

/** Every console line of the running test. The list is cleared, never replaced. */
const lines: unknown[][] = [];
const CONSOLE_METHODS: ('log' | 'info' | 'warn' | 'error')[] = ['log', 'info', 'warn', 'error'];

function recordLine(...args: unknown[]): void {
  lines.push(args);
}

beforeEach(() => {
  lines.length = 0;
  for (const method of CONSOLE_METHODS) jest.spyOn(console, method).mockImplementation(recordLine);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function fixtureOf(gasMode: 'sponsor' | 'deduct' = 'deduct', chains: readonly number[] = [8453]): RpcFixture {
  const made = adminFixture({ gasMode, chains, relayConfig: relayConfigOf({}, { feeRecipient: undefined }) });
  return { ...made, checks: [], lines };
}

/** A checker that records each check and passes. */
function passingChecker(fixture: RpcFixture): RpcChecker {
  return async (url, chainId) => {
    fixture.checks.push({ url, chainId });
  };
}

/** The context of one POST /admin/api/rpc, built as the gate builds it: in the env in effect. */
async function contextFor(fixture: RpcFixture, body: unknown): Promise<AdminContext> {
  const record = await fixture.controls.freshSettings(fixture.senders.settings);
  const request = new Request(`${ADMIN_URL}/admin/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ADMIN_URL },
    body: JSON.stringify(body)
  });
  const env = envInEffect(fixture.env, record.rpc);
  return { ...fixture.context, request, url: new URL(request.url), env, config: parseConfig(env) };
}

async function post(fixture: RpcFixture, body: unknown, checker = passingChecker(fixture)): Promise<Response> {
  return createSetRpc(checker)(await contextFor(fixture, body));
}

async function refusal(fixture: RpcFixture, body: unknown, checker = passingChecker(fixture)): Promise<unknown> {
  try {
    await post(fixture, body, checker);
  } catch (error) {
    return error;
  }
  throw new Error('The route did not refuse.');
}

function newestEntry(fixture: RpcFixture) {
  return fixture.senders.settingsStore.auditPage({ limit: 1, before: null }).entries[0];
}

function expectNoUrl(fixture: RpcFixture, text: string): void {
  const all =
    text +
    JSON.stringify(fixture.lines) +
    JSON.stringify(fixture.senders.settingsStore.auditPage({ limit: 100, before: null }));
  for (const part of SECRET_PARTS) expect(all).not.toContain(part);
}

describe('POST /admin/api/rpc: set an endpoint', () => {
  it('replaces the secret of a served chain, records the operator and the hosts, and updates the cache', async () => {
    const fixture = fixtureOf();
    const response = await post(fixture, { chainId: 8453, url: DASH_URL });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      chainId: 8453,
      rpc: { host: 'dash.example', source: 'dashboard', hasDeploy: true, change: CHANGE },
      logged: true
    });
    expect(fixture.checks).toEqual([{ url: DASH_URL, chainId: 8453 }]);
    expect(fixture.senders.settingsStore.rpc()).toEqual([{ chainId: 8453, url: DASH_URL, change: CHANGE }]);
    expect(newestEntry(fixture)).toEqual({
      id: '1',
      at: ADMIN_NOW,
      by: OPERATOR_EMAIL,
      chainId: 8453,
      action: 'rpc_set',
      before: 'rpc.example',
      after: 'dash.example',
      details: []
    });
    // The public routes of this isolate use the endpoint with no settings read.
    const reads = fixture.senders.settingsReads;
    const cached = await fixture.controls.settings(fixture.senders.settings);
    expect(cached.rpc).toEqual([{ chainId: 8453, url: DASH_URL, change: CHANGE }]);
    expect(fixture.senders.settingsReads).toBe(reads);
    expectNoUrl(fixture, text);
  });

  it('adds a chain with no secret, so the Worker serves it', async () => {
    const fixture = fixtureOf();
    const response = await post(fixture, { chainId: 10, url: DASH_URL });
    await expect(bodyOf(response)).resolves.toEqual({
      chainId: 10,
      rpc: { host: 'dash.example', source: 'dashboard', hasDeploy: false, change: CHANGE },
      logged: true
    });
    expect(newestEntry(fixture)).toMatchObject({ action: 'rpc_set', before: 'not served', after: 'dash.example' });
    const next = await contextFor(fixture, {});
    expect([...next.config.chains.keys()]).toEqual([10, 8453]);
  });

  it('replaces a dashboard endpoint with another, and the entry names both hosts', async () => {
    const fixture = fixtureOf();
    await post(fixture, { chainId: 10, url: DASH_URL });
    await post(fixture, { chainId: 10, url: 'https://other.example/key' });
    expect(newestEntry(fixture)).toMatchObject({ before: 'dash.example', after: 'other.example' });
  });

  it('refuses a chain that the config parser does not accept in the gas mode in effect, and changes nothing', async () => {
    const fixture = fixtureOf('deduct');
    // Chain 999 has no native price, which deduct mode needs.
    const error = await refusal(fixture, { chainId: 999, url: DASH_URL });
    expect(error).toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct.'
    });
    expect(fixture.checks).toEqual([]);
    expect(fixture.senders.settingsStore.rpc()).toEqual([]);
  });

  it('accepts that chain when the dashboard gas mode is sponsor over a deduct deploy', async () => {
    const fixture = fixtureOf('deduct');
    fixture.senders.settingsStore.setGasMode('sponsor', EARLIER, 'deduct');
    expect((await post(fixture, { chainId: 999, url: DASH_URL })).status).toBe(200);
  });

  it.each<[string, string, string]>([
    ['http', 'http://dash.example/', 'url must be an https: URL.'],
    ['an IP address', 'https://10.0.0.1/', 'url must have a host name, not an IP address.'],
    ['a local name', 'https://rpc.internal.local/', 'url must not have a local host name.'],
    ['a password', 'https://a:b@dash.example/', 'url must not have a user name or a password.']
  ])('refuses %s before the network check, and changes nothing', async (_name, url, message) => {
    const fixture = fixtureOf();
    await expect(refusal(fixture, { chainId: 8453, url })).resolves.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message
    });
    expect(fixture.checks).toEqual([]);
    expect(fixture.senders.settingsStore.rpc()).toEqual([]);
  });

  it('refuses an endpoint of another chain, and one that does not answer, with no URL in the error', async () => {
    const fixture = fixtureOf();
    const otherChain: RpcChecker = (url, chainId) =>
      checkRpcChainId(url, chainId, async () => Response.json({ jsonrpc: '2.0', id: 1, result: '0xa' }));
    const wrong = await refusal(fixture, { chainId: 8453, url: DASH_URL }, otherChain);
    expect(wrong).toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'The endpoint answers for chain 10, not 8453.'
    });
    const silent: RpcChecker = (url, chainId) =>
      checkRpcChainId(url, chainId, async () => new Response(`no: ${DASH_URL}`, { status: 503 }));
    const down = await refusal(fixture, { chainId: 8453, url: DASH_URL }, silent);
    expect(down).toMatchObject({ status: 502, code: 'rpc_unavailable', message: 'The endpoint did not answer.' });
    expect(fixture.senders.settingsStore.rpc()).toEqual([]);
    expectNoUrl(fixture, JSON.stringify([wrong, down]) + String(wrong) + String(down));
  });

  it(`refuses a new endpoint past ${MAX_DASHBOARD_RPC}, and still replaces a set one`, async () => {
    const fixture = fixtureOf('sponsor');
    for (let chainId = 1; chainId <= MAX_DASHBOARD_RPC; chainId += 1) {
      fixture.senders.settingsStore.setRpc({
        chainId: 1000 + chainId,
        url: DASH_URL,
        operator: EARLIER,
        deployHost: null
      });
    }
    await expect(refusal(fixture, { chainId: 10, url: DASH_URL })).resolves.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: `The dashboard can set at most ${MAX_DASHBOARD_RPC} endpoints.`
    });
    expect(fixture.checks).toEqual([]);
    expect((await post(fixture, { chainId: 1001, url: 'https://other.example/' })).status).toBe(200);
  });

  it.each<[string, unknown, string]>([
    ['an unknown field', { chainId: 8453, url: DASH_URL, label: 'x' }, 'body.label is not a known field.'],
    ['no url', { chainId: 8453 }, 'body.url is missing.'],
    ['no chainId', { url: DASH_URL }, 'body.chainId is missing.'],
    ['a url that is a number', { chainId: 8453, url: 7 }, 'url must be null or a string.'],
    ['a chainId of 0', { chainId: 0, url: DASH_URL }, 'chainId must be an integer of at least 1.'],
    ['a chainId that is a string', { chainId: '8453', url: DASH_URL }, 'chainId must be an integer of at least 1.'],
    ['a chainId that is not safe', { chainId: 2 ** 53, url: DASH_URL }, 'chainId must be an integer of at least 1.'],
    ['an array body', [], 'The request body must be a JSON object.']
  ])('refuses %s', async (_name, body, message) => {
    const fixture = fixtureOf();
    await expect(refusal(fixture, body)).resolves.toMatchObject({ status: 400, code: 'invalid_request', message });
    expect(fixture.senders.settingsStore.rpc()).toEqual([]);
  });

  it('answers 503 with a fixed log line when the settings cannot store the endpoint', async () => {
    const fixture = fixtureOf();
    await contextFor(fixture, {});
    fixture.senders.settingsWriteError = new Error(`write failed for ${DASH_URL}`);
    await expect(refusal(fixture, { chainId: 8453, url: DASH_URL })).resolves.toMatchObject({
      status: 503,
      code: 'service_unavailable',
      message: 'The service is not available.'
    });
    expect(lines).toContainEqual(['evm-relay: the RPC setting could not be stored.']);
    expectNoUrl(fixture, '');
  });
});

describe('POST /admin/api/rpc: remove an endpoint', () => {
  /** The Senders of the fixture, with `pending` relays on every chain, or a stats read that fails. */
  function withPending(fixture: RpcFixture, pending: number | Error): void {
    const directory = fixture.senders.directory;
    fixture.context = {
      ...fixture.context,
      senders: chainId => ({
        ...directory(chainId),
        stats: async (): Promise<SenderStats> => {
          if (pending instanceof Error) throw pending;
          return { ...(await directory(chainId).stats()), pending };
        }
      })
    };
  }

  it('goes back to the secret of a chain that has one, with the change of the removal', async () => {
    const fixture = fixtureOf();
    await post(fixture, { chainId: 8453, url: DASH_URL });
    // A chain with a secret stays served, so pending relays do not block the removal.
    withPending(fixture, 3);
    await expect(bodyOf(await post(fixture, { chainId: 8453, url: null }))).resolves.toEqual({
      chainId: 8453,
      rpc: { ...DEPLOY_VIEW, change: CHANGE },
      logged: true
    });
    expect(newestEntry(fixture)).toMatchObject({ action: 'rpc_removed', before: 'dash.example', after: 'rpc.example' });
  });

  it('stops serving a chain with no secret, with rpc null', async () => {
    const fixture = fixtureOf();
    await post(fixture, { chainId: 10, url: DASH_URL });
    await expect(bodyOf(await post(fixture, { chainId: 10, url: null }))).resolves.toEqual({
      chainId: 10,
      rpc: null,
      logged: true
    });
    expect(newestEntry(fixture)).toMatchObject({
      chainId: 10,
      action: 'rpc_removed',
      before: 'dash.example',
      after: 'not served'
    });
    const next = await contextFor(fixture, {});
    expect([...next.config.chains.keys()]).toEqual([8453]);
  });

  it('refuses with 409 busy while the Sender of a chain with no secret holds a pending relay', async () => {
    const fixture = fixtureOf();
    await post(fixture, { chainId: 10, url: DASH_URL });
    withPending(fixture, 1);
    await expect(refusal(fixture, { chainId: 10, url: null })).resolves.toMatchObject({
      status: 409,
      code: 'busy',
      message: 'The chain has pending relays.'
    });
    expect(fixture.senders.settingsStore.rpc()).toEqual([{ chainId: 10, url: DASH_URL, change: CHANGE }]);
  });

  it('answers 503 when that Sender does not answer, and changes nothing', async () => {
    const fixture = fixtureOf();
    await post(fixture, { chainId: 10, url: DASH_URL });
    withPending(fixture, new Error('down'));
    await expect(refusal(fixture, { chainId: 10, url: null })).resolves.toMatchObject({
      status: 503,
      code: 'service_unavailable'
    });
    expect(fixture.senders.settingsStore.rpc()[0]?.url).toBe(DASH_URL);
  });

  it('refuses the removal of an endpoint that the dashboard did not set', async () => {
    const fixture = fixtureOf();
    for (const chainId of [8453, 10]) {
      await expect(refusal(fixture, { chainId, url: null })).resolves.toMatchObject({
        status: 400,
        code: 'invalid_request',
        message: 'The chain has no dashboard endpoint.'
      });
    }
    await post(fixture, { chainId: 10, url: DASH_URL });
    await post(fixture, { chainId: 10, url: null });
    await expect(refusal(fixture, { chainId: 10, url: null })).resolves.toMatchObject({ status: 400 });
  });
});

describe('the rpc view of GET /admin/api/overview', () => {
  async function chainsOf(fixture: RpcFixture): Promise<Record<string, unknown>[]> {
    const body = await bodyOf(await createOverview(new Map())(fixture.context));
    const { chains } = body;
    if (!Array.isArray(chains)) throw new Error('No chains.');
    return chains;
  }

  it('gives the endpoint of each chain, on an unavailable chain too, and never a URL', async () => {
    // The fake RPC has no answer, so every chain is unavailable: the view must still be there.
    const fixture = fixtureOf('deduct', [8453, 42161]);
    const store = fixture.senders.settingsStore;
    const at = { operator: EARLIER, deployHost: null };
    store.setRpc({ chainId: 10, url: DASH_URL, ...at });
    store.setRpc({ chainId: 8453, url: DASH_URL, ...at });
    store.setRpc({ chainId: 42161, url: DASH_URL, ...at });
    store.setRpc({ chainId: 42161, url: null, ...at });
    const chains = await chainsOf(fixture);
    const earlier = { by: EARLIER, at: ADMIN_NOW };
    expect(chains.map(chain => [chain.chainId, chain.status, chain.rpc])).toEqual([
      [10, 'unavailable', { host: 'dash.example', source: 'dashboard', hasDeploy: false, change: earlier }],
      [8453, 'unavailable', { host: 'dash.example', source: 'dashboard', hasDeploy: true, change: earlier }],
      [42161, 'unavailable', { ...DEPLOY_VIEW, change: earlier }]
    ]);
    expectNoUrl(fixture, JSON.stringify(chains));
  });

  it('gives the deploy view with no dashboard endpoint', async () => {
    const chains = await chainsOf(fixtureOf());
    expect(chains.map(chain => chain.rpc)).toEqual([DEPLOY_VIEW]);
  });
});
