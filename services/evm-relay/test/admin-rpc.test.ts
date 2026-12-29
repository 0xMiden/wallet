/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ADMIN_NOW, ADMIN_URL, OPERATOR_EMAIL, adminFixture, refusal, type AdminFixture } from './admin-fakes';
import { bodyOf, relayConfigOf } from './harness';
import { SUBMIT_JOB } from './relay-fakes';
import type { AdminContext, RpcView } from '../src/admin/contract';
import { createOverview } from '../src/admin/routes/overview';
import { createSetRpc, type RpcChecker } from '../src/admin/routes/rpc';
import { parseConfig, type GasMode } from '../src/config';
import { checkRpcChainId, envInEffect } from '../src/rpc-settings';

/** A URL whose path and query hold keys. No answer, log line or change log entry may hold them. */
const DASH_URL = 'https://dash.example/v2/dash-secret-key?token=dash-query-key';
/** `secret-key` is also in the path of TEST_RPC_URL, the deploy secret. */
const SECRET_PARTS = ['secret-key', 'dash-query-key', '/v2/'];
const CHANGE = { by: OPERATOR_EMAIL, at: ADMIN_NOW };
const EARLIER = 'earlier@miden.team';
const DEPLOY_VIEW: RpcView = { host: 'rpc.example', source: 'deploy', hasDeploy: true, change: null };

/** Every console line of the running test. */
const lines: unknown[][] = [];

