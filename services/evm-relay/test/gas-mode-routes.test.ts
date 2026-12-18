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
import type { GasMode } from '../src/config';
import { signFeeQuote } from '../src/fee-quote-proof';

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
const CHAINS = [8453, 1];
/** Both chains allow the test targets, with ETHUSDT and USDC as fee tokens: valid in both gas modes. */
const CONFIG = relayConfigOf({ '8453': chainEntry(), '1': chainEntry() });
/** The same, with no feeRecipient: in deduct mode the fee goes to the relayer. */
const NO_RECIPIENT_CONFIG = relayConfigOf({ '8453': chainEntry(), '1': chainEntry() }, { feeRecipient: undefined });
/** Chain 999 is not in DEFAULT_NATIVE_PRICES and has no entry, so the config cannot serve deduct mode. */
const NO_DEDUCT_CONFIG = relayConfigOf({ '8453': chainEntry() });

const APPROVE: BatchCall = {
  to: USDC,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 2_000_000n] })
};
const BRIDGE_CALL: BatchCall = { to: TARGET, value: 0n, data: '0xcafe0001deadbeef' };
const CALLS = [APPROVE, BRIDGE_CALL];
const NATIVE_FEE = buildFeeCall({ token: NATIVE, recipient: FEE_RECIPIENT, amount: 253_000_000_000_000n });
/** The USDC of Base in DEFAULT_FEE_TOKENS. */
const BASE_USDC: Hex = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
/** The fee tokens of Base in deduct mode: the native coin, the default token, then the token of its entry. */
const DEDUCT_FEE_TOKENS = [NATIVE, BASE_USDC, USDC];

const SERVICE_UNAVAILABLE = { error: 'service_unavailable', message: 'The service is not available.' };
const FEE_NOT_NEEDED_QUOTE = { error: 'fee_not_needed', message: 'The relayer pays the gas: a batch needs no fee.' };

function wire(calls: readonly BatchCall[]): Record<string, string>[] {
  return calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data }));
}

/** A relay body for chain 8453, signed over `calls`. */
async function relayBody(calls: readonly BatchCall[]): Promise<Record<string, unknown>> {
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

/** A sponsor relay body: the calls, with no fee call and no quote. */
function sponsorBody(): Promise<Record<string, unknown>> {
  return relayBody(CALLS);
}

/** A deduct relay body: the calls, a native fee call last, and a Worker-signed quote of that fee. */
async function deductBody(harness: Harness): Promise<Record<string, unknown>> {
  const calls = [...CALLS, NATIVE_FEE];
  const body = await relayBody(calls);
  const fee = readFeeCall(NATIVE_FEE);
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

function quoteBody(): Record<string, unknown> {
  return { chainId: 8453, evmAddress: EVM, calls: wire(CALLS), feeToken: USDC };
}

function harnessFor(deploy: GasMode, relayConfig = CONFIG, chains: readonly number[] = CHAINS): Harness {
  return createHarness({ gasMode: deploy, relayConfig, chains });
}

/**
 * Set the dashboard value as the admin route does: in the settings, and in the cache of the isolate. `stale`: in the
 * settings only, as a write of another isolate.
 */
async function setMode(harness: Harness, mode: GasMode | null, stale = false): Promise<void> {
  const record = await harness.senders.settings.setGasMode(mode, OPERATOR, 'sponsor');
  if (!stale) harness.controls.storeSettings(record);
}

function post(harness: Harness, path: string, body: unknown): Promise<Response> {
  return send(harness, path, { method: 'POST', body: JSON.stringify(body), headers: CALLER });
}

function account(harness: Harness): Promise<Response> {
  return send(harness, `/v1/account?chainId=8453&address=${EVM}`, { headers: CALLER });
}

async function expectBody(response: Response, status: number, body: Record<string, unknown>): Promise<void> {
  expect(response.status).toBe(status);
  await expect(bodyOf(response)).resolves.toEqual(body);
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /v1/chains', () => {
  it.each<[string, GasMode, GasMode | null, GasMode]>([
    ['deploy sponsor, no dashboard value', 'sponsor', null, 'sponsor'],
    ['deploy deduct, no dashboard value', 'deduct', null, 'deduct'],
    ['deploy sponsor, dashboard deduct', 'sponsor', 'deduct', 'deduct'],
    ['deploy deduct, dashboard sponsor', 'deduct', 'sponsor', 'sponsor']
  ])('gives the mode in effect: %s', async (_name, deploy, dashboard, effective) => {
    const harness = harnessFor(deploy);
    if (dashboard !== null) await setMode(harness, dashboard);
    const response = await send(harness, '/v1/chains');
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toEqual({ mode: effective, executor: TEST_EXECUTOR, chains: [1, 8453] });
  });

  it('gives the deploy mode again after a reset', async () => {
    const harness = harnessFor('sponsor');
    await setMode(harness, 'deduct');
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ mode: 'deduct' });
    await setMode(harness, null);
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ mode: 'sponsor' });
  });
});

