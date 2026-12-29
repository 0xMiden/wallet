/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { ADMIN_NOW, OPERATOR_EMAIL, adminFixture, refusal, type AdminFixture } from './admin-fakes';
import { TARGET, TestSenders, USDC, bodyOf, chainEntry, relayConfigOf } from './harness';
import { memoryDatabase } from './sqlite';
import { AUDIT_MAX_ENTRIES } from '../src/admin/contract';
import { audit } from '../src/admin/routes/audit';
import { pauseChain, setTargets } from '../src/admin/routes/control';
import { clipText, symbolText, tokenAmountText, type AuditInput } from '../src/audit';
import type { Hex } from '../src/config';
import { SettingsStore } from '../src/gas-mode';

const EARLIER = 'earlier@miden.team';
const BRIDGE: Hex = `0x1234${'00'.repeat(16)}abcd`;
const ENTRY: AuditInput = {
  by: OPERATOR_EMAIL,
  chainId: 8453,
  action: 'chain_paused',
  before: 'running',
  after: 'paused',
  details: []
};

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the change log storage', () => {
  it('gives the entries newest first, page by page with a cursor', async () => {
    const senders = new TestSenders();
    for (const after of ['step 1', 'step 2', 'step 3']) senders.settingsStore.appendAudit({ ...ENTRY, after });
    /** One page of the route: the ids of its entries, and its cursor. */
    const page = async (query: string) => {
      const response = await audit(adminFixture({ senders, path: `/admin/api/audit${query}` }).context);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      return bodyOf(response);
    };
    const step = (id: number) => ({ ...ENTRY, id: String(id), at: ADMIN_NOW, after: `step ${id}`, chainName: 'Base' });
    await expect(page('?limit=2')).resolves.toEqual({ entries: [step(3), step(2)], nextCursor: '2' });
    await expect(page('?limit=2&cursor=2')).resolves.toEqual({ entries: [step(1)], nextCursor: null });
    // A page that ends at the last entry has no next page.
    await expect(page('?limit=3')).resolves.toMatchObject({ nextCursor: null });
  });

  it('shows the alert entries that the live log holds', async () => {
    const senders = new TestSenders();
    const entry: AuditInput = { ...ENTRY, by: 'relay', chainId: null, action: 'alert_sender_disconnected' };
    senders.settingsStore.appendAudit({ ...entry, action: 'alert_sender_connected' });
    senders.settingsStore.appendAudit(entry);
    const response = await audit(adminFixture({ senders, path: '/admin/api/audit' }).context);
    await expect(bodyOf(response)).resolves.toMatchObject({
      entries: [{ ...entry, chainName: null }, { action: 'alert_sender_connected' }]
    });
  });

  it(`keeps the newest ${AUDIT_MAX_ENTRIES} entries and never gives a removed id again`, () => {
    const database = memoryDatabase();
    const settings = new SettingsStore(database, () => ADMIN_NOW);
    const ids = () => database.run('SELECT COUNT(*) AS count, MIN(id) AS oldest, MAX(id) AS newest FROM audit_log');
    for (let index = 1; index <= AUDIT_MAX_ENTRIES + 3; index += 1) settings.appendAudit(ENTRY);
    expect(ids()).toEqual([{ count: AUDIT_MAX_ENTRIES, oldest: 4, newest: AUDIT_MAX_ENTRIES + 3 }]);
    settings.appendAudit(ENTRY);
    expect(ids()).toEqual([{ count: AUDIT_MAX_ENTRIES, oldest: 5, newest: AUDIT_MAX_ENTRIES + 4 }]);
  });

  it('changes no gas mode and no endpoint when the entry cannot be written', () => {
    const database = memoryDatabase();
    const settings = new SettingsStore(database, () => ADMIN_NOW);
    settings.setGasMode('sponsor', EARLIER, 'sponsor');
    const record = settings.record();
    const log = settings.auditPage({ limit: 10, before: null });
    expect(log.entries).toHaveLength(1);

    // The insert of the entry fails, after the statements of the change.
    database.run("CREATE TRIGGER no_entry BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => settings.setGasMode('deduct', OPERATOR_EMAIL, 'sponsor')).toThrow('disk full');
    const write = { chainId: 10, url: 'https://dash.example/', operator: OPERATOR_EMAIL, deployHost: null };
    expect(() => settings.setRpc(write)).toThrow('disk full');

    // Neither the change nor its entry is in the storage.
    expect(settings.record()).toEqual(record);
    expect(settings.auditPage({ limit: 10, before: null })).toEqual(log);
  });
});

