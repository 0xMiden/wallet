/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { ADMIN_NOW, ADMIN_URL, OPERATOR_EMAIL, adminFixture, type AdminFixture } from './admin-fakes';
import { TARGET, USDC, bodyOf, chainEntry, relayConfigOf } from './harness';
import { memoryDatabase } from './sqlite';
import { AUDIT_MAX_ENTRIES, type AdminContext, type AdminHandler } from '../src/admin/contract';
import { audit } from '../src/admin/routes/audit';
import { pauseChain, setTargets } from '../src/admin/routes/control';
import { setGasMode } from '../src/admin/routes/gas-mode';
import {
  clipDetails,
  clipText,
  symbolText,
  targetsChangeLines,
  targetsCountText,
  tokenAmountText,
  type AuditInput
} from '../src/audit';
import type { Hex } from '../src/config';
import { SettingsStore } from '../src/gas-mode';

const EARLIER = 'earlier@miden.team';
const BRIDGE: Hex = `0x1234${'00'.repeat(16)}abcd`;
/** Chain 8453 has the deploy list [TARGET, USDC]. */
const CONFIG = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET, USDC] }) }, { feeRecipient: undefined });

afterEach(() => {
  jest.restoreAllMocks();
});

function entry(overrides: Partial<AuditInput> = {}): AuditInput {
  return {
    by: OPERATOR_EMAIL,
    chainId: 8453,
    action: 'chain_paused',
    before: 'running',
    after: 'paused',
    details: [],
    ...overrides
  };
}

describe('the change log storage', () => {
  function store(): SettingsStore {
    return new SettingsStore(memoryDatabase(), () => ADMIN_NOW);
  }

  it('gives the entries newest first, page by page with a cursor', () => {
    const settings = store();
    for (let index = 1; index <= 5; index += 1) settings.appendAudit(entry({ after: `step ${index}` }));
    const first = settings.auditPage({ limit: 2, before: null });
    expect(first.entries.map(item => item.after)).toEqual(['step 5', 'step 4']);
    expect(first.nextBefore).toBe(4);
    const second = settings.auditPage({ limit: 2, before: first.nextBefore });
    expect(second.entries.map(item => item.after)).toEqual(['step 3', 'step 2']);
    const last = settings.auditPage({ limit: 2, before: second.nextBefore });
    expect(last.entries.map(item => item.after)).toEqual(['step 1']);
    expect(last.nextBefore).toBeNull();
    // A page that ends at the last entry has no next page.
    expect(settings.auditPage({ limit: 5, before: null }).nextBefore).toBeNull();
  });

  it(`keeps the newest ${AUDIT_MAX_ENTRIES} entries and never gives a removed id again`, () => {
    const settings = store();
    for (let index = 1; index <= AUDIT_MAX_ENTRIES + 3; index += 1) settings.appendAudit(entry({ after: `${index}` }));
    let count = 0;
    let before: number | null = null;
    let oldest = '';
    do {
      const page = settings.auditPage({ limit: 100, before });
      count += page.entries.length;
      oldest = page.entries.at(-1)?.id ?? oldest;
      before = page.nextBefore;
    } while (before !== null);
    expect(count).toBe(AUDIT_MAX_ENTRIES);
    expect(oldest).toBe('4');
    settings.appendAudit(entry());
    expect(settings.auditPage({ limit: 1, before: null }).entries[0]?.id).toBe(String(AUDIT_MAX_ENTRIES + 4));
  });

  it('writes a gas mode change and its entry together', () => {
    const settings = store();
    settings.setGasMode('deduct', EARLIER, 'sponsor');
    settings.setGasMode(null, OPERATOR_EMAIL, 'sponsor');
    expect(settings.auditPage({ limit: 10, before: null }).entries).toEqual([
      {
        id: '2',
        at: ADMIN_NOW,
        by: OPERATOR_EMAIL,
        chainId: null,
        action: 'gas_mode_reset',
        before: 'deduct',
        after: 'sponsor (deploy config)',
        details: []
      },
      {
        id: '1',
        at: ADMIN_NOW,
        by: EARLIER,
        chainId: null,
        action: 'gas_mode_set',
        before: 'sponsor (deploy config)',
        after: 'deduct',
        details: []
      }
    ]);
  });

  it('throws on a stored entry that is not valid', () => {
    const database = memoryDatabase();
    const settings = new SettingsStore(database, () => ADMIN_NOW);
    database.run(
      "INSERT INTO audit_log (at, by, chain_id, action, before, after, details) VALUES (1, 'a', NULL, 'x', NULL, NULL, '[]')"
    );
    expect(() => settings.auditPage({ limit: 1, before: null })).toThrow(
      'The stored change log entry has a bad value.'
    );
  });
});

