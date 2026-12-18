/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { CLIENT_SECRET, REFRESH_TOKEN, sealedToken } from './alerts-fakes';
import { memoryDatabase } from './sqlite';
import { ALERT_TEST_LIMIT, ALERT_TEST_WINDOW_MS } from '../src/admin/contract';
import { MAX_RECIPIENTS } from '../src/alerts/gmail';
import { openSender } from '../src/alerts/sender';
import {
  ALERT_LEASE_MS,
  AlertStore,
  EMPTY_STATE,
  LAST_SEEN_REFRESH_MS,
  RECIPIENT_ACTIVE_MS,
  RECIPIENT_PRUNE_MS
} from '../src/alerts/store';
import { readAuditPage } from '../src/audit';

const START = 1_700_000_000_000;
const DOMAIN = 'miden.team';

function storeAt(start: number = START) {
  const clock = { now: start };
  const sql = memoryDatabase();
  const store = new AlertStore(sql, () => clock.now);
  const lastSeen = (email: string) =>
    sql.db.prepare('SELECT last_seen FROM alert_recipients WHERE email = ?').get(email);
  const audit = () => readAuditPage(sql, { limit: 50, before: null }).entries;
  return { clock, sql, store, lastSeen, audit };
}

/** The recipients of a claim with a sender of `alice`. */
function recipientsOf(store: AlertStore): string[] {
  const claim = store.runClaim({ expectedState: store.runRead().state, sealedToken: 'sealed', domain: DOMAIN });
  if (claim === null) throw new Error('No claim.');
  store.runFinish(claim.lease, store.runRead().state);
  return claim.recipients;
}

function withSender(store: AlertStore): void {
  expect(store.connectSender({ email: 'alice@miden.team', sealedToken: 'sealed', replace: null })).toBe('ok');
}

describe('alert recipients', () => {
  it('gives alerts by default, also to an operator with no row', () => {
    const { store, lastSeen } = storeAt();
    expect(store.read('new@miden.team', false)).toEqual({ enabled: true, sender: null });
    // A read with no touch adds no row.
    expect(lastSeen('new@miden.team')).toBeUndefined();
    store.recordOperator('new@miden.team');
    expect(store.read('new@miden.team', false).enabled).toBe(true);
  });

  it('keeps the choice of each operator, and a change touches only that row', () => {
    const { store } = storeAt();
    store.recordOperator('a@miden.team');
    store.recordOperator('b@miden.team');
    expect(store.setEnabled('a@miden.team', false)).toEqual({ enabled: false, sender: null });
    expect(store.read('a@miden.team', true).enabled).toBe(false);
    expect(store.read('b@miden.team', true).enabled).toBe(true);
    // A new sign-in keeps the choice.
    store.recordOperator('a@miden.team');
    expect(store.read('a@miden.team', false).enabled).toBe(false);
    expect(store.setEnabled('a@miden.team', true).enabled).toBe(true);
  });

  it('moves last seen on a dashboard read at most once a day', () => {
    const { clock, store, lastSeen } = storeAt();
    store.read('a@miden.team', true);
    expect(lastSeen('a@miden.team')).toEqual({ last_seen: START });
    clock.now = START + LAST_SEEN_REFRESH_MS - 1;
    store.read('a@miden.team', true);
    expect(lastSeen('a@miden.team')).toEqual({ last_seen: START });
    clock.now = START + LAST_SEEN_REFRESH_MS;
    store.read('a@miden.team', true);
    expect(lastSeen('a@miden.team')).toEqual({ last_seen: START + LAST_SEEN_REFRESH_MS });
    // A sign-in always sets it.
    clock.now += 5;
    store.recordOperator('a@miden.team');
    expect(lastSeen('a@miden.team')).toEqual({ last_seen: START + LAST_SEEN_REFRESH_MS + 5 });
  });

  it('sends only to operators with alerts on, seen in 90 days, of the domain, with a simple address', () => {
    const { clock, store } = storeAt();
    withSender(store);
    store.recordOperator('old@miden.team');
    clock.now = START + 1000;
    store.recordOperator('off@miden.team');
    store.setEnabled('off@miden.team', false);
    store.recordOperator('other@example.com');
    store.recordOperator('"quoted"@miden.team');
    store.recordOperator('sub@eng.miden.team');
    store.recordOperator('on@miden.team');
    clock.now = START + RECIPIENT_ACTIVE_MS;
    expect(recipientsOf(store)).toEqual(['on@miden.team', 'old@miden.team']);
    clock.now = START + RECIPIENT_ACTIVE_MS + 1;
    expect(recipientsOf(store)).toEqual(['on@miden.team']);
  });

  it('sends to at most MAX_RECIPIENTS operators, the most recently seen first', () => {
    const { clock, store } = storeAt();
    withSender(store);
    const emails = Array.from({ length: MAX_RECIPIENTS + 5 }, (_value, index) => `op${index}@miden.team`);
    for (const email of emails) {
      clock.now += 1;
      store.recordOperator(email);
    }
    expect(MAX_RECIPIENTS).toBe(50);
    expect(recipientsOf(store)).toEqual(emails.slice(5).reverse());
  });

  it('removes a row that nobody saw in 180 days', () => {
    const { clock, store, lastSeen } = storeAt();
    store.recordOperator('gone@miden.team');
    store.setEnabled('gone@miden.team', false);
    clock.now = START + RECIPIENT_PRUNE_MS;
    store.recordOperator('new@miden.team');
    expect(lastSeen('gone@miden.team')).toEqual({ last_seen: START });
    clock.now = START + RECIPIENT_PRUNE_MS + 1;
    store.recordOperator('new@miden.team');
    expect(lastSeen('gone@miden.team')).toBeUndefined();
    // The choice goes with the row: the operator gets alerts again after a new sign-in.
    store.recordOperator('gone@miden.team');
    expect(store.read('gone@miden.team', false).enabled).toBe(true);
  });
});

