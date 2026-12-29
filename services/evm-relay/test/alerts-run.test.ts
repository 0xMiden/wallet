/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ADMIN_ORIGIN, CLIENT_SECRET, GOOGLE_VARS } from './admin-auth-fakes';
import { FakeGoogle, REFRESH_TOKEN, captureConsole, consoleLines, expectNoSecret, sealedToken } from './alerts-fakes';
import { TEST_EXECUTOR, TestSenders, createHarness } from './harness';
import type { RpcBatch } from '../src/admin/contract';
import { GMAIL_SEND_URL, GOOGLE_TOKEN_URL } from '../src/alerts/gmail';
import { REMINDER_INTERVAL_MS } from '../src/alerts/rule';
import { scheduledAlerts, type AlertRunDeps } from '../src/alerts/run';
import worker, { handleScheduled } from '../src/index';
import type { SenderDirectory } from '../src/sender';
import type { Env } from '../src/types';

const ETHER = 10n ** 18n;
/** The cost of one relay in the stats of each Sender: 0.001 of the native token. */
const RELAY_COST = 10n ** 15n;
const RUN_INTERVAL_MS = 5 * 60 * 1000;
const CHAINS = [8453, 42161, 10];
const OPERATOR = 'operator@miden.team';
const SENDER = 'sender@miden.team';

/** The chain state of the fakes. A chain has a balance of 1 of the native token unless a test sets another. */
class World {
  /** The native balance of a chain, an Error that its read throws, or `hanging` for a read that never ends. */
  readonly balances = new Map<number, bigint | Error | 'hanging'>();
  /** False: no Sender knows a relay cost, and the fee read fails, so no relay count is known. */
  knownCost = true;
  /** The chain ids of each RPC batch. */
  readonly batches: number[] = [];

  constructor(private readonly testSenders: TestSenders) {}

  readonly rpc: RpcBatch = async (chainId, calls) => {
    this.batches.push(chainId);
    const balance = this.balances.get(chainId) ?? ETHER;
    if (balance === 'hanging') return new Promise(() => undefined);
    if (balance instanceof Error) throw balance;
    return calls.map(call =>
      call.method === 'eth_getBalance'
        ? { result: `0x${balance.toString(16)}` }
        : { error: { code: -1, message: 'no' } }
    );
  };

  /** The Senders of the harness, with a known mean relay cost. */
  readonly senders: SenderDirectory = chainId => {
    const client = this.testSenders.directory(chainId);
    return {
      ...client,
      stats: async () => ({
        ...(await client.stats()),
        recentRelayCostWei: this.knownCost ? RELAY_COST.toString() : null
      })
    };
  };

  /** Set the relays left of a chain: the balance pays this many relays. */
  relays(chainId: number, count: number): void {
    this.balances.set(chainId, RELAY_COST * BigInt(count));
  }
}

interface Setup {
  senders: TestSenders;
  world: World;
  google: FakeGoogle;
  deps: AlertRunDeps;
}

function setupOf(): Setup {
  const env: Env = { ...createHarness({ chains: CHAINS }).env, ...GOOGLE_VARS };
  const senders = new TestSenders();
  const world = new World(senders);
  const google = new FakeGoogle();
  const deps: AlertRunDeps = {
    env,
    settings: senders.settings,
    alerts: senders.alerts,
    senders: world.senders,
    rpc: world.rpc,
    fetch: google.fetch,
    now: () => senders.alertsClock.now,
    chainTimeoutMs: 50
  };
  return { senders, world, google, deps };
}

/** A connected sender, and two operators who get alerts. Base has 1 relay left. */
async function readySetup(): Promise<Setup> {
  const setup = setupOf();
  const { alertsStore, alertsClock } = setup.senders;
  alertsStore.connectSender({ email: SENDER, sealedToken: await sealedToken(), replace: null });
  alertsStore.recordOperator(OPERATOR);
  alertsClock.now += 1;
  alertsStore.recordOperator(SENDER);
  setup.world.relays(8453, 1);
  return setup;
}

/** Run the alerts one time, `afterMs` after the last run. */
function run(setup: Setup, afterMs = 0) {
  setup.senders.alertsClock.now += afterMs;
  return scheduledAlerts(setup.deps);
}

