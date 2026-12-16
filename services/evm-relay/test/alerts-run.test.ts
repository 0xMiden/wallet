/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import {
  ADMIN_ORIGIN,
  CLIENT_SECRET,
  FakeGoogle,
  GOOGLE_VARS,
  REFRESH_TOKEN,
  captureConsole,
  consoleLines,
  expectNoSecret,
  googleAuth,
  sealedToken
} from './alerts-fakes';
import { TEST_EXECUTOR, TestSenders, createHarness } from './harness';
import type { RpcBatch } from '../src/admin/contract';
import { REMINDER_INTERVAL_MS } from '../src/alerts/rule';
import { CHAIN_READ_TIMEOUT_MS, gasBalanceText, scheduledAlerts, type AlertRunDeps } from '../src/alerts/run';
import { ALERT_LEASE_MS } from '../src/alerts/store';
import type { RpcCall, RpcOutcome } from '../src/chain';
import { ConfigError, GOOGLE_API, GOOGLE_OIDC, googleApiEndpoints, type AdminGoogleAuth } from '../src/config';
import worker, { handleScheduled } from '../src/index';
import type { ChainControl, HistoryPage, SenderDirectory, SenderStats } from '../src/sender';
import type { Env } from '../src/types';

const ETHER = 10n ** 18n;
/** The cost of one relay in the stats of each Sender: 0.001 of the native token. */
const RELAY_COST = 10n ** 15n;
const CHAINS = [8453, 42161, 10];
const OPERATOR = 'operator@miden.team';
const SENDER = 'sender@miden.team';

function statsOf(knownCost: boolean): SenderStats {
  return {
    pending: 0,
    relays: { succeeded: 3, reverted: 0, expired: 0 },
    rebalances: { succeeded: 0, reverted: 0, expired: 0 },
    relaysLast24h: 1,
    gasSpentWei: '3000000000000000',
    recentRelayCostWei: knownCost ? RELAY_COST.toString() : null,
    charges: { relays: 0, estimatedCostWei: '0', usedCostWei: '0', taken: [] }
  };
}

/** The chain state of the fakes: the native balance of each chain (or an Error), and the paused chains. */
class World {
  readonly balances = new Map<number, bigint | Error>();
  readonly paused = new Set<number>();
  readonly controlErrors = new Set<number>();
  /** Chains whose read never ends. */
  readonly hanging = new Set<number>();
  /** False: no Sender knows a relay cost, and the fee read fails, so no relay count is known. */
  knownCost = true;
  /** The chain ids of each RPC batch. */
  readonly batches: number[] = [];

  constructor() {
    for (const chainId of CHAINS) this.balances.set(chainId, ETHER);
  }

  readonly rpc: RpcBatch = async (chainId: number, calls: RpcCall[]): Promise<RpcOutcome[]> => {
    this.batches.push(chainId);
    if (this.hanging.has(chainId)) return new Promise<RpcOutcome[]>(() => undefined);
    const balance = this.balances.get(chainId) ?? ETHER;
    if (balance instanceof Error) throw balance;
    return calls.map(call =>
      call.method === 'eth_getBalance'
        ? { result: `0x${balance.toString(16)}` }
        : { error: { code: -1, message: 'no' } }
    );
  };

  readonly senders: SenderDirectory = chainId => ({
    get: async () => null,
    submit: async () => {
      throw new Error('The alerts must not submit.');
    },
    history: async (): Promise<HistoryPage> => {
      throw new Error('The alerts must not read the history.');
    },
    stats: async () => statsOf(this.knownCost),
    control: async (): Promise<ChainControl> => {
      if (this.controlErrors.has(chainId)) throw new Error('The Sender does not answer.');
      return { paused: this.paused.has(chainId), pausedChange: null, targets: null, targetsChange: null };
    },
    setPaused: async () => {
      throw new Error('The alerts must not change the control.');
    },
    setTargets: async () => {
      throw new Error('The alerts must not change the control.');
    }
  });

  /** Relays left of a chain: the balance pays this many relays. */
  relays(chainId: number, count: number): void {
    this.balances.set(chainId, RELAY_COST * BigInt(count));
  }
}

interface Setup {
  env: Env;
  senders: TestSenders;
  world: World;
  google: FakeGoogle;
  deps: AlertRunDeps;
}

function setupOf(vars: Env = {}): Setup {
  const harness = createHarness({ chains: CHAINS });
  const env: Env = { ...harness.env, ...GOOGLE_VARS, ...vars };
  const senders = new TestSenders();
  const world = new World();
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
  return { env, senders, world, google, deps };
}

