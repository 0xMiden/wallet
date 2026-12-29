/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { CLIENT_SECRET } from './admin-auth-fakes';
import { LOW_STATE, REFRESH_TOKEN, sealedToken } from './alerts-fakes';
import { memoryDatabase } from './sqlite';
import { openSender } from '../src/alerts/sender';
import { ALERT_LEASE_MS, AlertStore, EMPTY_STATE, RECIPIENT_ACTIVE_MS, RECIPIENT_PRUNE_MS } from '../src/alerts/store';
import { readAuditPage } from '../src/audit';

const START = 1_700_000_000_000;
const CLAIM = { expectedState: EMPTY_STATE, sealedToken: 'sealed', domain: 'miden.team' };

function storeAt() {
  const clock = { now: START };
  const sql = memoryDatabase();
  const store = new AlertStore(sql, () => clock.now);
  const emails = () => sql.run('SELECT email FROM alert_recipients ORDER BY email').map(row => row.email);
  const audit = () => readAuditPage(sql, { limit: 50, before: null }).entries;
  return { clock, sql, store, emails, audit };
}

/** The recipients of a claim with the sender of `withSender`. */
function recipientsOf(store: AlertStore): string[] {
  const claim = store.runClaim(CLAIM);
  if (claim === null) throw new Error('No claim.');
  store.runFinish(claim.lease, EMPTY_STATE);
  return claim.recipients;
}

function withSender(store: AlertStore): void {
  expect(store.connectSender({ email: 'alice@miden.team', sealedToken: 'sealed', replace: null })).toBe('ok');
}

describe('alert recipients', () => {
  it('keeps the choice of each operator, and a change touches only that row', () => {
    const { store } = storeAt();
    store.recordOperator('a@miden.team');
    store.recordOperator('b@miden.team');
    expect(store.setEnabled('a@miden.team', false)).toEqual({ enabled: false, sender: null });
    expect(store.read('b@miden.team', true).enabled).toBe(true);
    // A new sign-in keeps the choice.
    store.recordOperator('a@miden.team');
    expect(store.read('a@miden.team', false).enabled).toBe(false);
    expect(store.setEnabled('a@miden.team', true).enabled).toBe(true);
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

  it('removes a row that nobody saw in 180 days', () => {
    const { clock, store, emails } = storeAt();
    store.recordOperator('gone@miden.team');
    clock.now = START + RECIPIENT_PRUNE_MS;
    store.recordOperator('new@miden.team');
    expect(emails()).toEqual(['gone@miden.team', 'new@miden.team']);
    clock.now = START + RECIPIENT_PRUNE_MS + 1;
    store.recordOperator('new@miden.team');
    expect(emails()).toEqual(['new@miden.team']);
  });
});

describe('alert sender', () => {
  it('keeps the refresh token sealed, and opens it only with the client secret', async () => {
    const { sql, store } = storeAt();
    const sealed = await sealedToken();
    store.connectSender({ email: 'alice@miden.team', sealedToken: sealed, replace: null });
    const rows = JSON.stringify(sql.run('SELECT * FROM alert_sender'));
    expect(rows).toContain(sealed);
    expect(rows).not.toContain(REFRESH_TOKEN);
    const stored = store.runRead().sender;
    await expect(openSender(stored, CLIENT_SECRET)).resolves.toEqual({
      email: 'alice@miden.team',
      at: START,
      sealedToken: sealed,
      refreshToken: REFRESH_TOKEN
    });
    // A changed client secret: the sender reads as no sender.
    await expect(openSender(stored, 'GOCSPX-another-secret')).resolves.toBeNull();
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
    expect(audit().map(entry => [entry.action, entry.by, entry.before, entry.after])).toEqual([
      ['alert_sender_connected', 'bob@miden.team', 'alice@miden.team', 'bob@miden.team'],
      ['alert_sender_connected', 'alice@miden.team', 'alice@miden.team', 'alice@miden.team'],
      ['alert_sender_connected', 'alice@miden.team', null, 'alice@miden.team']
    ]);
  });

  it('removes the sender, the alert state and the lease in one step, with a change log entry', () => {
    const { store, audit } = storeAt();
    withSender(store);
    expect(store.runStore(EMPTY_STATE, LOW_STATE)).toBe(true);
    expect(store.runClaim({ ...CLAIM, expectedState: LOW_STATE })).not.toBeNull();
    const result = store.disconnectSender({ by: 'bob@miden.team', details: [], onlyToken: null });
    expect(result.removed?.email).toBe('alice@miden.team');
    expect(result.record).toEqual({ enabled: true, sender: null });
    expect(store.runRead()).toEqual({ sender: null, state: EMPTY_STATE });
    expect(audit()[0]).toMatchObject({
      action: 'alert_sender_disconnected',
      by: 'bob@miden.team',
      before: 'alice@miden.team',
      after: null
    });
    // The lease is gone with the sender: a new sender can run at once.
    withSender(store);
    expect(store.runClaim(CLAIM)).not.toBeNull();
  });

  it('removes nothing when there is no sender or when the token is another one', () => {
    const { store, audit } = storeAt();
    expect(store.disconnectSender({ by: 'a@miden.team', details: [], onlyToken: null }).removed).toBeNull();
    withSender(store);
    expect(store.disconnectSender({ by: 'relay', details: ['x'], onlyToken: 'old' }).removed).toBeNull();
    expect(store.runRead().sender?.email).toBe('alice@miden.team');
    expect(audit().map(entry => entry.action)).toEqual(['alert_sender_connected']);
  });
});

describe('alert state and lease', () => {
  it('gives one lease at a time, and the lease ends after ALERT_LEASE_MS', () => {
    const { clock, store } = storeAt();
    withSender(store);
    const first = store.runClaim(CLAIM);
    expect(first).not.toBeNull();
    clock.now = START + ALERT_LEASE_MS - 1;
    expect(store.runClaim(CLAIM)).toBeNull();
    // A run with no lease cannot store while the lease is live.
    expect(store.runStore(EMPTY_STATE, LOW_STATE)).toBe(false);
    clock.now = START + ALERT_LEASE_MS;
    const second = store.runClaim(CLAIM);
    expect(second).not.toBeNull();
    // The first run lost its lease: it stores nothing.
    expect(store.runFinish(first?.lease ?? '', '{"first":1}')).toBe(false);
    expect(store.runFinish(second?.lease ?? '', LOW_STATE)).toBe(true);
    expect(store.runRead().state).toBe(LOW_STATE);
  });

  it('gives no lease when the state or the sender changed since the read', () => {
    const { store } = storeAt();
    withSender(store);
    expect(store.runClaim({ ...CLAIM, expectedState: LOW_STATE })).toBeNull();
    expect(store.runClaim({ ...CLAIM, sealedToken: 'another' })).toBeNull();
  });
});