describe('the texts of the entries', () => {
  it('cuts a value to 120 characters and puts a space in place of an unprintable character', () => {
    expect(clipText(`a${'b'.repeat(200)}`)).toHaveLength(120);
    expect(clipText(`a${'b'.repeat(200)}`).endsWith('…')).toBe(true);
    expect(clipText('one\ntwo‮three\u0000')).toBe('one two three');
  });

  it('keeps at most 40 detail lines, and counts the others', () => {
    const lines = Array.from({ length: 45 }, (_value, index) => `line ${index}`);
    const clipped = clipDetails(lines);
    expect(clipped).toHaveLength(40);
    expect(clipped[38]).toBe('line 38');
    expect(clipped[39]).toBe('And 6 more changes.');
    expect(clipDetails(lines.slice(0, 40))).toEqual(lines.slice(0, 40));
  });

  it('counts the allowed contracts and names each change with its label', () => {
    const list = [{ address: TARGET, label: null }];
    expect(targetsCountText(list, [TARGET, USDC, BRIDGE])).toBe('1 of 3 contracts');
    expect(targetsCountText(list, [TARGET])).toBe('1 of 1 contract');
    expect(
      targetsChangeLines(
        [
          { address: TARGET, label: null },
          { address: BRIDGE, label: 'Bridge' }
        ],
        [
          { address: TARGET, label: 'Kept' },
          { address: USDC, label: 'USDC' }
        ]
      )
    ).toEqual(['Removed 0x1234…abcd (Bridge)', 'Added 0xaaaa…aaaa (USDC)']);
  });

  it('writes an amount in whole tokens and a symbol in printable ASCII', () => {
    expect(tokenAmountText(412_180_000n, 6)).toBe('412.18');
    expect(tokenAmountText(5_000_000n, 6)).toBe('5');
    expect(tokenAmountText(1n, 6)).toBe('0.000001');
    expect(tokenAmountText(0n, 6)).toBe('0');
    expect(tokenAmountText(42n, 0)).toBe('42');
    expect(symbolText('USDC')).toBe('USDC');
    expect(symbolText('U S')).toBe('TOKEN');
    expect(symbolText('x'.repeat(17))).toBe('TOKEN');
  });
});