describe('GET /v1/account', () => {
  it('gives the deduct terms when the dashboard sets deduct over a sponsor deploy', async () => {
    const harness = harnessFor('sponsor');
    await setMode(harness, 'deduct');
    const body = await bodyOf(await account(harness));
    expect(body).toMatchObject({
      mode: 'deduct',
      feeRecipient: FEE_RECIPIENT,
      feeTokens: DEDUCT_FEE_TOKENS,
      relayerFunded: null
    });
    // Deduct mode asks no relayer funds: the estimate and the quote say it there.
    expect(harness.reader.relayers).toEqual([undefined]);
  });

  it('pays the fee to the relayer when the config has no fee recipient', async () => {
    const harness = harnessFor('sponsor', NO_RECIPIENT_CONFIG);
    await setMode(harness, 'deduct');
    await expect(bodyOf(await account(harness))).resolves.toMatchObject({
      mode: 'deduct',
      feeRecipient: TEST_EXECUTOR
    });
  });

  it('gives the sponsor terms when the dashboard sets sponsor over a deduct deploy, and the deduct terms after a reset', async () => {
    const harness = harnessFor('deduct');
    await setMode(harness, 'sponsor');
    await expect(bodyOf(await account(harness))).resolves.toMatchObject({
      mode: 'sponsor',
      feeRecipient: null,
      feeTokens: [],
      relayerFunded: true
    });
    expect(harness.reader.relayers).toEqual([TEST_EXECUTOR]);

    await setMode(harness, null);
    await expect(bodyOf(await account(harness))).resolves.toMatchObject({
      mode: 'deduct',
      feeRecipient: FEE_RECIPIENT,
      feeTokens: DEDUCT_FEE_TOKENS,
      relayerFunded: null
    });
  });
});

describe('POST /v1/quote and POST /v1/estimate', () => {
  it.each(['/v1/quote', '/v1/estimate'])('%s answers a fee when the dashboard sets deduct', async path => {
    const harness = harnessFor('sponsor');
    await expectBody(await post(harness, path, quoteBody()), 400, FEE_NOT_NEEDED_QUOTE);
    await setMode(harness, 'deduct');
    const response = await post(harness, path, quoteBody());
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toMatchObject({ chainId: 8453, token: USDC, recipient: FEE_RECIPIENT });
  });

  it.each(['/v1/quote', '/v1/estimate'])('%s answers fee_not_needed when the dashboard sets sponsor', async path => {
    const harness = harnessFor('deduct');
    expect((await post(harness, path, quoteBody())).status).toBe(200);
    await setMode(harness, 'sponsor');
    await expectBody(await post(harness, path, quoteBody()), 400, FEE_NOT_NEEDED_QUOTE);
    // No chain read for the refusal.
    expect(harness.reader.quoteCalls).toHaveLength(1);
    await setMode(harness, null);
    expect((await post(harness, path, quoteBody())).status).toBe(200);
  });

  it('quotes the relayer as the recipient when the config has no fee recipient', async () => {
    const harness = harnessFor('sponsor', NO_RECIPIENT_CONFIG);
    await setMode(harness, 'deduct');
    await expect(bodyOf(await post(harness, '/v1/quote', quoteBody()))).resolves.toMatchObject({
      recipient: TEST_EXECUTOR
    });
  });
});

