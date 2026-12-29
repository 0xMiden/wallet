/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { ADMIN_NOW, OPERATOR_EMAIL, adminFixture, refusal, type AdminFixture } from './admin-fakes';
import { TARGET, USDC, bodyOf, chainEntry, relayConfigOf } from './harness';
import { MAX_TARGETS, type AdminHandler } from '../src/admin/contract';
import { pauseChain, setTargets } from '../src/admin/routes/control';
import { targetsOf } from '../src/call-rules';
import { DEFAULT_CALL_RULES, type Hex } from '../src/config';

const EARLIER = 'earlier@miden.team';
const CHANGE = { operator: OPERATOR_EMAIL, at: ADMIN_NOW };
const NO_CONTROL = { paused: false, pausedChange: null, targets: null, targetsChange: null };
const STRANGER: Hex = `0x${'5c'.repeat(20)}`;
/** Chain 8453 has the deploy list [TARGET, USDC]. Chain 42161 has no entry, so it has the default call rules. */
const CONFIG = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET, USDC] }) }, { feeRecipient: undefined });
const DEPLOY_LIST = [
  { address: TARGET, label: null },
  { address: USDC, label: null }
];
const PAUSE = '/admin/api/chains/pause';
const TARGETS = '/admin/api/chains/targets';

function fixtureWith(path: string, body: unknown): AdminFixture {
  return adminFixture({ chains: [8453, 42161], relayConfig: CONFIG, method: 'POST', path, body });
}

describe('POST /admin/api/chains/pause', () => {
  it('pauses the chain, records the operator, answers the control and updates the cache', async () => {
    const fixture = fixtureWith(PAUSE, { chainId: 8453, paused: true });
    const response = await pauseChain(fixture.context);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(bodyOf(response)).resolves.toEqual({
      chainId: 8453,
      control: {
        paused: true,
        pausedChange: CHANGE,
        targets: { source: 'deploy', rules: false, list: DEPLOY_LIST, deploy: [TARGET, USDC], change: null }
      },
      logged: true
    });
    expect(fixture.senders.senderOf(8453).control()).toMatchObject({ paused: true, pausedChange: CHANGE });
    // The public routes of this isolate see the pause with no Sender read.
    await expect(fixture.controls.read(fixture.senders.directory, 8453)).resolves.toMatchObject({ paused: true });
    expect(fixture.senders.controlReads).toEqual([]);
  });

  it('resumes a paused chain: a paused chain is a valid chain here', async () => {
    const fixture = fixtureWith(PAUSE, { chainId: 8453, paused: false });
    await fixture.senders.senderOf(8453).pausedWrite(true, EARLIER);
    const response = await pauseChain(fixture.context);
    await expect(bodyOf(response)).resolves.toMatchObject({ control: { paused: false, pausedChange: CHANGE } });
    expect(fixture.senders.senderOf(8453).control().paused).toBe(false);
  });
});

describe('POST /admin/api/chains/targets', () => {
  it('sets a list in its order, with addresses in lower case and labels trimmed', async () => {
    const fixture = fixtureWith(TARGETS, {
      chainId: 8453,
      targets: [
        { address: `0x${'AB'.repeat(20)}`, label: '  Bridge  ' },
        { address: STRANGER, label: null }
      ]
    });
    const response = await setTargets(fixture.context);
    const list = [
      { address: `0x${'ab'.repeat(20)}`, label: 'Bridge' },
      { address: STRANGER, label: null }
    ];
    await expect(bodyOf(response)).resolves.toEqual({
      chainId: 8453,
      control: {
        paused: false,
        pausedChange: null,
        targets: { source: 'dashboard', rules: false, list, deploy: [TARGET, USDC], change: CHANGE }
      },
      logged: true
    });
    expect(fixture.senders.senderOf(8453).control()).toMatchObject({ targets: list, targetsChange: CHANGE });
    await expect(fixture.controls.read(fixture.senders.directory, 8453)).resolves.toMatchObject({ targets: list });
    expect(fixture.senders.controlReads).toEqual([]);
  });

  it('refuses, on a chain with call rules, an address that no rule names, and changes nothing', async () => {
    const [ruled] = targetsOf(DEFAULT_CALL_RULES.get(42161) ?? []);
    const targets = [
      { address: ruled, label: null },
      { address: STRANGER, label: null }
    ];
    const fixture = fixtureWith(TARGETS, { chainId: 42161, targets });
    await expect(refusal(setTargets(fixture.context))).resolves.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'targets.1.address must be a target of the call rules of the chain.'
    });
    expect(fixture.senders.senderOf(42161).control()).toEqual(NO_CONTROL);
  });

  it('removes the list with null, so the deploy list applies again', async () => {
    const fixture = fixtureWith(TARGETS, { chainId: 8453, targets: null });
    await fixture.senders.senderOf(8453).targetsWrite([{ address: STRANGER, label: null }], EARLIER);
    const response = await setTargets(fixture.context);
    await expect(bodyOf(response)).resolves.toMatchObject({
      control: { targets: { source: 'deploy', list: DEPLOY_LIST, change: CHANGE } }
    });
    expect(fixture.senders.senderOf(8453).control().targets).toBeNull();
  });
});

describe('a bad control request', () => {
  const many = Array.from({ length: MAX_TARGETS + 1 }, (_value, index) => ({
    address: `0x${(index + 1).toString(16).padStart(40, '0')}`,
    label: null
  }));
  const LENGTH = `targets must be null or an array of 1 to ${MAX_TARGETS} targets.`;

  /** A targets request for chain 8453. */
  const withTargets = (...targets: Record<string, unknown>[]) => ({ chainId: 8453, targets });

  it.each<[string, AdminHandler, Record<string, unknown>, string, string]>([
    [
      'the zero address',
      setTargets,
      withTargets({ address: `0x${'0'.repeat(40)}`, label: null }),
      'invalid_request',
      'targets.0.address must not be the zero address.'
    ],
    [
      'a repeated address in another case',
      setTargets,
      withTargets({ address: `0x${'ab'.repeat(20)}`, label: null }, { address: `0x${'AB'.repeat(20)}`, label: null }),
      'invalid_request',
      'targets.1.address repeats a target address.'
    ],
    ['an empty list', setTargets, withTargets(), 'invalid_request', LENGTH],
    ['too many targets', setTargets, withTargets(...many), 'invalid_request', LENGTH],
    [
      'a label with a bidi override',
      setTargets,
      withTargets({ address: TARGET, label: 'a\u202eb' }),
      'invalid_request',
      'targets.0.label must be 1 to 40 printable characters.'
    ],
    [
      'a paused that is a string',
      pauseChain,
      { chainId: 8453, paused: 'true' },
      'invalid_request',
      'paused must be a boolean.'
    ],
    [
      'a chain that the Worker does not serve',
      pauseChain,
      { chainId: 10, paused: true },
      'unsupported_chain',
      'The chain is not supported.'
    ]
  ])('refuses %s', async (_name, handler, body, code, message) => {
    const fixture = fixtureWith(PAUSE, body);
    await expect(refusal(handler(fixture.context))).resolves.toMatchObject({ status: 400, code, message });
    // Nothing changed: no control of the chain, and no change log entry.
    expect(fixture.senders.senderOf(Number(body.chainId)).control()).toEqual(NO_CONTROL);
    expect(fixture.senders.settingsStore.auditPage({ limit: 1, before: null }).entries).toEqual([]);
  });
});
