/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { encodeFunctionData, erc20Abi } from 'viem';

import {
  TARGET,
  TestSenders,
  USDC,
  bodyOf,
  chainEntry,
  createHarness,
  relayConfigOf,
  send,
  type Harness
} from './harness';
import {
  CALLER,
  CALLS,
  EVM,
  NOW_MS,
  OPERATOR,
  SERVICE_UNAVAILABLE,
  UNSUPPORTED,
  accountOf,
  deductBody,
  expectBody,
  post,
  quoteBody,
  relayBody,
  wire
} from './relay-fakes';
import type { BatchCall } from '../../../src/lib/evm-relay/batch';
import { CONTROL_CACHE_MS } from '../src/admin/contract';
import type { GasMode, Hex } from '../src/config';
import { ControlCache } from '../src/control';

/** An address that no config of the tests names. */
const STRANGER: Hex = `0x${'5c'.repeat(20)}`;
const STRANGER_CALL: BatchCall = { to: STRANGER, value: 0n, data: '0x' };
/** A chain that the Worker does not serve. */
const UNSERVED = 10;

/** A harness that serves chain 8453. By default its deploy list is [TARGET, USDC]. */
function harnessFor(gasMode: GasMode = 'sponsor', entry = chainEntry()): Harness {
  return createHarness({ gasMode, relayConfig: relayConfigOf({ '8453': entry }), chains: [8453] });
}

/** Change the control of chain 8453 in its Sender only: the cache of the harness does not see the change. */
async function pauseInSender(harness: Harness): Promise<void> {
  await harness.senders.senderOf(8453).pausedWrite(true, OPERATOR);
}

async function listInSender(harness: Harness, targets: Hex[]): Promise<void> {
  const entries = targets.map(address => ({ address, label: null }));
  await harness.senders.senderOf(8453).targetsWrite(entries, OPERATOR);
}

/** The status of a relay of `calls`, and the error code when the route refuses it. */
async function relayOutcome(harness: Harness, calls: readonly BatchCall[]): Promise<[number, unknown]> {
  const response = await post(harness, '/v1/relay', await relayBody(calls));
  return [response.status, (await bodyOf(response)).error];
}

const ACCEPTED = [200, undefined];
const NOT_ALLOWED = [400, 'target_not_allowed'];

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a paused chain on the public routes', () => {
  it.each<[string, GasMode, (harness: Harness, chainId: number) => Promise<Response>]>([
    ['GET /v1/account', 'sponsor', accountOf],
    ['POST /v1/quote', 'deduct', (harness, chainId) => post(harness, '/v1/quote', quoteBody(chainId))],
    ['POST /v1/estimate', 'deduct', (harness, chainId) => post(harness, '/v1/estimate', quoteBody(chainId))],
    [
      'POST /v1/simulate',
      'sponsor',
      (harness, chainId) => post(harness, '/v1/simulate', { chainId, evmAddress: EVM, calls: wire(CALLS) })
    ],
    [
      'POST /v1/relay',
      'sponsor',
      async (harness, chainId) => post(harness, '/v1/relay', await relayBody(CALLS, chainId))
    ]
  ])('%s answers as for a chain that the Worker does not serve', async (_name, gasMode, request) => {
    const harness = harnessFor(gasMode);
    await expectBody(await request(harness, UNSERVED), 400, UNSUPPORTED);
    await pauseInSender(harness);
    await expectBody(await request(harness, 8453), 400, UNSUPPORTED);
    // No chain read and nothing stored.
    const { reader } = harness;
    expect([reader.calls, reader.quoteCalls, reader.simulateCalls, reader.relayCalls]).toEqual([[], [], [], []]);
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('still answers GET /v1/relay/{id} and /healthz, with no control read', async () => {
    const harness = harnessFor();
    const job = await bodyOf(await post(harness, '/v1/relay', await relayBody()));
    await pauseInSender(harness);
    const reads = harness.senders.controlReads.length;
    for (const path of [`/v1/relay/${String(job.id)}`, `/v1/relay/${String(job.id)}?chainId=8453`]) {
      await expectBody(await send(harness, path, { headers: CALLER }), 200, job);
    }
    expect((await send(harness, '/healthz')).status).toBe(200);
    expect(harness.senders.controlReads).toHaveLength(reads);
  });

  it('maps the refusal of the Sender to unsupported_chain when the control of the isolate is older', async () => {
    const harness = harnessFor();
    // The isolate reads the control before the pause, so the route checks pass.
    expect((await accountOf(harness)).status).toBe(200);
    await pauseInSender(harness);
    await expectBody(await post(harness, '/v1/relay', await relayBody()), 400, UNSUPPORTED);
    expect(harness.senders.rows(8453)).toEqual([]);
    expect(harness.senders.broadcasts).toEqual([]);
  });
});