describe('POST /v1/relay', () => {
  it('takes a deduct batch with its charge when the dashboard sets deduct over a sponsor deploy', async () => {
    const harness = harnessFor('sponsor');
    await setMode(harness, 'deduct');
    const response = await post(harness, '/v1/relay', await deductBody(harness));
    expect(response.status).toBe(200);
    const [row] = harness.senders.senderOf(8453).history({ limit: 10, before: null }).pending;
    expect(row?.charge).toMatchObject({ token: NATIVE, amount: '253000000000000' });
  });

  it('refuses a batch signed for sponsor mode after the change to deduct, so the wallet quotes again', async () => {
    const harness = harnessFor('sponsor');
    // The wallet read the account in sponsor mode and signed a batch with no fee.
    const body = await sponsorBody();
    await setMode(harness, 'deduct');
    await expectBody(await post(harness, '/v1/relay', body), 400, {
      error: 'fee_too_low',
      message: 'The last call of the batch must pay the fee.'
    });
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('refuses a batch quoted in deduct mode after the change to sponsor, by the present sponsor rules', async () => {
    // In sponsor mode the fee call is a call like the others, so the target rule judges it first: the fee recipient is
    // not an allowed target of the chain.
    const harness = harnessFor('deduct');
    const body = await deductBody(harness);
    await setMode(harness, 'sponsor');
    await expectBody(await post(harness, '/v1/relay', body), 400, {
      error: 'target_not_allowed',
      message: 'A call goes to an address that the chain does not allow.'
    });
    expect(harness.senders.rows(8453)).toEqual([]);
    expect(harness.reader.relayCalls).toHaveLength(0);
    // A batch with no fee passes in sponsor mode.
    expect((await post(harness, '/v1/relay', await sponsorBody())).status).toBe(200);
  });

  it('refuses a quoted batch with fee_not_needed after the change to sponsor when the chain allows the recipient', async () => {
    const open = relayConfigOf({
      '8453': chainEntry({ allowedTargets: [TARGET, USDC, FEE_RECIPIENT] }),
      '1': chainEntry()
    });
    const harness = harnessFor('deduct', open);
    const body = await deductBody(harness);
    await setMode(harness, 'sponsor');
    await expectBody(await post(harness, '/v1/relay', body), 400, {
      error: 'fee_not_needed',
      message: 'The relayer now sponsors the gas.'
    });
    expect(harness.reader.relayCalls).toHaveLength(0);
    expect(harness.senders.broadcasts).toEqual([]);
  });

  it('uses the deploy mode again after a reset', async () => {
    const harness = harnessFor('sponsor');
    await setMode(harness, 'deduct');
    await setMode(harness, null);
    expect((await post(harness, '/v1/relay', await sponsorBody())).status).toBe(200);
    expect(harness.senders.rows(8453)).toHaveLength(1);
  });
});

describe('the cache of the gas mode on the public routes', () => {
  it('reads the settings once in CONTROL_CACHE_MS for every route, then again', async () => {
    const harness = harnessFor('sponsor');
    await send(harness, '/v1/chains');
    await account(harness);
    await post(harness, '/v1/relay', await sponsorBody());
    expect(harness.senders.settingsReads).toBe(1);

    // A write of another isolate shows once the cached value expires.
    await setMode(harness, 'deduct', true);
    harness.clock.now += CONTROL_CACHE_MS - 1;
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ mode: 'sponsor' });
    harness.clock.now += 1;
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ mode: 'deduct' });
    expect(harness.senders.settingsReads).toBe(2);
  });

  it('answers 503 on each route when the setting cannot be read and the isolate has no value', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor('deduct');
    harness.senders.settingsError = new Error('The Durable Object does not answer.');
    for (const response of [
      await send(harness, '/v1/chains'),
      await account(harness),
      await post(harness, '/v1/quote', quoteBody()),
      await post(harness, '/v1/estimate', quoteBody()),
      await post(harness, '/v1/relay', await deductBody(harness))
    ]) {
      await expectBody(response, 503, SERVICE_UNAVAILABLE);
    }
    expect(logged).toHaveBeenCalledWith('evm-relay: the gas mode setting could not be read.');
    // Never GAS_MODE in place of the setting: no chain read and nothing stored.
    expect(harness.reader.calls).toHaveLength(0);
    expect(harness.reader.quoteCalls).toHaveLength(0);
    expect(harness.reader.relayCalls).toHaveLength(0);
    // The routes stop before the control read, so no Sender was even reached.
    expect(harness.senders.controlReads).toEqual([]);
    expect(harness.senders.broadcasts).toEqual([]);
  });

  it('uses the last known value when a read fails, never the deploy value', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const harness = harnessFor('sponsor');
    await setMode(harness, 'deduct', true);
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ mode: 'deduct' });
    harness.senders.settingsError = new Error('The Durable Object does not answer.');
    harness.clock.now += 10 * CONTROL_CACHE_MS;
    await expect(bodyOf(await account(harness))).resolves.toMatchObject({ mode: 'deduct' });
  });
});

