/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { encodeFunctionData, erc20Abi, keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  CALIBUR_ADDRESS,
  FEE_RECIPIENT,
  IMPLEMENTATION_CODE,
  NATIVE,
  TARGET,
  TEST_EXECUTOR,
  USDC,
  bodyOf,
  chainEntry,
  createHarness,
  relayConfigOf,
  send,
  type Harness
} from './harness';
import {
  batchNonceOf,
  batchTypedData,
  buildFeeCall,
  readFeeCall,
  type BatchCall,
  type BatchEnvelope
} from '../../../src/lib/evm-relay/batch';
import { CONTROL_CACHE_MS } from '../src/admin/contract';
import type { CallRule } from '../src/call-rules';
import { ControlCache, chainInEffect, deployTargets } from '../src/control';
import { signFeeQuote } from '../src/fee-quote-proof';
import type { ChainControl, SenderDirectory } from '../src/sender';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const USER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const EVM: Hex = `0x${USER.address.slice(2).toLowerCase()}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;
const PIN = {
  address: CALIBUR_ADDRESS,
  runtimeHash: keccak256(IMPLEMENTATION_CODE),
  domainName: 'Calibur',
  domainVersion: '1.0.0'
};
const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };
const OPERATOR = 'operator@miden.team';
/** An address that no config of the tests names. */
const STRANGER: Hex = `0x${'5c'.repeat(20)}`;
/** A chain that the Worker does not serve. */
const UNSERVED = 10;
const CHAINS = [8453, 1];
/** Every chain allows any target. */
const OPEN_CONFIG = relayConfigOf({ '8453': chainEntry(), '1': chainEntry() });
/** Chain 8453 allows only the bridge target and USDC. */
const TARGETED_CONFIG = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET, USDC] }), '1': chainEntry() });

const APPROVE: BatchCall = {
  to: USDC,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 2_000_000n] })
};
const BRIDGE_CALL: BatchCall = { to: TARGET, value: 0n, data: '0xcafe0001deadbeef' };
const STRANGER_CALL: BatchCall = { to: STRANGER, value: 0n, data: '0x' };
const CALLS = [APPROVE, BRIDGE_CALL];
/** A native fee call to the fee recipient: its `to` is the recipient, which no target list names. */
const NATIVE_FEE = buildFeeCall({ token: NATIVE, recipient: FEE_RECIPIENT, amount: 253_000_000_000_000n });

function wire(calls: readonly BatchCall[]): Record<string, string>[] {
  return calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data }));
}

/** A relay body that the wallet would send for chain 8453, signed over `calls`. */
async function relayBody(calls: readonly BatchCall[] = CALLS): Promise<Record<string, unknown>> {
  const envelope: BatchEnvelope = {
    chainId: 8453,
    evmAddress: EVM,
    executor: TEST_EXECUTOR,
    batchNonce: batchNonceOf(7n),
    salt: SALT,
    deadline: BigInt(NOW_S + 600)
  };
  const signature = await USER.signTypedData(batchTypedData(PIN, envelope, [...calls]));
  return {
    chainId: 8453,
    evmAddress: EVM,
    calls: wire(calls),
    batchNonce: envelope.batchNonce.toString(),
    salt: SALT,
    deadline: NOW_S + 600,
    signature
  };
}

/** A deduct relay body with a Worker-signed quote of its fee call, the last call. */
async function deductBody(harness: Harness, calls: readonly BatchCall[]): Promise<Record<string, unknown>> {
  const body = await relayBody(calls);
  const lastCall = calls.at(-1);
  const fee = lastCall === undefined ? null : readFeeCall(lastCall);
  if (fee === null) throw new Error('The batch needs a fee call');
  const gas = 200_000n;
  const validUntil = NOW_S + 120;
  const signature = await signFeeQuote(harness.env, {
    chainId: 8453,
    evmAddress: EVM,
    batchNonce: batchNonceOf(7n),
    ...fee,
    gas,
    validUntil
  });
  return { ...body, quote: { gas: gas.toString(), validUntil, signature } };
}

function quoteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { chainId: 8453, evmAddress: EVM, calls: wire(CALLS), feeToken: USDC, ...overrides };
}

function harnessFor(gasMode = 'sponsor', relayConfig = OPEN_CONFIG): Harness {
  return createHarness({ gasMode, relayConfig, chains: CHAINS });
}

function post(harness: Harness, path: string, body: unknown): Promise<Response> {
  return send(harness, path, { method: 'POST', body: JSON.stringify(body), headers: CALLER });
}

function account(harness: Harness, chainId = 8453): Promise<Response> {
  return send(harness, `/v1/account?chainId=${chainId}&address=${EVM}`, { headers: CALLER });
}

/** Change the control of a chain in its Sender only: the cache of the harness does not see the change. */
async function pauseInSender(harness: Harness, chainId = 8453): Promise<ChainControl> {
  return (await harness.senders.directory(chainId).setPaused(true, OPERATOR)).after;
}

async function listInSender(harness: Harness, targets: Hex[] | null, chainId = 8453): Promise<ChainControl> {
  const entries = targets === null ? null : targets.map(address => ({ address, label: null }));
  return (await harness.senders.directory(chainId).setTargets(entries, OPERATOR)).after;
}

async function expectError(response: Response, status: number, error: string): Promise<void> {
  expect(response.status).toBe(status);
  expect((await bodyOf(response)).error).toBe(error);
}

const SERVICE_UNAVAILABLE = { error: 'service_unavailable', message: 'The service is not available.' };
const UNSUPPORTED = { error: 'unsupported_chain', message: 'The chain is not supported.' };

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /v1/chains with controls', () => {
  it('lists every chain that is not paused, and reads the control of each chain', async () => {
    const harness = harnessFor();
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ chains: [1, 8453] });
    expect([...harness.senders.controlReads].sort()).toEqual([1, 8453]);

    const other = harnessFor();
    await pauseInSender(other);
    const response = await send(other, '/v1/chains');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(`private, max-age=${CONTROL_CACHE_MS / 1000}`);
    await expect(bodyOf(response)).resolves.toEqual({ mode: 'sponsor', executor: TEST_EXECUTOR, chains: [1] });
  });

  it('answers 503 when a control cannot be read and the isolate has no value', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor();
    harness.senders.controlError = new Error('The Durable Object does not answer.');
    const response = await send(harness, '/v1/chains');
    expect(response.status).toBe(503);
    await expect(bodyOf(response)).resolves.toEqual(SERVICE_UNAVAILABLE);
    expect(logged).toHaveBeenCalledWith('evm-relay: the control of chain 1 could not be read.');
  });
});

describe('a paused chain on the public routes', () => {
  it.each<[string, string, (harness: Harness, chainId: number) => Promise<Response>]>([
    ['GET /v1/account', 'sponsor', (harness, chainId) => account(harness, chainId)],
    ['POST /v1/quote', 'deduct', (harness, chainId) => post(harness, '/v1/quote', quoteBody({ chainId }))],
    ['POST /v1/estimate', 'deduct', (harness, chainId) => post(harness, '/v1/estimate', quoteBody({ chainId }))],
    [
      'POST /v1/simulate',
      'sponsor',
      (harness, chainId) => post(harness, '/v1/simulate', { chainId, evmAddress: EVM, calls: wire(CALLS) })
    ],
    [
      'POST /v1/relay',
      'sponsor',
      async (harness, chainId) => post(harness, '/v1/relay', { ...(await relayBody()), chainId })
    ]
  ])('%s answers as for a chain that the Worker does not serve', async (_name, gasMode, request) => {
    const harness = harnessFor(gasMode);
    const unserved = await request(harness, UNSERVED);
    expect(unserved.status).toBe(400);
    const unservedBody = await bodyOf(unserved);
    expect(unservedBody).toEqual(UNSUPPORTED);

    await pauseInSender(harness);
    const paused = await request(harness, 8453);
    expect(paused.status).toBe(400);
    await expect(bodyOf(paused)).resolves.toEqual(unservedBody);
    // No chain read and nothing stored.
    expect(harness.reader.calls).toHaveLength(0);
    expect(harness.reader.quoteCalls).toHaveLength(0);
    expect(harness.reader.simulateCalls).toHaveLength(0);
    expect(harness.reader.relayCalls).toHaveLength(0);
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('pauses only its own chain', async () => {
    const harness = harnessFor();
    await pauseInSender(harness);
    await expectError(await account(harness, 8453), 400, 'unsupported_chain');
    expect((await account(harness, 1)).status).toBe(200);
  });

  it('serves the chain again after a resume', async () => {
    const harness = harnessFor();
    await pauseInSender(harness);
    await expectError(await account(harness), 400, 'unsupported_chain');
    const resumed = await harness.senders.directory(8453).setPaused(false, OPERATOR);
    harness.controls.store(8453, resumed.after);
    expect((await account(harness)).status).toBe(200);
  });

  it('still answers GET /v1/relay/{id} and /healthz, with no control read', async () => {
    const harness = harnessFor();
    const relayed = await post(harness, '/v1/relay', await relayBody());
    expect(relayed.status).toBe(200);
    const job = await bodyOf(relayed);
    await pauseInSender(harness);
    const reads = harness.senders.controlReads.length;

    for (const path of [`/v1/relay/${String(job.id)}`, `/v1/relay/${String(job.id)}?chainId=8453`]) {
      const status = await send(harness, path, { headers: CALLER });
      expect(status.status).toBe(200);
      await expect(bodyOf(status)).resolves.toEqual(job);
    }
    expect((await send(harness, '/healthz')).status).toBe(200);
    expect(harness.senders.controlReads).toHaveLength(reads);
  });

  it('maps the refusal of the Sender to unsupported_chain when the control of the isolate is older', async () => {
    const harness = harnessFor();
    // The isolate reads the control before the pause, so the route checks pass.
    expect((await account(harness)).status).toBe(200);
    await pauseInSender(harness);
    const response = await post(harness, '/v1/relay', await relayBody());
    expect(response.status).toBe(400);
    await expect(bodyOf(response)).resolves.toEqual(UNSUPPORTED);
    expect(harness.senders.rows(8453)).toEqual([]);
    expect(harness.senders.broadcasts).toEqual([]);
  });
});

describe('the target list of an operator', () => {
  it('takes the place of the deploy list in the relay route', async () => {
    const narrowed = harnessFor('sponsor', OPEN_CONFIG);
    await listInSender(narrowed, [STRANGER]);
    await expectError(await post(narrowed, '/v1/relay', await relayBody()), 400, 'target_not_allowed');

    // The list can also name a target that the deploy list does not.
    const widened = harnessFor('sponsor', TARGETED_CONFIG);
    await expectError(await post(widened, '/v1/relay', await relayBody([STRANGER_CALL])), 400, 'target_not_allowed');
    const fresh = harnessFor('sponsor', TARGETED_CONFIG);
    await listInSender(fresh, [TARGET, USDC, STRANGER]);
    expect((await post(fresh, '/v1/relay', await relayBody([STRANGER_CALL]))).status).toBe(200);
  });

  it('does not apply to the checked fee call of a deduct batch', async () => {
    const harness = harnessFor('deduct', OPEN_CONFIG);
    await listInSender(harness, [TARGET, USDC]);
    const response = await post(harness, '/v1/relay', await deductBody(harness, [...CALLS, NATIVE_FEE]));
    expect(response.status).toBe(200);

    const refused = harnessFor('deduct', OPEN_CONFIG);
    await listInSender(refused, [TARGET, USDC]);
    const body = await deductBody(refused, [STRANGER_CALL, NATIVE_FEE]);
    await expectError(await post(refused, '/v1/relay', body), 400, 'target_not_allowed');
  });

  it('takes the place of the deploy list in the quote route, and a reset returns to the deploy list', async () => {
    const harness = harnessFor('deduct', OPEN_CONFIG);
    await listInSender(harness, [STRANGER]);
    await expectError(await post(harness, '/v1/quote', quoteBody()), 400, 'target_not_allowed');
    await expectError(await post(harness, '/v1/estimate', quoteBody()), 400, 'target_not_allowed');

    harness.controls.store(8453, await listInSender(harness, null));
    expect((await post(harness, '/v1/quote', quoteBody())).status).toBe(200);
  });

  it('is the allowedTargets of GET /v1/account, and a reset gives the deploy list again', async () => {
    const harness = harnessFor('sponsor', TARGETED_CONFIG);
    await expect(bodyOf(await account(harness))).resolves.toMatchObject({ allowedTargets: [TARGET, USDC] });

    harness.controls.store(8453, await listInSender(harness, [STRANGER, TARGET]));
    await expect(bodyOf(await account(harness))).resolves.toMatchObject({ allowedTargets: [STRANGER, TARGET] });

    harness.controls.store(8453, await listInSender(harness, null));
    await expect(bodyOf(await account(harness))).resolves.toMatchObject({ allowedTargets: [TARGET, USDC] });
  });

  it('narrows a chain with call rules: a call must match a rule and go to an address of the list', async () => {
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 1n] });
    const ruled = relayConfigOf({
      '8453': chainEntry({ allowedCalls: [{ targets: [TARGET, USDC], selector: approve.slice(0, 10) }] })
    });
    const toTarget: BatchCall = { to: TARGET, value: 0n, data: approve };
    const toUsdc: BatchCall = { to: USDC, value: 0n, data: approve };

    const open = harnessFor('sponsor', ruled);
    await expect(bodyOf(await account(open))).resolves.toMatchObject({ allowedTargets: [TARGET, USDC] });
    expect((await post(open, '/v1/relay', await relayBody([toUsdc]))).status).toBe(200);

    // The list keeps one of the two rule targets. The stranger is in the list, but no rule names it.
    const narrowed = harnessFor('sponsor', ruled);
    await listInSender(narrowed, [TARGET, STRANGER]);
    await expect(bodyOf(await account(narrowed))).resolves.toMatchObject({ allowedTargets: [TARGET] });
    await expectError(await post(narrowed, '/v1/relay', await relayBody([toUsdc])), 400, 'target_not_allowed');
    await expectError(await post(narrowed, '/v1/relay', await relayBody([STRANGER_CALL])), 400, 'target_not_allowed');
    // A call to a listed address must still match a rule.
    const noRule: BatchCall = { to: TARGET, value: 0n, data: '0x' };
    await expectError(await post(narrowed, '/v1/relay', await relayBody([noRule])), 400, 'target_not_allowed');
    expect((await post(narrowed, '/v1/relay', await relayBody([toTarget]))).status).toBe(200);
  });
});

describe('the control cache on the public routes', () => {
  it('reads the Sender once for many requests in CONTROL_CACHE_MS, then again', async () => {
    const harness = harnessFor();
    for (let index = 0; index < 3; index += 1) expect((await account(harness)).status).toBe(200);
    expect(harness.senders.controlReads).toEqual([8453]);

    harness.clock.now += CONTROL_CACHE_MS - 1;
    await account(harness);
    expect(harness.senders.controlReads).toEqual([8453]);

    // The pause shows once the cached value expires.
    await pauseInSender(harness);
    harness.clock.now += 1;
    await expectError(await account(harness), 400, 'unsupported_chain');
    expect(harness.senders.controlReads).toEqual([8453, 8453]);
  });

  it('uses the last known value when a read fails, also an expired one', async () => {
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const harness = harnessFor();
    await pauseInSender(harness);
    await expectError(await account(harness), 400, 'unsupported_chain');

    harness.senders.controlError = new Error('The Durable Object does not answer.');
    harness.clock.now += 10 * CONTROL_CACHE_MS;
    // Never the deploy config: the chain stays paused.
    await expectError(await account(harness), 400, 'unsupported_chain');
    expect(warned).toHaveBeenCalledWith(
      'evm-relay: the control of chain 8453 could not be read; the last known value applies.'
    );
  });

  it('answers 503 on each route when a read fails and the isolate has no value', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor('deduct');
    harness.senders.controlError = new Error('The Durable Object does not answer.');
    for (const response of [
      await account(harness),
      await post(harness, '/v1/quote', quoteBody()),
      await post(harness, '/v1/estimate', quoteBody()),
      await post(harness, '/v1/relay', await relayBody())
    ]) {
      expect(response.status).toBe(503);
      await expect(bodyOf(response)).resolves.toEqual(SERVICE_UNAVAILABLE);
    }
  });
});

describe('ControlCache', () => {
  const PAUSED: ChainControl = { paused: true, pausedChange: null, targets: null, targetsChange: null };
  const OPEN: ChainControl = { paused: false, pausedChange: null, targets: null, targetsChange: null };

  /** A directory whose control reads wait until the test settles them. */
  function waitingSenders(): { senders: SenderDirectory; settle: (control: ChainControl) => void } {
    const pending: ((control: ChainControl) => void)[] = [];
    const senders: SenderDirectory = () => ({
      get: async () => null,
      submit: async () => {
        throw new Error('No submit.');
      },
      history: async () => {
        throw new Error('No history.');
      },
      stats: async () => {
        throw new Error('No stats.');
      },
      control: () => new Promise<ChainControl>(resolve => pending.push(resolve)),
      setPaused: async () => {
        throw new Error('No write.');
      },
      setTargets: async () => {
        throw new Error('No write.');
      }
    });
    return {
      senders,
      settle: control => {
        for (const resolve of pending.splice(0)) resolve(control);
      }
    };
  }

  it('keeps a write that came during a read, since it is newer than the read', async () => {
    const cache = new ControlCache(() => NOW_MS);
    const { senders, settle } = waitingSenders();
    const read = cache.read(senders, 8453);
    cache.store(8453, PAUSED);
    settle(OPEN);
    await expect(read).resolves.toEqual(OPEN);
    await expect(cache.read(senders, 8453)).resolves.toEqual(PAUSED);
  });

  it('answers 503 when the directory itself throws', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const cache = new ControlCache(() => NOW_MS);
    const senders: SenderDirectory = () => {
      throw new Error('RELAY_SENDER is missing.');
    };
    await expect(cache.read(senders, 8453)).rejects.toMatchObject({ status: 503, code: 'service_unavailable' });
  });

  it('applies a control to a chain: null when paused, the list of the operator in place of the deploy list', () => {
    const chain = {
      chainId: 8453,
      calibur: PIN,
      feeRecipient: null,
      nativePrice: 'ETHUSDT',
      feeTokens: new Map<Hex, string>(),
      allowedTargets: [TARGET],
      allowedCalls: null
    };
    expect(chainInEffect(chain, PAUSED)).toBeNull();
    expect(chainInEffect(chain, OPEN)).toBe(chain);
    expect(chainInEffect(chain, { ...OPEN, targets: [{ address: STRANGER, label: 'x' }] })).toEqual({
      ...chain,
      allowedTargets: [STRANGER]
    });
    expect(deployTargets(chain)).toEqual([TARGET]);
  });

  it('narrows a chain with call rules: the rules stay, and an address that no rule names is left out', () => {
    const rules = [
      { targets: [TARGET, USDC], selector: '0x095ea7b3', bytes: [] },
      { targets: [TARGET], selector: '0xa9059cbb', bytes: [] }
    ] satisfies CallRule[];
    const chain = {
      chainId: 8453,
      calibur: PIN,
      feeRecipient: null,
      nativePrice: 'ETHUSDT',
      feeTokens: new Map<Hex, string>(),
      allowedTargets: null,
      allowedCalls: rules
    };
    expect(deployTargets(chain)).toEqual([TARGET, USDC]);
    expect(chainInEffect(chain, OPEN)).toBe(chain);
    const listed = [
      { address: STRANGER, label: null },
      { address: USDC, label: 'Token' }
    ];
    expect(chainInEffect(chain, { ...OPEN, targets: listed })).toEqual({ ...chain, allowedTargets: [USDC] });
    // No address of the list is a rule target now: the chain relays no call.
    expect(chainInEffect(chain, { ...OPEN, targets: [{ address: STRANGER, label: null }] })).toEqual({
      ...chain,
      allowedTargets: []
    });
    expect(deployTargets({ ...chain, allowedCalls: [] })).toEqual([]);
  });
});