describe('the change log of the dashboard routes', () => {
  function fixtureFor(path: string, body: unknown, gasMode: 'sponsor' | 'deduct' = 'deduct'): AdminFixture {
    return adminFixture({ chains: [8453, 42161], relayConfig: CONFIG, gasMode, method: 'POST', path, body });
  }

  function newest(fixture: AdminFixture) {
    return fixture.senders.settingsStore.auditPage({ limit: 1, before: null }).entries[0];
  }

  async function run(handler: AdminHandler, fixture: AdminFixture): Promise<Record<string, unknown>> {
    return bodyOf(await handler(fixture.context));
  }

  it('writes chain_paused and chain_resumed with the state before and after, and the operator of the session', async () => {
    const paused = fixtureFor('/admin/api/chains/pause', { chainId: 8453, paused: true });
    await expect(run(pauseChain, paused)).resolves.toMatchObject({ logged: true });
    expect(newest(paused)).toEqual({
      id: '1',
      at: ADMIN_NOW,
      by: OPERATOR_EMAIL,
      chainId: 8453,
      action: 'chain_paused',
      before: 'running',
      after: 'paused',
      details: []
    });
    const resumed = fixtureFor('/admin/api/chains/pause', { chainId: 8453, paused: false });
    await resumed.senders.senderOf(8453).setPaused(true, EARLIER);
    await run(pauseChain, resumed);
    expect(newest(resumed)).toMatchObject({ action: 'chain_resumed', before: 'paused', after: 'running' });
  });

  it('writes targets_set with the counts and one line per contract, and targets_reset', async () => {
    const set = fixtureFor('/admin/api/chains/targets', {
      chainId: 8453,
      targets: [
        { address: TARGET, label: null },
        { address: BRIDGE, label: 'Bridge' }
      ]
    });
    await expect(run(setTargets, set)).resolves.toMatchObject({ logged: true });
    expect(newest(set)).toMatchObject({
      chainId: 8453,
      action: 'targets_set',
      before: '2 of 2 contracts',
      after: '2 of 2 contracts',
      details: ['Removed 0xaaaa…aaaa', 'Added 0x1234…abcd (Bridge)']
    });

    const reset = fixtureFor('/admin/api/chains/targets', { chainId: 8453, targets: null });
    await reset.senders.senderOf(8453).setTargets([{ address: TARGET, label: 'Only' }], EARLIER);
    await run(setTargets, reset);
    expect(newest(reset)).toMatchObject({
      action: 'targets_reset',
      before: '1 of 2 contracts',
      after: '2 of 2 contracts',
      details: ['Added 0xaaaa…aaaa']
    });
  });

  it('writes gas_mode_set and gas_mode_reset in the transaction of the change', async () => {
    const set = fixtureFor('/admin/api/gas-mode', { mode: 'sponsor' });
    await expect(run(setGasMode, set)).resolves.toMatchObject({ logged: true });
    expect(newest(set)).toMatchObject({
      chainId: null,
      action: 'gas_mode_set',
      before: 'deduct (deploy config)',
      after: 'sponsor'
    });
    const reset = fixtureFor('/admin/api/gas-mode', { mode: null });
    await reset.senders.settings.setGasMode('sponsor', EARLIER, 'deduct');
    await run(setGasMode, reset);
    expect(newest(reset)).toMatchObject({
      action: 'gas_mode_reset',
      before: 'sponsor',
      after: 'deduct (deploy config)'
    });
  });

  it('keeps a control change and answers logged: false with a fixed log line when the entry cannot be written', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const paused = fixtureFor('/admin/api/chains/pause', { chainId: 8453, paused: true });
    paused.senders.auditError = new Error('The Durable Object does not answer.');
    const response = await pauseChain(paused.context);
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toMatchObject({ control: { paused: true }, logged: false });
    expect(paused.senders.senderOf(8453).control().paused).toBe(true);
    await expect(paused.controls.read(paused.senders.directory, 8453)).resolves.toMatchObject({ paused: true });

    const targets = fixtureFor('/admin/api/chains/targets', {
      chainId: 8453,
      targets: [{ address: TARGET, label: null }]
    });
    targets.senders.auditError = new Error('The Durable Object does not answer.');
    await expect(run(setTargets, targets)).resolves.toMatchObject({ logged: false });
    expect(targets.senders.senderOf(8453).control().targets).toEqual([{ address: TARGET, label: null }]);
    expect(logged.mock.calls).toEqual([
      ['evm-relay: a change log entry could not be written.'],
      ['evm-relay: a change log entry could not be written.']
    ]);
  });
});

