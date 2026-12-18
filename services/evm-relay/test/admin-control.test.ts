/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { adminFixture, ADMIN_NOW, OPERATOR_EMAIL, type AdminFixture } from './admin-fakes';
import { TARGET, USDC, bodyOf, chainEntry, relayConfigOf } from './harness';
import { MAX_TARGET_LABEL, MAX_TARGETS, type AdminHandler } from '../src/admin/contract';
import { pauseChain, setTargets } from '../src/admin/routes/control';
import { targetsOf } from '../src/call-rules';
import { DEFAULT_CALL_RULES, type Hex } from '../src/config';
import { ApiError } from '../src/errors';

const CHANGE = { operator: OPERATOR_EMAIL, at: ADMIN_NOW };
const ZERO: Hex = `0x${'0'.repeat(40)}`;
const STRANGER: Hex = `0x${'5c'.repeat(20)}`;
/** Chain 8453 has the deploy list [TARGET, USDC]. Chain 42161 has no entry. */
const CONFIG = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET, USDC] }) }, { feeRecipient: undefined });
/** Arbitrum has no entry in CONFIG: its targets are the targets of the default call rules of the Worker. */
const ARBITRUM_RULE_TARGETS = targetsOf(DEFAULT_CALL_RULES.get(42161) ?? []);

function fixtureWith(path: string, body: unknown): AdminFixture {
  return adminFixture({ chains: [8453, 42161], relayConfig: CONFIG, method: 'POST', path, body });
}

async function run(
  handler: AdminHandler,
  path: string,
  body: unknown
): Promise<{ fixture: AdminFixture; response: Response }> {
  const fixture = fixtureWith(path, body);
  return { fixture, response: await handler(fixture.context) };
}