async function connect(setup: Setup, secret: string = CLIENT_SECRET): Promise<void> {
  setup.senders.alertsStore.connectSender({
    email: SENDER,
    sealedToken: await sealedToken(REFRESH_TOKEN, secret),
    replace: null
  });
}

/** A connected sender and two operators who get alerts. */
async function readySetup(): Promise<Setup> {
  const setup = setupOf();
  await connect(setup);
  setup.senders.alertsStore.recordOperator(OPERATOR);
  setup.senders.alertsClock.now += 1;
  setup.senders.alertsStore.recordOperator(SENDER);
  return setup;
}

const run = (setup: Setup) => scheduledAlerts(setup.deps);

function advance(setup: Setup, ms: number): void {
  setup.senders.alertsClock.now += ms;
}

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
    expect(setup.senders.alertsCalls).toEqual(['runRead']);
  });

  it('stops with no RPC read when the sender does not open with the client secret', async () => {
    const setup = setupOf();
    await connect(setup, 'GOCSPX-old-secret');
    await expect(run(setup)).resolves.toBe('no_sender');
    expect(setup.world.batches).toEqual([]);
  });

  it('does nothing with the access provider, and with the dashboard off', async () => {
    const access = setupOf({
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      ADMIN_SESSION_SECRET: '',
      ADMIN_ORIGIN: '',
      ACCESS_TEAM_DOMAIN: 'https://miden-test.cloudflareaccess.com',
      ACCESS_AUD: 'test-aud'
    });
    await expect(run(access)).resolves.toBe('off');
    expect(access.senders.alertsCalls).toEqual([]);
    const off = setupOf({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', ADMIN_SESSION_SECRET: '', ADMIN_ORIGIN: '' });
    off.env.ADMIN_EMAIL_DOMAIN = '';
    await expect(run(off)).resolves.toBe('off');
  });

  it('sends one email for all low chains to the operators who get alerts, from the sender', async () => {
    const setup = await readySetup();
    setup.senders.alertsStore.recordOperator('off@miden.team');
    setup.senders.alertsStore.setEnabled('off@miden.team', false);
    setup.world.relays(8453, 4);
    setup.world.relays(42161, 10);
    setup.world.relays(10, 11);
    await expect(run(setup)).resolves.toBe('sent');
    expect(setup.world.batches.sort()).toEqual([10, 42161, 8453].sort());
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
    expectNoSecret(message?.text ?? '');
    // The token refresh and the send: the endpoints of Google.
    expect(setup.google.requests.map(request => request.url)).toEqual([GOOGLE_API.token, GOOGLE_API.gmailSend]);
    const state = JSON.parse(setup.senders.alertsStore.runRead().state);
    expect(Object.keys(state).sort()).toEqual(['42161', '8453']);
  });

  it('sends nothing on the next run, a reminder after 24 hours, and nothing after recovery', async () => {
    const setup = await readySetup();
    setup.world.relays(8453, 2);
    await expect(run(setup)).resolves.toBe('sent');
    advance(setup, 5 * 60 * 1000);
    await expect(run(setup)).resolves.toBe('quiet');
    // In the band between the threshold and two times the threshold, the chain stays low with no email.
    setup.world.relays(8453, 15);
    advance(setup, REMINDER_INTERVAL_MS);
    await expect(run(setup)).resolves.toBe('quiet');
    setup.world.relays(8453, 3);
    await expect(run(setup)).resolves.toBe('sent');
    const reminder = setup.google.messages()[1];
    expect(reminder?.subject).toBe('Reminder: EVM relay: low gas on Base (3 relays left)');
    expect(reminder?.text).toContain('Status: still low (reminder)');
    // Recovery: the state goes, and a new low reading is a new alert.
    setup.world.relays(8453, 21);
    advance(setup, 5 * 60 * 1000);
    await expect(run(setup)).resolves.toBe('quiet');
    expect(setup.senders.alertsStore.runRead().state).toBe('{}');
    setup.world.relays(8453, 5);
    await expect(run(setup)).resolves.toBe('sent');
    expect(setup.google.messages()).toHaveLength(3);
  });

  it('leaves out a paused chain, and keeps the state of a chain that cannot be read', async () => {
    const setup = await readySetup();
    setup.world.relays(8453, 1);
    setup.world.relays(42161, 1);
    setup.world.paused.add(42161);
    await expect(run(setup)).resolves.toBe('sent');
    expect(setup.world.batches).not.toContain(42161);
    expect(setup.google.messages()[0]?.subject).toBe('EVM relay: low gas on Base (1 relay left)');
    // Base cannot be read: its state stays, and no email goes.
    setup.world.balances.set(8453, new Error('node down'));
    setup.world.controlErrors.add(10);
    advance(setup, REMINDER_INTERVAL_MS);
    await expect(run(setup)).resolves.toBe('quiet');
    expect(Object.keys(JSON.parse(setup.senders.alertsStore.runRead().state))).toEqual(['8453']);
    expect(consoleLines).toContain('evm-relay: the alert run could not read a chain.');
  });

  it('gives each chain a time limit, so a chain that does not answer does not stop the others', async () => {
    const setup = await readySetup();
    setup.world.hanging.add(42161);
    setup.world.relays(8453, 2);
    await expect(run(setup)).resolves.toBe('sent');
    expect(CHAIN_READ_TIMEOUT_MS).toBe(15_000);
  });

  it('reads a chain with an empty balance and no relay cost as 0 relays left, and another as unknown', async () => {
    const setup = await readySetup();
    setup.world.knownCost = false;
    setup.world.balances.set(8453, 0n);
    await expect(run(setup)).resolves.toBe('sent');
    const [message] = setup.google.messages();
    expect(message?.subject).toBe('EVM relay: low gas on Base (0 relays left)');
    expect(message?.text).toContain('Relays left: 0\n  Gas balance: 0 ETH');
    // A balance with no known relay cost: no count, so no alert.
    expect(message?.text).not.toContain('Arbitrum');
  });

  it('uses the Google endpoints of the local stand-in when GOOGLE_OIDC_BASE names it', async () => {
    const base = 'http://127.0.0.1:8842';
    const setup = setupOf({ GOOGLE_OIDC_BASE: base, ADMIN_ORIGIN: 'http://127.0.0.1:8841' });
    const google = new FakeGoogle({
      token: `${base}/token`,
      gmailSend: `${base}/gmail/v1/users/me/messages/send`,
      revoke: `${base}/revoke`
    });
    setup.deps.fetch = google.fetch;
    await connect(setup);
    setup.senders.alertsStore.recordOperator(OPERATOR);
    setup.world.relays(8453, 1);
    await expect(run(setup)).resolves.toBe('sent');
    expect(google.requests.map(request => request.url)).toEqual([
      `${base}/token`,
      `${base}/gmail/v1/users/me/messages/send`
    ]);
    expect(google.messages()[0]?.text).toContain('Dashboard: http://127.0.0.1:8841/admin/');
  });

  it('stores the state as sent when no operator gets alerts', async () => {
    const setup = setupOf();
    await connect(setup);
    setup.senders.alertsStore.recordOperator('outside@example.com');
    setup.senders.alertsStore.recordOperator(OPERATOR);
    setup.senders.alertsStore.setEnabled(OPERATOR, false);
    setup.world.relays(8453, 1);
    await expect(run(setup)).resolves.toBe('no_recipients');
    expect(setup.google.requests).toEqual([]);
    expect(Object.keys(JSON.parse(setup.senders.alertsStore.runRead().state))).toEqual(['8453']);
    advance(setup, 5 * 60 * 1000);
    await expect(run(setup)).resolves.toBe('quiet');
  });

  it.each<['rate_limited' | 'error']>([['rate_limited'], ['error']])(
    'keeps the state as unsent after a failed send (%s), and the next run sends again',
    async failure => {
      const setup = await readySetup();
      setup.world.relays(8453, 1);
      setup.google.send = failure;
      await expect(run(setup)).resolves.toBe('failed');
      expect(setup.senders.alertsStore.runRead().state).toBe('{}');
      expect(setup.senders.alertsStore.runRead().sender).not.toBeNull();
      setup.google.send = 'ok';
      advance(setup, 5 * 60 * 1000);
      await expect(run(setup)).resolves.toBe('sent');
    }
  );

  it('keeps the state as unsent when the token endpoint fails', async () => {
    const setup = await readySetup();
    setup.world.relays(8453, 1);
    setup.google.token = 'error';
    await expect(run(setup)).resolves.toBe('failed');
    expect(setup.senders.alertsStore.runRead().state).toBe('{}');
    expect(setup.google.to(GOOGLE_API.gmailSend)).toEqual([]);
  });

  it.each<['invalid_grant' | 'unauthorized']>([['invalid_grant'], ['unauthorized']])(
    'removes the sender with a change log entry when Google refuses the permission (%s)',
    async refusal => {
      const setup = await readySetup();
      setup.world.relays(8453, 1);
      if (refusal === 'invalid_grant') setup.google.token = 'invalid_grant';
      else setup.google.send = 'unauthorized';
      await expect(run(setup)).resolves.toBe('removed');
      expect(setup.senders.alertsStore.runRead()).toEqual({ sender: null, state: '{}' });
      const page = await setup.senders.settingsStore.auditPage({ limit: 5, before: null });
      expect(page.entries[0]).toMatchObject({
        action: 'alert_sender_disconnected',
        by: 'relay',
        chainId: null,
        before: SENDER,
        after: null,
        details: ['Google refused the permission.']
      });
      expectNoSecret(JSON.stringify(page));
      // The next run stops at once.
      await expect(run(setup)).resolves.toBe('no_sender');
    }
  );

  it('sends once when two runs overlap', async () => {
    const setup = await readySetup();
    setup.world.relays(8453, 1);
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
    const second = run(setup);
    await expect(second).resolves.toBe('busy');
    release();
    await expect(first).resolves.toBe('sent');
    expect(setup.google.to(GOOGLE_API.gmailSend)).toHaveLength(1);
    // A third run sees the stored state.
    await expect(run(setup)).resolves.toBe('quiet');
  });

  it('runs again after the lease of a run that stopped ends', async () => {
    const setup = await readySetup();
    setup.world.relays(8453, 1);
    const read = setup.senders.alertsStore.runRead();
    const claim = setup.senders.alertsStore.runClaim({
      expectedState: read.state,
      sealedToken: read.sender?.sealedToken ?? '',
      domain: 'miden.team'
    });
    expect(claim).not.toBeNull();
    await expect(run(setup)).resolves.toBe('busy');
    advance(setup, ALERT_LEASE_MS);
    await expect(run(setup)).resolves.toBe('sent');
  });

  it('never throws, and logs one fixed line', async () => {
    const setup = await readySetup();
    setup.senders.alertsError = new Error(`storage down ${REFRESH_TOKEN} ${CLIENT_SECRET}`);
    await expect(run(setup)).resolves.toBe('failed');
    expect(consoleLines).toEqual(['evm-relay: the alert run failed.']);
    const broken = await readySetup();
    broken.env.RELAYER_PRIVATE_KEY = 'not a key';
    broken.world.relays(8453, 1);
    await expect(run(broken)).resolves.toBe('failed');
    expect(broken.google.requests).toEqual([]);
  });

  it('keeps every secret out of the log, the change log and the email', async () => {
    const setup = await readySetup();
    setup.world.relays(8453, 1);
    await expect(run(setup)).resolves.toBe('sent');
    setup.google.token = 'invalid_grant';
    advance(setup, REMINDER_INTERVAL_MS);
    await expect(run(setup)).resolves.toBe('removed');
    const page = await setup.senders.settingsStore.auditPage({ limit: 10, before: null });
    expectNoSecret(JSON.stringify(page));
    for (const message of setup.google.messages()) expectNoSecret(`${message.subject}\n${message.text}`);
    const sealed = JSON.stringify(setup.senders.settingsDatabase.db.prepare('SELECT * FROM alert_sender').all());
    expectNoSecret(sealed);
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

describe('googleApiEndpoints', () => {
  it('gives the endpoints of Google in production', () => {
    expect(googleApiEndpoints(googleAuth())).toEqual({
      token: 'https://oauth2.googleapis.com/token',
      gmailSend: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
      revoke: 'https://oauth2.googleapis.com/revoke'
    });
  });

  it('gives the local stand-in only for a loopback dashboard origin, and refuses each other value', () => {
    const local = googleAuth({ GOOGLE_OIDC_BASE: 'http://localhost:8842', ADMIN_ORIGIN: 'http://127.0.0.1:8841' });
    expect(googleApiEndpoints(local).revoke).toBe('http://localhost:8842/revoke');
    // The settings parse refuses the stand-in for a deployed origin; the endpoints check it again.
    expect(() => googleAuth({ GOOGLE_OIDC_BASE: 'http://127.0.0.1:8842' })).toThrow(ConfigError);
    const forged: AdminGoogleAuth = { ...googleAuth(), oidc: { ...GOOGLE_OIDC, token: 'https://evil.example/token' } };
    expect(() => googleApiEndpoints(forged)).toThrow(ConfigError);
    const notLoopback: AdminGoogleAuth = { ...local, loopback: false };
    expect(() => googleApiEndpoints(notLoopback)).toThrow(ConfigError);
  });
});

describe('gasBalanceText', () => {
  it.each<[bigint, string]>([
    [0n, '0 ETH'],
    [ETHER, '1 ETH'],
    [ETHER + 2_100_000_000_000_000n, '1.0021 ETH'],
    [123_456_789_000_000_000n, '0.123456 ETH'],
    [1n, 'less than 0.000001 ETH']
  ])('formats %s wei as %s', (wei, text) => {
    expect(gasBalanceText(wei, 'ETH')).toBe(text);
  });
});