beforeEach(() => {
  lines.length = 0;
  const record = (...args: unknown[]): void => {
    lines.push(args);
  };
  const methods: ('log' | 'info' | 'warn' | 'error')[] = ['log', 'info', 'warn', 'error'];
  for (const method of methods) jest.spyOn(console, method).mockImplementation(record);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function fixtureOf(chains: readonly number[] = [8453], gasMode: GasMode = 'deduct'): AdminFixture {
  return adminFixture({ gasMode, chains, relayConfig: relayConfigOf({}, { feeRecipient: undefined }) });
}

/** The context of one POST /admin/api/rpc, built as the gate builds it: in the env in effect. */
async function contextFor(fixture: AdminFixture, body: unknown): Promise<AdminContext> {
  const record = await fixture.controls.freshSettings(fixture.senders.settings);
  const request = new Request(`${ADMIN_URL}/admin/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ADMIN_URL },
    body: JSON.stringify(body)
  });
  const env = envInEffect(fixture.env, record.rpc);
  return { ...fixture.context, request, url: new URL(request.url), env, config: parseConfig(env) };
}

/** Send the request. The default network check passes. */
async function post(fixture: AdminFixture, body: unknown, check: RpcChecker = async () => undefined) {
  return createSetRpc(check)(await contextFor(fixture, body));
}

/** The chain ids that the Worker serves after the change. */
async function servedChains(fixture: AdminFixture): Promise<number[]> {
  return [...(await contextFor(fixture, {})).config.chains.keys()];
}

/** Give the Sender of the chain one pending relay. */
async function addPendingRelay(fixture: AdminFixture, chainId: number): Promise<void> {
  await fixture.senders.senderOf(chainId).submit({ ...SUBMIT_JOB, chainId });
}

function newestEntry(fixture: AdminFixture) {
  return fixture.senders.settingsStore.auditPage({ limit: 1, before: null }).entries[0];
}

/** Check that `text`, the console and the change log hold no part of a URL. */
function expectNoUrl(fixture: AdminFixture, text: string): void {
  const log = fixture.senders.settingsStore.auditPage({ limit: 100, before: null });
  const all = `${text}${lines.map(String).join('\n')}${JSON.stringify(log)}`;
  for (const part of SECRET_PARTS) expect(all).not.toContain(part);
}

describe('POST /admin/api/rpc: set an endpoint', () => {
  it('replaces the secret of a served chain, records the operator and the hosts, and updates the cache', async () => {
    const fixture = fixtureOf();
    const checks: [string, number][] = [];
    const response = await post(fixture, { chainId: 8453, url: DASH_URL }, async (url, chainId) => {
      checks.push([url, chainId]);
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      chainId: 8453,
      rpc: { host: 'dash.example', source: 'dashboard', hasDeploy: true, change: CHANGE },
      logged: true
    });
    expect(checks).toEqual([[DASH_URL, 8453]]);
    const stored = [{ chainId: 8453, url: DASH_URL, change: CHANGE }];
    expect(fixture.senders.settingsStore.rpc()).toEqual(stored);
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
    expect((await fixture.controls.settings(fixture.senders.settings)).rpc).toEqual(stored);
    expect(fixture.senders.settingsReads).toBe(reads);
    expectNoUrl(fixture, text);
  });

  it('adds a chain with no secret, so the Worker serves it', async () => {
    const fixture = fixtureOf();
    await expect(bodyOf(await post(fixture, { chainId: 10, url: DASH_URL }))).resolves.toEqual({
      chainId: 10,
      rpc: { host: 'dash.example', source: 'dashboard', hasDeploy: false, change: CHANGE },
      logged: true
    });
    expect(newestEntry(fixture)).toMatchObject({ action: 'rpc_set', before: 'not served', after: 'dash.example' });
    await expect(servedChains(fixture)).resolves.toEqual([10, 8453]);
  });

  /** A network check that no request may reach. */
  const noCheck: RpcChecker = async () => {
    throw new Error('The route asked the network.');
  };

  it('refuses a chain that the config parser does not accept in the gas mode in effect, and changes nothing', async () => {
    const fixture = fixtureOf([8453], 'sponsor');
    fixture.senders.settingsStore.setGasMode('deduct', EARLIER, 'sponsor');
    // Chain 999 has no native price, which deduct mode needs.
    await expect(refusal(post(fixture, { chainId: 999, url: DASH_URL }, noCheck))).resolves.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct.'
    });
    expect(fixture.senders.settingsStore.rpc()).toEqual([]);
  });

  // The rules of the URL have their cases in rpc-settings.test.ts.
  it.each([['http', 'http://dash.example/', 'url must be an https: URL.']])(
    'refuses %s before the network check, and changes nothing',
    async (_name, url, message) => {
      const fixture = fixtureOf();
      await expect(refusal(post(fixture, { chainId: 8453, url }, noCheck))).resolves.toMatchObject({
        status: 400,
        code: 'invalid_request',
        message
      });
      expect(fixture.senders.settingsStore.rpc()).toEqual([]);
    }
  );

  it('refuses an endpoint of another chain, and one that does not answer, with no URL in the error', async () => {
    const fixture = fixtureOf();
    const answering =
      (response: () => Response): RpcChecker =>
      (url, chainId) =>
        checkRpcChainId(url, chainId, async () => response());
    const body = { chainId: 8453, url: DASH_URL };

    const otherChain = answering(() => Response.json({ jsonrpc: '2.0', id: 1, result: '0xa' }));
    const wrong = await refusal(post(fixture, body, otherChain));
    expect(wrong).toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'The endpoint answers for chain 10, not 8453.'
    });

    const failing = answering(() => new Response(`no: ${DASH_URL}`, { status: 503 }));
    const down = await refusal(post(fixture, body, failing));
    expect(down).toMatchObject({ status: 502, code: 'rpc_unavailable', message: 'The endpoint did not answer.' });

    expect(fixture.senders.settingsStore.rpc()).toEqual([]);
    expectNoUrl(fixture, `${String(wrong)}${String(down)}`);
  });

  it('answers 503 with a fixed log line when the settings cannot store the endpoint', async () => {
    const fixture = fixtureOf();
    fixture.senders.settingsWriteError = new Error(`write failed for ${DASH_URL}`);
    await expect(refusal(post(fixture, { chainId: 8453, url: DASH_URL }))).resolves.toMatchObject({
      status: 503,
      code: 'service_unavailable',
      message: 'The service is not available.'
    });
    expect(lines).toEqual([['evm-relay: the RPC setting could not be stored.']]);
  });
});

describe('POST /admin/api/rpc: remove an endpoint', () => {
  it('goes back to the secret of a chain that has one, with the change of the removal', async () => {
    const fixture = fixtureOf();
    await post(fixture, { chainId: 8453, url: DASH_URL });
    // A chain with a secret stays served, so a pending relay does not block the removal.
    await addPendingRelay(fixture, 8453);
    await expect(bodyOf(await post(fixture, { chainId: 8453, url: null }))).resolves.toEqual({
      chainId: 8453,
      rpc: { ...DEPLOY_VIEW, change: CHANGE },
      logged: true
    });
    expect(newestEntry(fixture)).toMatchObject({ action: 'rpc_removed', before: 'dash.example', after: 'rpc.example' });
  });

  it('refuses with 409 busy while the Sender of a chain with no secret holds a pending relay', async () => {
    const fixture = fixtureOf();
    await post(fixture, { chainId: 10, url: DASH_URL });
    await addPendingRelay(fixture, 10);
    await expect(refusal(post(fixture, { chainId: 10, url: null }))).resolves.toMatchObject({
      status: 409,
      code: 'busy',
      message: 'The chain has pending relays.'
    });
    await expect(servedChains(fixture)).resolves.toEqual([10, 8453]);
  });

  it('refuses with 503 when the Sender of a chain with no secret does not answer', async () => {
    const fixture = fixtureOf();
    await post(fixture, { chainId: 10, url: DASH_URL });
    jest.spyOn(fixture.senders.senderOf(10), 'stats').mockImplementation(() => {
      throw new Error('The Sender does not answer.');
    });
    await expect(refusal(post(fixture, { chainId: 10, url: null }))).resolves.toMatchObject({ status: 503 });
    await expect(servedChains(fixture)).resolves.toEqual([10, 8453]);
  });
});

describe('the rpc view of GET /admin/api/overview', () => {
  it('gives the endpoint of each chain, on an unavailable chain too, and never a URL', async () => {
    // The fake RPC has no answer, so every chain is unavailable: the view must still be there.
    const fixture = fixtureOf([8453, 42161]);
    const store = fixture.senders.settingsStore;
    const by = { operator: EARLIER, deployHost: null };
    for (const chainId of [10, 8453, 42161]) store.setRpc({ chainId, url: DASH_URL, ...by });
    store.setRpc({ chainId: 42161, url: null, ...by });

    const { chains } = await bodyOf(await createOverview(new Map())(fixture.context));
    const dashboard = { host: 'dash.example', source: 'dashboard', change: { by: EARLIER, at: ADMIN_NOW } };
    expect(chains).toEqual([
      expect.objectContaining({ chainId: 10, status: 'unavailable', rpc: { ...dashboard, hasDeploy: false } }),
      expect.objectContaining({ chainId: 8453, status: 'unavailable', rpc: { ...dashboard, hasDeploy: true } }),
      expect.objectContaining({
        chainId: 42161,
        status: 'unavailable',
        rpc: { ...DEPLOY_VIEW, change: { by: EARLIER, at: ADMIN_NOW } }
      })
    ]);
    expectNoUrl(fixture, JSON.stringify(chains));
  });
});