describe('the target list of an operator', () => {
  it('takes the place of the deploy list in the relay route', async () => {
    const deploy = harnessFor();
    await expect(relayOutcome(deploy, [STRANGER_CALL])).resolves.toEqual(NOT_ALLOWED);

    // The list can name a target that the deploy list does not, and leave out the targets of the deploy list.
    const listed = harnessFor();
    await listInSender(listed, [STRANGER]);
    await expect(relayOutcome(listed, CALLS)).resolves.toEqual(NOT_ALLOWED);
    await expect(relayOutcome(listed, [STRANGER_CALL])).resolves.toEqual(ACCEPTED);
  });

  it('does not apply to the checked fee call of a deduct batch', async () => {
    const harness = harnessFor('deduct');
    await listInSender(harness, [TARGET, USDC]);
    const refused = await post(harness, '/v1/relay', await deductBody(harness, [STRANGER_CALL]));
    await expect(bodyOf(refused)).resolves.toMatchObject({ error: 'target_not_allowed' });
    expect((await post(harness, '/v1/relay', await deductBody(harness))).status).toBe(200);
  });

  it('narrows a chain with call rules: a call must match a rule and go to an address of the list', async () => {
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 1n] });
    const ruled = chainEntry({ allowedCalls: [{ targets: [TARGET, USDC], selector: approve.slice(0, 10) }] });
    const toUsdc: BatchCall = { to: USDC, value: 0n, data: approve };
    await expect(relayOutcome(harnessFor('sponsor', ruled), [toUsdc])).resolves.toEqual(ACCEPTED);

    // The list keeps one of the two rule targets. The stranger is in the list, but no rule names it.
    const narrowed = harnessFor('sponsor', ruled);
    await listInSender(narrowed, [TARGET, STRANGER]);
    await expect(bodyOf(await accountOf(narrowed))).resolves.toMatchObject({ allowedTargets: [TARGET] });
    await expect(relayOutcome(narrowed, [toUsdc])).resolves.toEqual(NOT_ALLOWED);
    await expect(relayOutcome(narrowed, [STRANGER_CALL])).resolves.toEqual(NOT_ALLOWED);
    // A call to a listed address must still match a rule.
    await expect(relayOutcome(narrowed, [{ to: TARGET, value: 0n, data: '0x' }])).resolves.toEqual(NOT_ALLOWED);
    await expect(relayOutcome(narrowed, [{ to: TARGET, value: 0n, data: approve }])).resolves.toEqual(ACCEPTED);
  });
});

describe('the control cache on the public routes', () => {
  it('reads the Sender once for many requests in CONTROL_CACHE_MS, then again', async () => {
    const harness = harnessFor();
    expect((await accountOf(harness)).status).toBe(200);
    await pauseInSender(harness);
    harness.clock.now += CONTROL_CACHE_MS - 1;
    expect((await accountOf(harness)).status).toBe(200);
    expect(harness.senders.controlReads).toEqual([8453]);
    // The pause shows once the cached value expires.
    harness.clock.now += 1;
    await expectBody(await accountOf(harness), 400, UNSUPPORTED);
    expect(harness.senders.controlReads).toEqual([8453, 8453]);
  });

  it('uses the last known value when a read fails, also an expired one', async () => {
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const harness = harnessFor();
    await pauseInSender(harness);
    await expectBody(await accountOf(harness), 400, UNSUPPORTED);
    harness.senders.controlError = new Error('The Durable Object does not answer.');
    harness.clock.now += 10 * CONTROL_CACHE_MS;
    // Never the deploy config: the chain stays paused.
    await expectBody(await accountOf(harness), 400, UNSUPPORTED);
    expect(warned.mock.calls).toEqual([
      ['evm-relay: the control of chain 8453 could not be read; the last known value applies.']
    ]);
  });

  it('answers 503 on each route when a read fails and the isolate has no value', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor('deduct');
    harness.senders.controlError = new Error('The Durable Object does not answer.');
    for (const response of [
      await send(harness, '/v1/chains'),
      await accountOf(harness),
      await post(harness, '/v1/quote', quoteBody()),
      await post(harness, '/v1/estimate', quoteBody()),
      await post(harness, '/v1/relay', await deductBody(harness))
    ]) {
      await expectBody(response, 503, SERVICE_UNAVAILABLE);
    }
    expect(logged).toHaveBeenCalledWith('evm-relay: the control of chain 8453 could not be read.');
  });

  it('keeps a write that came during a read, since it is newer than the read', async () => {
    const senders = new TestSenders();
    const cache = new ControlCache(() => NOW_MS);
    // The read takes the stored control at once, and gives it after the write.
    const read = cache.read(senders.directory, 8453);
    cache.store(8453, { ...senders.senderOf(8453).control(), paused: true });
    await expect(read).resolves.toMatchObject({ paused: false });
    await expect(cache.read(senders.directory, 8453)).resolves.toMatchObject({ paused: true });
    expect(senders.controlReads).toEqual([8453]);
  });
});