/** The ApiError of a handler that refuses the request. */
async function refusal(handler: AdminHandler, path: string, body: unknown): Promise<ApiError> {
  try {
    await run(handler, path, body);
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('The handler did not refuse the request.');
}

const PAUSE = '/admin/api/chains/pause';
const TARGETS = '/admin/api/chains/targets';

describe('POST /admin/api/chains/pause', () => {
  it('pauses the chain, records the operator, answers the control and updates the cache', async () => {
    const { fixture, response } = await run(pauseChain, PAUSE, { chainId: 8453, paused: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(bodyOf(response)).resolves.toEqual({
      chainId: 8453,
      control: {
        paused: true,
        pausedChange: CHANGE,
        targets: {
          source: 'deploy',
          rules: false,
          list: [
            { address: TARGET, label: null },
            { address: USDC, label: null }
          ],
          deploy: [TARGET, USDC],
          change: null
        }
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
    await fixture.senders.senderOf(8453).setPaused(true, 'earlier@miden.team');
    const response = await pauseChain(fixture.context);
    await expect(bodyOf(response)).resolves.toMatchObject({ control: { paused: false, pausedChange: CHANGE } });
  });

  it('records the same value again as a change', async () => {
    const fixture = fixtureWith(PAUSE, { chainId: 42161, paused: false });
    const response = await pauseChain(fixture.context);
    await expect(bodyOf(response)).resolves.toEqual({
      chainId: 42161,
      control: {
        paused: false,
        pausedChange: CHANGE,
        // Arbitrum has no entry in CONFIG, so it has the default call rules of the Worker.
        targets: {
          source: 'deploy',
          rules: true,
          list: ARBITRUM_RULE_TARGETS.map(target => ({ address: target, label: null })),
          deploy: ARBITRUM_RULE_TARGETS,
          change: null
        }
      },
      logged: true
    });
  });

  it.each<[string, unknown, string]>([
    ['an unknown field', { chainId: 8453, paused: true, reason: 'x' }, 'body.reason is not a known field.'],
    ['no paused', { chainId: 8453 }, 'body.paused is missing.'],
    ['no chainId', { paused: true }, 'body.chainId is missing.'],
    ['a paused that is a string', { chainId: 8453, paused: 'true' }, 'paused must be a boolean.'],
    ['a paused that is null', { chainId: 8453, paused: null }, 'paused must be a boolean.'],
    ['a chainId that is a string', { chainId: '8453', paused: true }, 'chainId must be an integer of at least 1.'],
    ['a chainId of 0', { chainId: 0, paused: true }, 'chainId must be an integer of at least 1.'],
    ['a fractional chainId', { chainId: 8453.5, paused: true }, 'chainId must be an integer of at least 1.'],
    ['an array body', [], 'The request body must be a JSON object.']
  ])('refuses %s', async (_name, body, message) => {
    const error = await refusal(pauseChain, PAUSE, body);
    expect([error.status, error.code, error.message]).toEqual([400, 'invalid_request', message]);
  });

  it('refuses a chain that the Worker does not serve, and changes nothing', async () => {
    const error = await refusal(pauseChain, PAUSE, { chainId: 10, paused: true });
    expect([error.status, error.code]).toEqual([400, 'unsupported_chain']);
  });
});

describe('POST /admin/api/chains/targets', () => {
  it('sets a list in its order, with addresses in lower case and labels trimmed', async () => {
    const upper: Hex = `0x${'AB'.repeat(20)}`;
    const body = {
      chainId: 8453,
      targets: [
        { address: upper, label: '  Bridge  ' },
        { address: STRANGER, label: null }
      ]
    };
    const { fixture, response } = await run(setTargets, TARGETS, body);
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

  it('narrows a chain with call rules to some of the targets of its rules', async () => {
    expect(ARBITRUM_RULE_TARGETS.length).toBeGreaterThan(1);
    const [kept] = ARBITRUM_RULE_TARGETS;
    const { fixture, response } = await run(setTargets, TARGETS, {
      chainId: 42161,
      targets: [{ address: kept, label: 'Bridge' }]
    });
    const list = [{ address: kept, label: 'Bridge' }];
    await expect(bodyOf(response)).resolves.toEqual({
      chainId: 42161,
      control: {
        paused: false,
        pausedChange: null,
        targets: { source: 'dashboard', rules: true, list, deploy: ARBITRUM_RULE_TARGETS, change: CHANGE }
      },
      logged: true
    });
    expect(fixture.senders.senderOf(42161).control()).toMatchObject({ targets: list });
  });

  it('refuses, on a chain with call rules, an address that no rule names, and changes nothing', async () => {
    const [kept] = ARBITRUM_RULE_TARGETS;
    const fixture = fixtureWith(TARGETS, {
      chainId: 42161,
      targets: [
        { address: kept, label: null },
        { address: STRANGER, label: null }
      ]
    });
    await expect(setTargets(fixture.context)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'targets.1.address must be a target of the call rules of the chain.'
    });
    expect(fixture.senders.senderOf(42161).control().targets).toBeNull();
  });

  it('removes the list with null, so the deploy list applies again', async () => {
    const fixture = fixtureWith(TARGETS, { chainId: 8453, targets: null });
    await fixture.senders.senderOf(8453).setTargets([{ address: STRANGER, label: null }], 'earlier@miden.team');
    const response = await setTargets(fixture.context);
    await expect(bodyOf(response)).resolves.toMatchObject({
      control: {
        targets: {
          source: 'deploy',
          list: [
            { address: TARGET, label: null },
            { address: USDC, label: null }
          ],
          change: CHANGE
        }
      }
    });
    expect(fixture.senders.senderOf(8453).control().targets).toBeNull();
  });

  it(`accepts ${MAX_TARGETS} targets and a label of ${MAX_TARGET_LABEL} characters`, async () => {
    const targets = Array.from({ length: MAX_TARGETS }, (_value, index) => ({
      address: `0x${(index + 1).toString(16).padStart(40, '0')}`,
      label: index === 0 ? 'x'.repeat(MAX_TARGET_LABEL) : null
    }));
    // Base has `allowedTargets`, so its list can hold any address.
    const { response } = await run(setTargets, TARGETS, { chainId: 8453, targets });
    expect(response.status).toBe(200);
  });

  const entry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    address: TARGET,
    label: null,
    ...overrides
  });
  const many = Array.from({ length: MAX_TARGETS + 1 }, (_value, index) =>
    entry({ address: `0x${(index + 1).toString(16).padStart(40, '0')}` })
  );

  it.each<[string, unknown, string]>([
    ['an unknown field', { chainId: 8453, targets: null, note: 'x' }, 'body.note is not a known field.'],
    ['no targets', { chainId: 8453 }, 'body.targets is missing.'],
    ['a chainId that is a string', { chainId: '8453', targets: null }, 'chainId must be an integer of at least 1.'],
    [
      'an empty list',
      { chainId: 8453, targets: [] },
      `targets must be null or an array of 1 to ${MAX_TARGETS} targets.`
    ],
    [
      'too many targets',
      { chainId: 8453, targets: many },
      `targets must be null or an array of 1 to ${MAX_TARGETS} targets.`
    ],
    [
      'an object for targets',
      { chainId: 8453, targets: {} },
      `targets must be null or an array of 1 to ${MAX_TARGETS} targets.`
    ],
    ['a list of addresses', { chainId: 8453, targets: [TARGET] }, 'targets.0 must be an object.'],
    ['an entry with no label', { chainId: 8453, targets: [{ address: TARGET }] }, 'targets.0.label is missing.'],
    [
      'an entry with an extra field',
      { chainId: 8453, targets: [entry({ kind: 'bridge' })] },
      'targets.0.kind is not a known field.'
    ],
    [
      'the zero address',
      { chainId: 8453, targets: [entry({ address: ZERO })] },
      'targets.0.address must not be the zero address.'
    ],
    [
      'a short address',
      { chainId: 8453, targets: [entry({ address: '0x1234' })] },
      'targets.0.address must be a 20-byte hex address.'
    ],
    [
      'a repeated address in another case',
      { chainId: 8453, targets: [entry(), entry({ address: TARGET.toUpperCase().replace('0X', '0x') })] },
      'targets.1.address repeats a target address.'
    ],
    [
      'a label that is a number',
      { chainId: 8453, targets: [entry({ label: 7 })] },
      'targets.0.label must be null or a string.'
    ],
    [
      'an empty label',
      { chainId: 8453, targets: [entry({ label: '   ' })] },
      `targets.0.label must be 1 to ${MAX_TARGET_LABEL} printable characters.`
    ],
    [
      'a label that is too long',
      { chainId: 8453, targets: [entry({ label: 'x'.repeat(MAX_TARGET_LABEL + 1) })] },
      `targets.0.label must be 1 to ${MAX_TARGET_LABEL} printable characters.`
    ],
    [
      'a label with a control character',
      { chainId: 8453, targets: [entry({ label: 'a\u0007b' })] },
      `targets.0.label must be 1 to ${MAX_TARGET_LABEL} printable characters.`
    ],
    [
      'a label with a bidi override',
      { chainId: 8453, targets: [entry({ label: 'a‮b' })] },
      `targets.0.label must be 1 to ${MAX_TARGET_LABEL} printable characters.`
    ]
  ])('refuses %s', async (_name, body, message) => {
    const error = await refusal(setTargets, TARGETS, body);
    expect([error.status, error.code, error.message]).toEqual([400, 'invalid_request', message]);
  });

  it('refuses a chain that the Worker does not serve', async () => {
    const error = await refusal(setTargets, TARGETS, { chainId: 10, targets: null });
    expect([error.status, error.code]).toEqual([400, 'unsupported_chain']);
  });

  it('changes nothing when the parse fails', async () => {
    const fixture = fixtureWith(TARGETS, { chainId: 8453, targets: [entry({ address: ZERO })] });
    await expect(setTargets(fixture.context)).rejects.toBeInstanceOf(ApiError);
    expect(fixture.senders.senderOf(8453).control().targetsChange).toBeNull();
  });
});
