/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  numberToHex,
  pad,
  parseAbi,
  parseTransaction,
  type Hex
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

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
  relayState,
  send,
  transactionSigner,
  type Harness
} from './harness';
import {
  CALIBUR_ABI,
  RELAY_NONCE_KEY,
  STANDARD_NONCE_KEY,
  batchDigest,
  batchNonceOf,
  batchTypedData,
  buildFeeCall,
  encodeExecution,
  readFeeCall,
  type BatchCall,
  type BatchEnvelope,
  type RelayFee
} from '../../../src/lib/evm-relay/batch';
import { RpcUnavailableError, type RelayAuthorization } from '../src/chain';
import { signFeeQuote } from '../src/fee-quote-proof';
import { RECOVERY_ABI, THE_COMPACT } from '../src/recovery';
import { MAX_RECOVERIES_PER_ADDRESS, MAX_RECOVERIES_PER_CHAIN, RECOVERY_WINDOW_MS } from '../src/sender';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const USER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const OTHER = privateKeyToAccount(`0x${'33'.repeat(32)}`);
const EVM: Hex = `0x${USER.address.slice(2).toLowerCase()}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;
const PIN = {
  address: CALIBUR_ADDRESS,
  runtimeHash: keccak256(IMPLEMENTATION_CODE),
  domainName: 'Calibur',
  domainVersion: '1.0.0'
};
const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** An address that no config of the tests names. */
const STRANGER: Hex = `0x${'5c'.repeat(20)}`;
const OTHER_TOKEN: Hex = `0x${'bb'.repeat(20)}`;

/** The chains that the tests serve: each one has an RPC URL. */
const CHAINS = [8453, 1];
/** Chain 8453 allows the test targets (`TEST_TARGETS` of the harness): the bridge target and USDC. */
const OPEN_CONFIG = relayConfigOf({ '8453': chainEntry(), '1': chainEntry() });
/** Chain 8453 allows only the bridge target and USDC. */
const TARGETED_CONFIG = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET, USDC] }), '1': chainEntry() });

/** The calls that a bridge flow asks the wallet to send: an approval of USDC, then the bridge call. */
const APPROVE: BatchCall = {
  to: USDC,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 2_000_000n] })
};
const BRIDGE_CALL: BatchCall = { to: TARGET, value: 0n, data: '0xcafe0001deadbeef' };
/** A native fee call of 10 wei to the fee recipient. */
const NATIVE_FEE_VALUES: RelayFee = { token: NATIVE, recipient: FEE_RECIPIENT, amount: 10n };
const NATIVE_FEE = buildFeeCall(NATIVE_FEE_VALUES);

/** An ERC-20 fee call that pays `amount` of USDC to the fee recipient. */
function usdcFee(amount: bigint): BatchCall {
  return buildFeeCall({ token: USDC, recipient: FEE_RECIPIENT, amount });
}

const SPONSOR_CALLS = [APPROVE, BRIDGE_CALL];

const DEDUCT_USDC_FEE = usdcFee(506_000n);
const DEDUCT_NATIVE_FEE = buildFeeCall({ ...NATIVE_FEE_VALUES, amount: 253_000_000_000_000n });
const DEDUCT_CALLS = [APPROVE, BRIDGE_CALL, DEDUCT_USDC_FEE];

interface Draft {
  calls: BatchCall[];
  deadline: number;
  batchNonce: bigint;
  signer: PrivateKeyAccount;
}

interface Signed {
  body: Record<string, unknown>;
  id: Hex;
  data: Hex;
  calls: BatchCall[];
}

/** The calls as the wire carries them. */
function wire(calls: readonly BatchCall[]): Record<string, string>[] {
  return calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data }));
}

/** A request body that the wallet would send, signed by `signer` over `calls`. */
async function signed(overrides: Partial<Draft> = {}): Promise<Signed> {
  const value: Draft = {
    calls: SPONSOR_CALLS,
    deadline: NOW_S + 600,
    batchNonce: batchNonceOf(7n),
    signer: USER,
    ...overrides
  };
  const envelope: BatchEnvelope = {
    chainId: 8453,
    evmAddress: EVM,
    executor: TEST_EXECUTOR,
    batchNonce: value.batchNonce,
    salt: SALT,
    deadline: BigInt(value.deadline)
  };
  const signature = await value.signer.signTypedData(batchTypedData(PIN, envelope, value.calls));
  const body = {
    chainId: 8453,
    evmAddress: EVM,
    calls: wire(value.calls),
    batchNonce: value.batchNonce.toString(),
    salt: SALT,
    deadline: value.deadline,
    signature
  };
  return {
    body,
    id: batchDigest(PIN, envelope, value.calls),
    data: encodeExecution(envelope, value.calls, signature),
    calls: value.calls
  };
}

/** The terms that the Worker signs in a fee quote. */
type SignedQuoteTerms = Parameters<typeof signFeeQuote>[1];

/**
 * The body with a Worker-signed quote of its fee call. `signedTerms` replaces terms of the signed message only, so the
 * quote sent with the batch no longer matches what the Worker signed.
 */
async function quotedBody(
  harness: Harness,
  batch: Signed,
  batchNonce = batchNonceOf(7n),
  signedTerms: Partial<SignedQuoteTerms> = {}
) {
  const lastCall = batch.calls.at(-1);
  const fee = lastCall === undefined ? null : readFeeCall(lastCall);
  if (fee === null) throw new Error('The batch needs a fee call');
  const gas = 200_000n;
  const validUntil = NOW_S + 120;
  const signature = await signFeeQuote(harness.env, {
    chainId: 8453,
    evmAddress: EVM,
    batchNonce,
    ...fee,
    gas,
    validUntil,
    ...signedTerms
  });
  return { ...batch.body, quote: { gas: gas.toString(), validUntil, signature } };
}

async function authorizationOf(
  nonce = 3,
  signer: PrivateKeyAccount = USER,
  address: Hex = CALIBUR_ADDRESS,
  chainId = 8453
): Promise<RelayAuthorization> {
  const authorization = await signer.signAuthorization({ address, chainId, nonce });
  if (typeof authorization.yParity !== 'number') throw new Error('The authorization has no yParity');
  return { address, chainId, nonce, r: authorization.r, s: authorization.s, yParity: authorization.yParity };
}

function harnessFor(gasMode = 'sponsor', relayConfig = OPEN_CONFIG): Harness {
  return createHarness({ gasMode, relayConfig, chains: CHAINS });
}

function post(harness: Harness, body: unknown, headers: Record<string, string> = CALLER): Promise<Response> {
  return send(harness, '/v1/relay', { method: 'POST', body: JSON.stringify(body), headers });
}

/** The one transaction that the test Sender of chain 8453 broadcast. */
function broadcastRaw(harness: Harness): Hex {
  expect(harness.senders.broadcasts).toHaveLength(1);
  const raw = harness.senders.broadcasts[0]?.raw;
  if (raw === undefined) throw new Error('Nothing was broadcast');
  return raw;
}

/** The calls that `execute` calldata carries, in calldata order. */
function executedCalls(data: Hex): readonly { to: string; value: bigint; data: string }[] {
  const decoded = decodeFunctionData({ abi: CALIBUR_ABI, data });
  if (decoded.functionName !== 'execute') throw new Error('The calldata is not execute');
  return decoded.args[0].batchedCall.calls;
}

async function expectError(response: Response, status: number, error: string): Promise<void> {
  expect(response.status).toBe(status);
  expect((await bodyOf(response)).error).toBe(error);
}

/** What the route did with a request: its status and error code, the chain reads, the rate limit keys, the broadcasts. */
interface Outcome {
  status: number;
  error: unknown;
  chainReads: number;
  limitKeys: string[];
  broadcasts: number;
}

async function outcomeOf(harness: Harness, body: unknown): Promise<Outcome> {
  const response = await post(harness, body);
  return {
    status: response.status,
    error: (await bodyOf(response)).error,
    chainReads: harness.reader.relayCalls.length,
    limitKeys: harness.relayLimit.keys,
    broadcasts: harness.senders.broadcasts.length
  };
}

/** A refusal before the chain read: the route read no chain, did not charge the address and sent nothing. */
function refused(status: number, error: string): Outcome {
  return { status, error, chainReads: 0, limitKeys: ['relay:203.0.113.7'], broadcasts: 0 };
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('POST /v1/relay', () => {
  it('relays a sponsored batch of the calls as sent, as a type 2 transaction, and answers pending', async () => {
    const harness = harnessFor();
    const { body, id, data } = await signed();
    const response = await post(harness, body);
    expect(response.status).toBe(200);
    const raw = broadcastRaw(harness);
    await expect(bodyOf(response)).resolves.toEqual({ id, state: 'pending', txHash: keccak256(raw) });
    expect(harness.reader.relayCalls).toEqual([
      { chainId: 8453, call: { evmAddress: EVM, relayer: TEST_EXECUTOR, data, authorization: null } }
    ]);
    expect(harness.relayLimit.keys).toEqual(['relay:203.0.113.7', `relay-address:${EVM}`]);
    // The row was stored before the broadcast.
    expect(harness.senders.broadcasts[0]?.storedRows).toBe(1);
    expect(harness.senders.rows(8453).map(row => [row.id, row.nonce, row.state])).toEqual([[id, 5, 'pending']]);

    const transaction = parseTransaction(raw);
    expect(transaction).toMatchObject({
      type: 'eip1559',
      chainId: 8453,
      nonce: 5,
      to: EVM,
      data,
      gas: 240_000n,
      maxFeePerGas: 4_100_000_000n,
      maxPriorityFeePerGas: 100_000_000n
    });
    expect(transaction.value ?? 0n).toBe(0n);
    await expect(transactionSigner(raw)).resolves.toBe(TEST_EXECUTOR);
    expect(executedCalls(data).map(call => [call.to.toLowerCase(), call.value, call.data])).toEqual(
      SPONSOR_CALLS.map(call => [call.to, call.value, call.data])
    );
  });

  it('relays one call with a value and no data', async () => {
    const harness = harnessFor();
    const { body, id } = await signed({ calls: [{ to: TARGET, value: 5n, data: '0x' }] });
    const response = await post(harness, body);
    expect(response.status).toBe(200);
    expect((await bodyOf(response)).id).toBe(id);
  });

  it('relays 16 calls', async () => {
    const { body } = await signed({ calls: Array.from({ length: 16 }, () => BRIDGE_CALL) });
    expect((await post(harnessFor(), body)).status).toBe(200);
  });

  it('reads the addresses and the data in any case and gives the same id', async () => {
    const harness = harnessFor();
    const { body, id } = await signed();
    const upper = SPONSOR_CALLS.map(call => ({
      to: `0x${call.to.slice(2).toUpperCase()}`,
      value: call.value.toString(),
      data: `0x${call.data.slice(2).toUpperCase()}`
    }));
    const response = await post(harness, { ...body, calls: upper });
    expect(response.status).toBe(200);
    expect((await bodyOf(response)).id).toBe(id);
  });

  it('applies no fee rule in sponsor mode: a batch that pays a fee to anyone relays', async () => {
    const { body } = await signed({
      calls: [BRIDGE_CALL, buildFeeCall({ ...NATIVE_FEE_VALUES, recipient: STRANGER })]
    });
    // The fee-shaped call goes to STRANGER: the target list must allow it, because sponsor mode does not exempt it.
    const config = relayConfigOf({
      '8453': chainEntry({ allowedTargets: [TARGET, USDC, STRANGER] }),
      '1': chainEntry()
    });
    expect((await post(harnessFor('sponsor', config), body)).status).toBe(200);
  });

  it('refuses a batch that carries a quote in sponsor mode with fee_not_needed before the chain read', async () => {
    const harness = harnessFor();
    const { quote } = await quotedBody(harness, await signed({ calls: DEDUCT_CALLS }));
    const { body } = await signed();
    expect(await outcomeOf(harness, { ...body, quote })).toEqual({
      status: 400,
      error: 'fee_not_needed',
      chainReads: 0,
      limitKeys: ['relay:203.0.113.7', `relay-address:${EVM}`],
      broadcasts: 0
    });
  });

  it.each([
    ['an ERC-20 fee', DEDUCT_CALLS, USDC.toLowerCase(), '506000'],
    ['a native fee', [BRIDGE_CALL, DEDUCT_NATIVE_FEE], NATIVE, '253000000000000']
  ])('relays a deduct batch with %s as the last call', async (_name, calls, token, amount) => {
    const harness = harnessFor('deduct');
    const batch = await signed({ calls });
    const response = await post(harness, await quotedBody(harness, batch));
    expect(response.status).toBe(200);
    expect((await bodyOf(response)).id).toBe(batch.id);
    expect(parseTransaction(broadcastRaw(harness)).data).toBe(batch.data);
    // The Sender keeps the fee terms and the raw estimate (200000 gas at 1 gwei base fee plus 0.1 gwei priority fee).
    const page = await harness.senders.directory(8453).history({ limit: 1, before: null });
    expect(page.pending.map(row => row.charge)).toEqual([
      { token, amount, quotedGas: '200000', estimatedGas: '200000', estimatedCostWei: '220000000000000' }
    ]);
  });

  it('hands no charge to the Sender in sponsor mode', async () => {
    const harness = harnessFor();
    expect((await post(harness, (await signed()).body)).status).toBe(200);
    const page = await harness.senders.directory(8453).history({ limit: 1, before: null });
    expect(page.pending.map(row => row.charge)).toEqual([null]);
  });

  it('sends a type 4 transaction with the authorization when the address does not delegate', async () => {
    const harness = harnessFor();
    harness.reader.relay = relayState({ delegated: false, authorizationNonce: 3 });
    const authorization = await authorizationOf(3);
    const { body, data } = await signed();
    expect((await post(harness, { ...body, authorization })).status).toBe(200);
    expect(harness.reader.relayCalls[0]?.call).toEqual({
      evmAddress: EVM,
      relayer: TEST_EXECUTOR,
      data,
      authorization
    });
    const transaction = parseTransaction(broadcastRaw(harness));
    expect(transaction.type).toBe('eip7702');
    expect(transaction.to).toBe(EVM);
    expect(transaction.authorizationList).toEqual([{ ...authorization, v: BigInt(authorization.yParity) + 27n }]);
  });

  it('sends no authorization for an address that already delegates', async () => {
    const harness = harnessFor();
    const { body } = await signed();
    expect((await post(harness, { ...body, authorization: await authorizationOf(3) })).status).toBe(200);
    expect(parseTransaction(broadcastRaw(harness)).type).toBe('eip1559');
  });

  it.each([
    ['no authorization', null],
    ['an authorization with an old nonce', 2]
  ])('answers stale_request for an address that does not delegate and %s', async (_name, nonce) => {
    const harness = harnessFor();
    harness.reader.relay = relayState({ delegated: false, authorizationNonce: 3 });
    const { body } = await signed();
    const request = nonce === null ? body : { ...body, authorization: await authorizationOf(nonce) };
    await expectError(await post(harness, request), 409, 'stale_request');
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('returns the stored relay for the same request without a chain read or a second transaction', async () => {
    const harness = harnessFor();
    const { body, id } = await signed();
    const first = await bodyOf(await post(harness, body));
    const again = await bodyOf(await post(harness, body));
    expect(again).toEqual(first);
    expect(harness.reader.relayCalls).toHaveLength(1);
    expect(harness.senders.rows(8453)).toHaveLength(1);
    expect(harness.senders.broadcasts).toHaveLength(1);

    harness.senders.databases.get(8453)?.run("UPDATE inflight SET state = 'succeeded'");
    await expect(bodyOf(await post(harness, body))).resolves.toEqual({ ...first, id, state: 'succeeded' });
  });

  it('returns the stored relay for the same request whatever its deadline is now', async () => {
    const harness = harnessFor();
    const { body, id } = await signed({ deadline: NOW_S + 600 });
    const first = await bodyOf(await post(harness, body));
    expect(first).toMatchObject({ id, state: 'pending' });

    // 30 seconds before the deadline, at it and 100 seconds after it.
    for (const offset of [-30, 0, 100]) {
      jest.spyOn(Date, 'now').mockReturnValue(NOW_MS + (600 + offset) * 1000);
      const response = await post(harness, body);
      expect(response.status).toBe(200);
      await expect(bodyOf(response)).resolves.toEqual(first);
      expect(harness.reader.relayCalls).toHaveLength(1);
      expect(harness.senders.broadcasts).toHaveLength(1);
      expect(harness.senders.rows(8453)).toHaveLength(1);
    }

    harness.senders.databases.get(8453)?.run("UPDATE inflight SET state = 'succeeded'");
    await expect(bodyOf(await post(harness, body))).resolves.toEqual({ ...first, id, state: 'succeeded' });
  });

  it('answers busy with the id of the open relay for another batch of the address', async () => {
    const harness = harnessFor();
    const first = await signed();
    await post(harness, first.body);
    const second = await signed({ deadline: NOW_S + 900 });
    const response = await post(harness, second.body);
    expect(response.status).toBe(409);
    await expect(bodyOf(response)).resolves.toEqual({
      error: 'busy',
      message: 'Another relay of the address is open.',
      id: first.id
    });
    expect(harness.senders.rows(8453)).toHaveLength(1);
  });

  it('answers 200 pending and keeps the row when the broadcast fails', async () => {
    const harness = harnessFor();
    harness.senders.broadcastError = new Error('node down');
    const { body } = await signed();
    const response = await post(harness, body);
    expect(response.status).toBe(200);
    expect((await bodyOf(response)).state).toBe('pending');
    expect(harness.senders.rows(8453).map(row => [row.state, row.raw_tx])).toEqual([
      ['pending', broadcastRaw(harness)]
    ]);
  });

  it('answers 409 simulation_failed when the batch reverts', async () => {
    const harness = harnessFor();
    harness.reader.relay = relayState({ gasEstimate: null });
    await expectError(await post(harness, (await signed()).body), 409, 'simulation_failed');
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it.each([
    ['delegates, and the chain used the sequence', true, 8n],
    ['delegates, and the chain has not reached the sequence', true, 6n],
    ['does not delegate, and the stored sequence of an earlier delegation is higher', false, 8n],
    ['does not delegate, and the chain has not reached the sequence', false, 6n]
  ])('answers stale_request, not simulation_failed, when the address %s', async (_name, delegated, sequence) => {
    const harness = harnessFor();
    // The simulation of a stale batch reverts. The sequence check comes first.
    harness.reader.relay = relayState({ delegated, authorizationNonce: 3, sequence, gasEstimate: null });
    const { body } = await signed();
    const request = delegated ? body : { ...body, authorization: await authorizationOf(3) };
    const response = await post(harness, request);
    expect(response.status).toBe(409);
    await expect(bodyOf(response)).resolves.toEqual({
      error: 'stale_request',
      message: 'The batch nonce is not the current Calibur sequence. Read the account and sign again.'
    });
    expect(harness.reader.relayCalls).toHaveLength(1);
    expect(harness.senders.rows(8453)).toEqual([]);
    expect(harness.senders.broadcasts).toEqual([]);
  });

  it('compares only the low 64 bits of batchNonce with the sequence', async () => {
    const harness = harnessFor();
    harness.reader.relay = relayState({ sequence: 2n ** 64n - 1n });
    const { body } = await signed({ batchNonce: batchNonceOf(2n ** 64n - 1n) });
    expect((await post(harness, body)).status).toBe(200);
  });

  it('answers 502 rpc_unavailable when the chain read fails', async () => {
    const harness = harnessFor();
    harness.reader.error = new RpcUnavailableError('The chain RPC does not answer.');
    await expectError(await post(harness, (await signed()).body), 502, 'rpc_unavailable');
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('answers 500 for an unexpected chain read failure', async () => {
    const harness = harnessFor();
    harness.reader.error = new Error('unexpected');
    const response = await post(harness, (await signed()).body);
    expect(response.status).toBe(500);
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('answers 503 relayer_unfunded and logs one fixed line when the relayer cannot pay the gas', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor();
    // gas 240000 at 4.1 gwei is the cost; one wei less is not enough.
    harness.reader.relay = relayState({ relayerBalance: 240_000n * 4_100_000_000n - 1n });
    await expectError(await post(harness, (await signed()).body), 503, 'relayer_unfunded');
    expect(log.mock.calls).toEqual([['evm-relay: the relayer account cannot pay the gas on chain 8453.']]);
    expect(harness.senders.rows(8453)).toEqual([]);

    harness.reader.relay = relayState({ relayerBalance: 240_000n * 4_100_000_000n });
    expect((await post(harness, (await signed()).body)).status).toBe(200);
  });

  it('charges the address after the checks and refuses an address over its budget before the chain read', async () => {
    const harness = harnessFor();
    harness.relayLimit.allow(1);
    const { body } = await signed();
    expect((await post(harness, body)).status).toBe(200);
    await expectError(await post(harness, body, { 'CF-Connecting-IP': '198.51.100.1' }), 429, 'rate_limited');
    expect(harness.reader.relayCalls).toHaveLength(1);
  });

  it('answers 503 when the relayer key is missing', async () => {
    const harness = createHarness({ relayConfig: OPEN_CONFIG, chains: CHAINS, relayerKey: null });
    const response = await post(harness, (await signed()).body);
    expect(response.status).toBe(503);
    expect((await bodyOf(response)).error).toBe('service_unavailable');
  });
});

describe('POST /v1/relay allowed targets', () => {
  it('relays a sponsored batch whose every call goes to an allowed target', async () => {
    const harness = harnessFor('sponsor', TARGETED_CONFIG);
    expect((await post(harness, (await signed()).body)).status).toBe(200);
  });

  it.each([
    ['the first call', [{ ...BRIDGE_CALL, to: STRANGER }, BRIDGE_CALL]],
    ['the last call', [APPROVE, { ...BRIDGE_CALL, to: STRANGER }]],
    ['a fee-shaped last call, which sponsor mode does not exempt', [BRIDGE_CALL, NATIVE_FEE]]
  ])('refuses in sponsor mode a call to another target in %s', async (_name, calls) => {
    const harness = harnessFor('sponsor', TARGETED_CONFIG);
    expect(await outcomeOf(harness, (await signed({ calls })).body)).toEqual(refused(400, 'target_not_allowed'));
  });

  it.each([
    ['an ERC-20 fee call', DEDUCT_CALLS],
    ['a native fee call to the fee recipient, which is not a target', [BRIDGE_CALL, DEDUCT_NATIVE_FEE]]
  ])('exempts the verified fee call of a deduct batch: %s', async (_name, calls) => {
    const harness = harnessFor('deduct', TARGETED_CONFIG);
    expect((await post(harness, await quotedBody(harness, await signed({ calls })))).status).toBe(200);
  });

  it('exempts the fee call when the fee token is not an allowed target', async () => {
    const config = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET] }), '1': chainEntry() });
    const harness = harnessFor('deduct', config);
    const batch = await signed({ calls: [BRIDGE_CALL, DEDUCT_USDC_FEE] });
    expect((await post(harness, await quotedBody(harness, batch))).status).toBe(200);
  });

  it.each([
    ['a call before the fee call', [{ ...BRIDGE_CALL, to: STRANGER }, DEDUCT_USDC_FEE]],
    ['a fee-shaped call that is not the last call', [DEDUCT_NATIVE_FEE, BRIDGE_CALL, DEDUCT_USDC_FEE]]
  ])('refuses in deduct mode %s to another target', async (_name, calls) => {
    const harness = harnessFor('deduct', TARGETED_CONFIG);
    expect(await outcomeOf(harness, (await signed({ calls })).body)).toEqual(refused(400, 'target_not_allowed'));
  });
});

describe('POST /v1/relay fail closed', () => {
  it('refuses every batch on a served chain with no entry and no default call rule', async () => {
    // 10 (Optimism) is not in default-call-rules.json.
    const harness = createHarness({ relayConfig: relayConfigOf(), chains: [10] });
    // The call check comes before the signature check, so the signature of chain 8453 does not matter here.
    const { body } = await signed();
    const response = await post(harness, { ...body, chainId: 10 });
    expect(response.status).toBe(400);
    expect(await bodyOf(response)).toMatchObject({
      error: 'target_not_allowed',
      message: 'The chain has no allowed call.'
    });
    expect(harness.reader.relayCalls).toHaveLength(0);
  });

  it('applies the default call rules to a served chain with no entry', async () => {
    // 8453 (Base) has default rules, and they do not allow the test bridge.
    const harness = createHarness({ relayConfig: relayConfigOf(), chains: [8453] });
    const response = await post(harness, (await signed()).body);
    expect(response.status).toBe(400);
    expect(await bodyOf(response)).toMatchObject({
      error: 'target_not_allowed',
      message: 'A call is not an allowed call of the chain.'
    });
    expect(harness.reader.relayCalls).toHaveLength(0);
  });
});

describe('POST /v1/relay allowed calls', () => {
  /** The network id of Miden on the bridge of the tests. */
  const MIDEN_NETWORK = 77;
  const BRIDGE_ABI = parseAbi([
    'function bridgeAsset(uint32 destinationNetwork,address destinationAddress,uint256 amount,address token,bool forceUpdateGlobalExitRoot,bytes permitData)'
  ]);
  /** Chain 8453 allows only an approval of USDC for the bridge, and a bridge of USDC to Miden. */
  const RULED_CONFIG = relayConfigOf({
    '8453': chainEntry({
      allowedCalls: [
        { targets: [USDC], selector: '0x095ea7b3', bytes: [{ at: 4, oneOf: [pad(TARGET, { size: 32 })] }] },
        {
          targets: [TARGET],
          selector: '0xcd586579',
          bytes: [
            { at: 4, oneOf: [numberToHex(MIDEN_NETWORK, { size: 32 })] },
            { at: 100, oneOf: [pad(USDC, { size: 32 })] }
          ]
        }
      ]
    }),
    '1': chainEntry()
  });

  function bridgeAsset(network: number, token: Hex = USDC): BatchCall {
    const data = encodeFunctionData({
      abi: BRIDGE_ABI,
      functionName: 'bridgeAsset',
      args: [network, STRANGER, 2_000_000n, token, true, '0x']
    });
    return { to: TARGET, value: 0n, data };
  }

  const TO_MIDEN = bridgeAsset(MIDEN_NETWORK);
  const TRANSFER: BatchCall = {
    to: USDC,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [STRANGER, 2_000_000n] })
  };
  const APPROVE_STRANGER: BatchCall = {
    to: USDC,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [STRANGER, 2_000_000n] })
  };

  it('relays a sponsored batch whose every call matches a rule', async () => {
    const harness = harnessFor('sponsor', RULED_CONFIG);
    expect((await post(harness, (await signed({ calls: [APPROVE, TO_MIDEN] })).body)).status).toBe(200);
  });

  const refusedCalls: [string, BatchCall[]][] = [
    ['a bridge to another network', [APPROVE, bridgeAsset(MIDEN_NETWORK + 1)]],
    ['a bridge of another token', [APPROVE, bridgeAsset(MIDEN_NETWORK, OTHER_TOKEN)]],
    ['a token transfer to an allowed target', [TRANSFER, TO_MIDEN]],
    ['an approval for another spender', [APPROVE_STRANGER, TO_MIDEN]],
    ['a call to the bridge with other calldata', [APPROVE, BRIDGE_CALL]],
    ['a call to the bridge with a value and no calldata', [{ to: TARGET, value: 1n, data: '0x' }]],
    ['a fee-shaped last call, which sponsor mode does not exempt', [TO_MIDEN, NATIVE_FEE]]
  ];
  it.each(refusedCalls)('refuses in sponsor mode %s', async (_name, calls) => {
    const harness = harnessFor('sponsor', RULED_CONFIG);
    expect(await outcomeOf(harness, (await signed({ calls })).body)).toEqual(refused(400, 'target_not_allowed'));
  });

  it('exempts the verified fee call of a deduct batch', async () => {
    const harness = harnessFor('deduct', RULED_CONFIG);
    const batch = await signed({ calls: [APPROVE, TO_MIDEN, DEDUCT_USDC_FEE] });
    expect((await post(harness, await quotedBody(harness, batch))).status).toBe(200);
  });

  it('refuses in deduct mode a call before the fee call that matches no rule', async () => {
    const harness = harnessFor('deduct', RULED_CONFIG);
    const batch = await signed({ calls: [TRANSFER, TO_MIDEN, DEDUCT_USDC_FEE] });
    expect(await outcomeOf(harness, batch.body)).toEqual(refused(400, 'target_not_allowed'));
  });
});

describe('POST /v1/relay fee rule in deduct mode', () => {
  const approveToRecipient: BatchCall = {
    to: USDC,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [FEE_RECIPIENT, 100_000n] })
  };
  const cases: [string, BatchCall[]][] = [
    ['a last call that is not a fee call', [DEDUCT_USDC_FEE, BRIDGE_CALL]],
    ['a fee to another recipient', [BRIDGE_CALL, buildFeeCall({ token: USDC, recipient: STRANGER, amount: 506_000n })]],
    ['an ERC-20 approval of the fee recipient', [BRIDGE_CALL, approveToRecipient]],
    ['a native transfer of 0', [BRIDGE_CALL, { to: FEE_RECIPIENT, value: 0n, data: '0x' }]],
    ['an ERC-20 transfer that also sends a value', [BRIDGE_CALL, { ...DEDUCT_USDC_FEE, value: 1n }]],
    ['a last call with data that is not an ERC-20 call', [APPROVE, { to: USDC, value: 0n, data: '0x1234' }]]
  ];

  it.each(cases)('refuses %s with fee_too_low before the chain read', async (_name, calls) => {
    expect(await outcomeOf(harnessFor('deduct'), (await signed({ calls })).body)).toEqual(refused(400, 'fee_too_low'));
  });

  it('refuses a fee in a token that the chain does not take with fee_token_not_accepted before the chain read', async () => {
    const calls = [BRIDGE_CALL, buildFeeCall({ token: OTHER_TOKEN, recipient: FEE_RECIPIENT, amount: 10n ** 9n })];
    const outcome = await outcomeOf(harnessFor('deduct'), (await signed({ calls })).body);
    expect(outcome).toEqual(refused(400, 'fee_token_not_accepted'));
  });

  it('requires a quote before it reads the chain', async () => {
    const harness = harnessFor('deduct');
    const { body } = await signed({ calls: DEDUCT_CALLS });
    await expectError(await post(harness, body), 400, 'invalid_fee_quote');
    expect(harness.reader.relayCalls).toHaveLength(0);
  });

  it('rejects a fee transfer that pays less than the signed quote', async () => {
    const harness = harnessFor('deduct');
    const { quote } = await quotedBody(harness, await signed({ calls: DEDUCT_CALLS }));
    const { body } = await signed({ calls: [APPROVE, BRIDGE_CALL, usdcFee(505_999n)] });
    await expectError(await post(harness, { ...body, quote }), 400, 'invalid_fee_quote');
    expect(harness.reader.relayCalls).toHaveLength(0);
  });

  // Each term of the signed quote is bound: a quote signed with any one term changed is refused before the chain read.
  it.each<[string, Partial<SignedQuoteTerms>]>([
    ['another chain', { chainId: 84532 }],
    ['another address', { evmAddress: STRANGER }],
    ['another fee token', { token: OTHER_TOKEN }],
    ['another fee recipient', { recipient: STRANGER }],
    ['less gas than the quote sends', { gas: 199_999n }],
    ['an earlier expiry than the quote sends', { validUntil: NOW_S + 60 }]
  ])('rejects a quote signed for %s', async (_name, signedTerms) => {
    const harness = harnessFor('deduct');
    const body = await quotedBody(harness, await signed({ calls: DEDUCT_CALLS }), batchNonceOf(7n), signedTerms);
    await expectError(await post(harness, body), 400, 'invalid_fee_quote');
    expect(harness.reader.relayCalls).toHaveLength(0);
  });

  it('rejects a quote for a different batch nonce', async () => {
    const harness = harnessFor('deduct');
    const batch = await signed({ calls: DEDUCT_CALLS });
    const body = await quotedBody(harness, batch, batchNonceOf(8n));
    await expectError(await post(harness, body), 400, 'invalid_fee_quote');
    expect(harness.reader.relayCalls).toHaveLength(0);
  });

  it('rejects an expired quote and returns an existing job after expiry', async () => {
    const harness = harnessFor('deduct');
    const body = await quotedBody(harness, await signed({ calls: DEDUCT_CALLS }));
    jest.mocked(Date.now).mockReturnValue(NOW_MS + 120_000);
    await expectError(await post(harness, body), 400, 'invalid_fee_quote');
    expect(harness.reader.relayCalls).toHaveLength(0);

    jest.mocked(Date.now).mockReturnValue(NOW_MS);
    expect((await post(harness, body)).status).toBe(200);
    jest.mocked(Date.now).mockReturnValue(NOW_MS + 120_000);
    expect((await post(harness, body)).status).toBe(200);
    expect(harness.reader.relayCalls).toHaveLength(1);
  });

  it('uses the signed price when gas rises and the price feed fails', async () => {
    const harness = harnessFor('deduct');
    const body = await quotedBody(harness, await signed({ calls: DEDUCT_CALLS }));
    harness.reader.relay = relayState({ baseFee: 5_000_000_000n, priorityFee: 200_000_000n });
    harness.prices.prices.clear();
    expect((await post(harness, body)).status).toBe(200);
    expect(harness.prices.requests).toEqual([]);
    expect(parseTransaction(broadcastRaw(harness)).maxFeePerGas).toBe(20_200_000_000n);
  });

  it.each([
    ['only the fee call', [DEDUCT_USDC_FEE]],
    ['only another call', [BRIDGE_CALL]]
  ])('refuses a deduct batch of %s as invalid_request', async (_name, calls) => {
    const outcome = await outcomeOf(harnessFor('deduct'), (await signed({ calls })).body);
    expect(outcome).toEqual(refused(400, 'invalid_request'));
  });
});

describe('POST /v1/relay recovery with no fee in deduct mode', () => {
  const LOCK_TAG = 0xabcdefn << 160n;
  const LOCK_ID = LOCK_TAG | BigInt(USDC);
  const NATIVE_LOCK_ID = LOCK_TAG;
  const WORD: Hex = `0x${'c1'.repeat(32)}`;
  /** The clock of the test Sender (harness.ts). */
  const SENDER_NOW = 1_700_000_000_000;

  const compactCall = (data: Hex): BatchCall => ({ to: THE_COMPACT, value: 0n, data });
  const register = compactCall(
    encodeFunctionData({ abi: RECOVERY_ABI, functionName: 'register', args: [WORD, `0x${'c2'.repeat(32)}`] })
  );
  const enable = (id = LOCK_ID): BatchCall =>
    compactCall(encodeFunctionData({ abi: RECOVERY_ABI, functionName: 'enableForcedWithdrawal', args: [id] }));
  const disable = (id = LOCK_ID): BatchCall =>
    compactCall(encodeFunctionData({ abi: RECOVERY_ABI, functionName: 'disableForcedWithdrawal', args: [id] }));
  const withdraw = (id = LOCK_ID, recipient = EVM, value = 5n): BatchCall =>
    compactCall(
      encodeFunctionData({ abi: RECOVERY_ABI, functionName: 'forcedWithdrawal', args: [id, recipient, value] })
    );

  /** The body of a recovery batch of these calls. */
  async function recoveryBody(calls: BatchCall[], lockId = LOCK_ID, batchNonce = batchNonceOf(7n)) {
    const batch = await signed({ calls, batchNonce });
    return { ...batch, body: { ...batch.body, recovery: { lockId: lockId.toString() } } };
  }

  /** The test contracts and The Compact. */
  const RECOVERY_CONFIG = relayConfigOf({
    '8453': chainEntry({ allowedTargets: [TARGET, USDC, THE_COMPACT] }),
    '1': chainEntry()
  });
  /** No target list and no call rule of its own, so the chain takes its default call rules, as the deployed one. */
  const DEFAULT_RULES_CONFIG = relayConfigOf({ '8453': { feeTokens: { [USDC]: 'usd' } } });

  /** A deduct harness whose chain shows the lock, unless `shown` is false. */
  function recoveryHarness(shown = true, relayConfig = RECOVERY_CONFIG): Harness {
    const harness = harnessFor('deduct', relayConfig);
    harness.reader.relay = relayState({ recoveryShown: shown });
    return harness;
  }

  /** Store recoveries of the addresses in the Sender of chain 8453, and end each one. */
  async function storeRecoveries(harness: Harness, addresses: readonly Hex[]): Promise<void> {
    const sender = harness.senders.senderOf(8453);
    for (const [index, evmAddress] of addresses.entries()) {
      await sender.submit({
        id: numberToHex(index + 1, { size: 32 }),
        chainId: 8453,
        evmAddress,
        data: '0xdeadbeef',
        gas: 240_000n,
        maxFeePerGas: 4_100_000_000n,
        maxPriorityFeePerGas: 100_000_000n,
        authorization: null,
        deadline: NOW_S + 600,
        chainNonce: 5,
        sponsoredRecovery: true
      });
      harness.senders.databases.get(8453)?.run("UPDATE inflight SET state = 'succeeded', raw_tx = NULL");
    }
  }

  it('pins the address of The Compact and the four selectors', () => {
    expect(THE_COMPACT).toBe('0x00000000000000171ede64904551eedf3c6c9788');
    expect([register, enable(), disable(), withdraw()].map(call => call.data.slice(0, 10))).toEqual([
      '0x2f926732',
      '0xeb35a6d2',
      '0x70030190',
      '0x2e3ff2f7'
    ]);
  });

  it.each<[string, BatchCall, bigint, string]>([
    ['register', register, LOCK_ID, 'balance'],
    ['enableForcedWithdrawal', enable(), LOCK_ID, 'balance'],
    ['disableForcedWithdrawal', disable(), LOCK_ID, 'forced_withdrawal'],
    ['forcedWithdrawal', withdraw(), LOCK_ID, 'balance'],
    ['forcedWithdrawal of the native coin', withdraw(NATIVE_LOCK_ID), NATIVE_LOCK_ID, 'balance']
  ])('relays %s with no fee and no quote, and stores it as a recovery', async (_name, call, lockId, evidence) => {
    const harness = recoveryHarness();
    const { body, id, data } = await recoveryBody([call], lockId);
    const response = await post(harness, body);
    expect(response.status).toBe(200);
    const raw = broadcastRaw(harness);
    await expect(bodyOf(response)).resolves.toEqual({ id, state: 'pending', txHash: keccak256(raw) });
    expect(parseTransaction(raw).data).toBe(data);
    expect(harness.reader.relayCalls[0]?.call.recovery).toEqual({ lockId, evidence });
    expect(harness.senders.rows(8453).map(row => [row.id, row.sponsored_recovery])).toEqual([[id, 1]]);
    expect(harness.prices.requests).toEqual([]);
  });

  it.each<[string, BatchCall]>([
    ['register', register],
    ['enableForcedWithdrawal', enable()],
    ['disableForcedWithdrawal', disable()],
    ['forcedWithdrawal', withdraw()]
  ])('relays %s under the default call rules of the chain', async (_name, call) => {
    const harness = recoveryHarness(true, DEFAULT_RULES_CONFIG);
    expect((await post(harness, (await recoveryBody([call])).body)).status).toBe(200);
    expect(harness.senders.rows(8453)[0]?.sponsored_recovery).toBe(1);
  });

  it('applies the call rule: a chain with no rule for the call refuses it', async () => {
    const rules = [{ targets: [THE_COMPACT], selector: '0x2f926732' }];
    const harness = recoveryHarness(true, relayConfigOf({ '8453': chainEntry({ allowedCalls: rules }) }));
    expect(await outcomeOf(harness, (await recoveryBody([enable()])).body)).toEqual(refused(400, 'target_not_allowed'));
  });

  it('sends the authorization of an address that does not delegate', async () => {
    const harness = recoveryHarness();
    harness.reader.relay = relayState({ delegated: false, authorizationNonce: 3, recoveryShown: true });
    const { body } = await recoveryBody([enable()]);
    expect((await post(harness, { ...body, authorization: await authorizationOf(3) })).status).toBe(200);
    expect(parseTransaction(broadcastRaw(harness)).type).toBe('eip7702');
  });

  const OTHER_LOCK_ID = LOCK_ID + (1n << 160n);
  const WORTHLESS_LOCK_ID = LOCK_TAG | BigInt(OTHER_TOKEN);
  /** `forcedWithdrawal` whose recipient word has a high byte that is not 0. */
  const dirtyRecipient = compactCall(
    `0x${withdraw().data.slice(2, 10 + 64)}01${withdraw().data.slice(2 + 8 + 64 + 2)}`
  );
  const notRecovery: [string, BatchCall[], bigint][] = [
    ['a call to another target', [{ ...enable(), to: TARGET }], LOCK_ID],
    ['a second call', [enable(), register], LOCK_ID],
    ['a second call that pays a fee', [enable(), DEDUCT_USDC_FEE], LOCK_ID],
    ['a call with a value', [{ ...enable(), value: 1n }], LOCK_ID],
    ['another function', [compactCall(`0x095bcdb6${'00'.repeat(96)}`)], LOCK_ID],
    ['no calldata', [compactCall('0x')], LOCK_ID],
    ['only a selector', [compactCall('0xeb35a6d2')], LOCK_ID],
    ['register with extra bytes', [compactCall(`${register.data}00`)], LOCK_ID],
    ['enableForcedWithdrawal with an extra word', [compactCall(`${enable().data}${'00'.repeat(32)}`)], LOCK_ID],
    ['disableForcedWithdrawal with extra bytes', [compactCall(`${disable().data}00`)], LOCK_ID],
    ['forcedWithdrawal with extra bytes', [compactCall(`${withdraw().data}00`)], LOCK_ID],
    ['enableForcedWithdrawal of another lock', [enable(OTHER_LOCK_ID)], LOCK_ID],
    ['disableForcedWithdrawal of another lock', [disable(OTHER_LOCK_ID)], LOCK_ID],
    ['forcedWithdrawal of another lock', [withdraw(OTHER_LOCK_ID)], LOCK_ID],
    ['forcedWithdrawal to another recipient', [withdraw(LOCK_ID, STRANGER)], LOCK_ID],
    ['forcedWithdrawal with a recipient word that is not clean', [dirtyRecipient], LOCK_ID],
    ['forcedWithdrawal of 0', [withdraw(LOCK_ID, EVM, 0n)], LOCK_ID],
    ['a lock of a token that the chain takes no fee in', [enable(WORTHLESS_LOCK_ID)], WORTHLESS_LOCK_ID],
    ['register for a lock of such a token', [register], WORTHLESS_LOCK_ID]
  ];

  it.each(notRecovery)('refuses %s with recovery_not_sponsored before the chain read', async (_name, calls, lockId) => {
    const { body } = await recoveryBody(calls, lockId);
    expect(await outcomeOf(recoveryHarness(), body)).toEqual(refused(400, 'recovery_not_sponsored'));
  });

  it('refuses a recovery with a quote as invalid_request', async () => {
    const harness = recoveryHarness();
    const { quote } = await quotedBody(harness, await signed({ calls: DEDUCT_CALLS }));
    const { body } = await recoveryBody([enable()]);
    expect(await outcomeOf(harness, { ...body, quote })).toEqual(refused(400, 'invalid_request'));
  });

  it('refuses a recovery with the standard nonce key 0 as invalid_request', async () => {
    const { body } = await recoveryBody([enable()], LOCK_ID, batchNonceOf(7n, STANDARD_NONCE_KEY));
    expect(await outcomeOf(recoveryHarness(), body)).toEqual(refused(400, 'invalid_request'));
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['a string', '1'],
    ['no lockId', {}],
    ['a numeric lockId', { lockId: 1 }],
    ['a hex lockId', { lockId: '0x1' }],
    ['a lockId of 2^256', { lockId: (2n ** 256n).toString() }],
    ['an unknown field', { lockId: '1', token: USDC }]
  ])('refuses a recovery of %s as invalid_request in both gas modes', async (_name, recovery) => {
    const { body } = await signed({ calls: [enable()] });
    for (const gasMode of ['deduct', 'sponsor']) {
      expect(await outcomeOf(harnessFor(gasMode), { ...body, recovery })).toEqual(refused(400, 'invalid_request'));
    }
  });

  it('applies the target rule: The Compact must be in allowedTargets', async () => {
    const { body } = await recoveryBody([enable()]);
    const refusedByTarget = await outcomeOf(recoveryHarness(true, TARGETED_CONFIG), body);
    expect(refusedByTarget).toEqual(refused(400, 'target_not_allowed'));

    const allowed = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET, THE_COMPACT] }), '1': chainEntry() });
    expect((await post(recoveryHarness(true, allowed), body)).status).toBe(200);
  });

  it.each<[string, BatchCall]>([
    ['register', register],
    ['enableForcedWithdrawal', enable()],
    ['disableForcedWithdrawal', disable()],
    ['forcedWithdrawal', withdraw()]
  ])('refuses %s when the chain does not show the lock, also when the simulation reverts', async (_name, call) => {
    const { body } = await recoveryBody([call]);
    for (const gasEstimate of [200_000n, null]) {
      const harness = recoveryHarness(false);
      harness.reader.relay = relayState({ recoveryShown: false, gasEstimate });
      await expectError(await post(harness, body), 400, 'recovery_not_sponsored');
      expect(harness.senders.rows(8453)).toEqual([]);
    }
  });

  it('refuses a recovery when the chain state does not say that the lock is there', async () => {
    const harness = harnessFor('deduct', RECOVERY_CONFIG);
    await expectError(await post(harness, (await recoveryBody([enable()])).body), 400, 'recovery_not_sponsored');
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it.each([
    ['an old sequence', relayState({ sequence: 8n, recoveryShown: false })],
    ['no authorization', relayState({ delegated: false, recoveryShown: false })]
  ])('answers stale_request before the lock is judged, for %s', async (_name, state) => {
    const harness = recoveryHarness();
    harness.reader.relay = state;
    await expectError(await post(harness, (await recoveryBody([enable()])).body), 409, 'stale_request');
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('keeps the simulation, the RPC and the relayer funds checks', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { body } = await recoveryBody([enable()]);
    const harness = recoveryHarness();
    harness.reader.relay = relayState({ recoveryShown: true, gasEstimate: null });
    await expectError(await post(harness, body), 409, 'simulation_failed');
    harness.reader.relay = relayState({ recoveryShown: true, relayerBalance: 1n });
    await expectError(await post(harness, body), 503, 'relayer_unfunded');
    harness.reader.error = new RpcUnavailableError('The chain RPC does not answer.');
    await expectError(await post(harness, body), 502, 'rpc_unavailable');
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('answers 429 with Retry-After at the limit of the address, and a known id still gives its job', async () => {
    const harness = recoveryHarness();
    await storeRecoveries(
      harness,
      Array.from({ length: MAX_RECOVERIES_PER_ADDRESS - 1 }, () => EVM)
    );
    const last = await recoveryBody([enable()]);
    const stored = await bodyOf(await post(harness, last.body));
    expect(stored).toMatchObject({ id: last.id, state: 'pending' });
    const database = harness.senders.databases.get(8453);
    database?.run("UPDATE inflight SET state = 'succeeded', raw_tx = NULL");

    const next = await recoveryBody([withdraw()]);
    const capped = await post(harness, next.body);
    expect(capped.status).toBe(429);
    expect(capped.headers.get('Retry-After')).toBe('3600');
    expect(await bodyOf(capped)).toMatchObject({ error: 'rate_limited', retryAfter: 3_600 });

    database?.run('UPDATE inflight SET created_at = ?', SENDER_NOW - RECOVERY_WINDOW_MS + 120_000);
    const near = await post(harness, next.body);
    expect(near.headers.get('Retry-After')).toBe('120');
    expect(await bodyOf(near)).toMatchObject({ error: 'rate_limited', retryAfter: 120 });
    expect(harness.senders.rows(8453)).toHaveLength(MAX_RECOVERIES_PER_ADDRESS);

    const reads = harness.reader.relayCalls.length;
    await expect(bodyOf(await post(harness, last.body))).resolves.toEqual({ ...stored, state: 'succeeded' });
    expect(harness.reader.relayCalls).toHaveLength(reads);

    // A batch that pays its fee is not a recovery, so the limit does not stop it.
    const paid = await quotedBody(harness, await signed({ calls: DEDUCT_CALLS }));
    expect((await post(harness, paid)).status).toBe(200);
  });

  it('answers 429 at the limit of the chain for an address with no recovery', async () => {
    const harness = recoveryHarness();
    await storeRecoveries(
      harness,
      Array.from({ length: MAX_RECOVERIES_PER_CHAIN }, (_value, index) => numberToHex(index + 1, { size: 20 }))
    );
    await expectError(await post(harness, (await recoveryBody([enable()])).body), 429, 'rate_limited');
    expect(harness.senders.rows(8453)).toHaveLength(MAX_RECOVERIES_PER_CHAIN);
  });

  it('ignores the field in sponsor mode: no lock read, no recovery rule and no recovery count', async () => {
    const harness = harnessFor('sponsor');
    const { body } = await signed();
    expect((await post(harness, { ...body, recovery: { lockId: '1' } })).status).toBe(200);
    expect(harness.reader.relayCalls[0]?.call).not.toHaveProperty('recovery');
    expect(harness.senders.rows(8453)[0]?.sponsored_recovery).toBe(0);
  });

  it.each<[string, BatchCall[], string]>([
    ['one recovery call', [enable()], 'invalid_request'],
    ['two recovery calls', [register, enable()], 'fee_too_low']
  ])('keeps the fee rule for %s without the field', async (_name, calls, error) => {
    const { body } = await signed({ calls });
    expect(await outcomeOf(recoveryHarness(), body)).toEqual(refused(400, error));
  });
});

describe('POST /v1/relay refusals', () => {
  type Mutation = (body: Record<string, unknown>) => unknown;
  const without = (body: Record<string, unknown>, key: string): Record<string, unknown> => {
    const copy = { ...body };
    Reflect.deleteProperty(copy, key);
    return copy;
  };
  /** Replace the first call of the body with the result of `change`. */
  const firstCall =
    (change: (call: Record<string, string>) => unknown): Mutation =>
    body => {
      const [first, ...rest] = wire(SPONSOR_CALLS);
      if (first === undefined) throw new Error('No call');
      return { ...body, calls: [change(first), ...rest] };
    };

  const malformed: [string, Mutation][] = [
    ['an array body', () => []],
    ['no signature', body => without(body, 'signature')],
    ['no calls', body => without(body, 'calls')],
    ['an unknown field', body => ({ ...body, bridge: 'deposit' })],
    ['the old params field', body => ({ ...body, params: {} })],
    ['a string chainId', body => ({ ...body, chainId: '8453' })],
    ['chainId 0', body => ({ ...body, chainId: 0 })],
    ['a bad evmAddress', body => ({ ...body, evmAddress: '0x12' })],
    ['a numeric batchNonce', body => ({ ...body, batchNonce: 7 })],
    ['a batchNonce of 2^256', body => ({ ...body, batchNonce: (2n ** 256n).toString() })],
    ['a short salt', body => ({ ...body, salt: '0x00' })],
    ['a string deadline', body => ({ ...body, deadline: String(NOW_S + 600) })],
    ['a fractional deadline', body => ({ ...body, deadline: NOW_S + 600.5 })],
    ['a 64-byte signature', body => ({ ...body, signature: `0x${'11'.repeat(64)}` })],
    ['calls that are an object', body => ({ ...body, calls: {} })],
    ['no call', body => ({ ...body, calls: [] })],
    ['17 calls', body => ({ ...body, calls: wire(Array.from({ length: 17 }, () => BRIDGE_CALL)) })],
    ['a call that is not an object', body => ({ ...body, calls: ['0x'] })],
    ['a call without data', firstCall(call => without(call, 'data'))],
    ['a call without to', firstCall(call => without(call, 'to'))],
    ['a call without value', firstCall(call => without(call, 'value'))],
    ['a call with an unknown field', firstCall(call => ({ ...call, gas: '100000' }))],
    ['a call to the zero address', firstCall(call => ({ ...call, to: NATIVE }))],
    ['a call to a short address', firstCall(call => ({ ...call, to: '0x12' }))],
    ['a numeric value', firstCall(call => ({ ...call, value: 0 }))],
    ['a negative value', firstCall(call => ({ ...call, value: '-1' }))],
    ['a value with a leading zero', firstCall(call => ({ ...call, value: '01' }))],
    ['a hex value', firstCall(call => ({ ...call, value: '0x1' }))],
    ['a value of 2^256', firstCall(call => ({ ...call, value: (2n ** 256n).toString() }))],
    ['data of an odd length', firstCall(call => ({ ...call, data: '0xabc' }))],
    ['data without 0x', firstCall(call => ({ ...call, data: 'abcd' }))],
    ['data that is not hex', firstCall(call => ({ ...call, data: '0xzz' }))],
    ['numeric data', firstCall(call => ({ ...call, data: 1 }))],
    [
      'an authorization with yParity 2',
      body => ({
        ...body,
        authorization: { address: CALIBUR_ADDRESS, chainId: 8453, nonce: 3, r: SALT, s: SALT, yParity: 2 }
      })
    ],
    ['the relayer as evmAddress', body => ({ ...body, evmAddress: TEST_EXECUTOR })],
    ['a batchNonce of another unsupported key', body => ({ ...body, batchNonce: ((1n << 64n) + 7n).toString() })],
    ['a batchNonce of the next key', body => ({ ...body, batchNonce: ((RELAY_NONCE_KEY + 1n) << 64n).toString() })]
  ];

  const refusals: [string, Mutation, number, string][] = [
    ...malformed.map((entry): [string, Mutation, number, string] => [entry[0], entry[1], 400, 'invalid_request']),
    ['an unknown chain', body => ({ ...body, chainId: 10 }), 400, 'unsupported_chain'],
    [
      'calls in another order than signed',
      body => ({ ...body, calls: wire([BRIDGE_CALL, APPROVE]) }),
      400,
      'bad_signature'
    ],
    ['a call with another value than signed', firstCall(call => ({ ...call, value: '1' })), 400, 'bad_signature'],
    [
      'a call that the signature does not cover',
      body => ({ ...body, calls: wire([...SPONSOR_CALLS, BRIDGE_CALL]) }),
      400,
      'bad_signature'
    ],
    ['a signature on another chain', body => ({ ...body, chainId: 1 }), 400, 'bad_signature']
  ];

  it.each(refusals)('refuses %s before the chain read', async (_name, mutate, status, error) => {
    const harness = harnessFor();
    const { body } = await signed();
    expect(await outcomeOf(harness, mutate(body))).toEqual(refused(status, error));
  });

  it.each([
    ['60 seconds away', 60],
    ['1 second away', 1],
    ['past 24 hours and the slack', 86_701]
  ])('refuses a new relay with a deadline %s before the chain read', async (_name, seconds) => {
    const harness = harnessFor();
    const { body } = await signed({ deadline: NOW_S + seconds });
    expect(await outcomeOf(harness, body)).toEqual({
      status: 409,
      error: 'stale_request',
      chainReads: 0,
      limitKeys: ['relay:203.0.113.7', `relay-address:${EVM}`],
      broadcasts: 0
    });
  });

  it('refuses a signature of another account', async () => {
    const outcome = await outcomeOf(harnessFor(), (await signed({ signer: OTHER })).body);
    expect(outcome).toEqual(refused(400, 'bad_signature'));
  });

  it('accepts a deadline just after 60 seconds and at 24 hours and the slack', async () => {
    for (const deadline of [NOW_S + 61, NOW_S + 86_700]) {
      const harness = harnessFor();
      expect((await post(harness, (await signed({ deadline })).body)).status).toBe(200);
    }
  });

  it('refuses a signature that does not recover', async () => {
    const harness = harnessFor();
    const { body } = await signed();
    const outcome = await outcomeOf(harness, { ...body, signature: `0x${'00'.repeat(65)}` });
    expect(outcome).toEqual(refused(400, 'bad_signature'));
  });

  it.each([
    ['another account', () => authorizationOf(3, OTHER)],
    ['another delegate', () => authorizationOf(3, USER, `0x${'99'.repeat(20)}`)],
    ['another chain', () => authorizationOf(3, USER, CALIBUR_ADDRESS, 1)],
    [
      'a high s',
      async () => {
        const authorization = await authorizationOf(3);
        const s = (CURVE_ORDER - BigInt(authorization.s)).toString(16).padStart(64, '0');
        return { ...authorization, s: `0x${s}`, yParity: 1 - authorization.yParity };
      }
    ],
    ['an r that does not recover', async () => ({ ...(await authorizationOf(3)), r: `0x${'00'.repeat(32)}` })]
  ])('refuses an authorization of %s with bad_signature', async (_name, make) => {
    const harness = harnessFor();
    harness.reader.relay = relayState({ delegated: false });
    const { body } = await signed();
    const outcome = await outcomeOf(harness, { ...body, authorization: await make() });
    expect(outcome).toEqual(refused(400, 'bad_signature'));
  });
});