describe('alert sender', () => {
  it('keeps the refresh token sealed, and opens it only with the client secret', async () => {
    const { sql, store } = storeAt();
    const sealed = await sealedToken();
    store.connectSender({ email: 'alice@miden.team', sealedToken: sealed, replace: null });
    const rows = JSON.stringify(sql.db.prepare('SELECT * FROM alert_sender').all());
    expect(rows).not.toContain(REFRESH_TOKEN);
    expect(rows).not.toContain(CLIENT_SECRET);
    const stored = store.runRead().sender;
    expect(stored).toEqual({ email: 'alice@miden.team', at: START, sealedToken: sealed });
    await expect(openSender(stored, CLIENT_SECRET)).resolves.toEqual({
      email: 'alice@miden.team',
      at: START,
      sealedToken: sealed,
      refreshToken: REFRESH_TOKEN
    });
    // A changed client secret: the sender reads as no sender.
    await expect(openSender(stored, 'GOCSPX-another-secret')).resolves.toBeNull();
    await expect(openSender(null, CLIENT_SECRET)).resolves.toBeNull();
  });

  it('refuses another operator, takes the same operator again, and replaces a sender that does not open', () => {
    const { clock, store, audit } = storeAt();
    expect(store.connectSender({ email: 'alice@miden.team', sealedToken: 's1', replace: null })).toBe('ok');
    expect(store.connectSender({ email: 'bob@miden.team', sealedToken: 's2', replace: null })).toBe('taken');
    expect(store.connectSender({ email: 'bob@miden.team', sealedToken: 's2', replace: 'other' })).toBe('taken');
    clock.now += 10;
    expect(store.connectSender({ email: 'alice@miden.team', sealedToken: 's3', replace: null })).toBe('ok');
    expect(store.runRead().sender).toEqual({ email: 'alice@miden.team', at: START + 10, sealedToken: 's3' });
    expect(store.connectSender({ email: 'bob@miden.team', sealedToken: 's4', replace: 's3' })).toBe('ok');
    expect(store.runRead().sender?.email).toBe('bob@miden.team');
    expect(audit().map(entry => [entry.action, entry.by, entry.before, entry.after, entry.chainId])).toEqual([
      ['alert_sender_connected', 'bob@miden.team', 'alice@miden.team', 'bob@miden.team', null],
      ['alert_sender_connected', 'alice@miden.team', 'alice@miden.team', 'alice@miden.team', null],
      ['alert_sender_connected', 'alice@miden.team', null, 'alice@miden.team', null]
    ]);
  });

  it('removes the sender, the alert state and the lease in one step, with a change log entry', () => {
    const { store, audit } = storeAt();
    withSender(store);
    expect(store.runStore(EMPTY_STATE, '{"8453":{"lastAlertAt":1,"lowestRelays":3}}')).toBe(true);
    const claim = store.runClaim({ expectedState: store.runRead().state, sealedToken: 'sealed', domain: DOMAIN });
    expect(claim).not.toBeNull();
    const result = store.disconnectSender({ by: 'bob@miden.team', details: [], onlyToken: null });
    expect(result.removed?.email).toBe('alice@miden.team');
    expect(result.record).toEqual({ enabled: true, sender: null });
    expect(store.runRead()).toEqual({ sender: null, state: EMPTY_STATE });
    // The lease is gone with the sender: a new sender can run at once.
    withSender(store);
    expect(store.runClaim({ expectedState: EMPTY_STATE, sealedToken: 'sealed', domain: DOMAIN })).not.toBeNull();
    const [entry] = audit().filter(item => item.action === 'alert_sender_disconnected');
    expect(entry).toMatchObject({ by: 'bob@miden.team', before: 'alice@miden.team', after: null, details: [] });
  });

  it('removes nothing when there is no sender or when the token is another one', () => {
    const { store, audit } = storeAt();
    expect(store.disconnectSender({ by: 'a@miden.team', details: [], onlyToken: null }).removed).toBeNull();
    withSender(store);
    expect(store.disconnectSender({ by: 'relay', details: ['x'], onlyToken: 'old' }).removed).toBeNull();
    expect(store.runRead().sender?.email).toBe('alice@miden.team');
    expect(audit().filter(item => item.action === 'alert_sender_disconnected')).toEqual([]);
  });
});