const storedState = (setup: Setup): string => setup.senders.alertsStore.runRead().state;
const lowChains = (setup: Setup): string[] => Object.keys(JSON.parse(storedState(setup))).sort();

beforeEach(() => captureConsole());

afterEach(() => {
  expectNoSecret(consoleLines.join('\n'));
  jest.restoreAllMocks();
});

describe('scheduled alerts', () => {
  it('stops with no RPC read and no Google request when no sender is connected', async () => {
    const setup = setupOf();
    setup.world.relays(8453, 1);
    await expect(run(setup)).resolves.toBe('no_sender');
    expect(setup.world.batches).toEqual([]);
    expect(setup.google.requests).toEqual([]);
  });

  it('sends one email for all low chains to the operators who get alerts, from the sender', async () => {
    const setup = await readySetup();
    setup.senders.alertsStore.recordOperator('off@miden.team');
    setup.senders.alertsStore.setEnabled('off@miden.team', false);
    setup.world.relays(8453, 4);
    setup.world.relays(42161, 10);
    setup.world.relays(10, 11);
    await expect(run(setup)).resolves.toBe('sent');
    const messages = setup.google.messages();
    expect(messages).toHaveLength(1);
    const [message] = messages;
    expect(message?.headers.get('from')).toBe(SENDER);
    expect(message?.to).toEqual([SENDER, OPERATOR]);
    expect(message?.subject).toBe('EVM relay: low gas on 2 chains');
    expect(message?.text).toContain('Base (chain 8453)\n  Relays left: 4\n  Gas balance: 0.004 ETH\n  Status: low');
    expect(message?.text).toContain('Arbitrum One (chain 42161)\n  Relays left: 10\n  Gas balance: 0.01 ETH');
    expect(message?.text).not.toContain('chain 10)');
    expect(message?.text).toContain(TEST_EXECUTOR);
    expect(message?.text).toContain(`Dashboard: ${ADMIN_ORIGIN}/admin/`);
    expect(setup.google.requests.map(request => request.url)).toEqual([GOOGLE_TOKEN_URL, GMAIL_SEND_URL]);
    expect(lowChains(setup)).toEqual(['42161', '8453']);
  });

  it('sends nothing on the next run, a reminder after 24 hours, and nothing after recovery', async () => {
    const setup = await readySetup();
    await expect(run(setup)).resolves.toBe('sent');
    await expect(run(setup, RUN_INTERVAL_MS)).resolves.toBe('quiet');
    setup.world.relays(8453, 3);
    await expect(run(setup, REMINDER_INTERVAL_MS)).resolves.toBe('sent');
    const reminder = setup.google.messages()[1];
    expect(reminder?.subject).toBe('Reminder: EVM relay: low gas on Base (3 relays left)');
    expect(reminder?.text).toContain('Status: still low (reminder)');
    // Recovery: the state goes, and a new low reading is a new alert.
    setup.world.relays(8453, 21);
    await expect(run(setup, RUN_INTERVAL_MS)).resolves.toBe('quiet');
    expect(storedState(setup)).toBe('{}');
    setup.world.relays(8453, 5);
    await expect(run(setup, RUN_INTERVAL_MS)).resolves.toBe('sent');
    expect(setup.google.messages()).toHaveLength(3);
  });

  it('leaves out a paused chain, and keeps the state of a chain that cannot be read', async () => {
    const setup = await readySetup();
    setup.world.relays(42161, 1);
    await setup.senders.directory(42161).setPaused(true, OPERATOR);
    await expect(run(setup)).resolves.toBe('sent');
    expect(setup.world.batches).not.toContain(42161);
    expect(setup.google.messages()[0]?.subject).toBe('EVM relay: low gas on Base (1 relay left)');
    // Base cannot be read: its state stays, and no email goes.
    setup.world.balances.set(8453, new Error('node down'));
    await expect(run(setup, REMINDER_INTERVAL_MS)).resolves.toBe('quiet');
    expect(lowChains(setup)).toEqual(['8453']);
    expect(consoleLines).toEqual(['evm-relay: the alert run could not read a chain.']);
  });

  it('gives each chain a time limit, so a chain that does not answer does not stop the others', async () => {
    const setup = await readySetup();
    setup.world.balances.set(42161, 'hanging');
    await expect(run(setup)).resolves.toBe('sent');
    expect(setup.world.batches).toContain(42161);
  });

  it('reads a chain with an empty balance and no relay cost as 0 relays left, and another as unknown', async () => {
    const setup = await readySetup();
    setup.world.knownCost = false;
    setup.world.balances.set(8453, 0n);
    await expect(run(setup)).resolves.toBe('sent');
    // A balance with no known relay cost gives no count, so the other chains have no alert.
    expect(setup.google.messages()[0]?.subject).toBe('EVM relay: low gas on Base (0 relays left)');
  });

  it('keeps the state as unsent after a failed send, and the next run sends again', async () => {
    const setup = await readySetup();
    setup.google.send = 'error';
    await expect(run(setup)).resolves.toBe('failed');
    expect(setup.senders.alertsStore.runRead()).toMatchObject({ sender: { email: SENDER }, state: '{}' });
    setup.google.send = 'ok';
    await expect(run(setup, RUN_INTERVAL_MS)).resolves.toBe('sent');
  });

  it.each<[string, Partial<Pick<FakeGoogle, 'token' | 'send'>>]>([
    ['the token refresh', { token: 'invalid_grant' }],
    ['the send', { send: 'unauthorized' }]
  ])('removes the sender with a change log entry when Google refuses the permission (%s)', async (_step, refusal) => {
    const setup = await readySetup();
    Object.assign(setup.google, refusal);
    await expect(run(setup)).resolves.toBe('removed');
    expect(setup.senders.alertsStore.runRead()).toEqual({ sender: null, state: '{}' });
    const page = await setup.senders.settingsStore.auditPage({ limit: 5, before: null });
    expect(page.entries[0]).toMatchObject({
      action: 'alert_sender_disconnected',
      by: 'relay',
      before: SENDER,
      after: null,
      details: ['Google refused the permission.']
    });
  });

  it('sends once when two runs overlap', async () => {
    const setup = await readySetup();
    let release = (): void => undefined;
    setup.google.gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const first = run(setup);
    // Wait until the first run holds the lease and waits on Google.
    for (let index = 0; index < 100 && setup.google.requests.length === 0; index += 1) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    expect(setup.google.requests).toHaveLength(1);
    await expect(run(setup)).resolves.toBe('busy');
    release();
    await expect(first).resolves.toBe('sent');
    // A third run sees the stored state.
    await expect(run(setup)).resolves.toBe('quiet');
    expect(setup.google.to(GMAIL_SEND_URL)).toHaveLength(1);
  });

  it('never throws, and logs one fixed line', async () => {
    const setup = await readySetup();
    setup.senders.alertsError = new Error(`storage down ${REFRESH_TOKEN} ${CLIENT_SECRET}`);
    await expect(run(setup)).resolves.toBe('failed');
    expect(consoleLines).toEqual(['evm-relay: the alert run failed.']);
  });

  it('keeps every secret out of the log, the change log and the email', async () => {
    const setup = await readySetup();
    await expect(run(setup)).resolves.toBe('sent');
    const { settingsDatabase, settingsStore } = setup.senders;
    expectNoSecret(JSON.stringify(settingsDatabase.run('SELECT * FROM alert_sender')));
    setup.google.token = 'invalid_grant';
    await expect(run(setup, REMINDER_INTERVAL_MS)).resolves.toBe('removed');
    const page = await settingsStore.auditPage({ limit: 10, before: null });
    expect(page.entries).toHaveLength(2);
    expectNoSecret(JSON.stringify(page));
    const [message] = setup.google.messages();
    expectNoSecret(`${message?.subject}\n${message?.text}`);
    // The afterEach checks the log lines.
    expect(consoleLines).not.toEqual([]);
  });
});

describe('the scheduled handler of the Worker', () => {
  it('is exported, and resolves with one fixed log line when the storage binding is missing', async () => {
    expect(typeof worker.scheduled).toBe('function');
    const env: Env = { ...createHarness({ chains: CHAINS, senderBinding: false }).env, ...GOOGLE_VARS };
    await expect(handleScheduled(env)).resolves.toBeUndefined();
    expect(consoleLines).toEqual(['evm-relay: the alert run failed.']);
  });
});