describe('a dashboard deduct value that the config cannot serve', () => {
  it('fails closed on each public route with a fixed log line', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // Chain 999 is served and has no native price. A deploy after the operator set deduct removed it, for example.
    const harness = harnessFor('sponsor', NO_DEDUCT_CONFIG, [8453, 999]);
    await setMode(harness, 'deduct');
    for (const response of [
      await send(harness, '/v1/chains'),
      await account(harness),
      await post(harness, '/v1/quote', quoteBody()),
      await post(harness, '/v1/estimate', quoteBody()),
      await post(harness, '/v1/relay', await deductBody(harness)),
      await post(harness, '/v1/relay', await sponsorBody())
    ]) {
      await expectBody(response, 503, SERVICE_UNAVAILABLE);
    }
    expect(logged).toHaveBeenCalledWith(
      'evm-relay: the deploy config cannot serve the gas mode that the dashboard set.'
    );
    for (const call of logged.mock.calls) expect(String(call[0])).not.toContain('999');
    expect(harness.reader.calls).toHaveLength(0);
    expect(harness.reader.quoteCalls).toHaveLength(0);
    expect(harness.reader.relayCalls).toHaveLength(0);
    expect(harness.senders.controlReads).toEqual([]);
    expect(harness.senders.broadcasts).toEqual([]);
  });

  it('serves again in sponsor mode after an operator sets sponsor or removes the value', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor('sponsor', NO_DEDUCT_CONFIG, [8453, 999]);
    await setMode(harness, 'deduct');
    expect((await send(harness, '/v1/chains')).status).toBe(503);
    await setMode(harness, 'sponsor');
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ mode: 'sponsor' });
    await setMode(harness, null);
    await expect(bodyOf(await send(harness, '/v1/chains'))).resolves.toMatchObject({ mode: 'sponsor' });
  });

  it('still answers GET /v1/relay/{id} and /healthz, which read no gas mode', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor('sponsor', NO_DEDUCT_CONFIG, [8453, 999]);
    const relayed = await post(harness, '/v1/relay', await sponsorBody());
    expect(relayed.status).toBe(200);
    const job = await bodyOf(relayed);
    await setMode(harness, 'deduct');
    const reads = harness.senders.settingsReads;
    await expectBody(await send(harness, `/v1/relay/${String(job.id)}`, { headers: CALLER }), 200, job);
    expect((await send(harness, '/healthz')).status).toBe(200);
    expect(harness.senders.settingsReads).toBe(reads);
  });
});