describe('GET /admin/api/audit', () => {
  function fixtureWith(query: string, entries = 0): AdminFixture {
    const fixture = adminFixture({ path: `/admin/api/audit${query}` });
    for (let index = 1; index <= entries; index += 1) {
      fixture.senders.settingsStore.appendAudit(entry({ after: `step ${index}` }));
    }
    return fixture;
  }

  function withQuery(context: AdminContext, query: string): AdminContext {
    const url = new URL(`${ADMIN_URL}/admin/api/audit${query}`);
    return { ...context, request: new Request(url), url };
  }

  it('gives 25 entries by default, newest first, and pages with nextCursor', async () => {
    const fixture = fixtureWith('', 30);
    const first = await bodyOf(await audit(fixture.context));
    expect(Array.isArray(first.entries) && first.entries.length).toBe(25);
    expect(first.nextCursor).toBe('6');
    const second = await bodyOf(await audit(withQuery(fixture.context, `?cursor=${String(first.nextCursor)}`)));
    expect(second).toMatchObject({ nextCursor: null });
    expect(Array.isArray(second.entries) && second.entries.map(item => item.after)).toEqual([
      'step 5',
      'step 4',
      'step 3',
      'step 2',
      'step 1'
    ]);
  });

  it('gives the name of a known chain, and null for another chain and for no chain', async () => {
    const fixture = fixtureWith('?limit=3');
    const store = fixture.senders.settingsStore;
    store.appendAudit(entry({ chainId: 8453 }));
    store.appendAudit(entry({ chainId: 999 }));
    store.appendAudit(entry({ chainId: null, action: 'gas_mode_set', before: 'sponsor', after: 'deduct' }));
    const response = await audit(fixture.context);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(bodyOf(response)).resolves.toEqual({
      entries: [
        {
          id: '3',
          at: ADMIN_NOW,
          by: OPERATOR_EMAIL,
          chainId: null,
          chainName: null,
          action: 'gas_mode_set',
          before: 'sponsor',
          after: 'deduct',
          details: []
        },
        expect.objectContaining({ id: '2', chainId: 999, chainName: null }),
        expect.objectContaining({ id: '1', chainId: 8453, chainName: 'Base' })
      ],
      nextCursor: null
    });
  });

  it.each<[string, string]>([
    ['?limit=0', 'limit must be an integer from 1 to 100.'],
    ['?limit=101', 'limit must be an integer from 1 to 100.'],
    ['?limit=1.5', 'limit must be an integer from 1 to 100.'],
    ['?limit=', 'limit must be an integer from 1 to 100.'],
    ['?limit=01', 'limit must be an integer from 1 to 100.'],
    ['?limit=5&limit=6', 'limit must be given once.'],
    ['?cursor=abc', 'cursor is not a valid cursor.'],
    ['?cursor=0', 'cursor is not a valid cursor.'],
    ['?cursor=-1', 'cursor is not a valid cursor.'],
    ['?cursor=99999999999999999', 'cursor is not a valid cursor.'],
    ['?page=2', 'The query has a key that is not limit or cursor.']
  ])('refuses %s with 400', async (query, message) => {
    await expect(audit(fixtureWith(query).context)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message
    });
  });

  it('accepts the limits 1 and 100', async () => {
    const fixture = fixtureWith('?limit=1', 2);
    await expect(bodyOf(await audit(fixture.context))).resolves.toMatchObject({ nextCursor: '2' });
    const all = await bodyOf(await audit(withQuery(fixture.context, '?limit=100')));
    expect(all.nextCursor).toBeNull();
  });

  it('answers 503 with a fixed log line when the change log cannot be read', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const fixture = fixtureWith('');
    fixture.senders.auditError = new Error('The Durable Object does not answer.');
    await expect(audit(fixture.context)).rejects.toMatchObject({ status: 503, code: 'service_unavailable' });
    expect(logged).toHaveBeenCalledWith('evm-relay: the change log could not be read.');
  });
});