describe('the texts of the entries', () => {
  it('cuts a value to 120 characters and puts a space in place of an unprintable character', () => {
    expect(clipText('b'.repeat(200))).toBe(`${'b'.repeat(119)}…`);
    expect(clipText('one\ntwo\u202ethree\u0000')).toBe('one two three');
  });

  it('writes an amount in whole tokens and a symbol in printable ASCII', () => {
    expect(tokenAmountText(412_180_000n, 6)).toBe('412.18');
    expect(tokenAmountText(5_000_000n, 6)).toBe('5');
    expect(tokenAmountText(1n, 6)).toBe('0.000001');
    expect(tokenAmountText(42n, 0)).toBe('42');
    // The third symbol has a Cyrillic letter that looks like an S.
    const symbols = ['USDC', 'U S', 'U\u0405DC', 'x'.repeat(17)];
    expect(symbols.map(symbolText)).toEqual(['USDC', 'TOKEN', 'TOKEN', 'TOKEN']);
  });
});

describe('the change log of the dashboard routes', () => {
  /** A POST for chain 8453, whose deploy list is [TARGET, USDC]. */
  function fixtureFor(change: Record<string, unknown>): AdminFixture {
    const entry = chainEntry({ allowedTargets: [TARGET, USDC] });
    return adminFixture({
      relayConfig: relayConfigOf({ '8453': entry }, { feeRecipient: undefined }),
      method: 'POST',
      path: '/admin/api/chains',
      body: { chainId: 8453, ...change }
    });
  }

  function newest(fixture: AdminFixture) {
    return fixture.senders.settingsStore.auditPage({ limit: 1, before: null }).entries[0];
  }

  it('writes chain_paused and chain_resumed with the state before and after, and the operator of the session', async () => {
    const paused = fixtureFor({ paused: true });
    await expect(bodyOf(await pauseChain(paused.context))).resolves.toMatchObject({ logged: true });
    expect(newest(paused)).toEqual({ ...ENTRY, id: '1', at: ADMIN_NOW });

    const resumed = fixtureFor({ paused: false });
    await resumed.senders.senderOf(8453).pausedWrite(true, EARLIER);
    await pauseChain(resumed.context);
    expect(newest(resumed)).toMatchObject({ action: 'chain_resumed', before: 'paused', after: 'running' });
  });

  it('writes targets_set with the counts and one line per contract, and targets_reset', async () => {
    const set = fixtureFor({ targets: [{ address: BRIDGE, label: 'Bridge' }] });
    await expect(bodyOf(await setTargets(set.context))).resolves.toMatchObject({ logged: true });
    expect(newest(set)).toMatchObject({
      by: OPERATOR_EMAIL,
      chainId: 8453,
      action: 'targets_set',
      before: '2 of 2 contracts',
      after: '1 of 2 contracts',
      details: ['Removed 0x2a2a…2a2a', 'Removed 0xaaaa…aaaa', 'Added 0x1234…abcd (Bridge)']
    });

    const reset = fixtureFor({ targets: null });
    await reset.senders.senderOf(8453).targetsWrite([{ address: TARGET, label: 'Only' }], EARLIER);
    await setTargets(reset.context);
    expect(newest(reset)).toMatchObject({
      action: 'targets_reset',
      before: '1 of 2 contracts',
      after: '2 of 2 contracts',
      details: ['Added 0xaaaa…aaaa']
    });
  });

  it('keeps a control change and answers logged: false with a fixed log line when the entry cannot be written', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const paused = fixtureFor({ paused: true });
    paused.senders.auditError = new Error('The Durable Object does not answer.');
    await expect(bodyOf(await pauseChain(paused.context))).resolves.toMatchObject({
      control: { paused: true },
      logged: false
    });
    expect(paused.senders.senderOf(8453).control().paused).toBe(true);
    await expect(paused.controls.read(paused.senders.directory, 8453)).resolves.toMatchObject({ paused: true });

    const list = [{ address: TARGET, label: null }];
    const targets = fixtureFor({ targets: list });
    targets.senders.auditError = new Error('The Durable Object does not answer.');
    await expect(bodyOf(await setTargets(targets.context))).resolves.toMatchObject({ logged: false });
    expect(targets.senders.senderOf(8453).control().targets).toEqual(list);
    const line = 'evm-relay: a change log entry could not be written.';
    expect(logged.mock.calls).toEqual([[line], [line]]);
  });
});

describe('GET /admin/api/audit', () => {
  it.each([
    ['?limit=101', 'limit must be an integer from 1 to 100.'],
    ['?cursor=abc', 'cursor is not a valid cursor.'],
    ['?page=2', 'The query has a key that is not limit or cursor.']
  ])('refuses %s with 400', async (query, message) => {
    const { context } = adminFixture({ path: `/admin/api/audit${query}` });
    await expect(refusal(audit(context))).resolves.toMatchObject({ status: 400, code: 'invalid_request', message });
  });
});
