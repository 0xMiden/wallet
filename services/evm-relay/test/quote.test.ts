/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  CALIBUR_ADDRESS,
  CALIBUR_PIN,
  FEE_RECIPIENT,
  NATIVE,
  ORIGIN,
  TARGET,
  TEST_EXECUTOR,
  USDC,
  bodyOf,
  chainEntry,
  createHarness,
  price,
  quoteState,
  relayConfigOf,
  relayState,
  send,
  type Harness
} from './harness';
import {
  CALIBUR_ABI,
  RELAY_NONCE_KEY,
  STANDARD_NONCE_KEY,
  batchNonceOf,
  batchTypedData,
  buildFeeCall,
  type BatchCall,
  type BatchEnvelope
} from '../../../src/lib/evm-relay/batch';
import { ChainIntegrityError, RpcUnavailableError, type RelayAuthorization } from '../src/chain';
import { QUOTE_VALID_SECONDS, exactFee, quotedFee } from '../src/fee';
import { SELF_EXECUTE_ABI, encodeSelfExecution, quoteGasOf } from '../src/quote-gas';
import { ORIGIN_MARGIN_GAS, SIGNED_GAS_PER_CALL } from '../src/simulated-gas';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const USER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const EVM: Hex = `0x${USER.address.slice(2).toLowerCase()}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;
const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };
const OTHER_TOKEN: Hex = `0x${'bb'.repeat(20)}`;
const STRANGER: Hex = `0x${'5c'.repeat(20)}`;

const APPROVE: BatchCall = {
  to: USDC,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, 2_000_000n] })
};
const BRIDGE_CALL: BatchCall = { to: TARGET, value: 0n, data: '0xcafe0001deadbeef' };
const CALLS = [APPROVE, BRIDGE_CALL];
const CONFIG = relayConfigOf({ '8453': chainEntry(), '1': chainEntry() });
const TARGETED_CONFIG = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET, USDC] }), '1': chainEntry() });

function wire(calls: readonly BatchCall[]): Record<string, string>[] {
  return calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data }));
}

function quoteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { chainId: 8453, evmAddress: EVM, calls: wire(CALLS), feeToken: USDC, ...overrides };
}

function harnessFor(gasMode = 'deduct', relayConfig = CONFIG): Harness {
  return createHarness({ gasMode, relayConfig, chains: [8453, 1] });
}

function postQuote(harness: Harness, body: unknown, headers: Record<string, string> = CALLER): Promise<Response> {
  return send(harness, '/v1/quote', { method: 'POST', body: JSON.stringify(body), headers });
}

async function expectError(response: Response, status: number, error: string): Promise<void> {
  expect(response.status).toBe(status);
  expect((await bodyOf(response)).error).toBe(error);
}

/**
 * The gas and the fee that the quote route must answer for the calls and the fee token. `charged` is the gas that the
 * fee pays for, when it is not the gas of the quote.
 */
function expected(
  harness: Harness,
  calls: readonly BatchCall[],
  token: Hex,
  authorization: boolean,
  charged: bigint | null = null
) {
  const quoted = [...calls, buildFeeCall({ token, recipient: FEE_RECIPIENT, amount: 1n })];
  const data = encodeSelfExecution(quoted);
  const state = harness.reader.quote;
  if (state.batchEstimate === null) throw new Error('The test state has no estimate');
  const gas = quoteGasOf({
    batchEstimate: state.batchEstimate,
    calibration: state.calibration,
    authorization,
    calls: quoted.length,
    dataBytes: (data.length - 2) / 2
  });
  const ethPrice = harness.prices.prices.get('ETHUSDT') ?? price('1');
  const fee = quotedFee(
    exactFee({
      gas: charged ?? gas,
      gasPrice: state.baseFee + state.priorityFee,
      nativePrice: ethPrice,
      tokenPrice: price('1'),
      tokenDecimals: state.feeTokenDecimals,
      native: token === NATIVE
    })
  );
  return { data, gas, fee };
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('POST /v1/quote', () => {
  it('quotes the simulated gas of the calls with a fee call at their end, priced in the fee token', async () => {
    const harness = harnessFor();
    const response = await postQuote(harness, quoteBody());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const { data, gas, fee } = expected(harness, CALLS, USDC, false);
    await expect(bodyOf(response)).resolves.toMatchObject({
      chainId: 8453,
      token: USDC,
      recipient: FEE_RECIPIENT,
      fee: fee.toString(),
      gas: gas.toString(),
      sequence: '7',
      validUntil: NOW_S + QUOTE_VALID_SECONDS
    });
    // gas = 150000 + 40000 (measured) + 3 calls × 3000 + 2 per byte + 105 × 64.
    expect(gas).toBe(150_000n + 40_000n + 9_000n + 2n * BigInt((data.length - 2) / 2) + 6_720n);

    const [read] = harness.reader.quoteCalls;
    // The calibration batch is empty.
    const calibration = decodeFunctionData({ abi: SELF_EXECUTE_ABI, data: read?.call.calibration.selfData ?? '0x' });
    expect(calibration.args[0].calls).toHaveLength(0);
    expect(read?.chainId).toBe(8453);
    expect(read?.call).toMatchObject({
      evmAddress: EVM,
      relayer: TEST_EXECUTOR,
      data,
      feeToken: USDC,
      authorization: null
    });
    const l1Decoded = decodeFunctionData({ abi: CALIBUR_ABI, data: read?.call.l1FeeData ?? '0x' });
    if (l1Decoded.functionName !== 'execute') throw new Error('Expected signed execute l1FeeData');
    expect(l1Decoded.args[0].nonce).toBe(batchNonceOf(0n, RELAY_NONCE_KEY));
    const decoded = decodeFunctionData({ abi: SELF_EXECUTE_ABI, data: read?.call.data ?? '0x' });
    const last = decoded.args[0].calls[2];
    expect(last?.to.toLowerCase()).toBe(USDC);
    expect(harness.readLimit.keys).toEqual(['read:203.0.113.7', `read-address:${EVM}`]);
    expect(harness.relayLimit.keys).toEqual([]);
    expect(harness.prices.requests).toEqual([['ETHUSDT']]);
  });

  it('quotes a fee in the native coin with no price request', async () => {
    const harness = harnessFor();
    harness.reader.quote = quoteState({ feeTokenDecimals: 18 });
    const response = await postQuote(harness, quoteBody({ feeToken: NATIVE }));
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect(body.fee).toBe(expected(harness, CALLS, NATIVE, false).fee.toString());
    expect(body.token).toBe(NATIVE);
    expect(harness.prices.requests).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, boolean, boolean]>([
    ['the chain says the address delegates', {}, true, false],
    ['the chain says the address does not delegate', {}, false, true],
    ['the request says true', { authorization: true }, true, true],
    ['the request says false', { authorization: false }, false, false]
  ])('adds the authorization overhead when %s', async (_name, extra, delegated, authorization) => {
    const harness = harnessFor();
    harness.reader.quote = quoteState({ delegated });
    const body = await bodyOf(await postQuote(harness, quoteBody(extra)));
    expect(body.gas).toBe(expected(harness, CALLS, USDC, authorization).gas.toString());
    expect(harness.reader.quoteCalls[0]?.call.authorization).toBe(extra.authorization ?? null);
  });

  it('forwards nonceKey into QuoteCall and l1FeeData', async () => {
    const harness = harnessFor();
    expect((await postQuote(harness, quoteBody({ nonceKey: STANDARD_NONCE_KEY.toString() }))).status).toBe(200);
    const call = harness.reader.quoteCalls[0]?.call;
    expect(call?.nonceKey).toBe(STANDARD_NONCE_KEY);
    const l1Decoded = decodeFunctionData({ abi: CALIBUR_ABI, data: call?.l1FeeData ?? '0x' });
    if (l1Decoded.functionName !== 'execute') throw new Error('Expected signed execute l1FeeData');
    expect(l1Decoded.args[0].nonce).toBe(batchNonceOf(0n, STANDARD_NONCE_KEY));
  });

  it('answers 400 fee_not_needed in sponsor mode and reads nothing', async () => {
    const harness = harnessFor('sponsor');
    const response = await postQuote(harness, quoteBody());
    await expectError(response, 400, 'fee_not_needed');
    expect(harness.reader.quoteCalls).toEqual([]);
    expect(harness.prices.requests).toEqual([]);
  });

  it('answers 400 fee_not_needed in sponsor mode for any body', async () => {
    const harness = harnessFor('sponsor');
    await expectError(await postQuote(harness, {}), 400, 'fee_not_needed');
    expect(harness.reader.quoteCalls).toEqual([]);
  });

  const without = (key: string): Record<string, unknown> => {
    const body = quoteBody();
    Reflect.deleteProperty(body, key);
    return body;
  };

  it.each<[string, unknown, number, string]>([
    ['an empty body', {}, 400, 'invalid_request'],
    ['an array body', [], 400, 'invalid_request'],
    ['no calls', without('calls'), 400, 'invalid_request'],
    ['no feeToken', without('feeToken'), 400, 'invalid_request'],
    ['no evmAddress', without('evmAddress'), 400, 'invalid_request'],
    ['an unknown field', quoteBody({ deadline: 1 }), 400, 'invalid_request'],
    ['no call', quoteBody({ calls: [] }), 400, 'invalid_request'],
    ['16 calls', quoteBody({ calls: wire(Array.from({ length: 16 }, () => BRIDGE_CALL)) }), 400, 'invalid_request'],
    ['a call with a bad value', quoteBody({ calls: [{ ...wire(CALLS)[0], value: '-1' }] }), 400, 'invalid_request'],
    ['a string authorization', quoteBody({ authorization: 'yes' }), 400, 'invalid_request'],
    ['a bad feeToken', quoteBody({ feeToken: '0x12' }), 400, 'invalid_request'],
    ['the relayer as evmAddress', quoteBody({ evmAddress: TEST_EXECUTOR }), 400, 'invalid_request'],
    ['an unknown chain', quoteBody({ chainId: 10 }), 400, 'unsupported_chain'],
    ['a token the chain takes no fee in', quoteBody({ feeToken: OTHER_TOKEN }), 400, 'fee_token_not_accepted']
  ])('refuses %s before the chain read and the address charge', async (_name, body, status, error) => {
    const harness = harnessFor();
    await expectError(await postQuote(harness, body), status, error);
    expect(harness.reader.quoteCalls).toEqual([]);
    expect(harness.readLimit.keys).toEqual(['read:203.0.113.7']);
  });

  it('accepts 15 calls', async () => {
    const fifteen = quoteBody({ calls: wire(Array.from({ length: 15 }, () => BRIDGE_CALL)) });
    expect((await postQuote(harnessFor(), fifteen)).status).toBe(200);
  });

  it('applies the target rule to the calls of the request, not to the fee call', async () => {
    const harness = harnessFor('deduct', TARGETED_CONFIG);
    expect((await postQuote(harness, quoteBody({ feeToken: NATIVE }))).status).toBe(200);
    const stray = quoteBody({ calls: wire([{ ...BRIDGE_CALL, to: STRANGER }]) });
    await expectError(await postQuote(harness, stray), 400, 'target_not_allowed');
  });

  it('applies the call rules to the calls of the request, not to the fee call', async () => {
    // The rules allow the approval and the bridge call of CALLS, and no other call of USDC.
    const allowedCalls = [
      { targets: [USDC], selector: '0x095ea7b3' },
      { targets: [TARGET], selector: '0xcafe0001' }
    ];
    const harness = harnessFor('deduct', relayConfigOf({ '8453': chainEntry({ allowedCalls }) }));
    // The simulated fee call is a USDC transfer, which no rule allows.
    expect((await postQuote(harness, quoteBody())).status).toBe(200);
    const transfer: BatchCall = {
      to: USDC,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [STRANGER, 1n] })
    };
    await expectError(await postQuote(harness, quoteBody({ calls: wire([transfer]) })), 400, 'target_not_allowed');
  });

  it('answers 409 simulation_failed when the calls revert', async () => {
    const harness = harnessFor();
    harness.reader.quote = quoteState({ batchEstimate: null });
    await expectError(await postQuote(harness, quoteBody()), 409, 'simulation_failed');
    expect(harness.prices.requests).toEqual([]);
  });

  it('answers 503 relayer_unfunded on both routes when the relayer cannot pay the quote gas', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const harness = harnessFor();
      const funded = await bodyOf(await postQuote(harness, quoteBody()));
      if (typeof funded.gas !== 'string') throw new Error('The quote failed');
      // The cost is the quote gas at 4.1 gwei (`maxFeeOf` of the test state); one wei less is not enough.
      const cost = BigInt(funded.gas) * 4_100_000_000n;
      const estimateRequest = { method: 'POST', body: JSON.stringify(quoteBody()), headers: CALLER };

      harness.reader.quote = quoteState({ relayerBalance: cost - 1n });
      harness.prices.requests.length = 0;
      await expectError(await postQuote(harness, quoteBody()), 503, 'relayer_unfunded');
      await expectError(await send(harness, '/v1/estimate', estimateRequest), 503, 'relayer_unfunded');
      const line = 'evm-relay: the relayer account cannot pay the gas on chain 8453.';
      expect(log.mock.calls).toEqual([[line], [line]]);
      // The refusal comes before the price read.
      expect(harness.prices.requests).toEqual([]);

      harness.reader.quote = quoteState({ relayerBalance: cost });
      expect((await postQuote(harness, quoteBody())).status).toBe(200);
      expect((await send(harness, '/v1/estimate', estimateRequest)).status).toBe(200);
    } finally {
      log.mockRestore();
    }
  });

  it('answers 503 relayer_unfunded, not simulation_failed, when the batch reverts and the relayer cannot pay', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const harness = harnessFor();
      const estimateRequest = { method: 'POST', body: JSON.stringify(quoteBody()), headers: CALLER };
      // The lower bound of the gas of a batch is the signed calibration estimate, at 4.1 gwei (`maxFeeOf` of the test
      // state). A relayer with one wei less cannot pay any batch, so a batch that reverts in the simulation (it runs as
      // the relayer on the estimate route) says nothing about the calls.
      const least = quoteState().calibration.signed * 4_100_000_000n;

      harness.reader.quote = quoteState({ batchEstimate: null, relayerBalance: least - 1n });
      await expectError(await postQuote(harness, quoteBody()), 503, 'relayer_unfunded');
      await expectError(await send(harness, '/v1/estimate', estimateRequest), 503, 'relayer_unfunded');
      const line = 'evm-relay: the relayer account cannot pay the gas on chain 8453.';
      expect(log.mock.calls).toEqual([[line], [line]]);
      expect(harness.prices.requests).toEqual([]);

      // A relayer that can pay the lower bound: the revert is the one of the calls.
      harness.reader.quote = quoteState({ batchEstimate: null, relayerBalance: least });
      await expectError(await postQuote(harness, quoteBody()), 409, 'simulation_failed');
      await expectError(await send(harness, '/v1/estimate', estimateRequest), 409, 'simulation_failed');
      expect(log.mock.calls).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });

  it('answers 503 price_unavailable when no price is available', async () => {
    const harness = harnessFor();
    harness.prices.prices.clear();
    await expectError(await postQuote(harness, quoteBody()), 503, 'price_unavailable');
    expect(harness.prices.requests).toEqual([['ETHUSDT']]);
  });

  it('answers 502 rpc_unavailable when the chain read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const harness = harnessFor();
    harness.reader.error = new RpcUnavailableError('RPC HTTP 503');
    await expectError(await postQuote(harness, quoteBody()), 502, 'rpc_unavailable');
    expect(harness.prices.requests).toEqual([]);
    expect(warn.mock.calls).toEqual([['evm-relay: quote RPC failed on chain 8453: RPC HTTP 503']]);
    expect(warn.mock.calls[0]?.[0]).not.toContain('https://');
  });

  it('answers 503 and logs one fixed line when the calibration batch fails', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const harness = harnessFor();
    harness.reader.error = new ChainIntegrityError('The quote calibration batch fails in simulation.');
    await expectError(await postQuote(harness, quoteBody()), 503, 'service_unavailable');
    expect(log.mock.calls).toEqual([['evm-relay: The quote calibration batch fails in simulation.']]);
  });

  it('refuses an address over its read budget from another caller IP, before the chain read', async () => {
    const harness = harnessFor();
    harness.readLimit.allow(1);
    expect((await postQuote(harness, quoteBody())).status).toBe(200);
    const other = { 'CF-Connecting-IP': '198.51.100.1' };
    await expectError(await postQuote(harness, quoteBody(), other), 429, 'rate_limited');
    expect(harness.reader.quoteCalls).toHaveLength(1);
  });

  it('allows only POST', async () => {
    const response = await send(harnessFor(), '/v1/quote', { headers: CALLER });
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
  });
});

describe('POST /v1/estimate', () => {
  function postEstimate(harness: Harness, body: unknown, headers: Record<string, string> = CALLER) {
    return send(harness, '/v1/estimate', { method: 'POST', body: JSON.stringify(body), headers });
  }

  it('estimates a batch that the deposit address cannot pay, as the relayer, and answers no quote terms', async () => {
    const harness = harnessFor();
    // The deposit address holds no funds yet: its own simulation reverts. The relayer simulates the batch via overrides.
    harness.reader.batchEstimates.set(EVM, null);
    harness.reader.batchEstimates.set(TEST_EXECUTOR, 150_000n);
    await expectError(await postQuote(harness, quoteBody()), 409, 'simulation_failed');

    const response = await postEstimate(harness, quoteBody());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const { data, gas, fee } = expected(harness, CALLS, USDC, false);
    // Exactly these fields: no sequence, no validUntil and no signature.
    await expect(bodyOf(response)).resolves.toEqual({
      chainId: 8453,
      token: USDC,
      recipient: FEE_RECIPIENT,
      fee: fee.toString(),
      gas: gas.toString()
    });
    const read = harness.reader.quoteCalls[1];
    expect(read?.chainId).toBe(8453);
    expect(read?.call).toMatchObject({
      evmAddress: EVM,
      relayer: TEST_EXECUTOR,
      simulateAs: TEST_EXECUTOR,
      data,
      feeToken: USDC
    });
    // The quote read has no other account.
    expect(harness.reader.quoteCalls[0]?.call).not.toHaveProperty('simulateAs');
    // The address is charged, not the relayer.
    expect(harness.readLimit.keys.slice(-2)).toEqual(['read:203.0.113.7', `read-address:${EVM}`]);
    expect(harness.relayLimit.keys).toEqual([]);
  });

  it('answers the fee and gas of the quote when both accounts can pay: the gas rule is the same', async () => {
    const harness = harnessFor();
    const quote = await bodyOf(await postQuote(harness, quoteBody()));
    const estimate = await bodyOf(await postEstimate(harness, quoteBody()));
    expect(estimate.fee).toBe(quote.fee);
    expect(estimate.gas).toBe(quote.gas);
    expect(typeof quote.signature).toBe('string');
  });

  it('writes to no Sender and does not charge the relay limit', async () => {
    const harness = harnessFor();
    expect((await postEstimate(harness, quoteBody())).status).toBe(200);
    expect(harness.senders.broadcasts).toEqual([]);
    // The route only reads the control of the chain from its Sender: it stores no row.
    expect(harness.senders.controlReads).toEqual([8453]);
    expect(harness.senders.rows(8453)).toEqual([]);
    expect(harness.reader.relayCalls).toEqual([]);
    expect(harness.relayLimit.keys).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, boolean, boolean]>([
    ['the chain says the deposit address delegates', {}, true, false],
    ['the chain says the deposit address does not delegate', {}, false, true],
    ['the request says true', { authorization: true }, true, true],
    ['the request says false', { authorization: false }, false, false]
  ])('adds the authorization overhead when %s', async (_name, extra, delegated, authorization) => {
    const harness = harnessFor();
    // The code read is of the deposit address. The relayer's own code does not decide.
    harness.reader.quote = quoteState({ delegated });
    const body = await bodyOf(await postEstimate(harness, quoteBody(extra)));
    expect(body.gas).toBe(expected(harness, CALLS, USDC, authorization).gas.toString());
  });

  it('estimates a fee in the native coin with no price request', async () => {
    const harness = harnessFor();
    harness.reader.quote = quoteState({ feeTokenDecimals: 18 });
    const body = await bodyOf(await postEstimate(harness, quoteBody({ feeToken: NATIVE })));
    expect(body.fee).toBe(expected(harness, CALLS, NATIVE, false).fee.toString());
    expect(harness.prices.requests).toEqual([]);
  });

  it('answers 400 fee_not_needed in sponsor mode for any body and reads nothing', async () => {
    const harness = harnessFor('sponsor');
    await expectError(await postEstimate(harness, quoteBody()), 400, 'fee_not_needed');
    await expectError(await postEstimate(harness, {}), 400, 'fee_not_needed');
    expect(harness.reader.quoteCalls).toEqual([]);
    expect(harness.prices.requests).toEqual([]);
  });

  it('answers 409 simulation_failed when the batch reverts as the relayer', async () => {
    const harness = harnessFor();
    harness.reader.batchEstimates.set(TEST_EXECUTOR, null);
    await expectError(await postEstimate(harness, quoteBody()), 409, 'simulation_failed');
    expect(harness.prices.requests).toEqual([]);
  });

  it.each<[string, unknown, number, string]>([
    ['an empty body', {}, 400, 'invalid_request'],
    ['an unknown field', quoteBody({ sequence: '7' }), 400, 'invalid_request'],
    ['16 calls', quoteBody({ calls: wire(Array.from({ length: 16 }, () => BRIDGE_CALL)) }), 400, 'invalid_request'],
    ['a string authorization', quoteBody({ authorization: 'yes' }), 400, 'invalid_request'],
    ['the relayer as evmAddress', quoteBody({ evmAddress: TEST_EXECUTOR }), 400, 'invalid_request'],
    ['an unknown chain', quoteBody({ chainId: 10 }), 400, 'unsupported_chain'],
    ['a token the chain takes no fee in', quoteBody({ feeToken: OTHER_TOKEN }), 400, 'fee_token_not_accepted']
  ])(
    'refuses %s as the quote does, before the chain read and the address charge',
    async (_name, body, status, error) => {
      const harness = harnessFor();
      await expectError(await postEstimate(harness, body), status, error);
      expect(harness.reader.quoteCalls).toEqual([]);
      expect(harness.readLimit.keys).toEqual(['read:203.0.113.7']);
    }
  );

  it('applies the target rule to the calls of the request', async () => {
    const harness = harnessFor('deduct', TARGETED_CONFIG);
    expect((await postEstimate(harness, quoteBody({ feeToken: NATIVE }))).status).toBe(200);
    const stray = quoteBody({ calls: wire([{ ...BRIDGE_CALL, to: STRANGER }]) });
    await expectError(await postEstimate(harness, stray), 400, 'target_not_allowed');
  });

  it('answers 502 rpc_unavailable and 503 price_unavailable as the quote does', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const harness = harnessFor();
    harness.prices.prices.clear();
    await expectError(await postEstimate(harness, quoteBody()), 503, 'price_unavailable');
    harness.reader.error = new RpcUnavailableError('RPC HTTP 503');
    await expectError(await postEstimate(harness, quoteBody()), 502, 'rpc_unavailable');
    expect(harness.reader.quoteCalls).toHaveLength(2);
    expect(warn.mock.calls).toEqual([['evm-relay: estimate RPC failed on chain 8453: RPC HTTP 503']]);
    expect(warn.mock.calls[0]?.[0]).not.toContain('https://');
  });

  it('shares the read budget of the address with the quote', async () => {
    const harness = harnessFor();
    harness.readLimit.allow(1);
    expect((await postQuote(harness, quoteBody())).status).toBe(200);
    const other = { 'CF-Connecting-IP': '198.51.100.1' };
    await expectError(await postEstimate(harness, quoteBody(), other), 429, 'rate_limited');
    expect(harness.reader.quoteCalls).toHaveLength(1);
  });

  it('allows only POST, and applies the origin rule', async () => {
    const harness = harnessFor();
    const get = await send(harness, '/v1/estimate', { headers: CALLER });
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
    const allowed = await postEstimate(harness, quoteBody(), { ...CALLER, Origin: ORIGIN });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    const refused = await postEstimate(harness, quoteBody(), { ...CALLER, Origin: 'https://evil.example' });
    await expectError(refused, 403, 'origin_not_allowed');
  });
});

describe('the fee of the simulated gas', () => {
  const SIMULATED = { batch: 115_000n, overhead: 37_000n, l1: 0n };
  /** The simulated gas with the signed-path cost of the 3 calls (fee call included) and of the calldata. */
  const chargedFor = (data: Hex) =>
    152_000n + 3n * SIGNED_GAS_PER_CALL + BigInt((data.length - 2) / 2) / 2n + ORIGIN_MARGIN_GAS;

  it.each(['/v1/quote', '/v1/estimate'])('%s prices the simulated gas and answers the estimated gas', async path => {
    const harness = harnessFor();
    harness.reader.quote = quoteState({ simulated: SIMULATED });
    const response = await send(harness, path, { method: 'POST', body: JSON.stringify(quoteBody()), headers: CALLER });
    const body = await bodyOf(response);
    const plain = expected(harness, CALLS, USDC, false);
    const charged = chargedFor(plain.data);
    expect(body.gas).toBe(plain.gas.toString());
    expect(body.fee).toBe(expected(harness, CALLS, USDC, false, charged).fee.toString());
    expect(BigInt(String(body.fee))).toBeLessThan(plain.fee);
  });

  it('is at most the fee of the estimated gas', async () => {
    const harness = harnessFor();
    harness.reader.quote = quoteState({ simulated: { ...SIMULATED, batch: 900_000n } });
    const body = await bodyOf(await postQuote(harness, quoteBody()));
    expect(body.fee).toBe(expected(harness, CALLS, USDC, false).fee.toString());
  });

  it('pays for at least 70 % of the estimated gas', async () => {
    const harness = harnessFor();
    harness.reader.quote = quoteState({ simulated: { ...SIMULATED, batch: 21_000n } });
    const body = await bodyOf(await postQuote(harness, quoteBody()));
    const { gas } = expected(harness, CALLS, USDC, false);
    const least = (gas * 70n + 99n) / 100n;
    expect(body.fee).toBe(expected(harness, CALLS, USDC, false, least).fee.toString());
  });
});

describe('a quote and the relay of the same batch', () => {
  async function authorizationOf(nonce: number): Promise<RelayAuthorization> {
    const signed = await USER.signAuthorization({ address: CALIBUR_ADDRESS, chainId: 8453, nonce });
    if (typeof signed.yParity !== 'number') throw new Error('The authorization has no yParity');
    return { address: CALIBUR_ADDRESS, chainId: 8453, nonce, r: signed.r, s: signed.s, yParity: signed.yParity };
  }

  /** The relay body of the calls with the quoted fee as the last call, signed by the user. */
  async function relayBody(calls: readonly BatchCall[], token: Hex, fee: bigint, authorization: boolean) {
    const signedCalls = [...calls, buildFeeCall({ token, recipient: FEE_RECIPIENT, amount: fee })];
    const envelope: BatchEnvelope = {
      chainId: 8453,
      evmAddress: EVM,
      executor: TEST_EXECUTOR,
      batchNonce: batchNonceOf(7n),
      salt: SALT,
      deadline: BigInt(NOW_S + 600)
    };
    const signature = await USER.signTypedData(batchTypedData(CALIBUR_PIN, envelope, signedCalls));
    const body: Record<string, unknown> = {
      chainId: 8453,
      evmAddress: EVM,
      calls: wire(signedCalls),
      batchNonce: envelope.batchNonce.toString(),
      salt: SALT,
      deadline: NOW_S + 600,
      signature
    };
    if (authorization) body.authorization = await authorizationOf(3);
    return body;
  }

  interface Scenario {
    name: string;
    calls: BatchCall[];
    token: Hex;
    baseFee: bigint;
    priorityFee: bigint;
    ethPrice: string;
    delegated: boolean;
    batchEstimate: bigint;
    /** The gas that the batch uses in the simulation. Absent: the node gives no simulation. */
    batchUsed?: bigint;
  }

  const scenarios: Scenario[] = [
    {
      name: 'USDC, charged for the simulated gas',
      calls: CALLS,
      token: USDC,
      baseFee: 1_000_000_000n,
      priorityFee: 100_000_000n,
      ethPrice: '3000',
      delegated: true,
      batchEstimate: 900_000n,
      batchUsed: 720_000n
    },
    {
      name: 'USDC on a cheap chain',
      calls: CALLS,
      token: USDC,
      baseFee: 5_000_000n,
      priorityFee: 1_000_000n,
      ethPrice: '3456.78',
      delegated: true,
      batchEstimate: 120_000n
    },
    {
      name: 'USDC at a high gas price, with an authorization',
      calls: CALLS,
      token: USDC,
      baseFee: 80_000_000_000n,
      priorityFee: 2_000_000_000n,
      ethPrice: '1999.99',
      delegated: false,
      batchEstimate: 310_000n
    },
    {
      name: 'the native coin with 7 calls',
      calls: Array.from({ length: 7 }, () => BRIDGE_CALL),
      token: NATIVE,
      baseFee: 1_000_000_000n,
      priorityFee: 100_000_000n,
      ethPrice: '2500',
      delegated: true,
      batchEstimate: 400_000n
    },
    {
      name: 'a large call',
      calls: [{ to: TARGET, value: 0n, data: `0x${'ab'.repeat(20_000)}` }],
      token: USDC,
      baseFee: 30_000_000n,
      priorityFee: 1_000_000n,
      ethPrice: '1234.5',
      delegated: true,
      batchEstimate: 900_000n
    }
  ];

  /**
   * Quote the batch, then raise the base fee before submitting it.
   */
  async function quoteThenRelay(scenario: Scenario, relayGas: (quoteGas: bigint) => bigint): Promise<Response> {
    const harness = harnessFor();
    const fees = { baseFee: scenario.baseFee, priorityFee: scenario.priorityFee };
    harness.prices.prices.set('ETHUSDT', price(scenario.ethPrice));
    harness.reader.quote = quoteState({
      ...fees,
      delegated: scenario.delegated,
      batchEstimate: scenario.batchEstimate,
      simulated: scenario.batchUsed === undefined ? null : { batch: scenario.batchUsed, overhead: 37_000n, l1: 0n },
      feeTokenDecimals: scenario.token === NATIVE ? 18 : 6
    });
    const request = quoteBody({ calls: wire(scenario.calls), feeToken: scenario.token });
    const quote = await bodyOf(await postQuote(harness, request));
    if (typeof quote.fee !== 'string' || typeof quote.gas !== 'string') throw new Error('The quote failed');
    harness.prices.prices.clear();
    harness.reader.relay = relayState({
      ...fees,
      baseFee: fees.baseFee * 5n,
      delegated: scenario.delegated,
      gasEstimate: relayGas(BigInt(quote.gas)),
      relayerBalance: 10n ** 30n
    });
    const batch = await relayBody(scenario.calls, scenario.token, BigInt(quote.fee), !scenario.delegated);
    const body = { ...batch, quote: { gas: quote.gas, signature: quote.signature, validUntil: quote.validUntil } };
    return send(harness, '/v1/relay', { method: 'POST', body: JSON.stringify(body), headers: CALLER });
  }

  it.each(scenarios)(
    'keeps the fee for $name after a gas price increase when the signed gas estimate fits',
    async scenario => {
      // The quote gas bounds the signed batch's gas (quote-gas.ts); a node's eth_estimateGas answers up to 1.5 % above
      // the exact gas (Geth stops its search within that ratio). The relay estimate here is that worst case.
      const response = await quoteThenRelay(scenario, quoteGas => (quoteGas * 1015n + 999n) / 1000n);
      expect(response.status).toBe(200);
      expect((await bodyOf(response)).state).toBe('pending');
    }
  );

  it.each(scenarios)(
    'accepts the quoted fee for $name up to the last estimate within the gas allowance, and refuses one more',
    async scenario => {
      // The signed estimate can be up to the quote gas times 115 / 95.
      const limit = (quoteGas: bigint): bigint => (quoteGas * 115n) / 95n;
      expect((await quoteThenRelay(scenario, limit)).status).toBe(200);
      const beyond = await quoteThenRelay(scenario, quoteGas => (limit(quoteGas) * 102n) / 100n);
      expect(beyond.status).toBe(400);
      const body = await bodyOf(beyond);
      expect(body.error).toBe('invalid_fee_quote');
    }
  );
});