describe('test email limit', () => {
  it('counts ALERT_TEST_LIMIT tests for each operator in one hour', () => {
    const { clock, store } = storeAt();
    expect(store.testStart('a@miden.team')).toEqual({ status: 'no_sender' });
    withSender(store);
    for (let index = 0; index < ALERT_TEST_LIMIT; index += 1) {
      clock.now = START + index;
      expect(store.testStart('a@miden.team').status).toBe('ok');
    }
    expect(store.testStart('a@miden.team')).toEqual({ status: 'limited', retryAfterMs: ALERT_TEST_WINDOW_MS - 4 });
    // Another operator has its own count.
    expect(store.testStart('b@miden.team').status).toBe('ok');
    clock.now = START + ALERT_TEST_WINDOW_MS;
    expect(store.testStart('a@miden.team').status).toBe('ok');
  });
});

describe('alert state and lease', () => {
  it('reads the empty state, and stores a state only when it is still the expected one', () => {
    const { store } = storeAt();
    expect(store.runRead()).toEqual({ sender: null, state: EMPTY_STATE });
    expect(store.runStore('{"x":1}', '{}')).toBe(false);
    expect(store.runStore(EMPTY_STATE, '{"a":1}')).toBe(true);
    expect(store.runRead().state).toBe('{"a":1}');
  });

  it('gives one lease at a time, and the lease ends after ALERT_LEASE_MS', () => {
    const { clock, store } = storeAt();
    withSender(store);
    const request = { expectedState: EMPTY_STATE, sealedToken: 'sealed', domain: DOMAIN };
    const first = store.runClaim(request);
    expect(first).not.toBeNull();
    expect(store.runClaim(request)).toBeNull();
    // A run with no lease cannot store while the lease is live.
    expect(store.runStore(EMPTY_STATE, '{"b":1}')).toBe(false);
    clock.now = START + ALERT_LEASE_MS;
    const second = store.runClaim(request);
    expect(second).not.toBeNull();
    // The first run lost its lease: it stores nothing.
    expect(store.runFinish(first?.lease ?? '', '{"first":1}')).toBe(false);
    expect(store.runFinish(second?.lease ?? '', '{"second":1}')).toBe(true);
    expect(store.runRead().state).toBe('{"second":1}');
  });

  it('gives no lease when the state or the sender changed since the read', () => {
    const { store } = storeAt();
    withSender(store);
    expect(store.runClaim({ expectedState: '{"old":1}', sealedToken: 'sealed', domain: DOMAIN })).toBeNull();
    expect(store.runClaim({ expectedState: EMPTY_STATE, sealedToken: 'another', domain: DOMAIN })).toBeNull();
  });

  it('ignores a damaged lease', () => {
    const { sql, store } = storeAt();
    withSender(store);
    sql.run("INSERT INTO alert_meta (key, value) VALUES ('lease', 'not json')");
    expect(store.runClaim({ expectedState: EMPTY_STATE, sealedToken: 'sealed', domain: DOMAIN })).not.toBeNull();
  });
});
