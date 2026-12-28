/**
 * @jest-environment node
 */
// Why this file exists: the wallet's "zero dust" deposit depends on a quote that does not bind the calls of the batch.
// The wallet asks POST /v1/quote for the fee of the calls with a provisional bridge amount. Then it sets the bridge
// amount to the amount at the deposit address less the quoted fee, and relays that batch with the same quote. Thus
// nothing stays at the deposit address. The quote signature binds the chain, the address, the batch nonce, the fee
// token, the recipient, the fee amount, the gas and `validUntil` (fee-quote-proof.ts), but not the calls.
//
// If a change binds the calls into the quote, the first test of this file fails, and the wallet flow stops. Do not
// change the test to pass: change the wallet flow first.
//
// Because the quote does not bind the calls, the relay's own gas check is what limits the cost of other calls to the
// relayer: the relay refuses a batch whose estimate is above `maxGasForQuote(quote gas)`. The last tests prove that
// this limit applies to a batch with other calls.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { encodeFunctionData, erc20Abi, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  CALIBUR_ADDRESS,
  CALIBUR_PIN,
  FEE_RECIPIENT,
  NATIVE,
  TARGET,
  TEST_EXECUTOR,
  USDC,
  bodyOf,
  createHarness,
  oneChainConfig,
  quoteState,
  relayState,
  send,
  type Harness
} from './harness';
import {
  batchDigest,
  batchNonceOf,
  batchTypedData,
  buildFeeCall,
  encodeExecution,
  type BatchCall,
  type BatchEnvelope
} from '../../../src/lib/evm-relay/batch';
import { maxGasForQuote } from '../src/fee';
import { encodeSelfExecution } from '../src/quote-gas';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const USER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const EVM: Hex = `0x${USER.address.slice(2).toLowerCase()}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;
const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };
/** The receiver of the bridged funds on the other side of the bridge. */
const BRIDGE_RECIPIENT: Hex = `0x${'b1'.repeat(20)}`;
/** A bridge entry point that carries the bridged amount in its calldata. */
const BRIDGE_ABI = parseAbi(['function deposit(uint256 amount, address recipient)']);

function bridgeData(amount: bigint): Hex {
  return encodeFunctionData({ abi: BRIDGE_ABI, functionName: 'deposit', args: [amount, BRIDGE_RECIPIENT] });
}

/** A deposit flow: the fee token, its decimals, the amount at the deposit address and the calls for an amount. */
interface Scenario {
  name: string;
  token: Hex;
  decimals: number;
  atAddress: bigint;
  calls: (amount: bigint) => BatchCall[];
}

const SCENARIOS: Scenario[] = [
  {
    name: 'a USDC deposit (approve, then bridge) with a USDC fee',
    token: USDC,
    decimals: 6,
    atAddress: 5_000_000n,
    calls: amount => [
      {
        to: USDC,
        value: 0n,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [TARGET, amount] })
      },
      { to: TARGET, value: 0n, data: bridgeData(amount) }
    ]
  },
  {
    name: 'a native deposit (the amount as the call value) with a native fee',
    token: NATIVE,
    decimals: 18,
    atAddress: 10n ** 16n,
    calls: amount => [{ to: TARGET, value: amount, data: bridgeData(amount) }]
  }
];

/** The terms of a quote that the route answered. */
interface Quote {
  fee: bigint;
  gas: bigint;
  sequence: bigint;
  validUntil: number;
  signature: string;
}

/** A batch that the user signed, with its id and its `execute` calldata. */
interface SignedBatch {
  calls: BatchCall[];
  /** The Calibur sequence of the batch nonce. */
  sequence: bigint;
  body: Record<string, unknown>;
  id: Hex;
  data: Hex;
}

function wire(calls: readonly BatchCall[]): Record<string, string>[] {
  return calls.map(call => ({ to: call.to, value: call.value.toString(), data: call.data }));
}

function harnessFor(scenario: Scenario): Harness {
  const harness = createHarness({ gasMode: 'deduct', relayConfig: oneChainConfig(), chains: [8453] });
  harness.reader.quote = quoteState({ feeTokenDecimals: scenario.decimals });
  return harness;
}

/** Ask POST /v1/quote for the fee of the calls with the provisional amount: all the funds at the address. */
async function quoteOf(harness: Harness, scenario: Scenario): Promise<Quote> {
  const body = {
    chainId: 8453,
    evmAddress: EVM,
    calls: wire(scenario.calls(scenario.atAddress)),
    feeToken: scenario.token
  };
  const response = await send(harness, '/v1/quote', { method: 'POST', body: JSON.stringify(body), headers: CALLER });
  expect(response.status).toBe(200);
  const answer = await bodyOf(response);
  const { fee, gas, sequence, validUntil, signature } = answer;
  if (
    typeof fee !== 'string' ||
    typeof gas !== 'string' ||
    typeof sequence !== 'string' ||
    typeof validUntil !== 'number' ||
    typeof signature !== 'string'
  ) {
    throw new Error('The quote has not the expected fields');
  }
  return { fee: BigInt(fee), gas: BigInt(gas), sequence: BigInt(sequence), validUntil, signature };
}

/** Sign the calls of `amount` with a fee call of `fee` at the end, at the Calibur sequence `sequence`. */
async function signedBatch(scenario: Scenario, amount: bigint, fee: bigint, sequence: bigint): Promise<SignedBatch> {
  const calls = [
    ...scenario.calls(amount),
    buildFeeCall({ token: scenario.token, recipient: FEE_RECIPIENT, amount: fee })
  ];
  const envelope: BatchEnvelope = {
    chainId: 8453,
    evmAddress: EVM,
    executor: TEST_EXECUTOR,
    batchNonce: batchNonceOf(sequence),
    salt: SALT,
    deadline: BigInt(NOW_S + 600)
  };
  const signature = await USER.signTypedData(batchTypedData(CALIBUR_PIN, envelope, calls));
  const body = {
    chainId: 8453,
    evmAddress: EVM,
    calls: wire(calls),
    batchNonce: envelope.batchNonce.toString(),
    salt: SALT,
    deadline: NOW_S + 600,
    signature
  };
  return {
    calls,
    sequence,
    body,
    id: batchDigest(CALIBUR_PIN, envelope, calls),
    data: encodeExecution(envelope, calls, signature)
  };
}

/** The wallet's batch: the amount at the address less the quoted fee, then the quoted fee. */
function walletBatch(scenario: Scenario, quote: Quote): Promise<SignedBatch> {
  return signedBatch(scenario, scenario.atAddress - quote.fee, quote.fee, quote.sequence);
}

function relay(harness: Harness, batch: SignedBatch, quote: Quote): Promise<Response> {
  const proof = { gas: quote.gas.toString(), validUntil: quote.validUntil, signature: quote.signature };
  const body = { ...batch.body, quote: proof };
  return send(harness, '/v1/relay', { method: 'POST', body: JSON.stringify(body), headers: CALLER });
}

async function expectInvalidQuote(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect((await bodyOf(response)).error).toBe('invalid_fee_quote');
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a quote does not bind the calls of the batch', () => {
  it.each(SCENARIOS)('relays $name with the bridge amount less the quoted fee', async scenario => {
    const harness = harnessFor(scenario);
    const quote = await quoteOf(harness, scenario);
    // The quote route simulated the calls with the provisional amount and a fee call of 1 base unit.
    const provisional = scenario.calls(scenario.atAddress);
    const simulated = [...provisional, buildFeeCall({ token: scenario.token, recipient: FEE_RECIPIENT, amount: 1n })];
    expect(harness.reader.quoteCalls.map(read => read.call.data)).toEqual([encodeSelfExecution(simulated)]);

    const batch = await walletBatch(scenario, quote);
    // The same targets and the same call shape, but another amount in the calls.
    const relayed = batch.calls.slice(0, -1);
    expect(relayed.map(call => call.to)).toEqual(provisional.map(call => call.to));
    expect(wire(relayed)).not.toEqual(wire(provisional));
    expect(wire(relayed)).toEqual(wire(scenario.calls(scenario.atAddress - quote.fee)));

    harness.reader.relay = relayState({ gasEstimate: quote.gas });
    const response = await relay(harness, batch, quote);
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toMatchObject({ id: batch.id, state: 'pending' });
    // The relay simulated and sent the batch of the other amount.
    expect(harness.reader.relayCalls.map(read => read.call.data)).toEqual([batch.data]);
    expect(harness.senders.broadcasts).toHaveLength(1);
  });
});

describe('the terms that a quote binds still apply to a batch of other calls', () => {
  // relay.test.ts proves the checks of `checkQuote` for a quote that the test signs over the fee of the same batch:
  // 'rejects a fee transfer that pays less than the signed quote', 'rejects a quote for a different batch nonce' and
  // 'rejects an expired quote and returns an existing job after expiry' (at exactly `validUntil`). It has no case of a
  // fee call above the quote. This block uses the quote that the route gives for the provisional calls, and a batch of
  // other calls, as the wallet flow does. The case of a fee above the quote is new here.
  type Change = (scenario: Scenario, quote: Quote) => Promise<SignedBatch>;
  const usdc = SCENARIOS[0];
  if (usdc === undefined) throw new Error('No scenario');

  const cases: [string, Change][] = [
    [
      'a fee call that pays 1 base unit more than the quote',
      (scenario, quote) => signedBatch(scenario, scenario.atAddress - quote.fee - 1n, quote.fee + 1n, quote.sequence)
    ],
    [
      'a fee call that pays 1 base unit less than the quote',
      (scenario, quote) => signedBatch(scenario, scenario.atAddress - quote.fee + 1n, quote.fee - 1n, quote.sequence)
    ],
    [
      'a batch at the next Calibur sequence',
      (scenario, quote) => signedBatch(scenario, scenario.atAddress - quote.fee, quote.fee, quote.sequence + 1n)
    ]
  ];

  it.each(cases)('refuses %s with invalid_fee_quote before the chain read', async (_name, change) => {
    const harness = harnessFor(usdc);
    const quote = await quoteOf(harness, usdc);
    const batch = await change(usdc, quote);
    // The chain is at the sequence of the batch, so only the quote can refuse it.
    harness.reader.relay = relayState({ gasEstimate: quote.gas, sequence: batch.sequence });
    await expectInvalidQuote(await relay(harness, batch, quote));
    expect(harness.reader.relayCalls).toHaveLength(0);
    expect(harness.senders.broadcasts).toHaveLength(0);
  });

  it('refuses the quote 1 second after validUntil with invalid_fee_quote before the chain read', async () => {
    const harness = harnessFor(usdc);
    const quote = await quoteOf(harness, usdc);
    const batch = await walletBatch(usdc, quote);
    harness.reader.relay = relayState({ gasEstimate: quote.gas });
    jest.mocked(Date.now).mockReturnValue((quote.validUntil + 1) * 1000);
    await expectInvalidQuote(await relay(harness, batch, quote));
    expect(harness.reader.relayCalls).toHaveLength(0);
    expect(harness.senders.broadcasts).toHaveLength(0);
  });
});

describe('the gas limit of the quote protects the relayer from the cost of other calls', () => {
  // quote.test.ts 'accepts the quoted fee for $name up to the last estimate within the gas allowance, and refuses one
  // more' proves the limit for the calls that the route quoted. These tests prove it for a batch of other calls.
  async function relayAtEstimate(scenario: Scenario, estimate: (quoteGas: bigint) => bigint) {
    const harness = harnessFor(scenario);
    const quote = await quoteOf(harness, scenario);
    const batch = await walletBatch(scenario, quote);
    harness.reader.relay = relayState({ gasEstimate: estimate(quote.gas), relayerBalance: 10n ** 30n });
    return { harness, response: await relay(harness, batch, quote) };
  }

  it.each(SCENARIOS)('accepts $name at exactly maxGasForQuote(quote gas)', async scenario => {
    const { harness, response } = await relayAtEstimate(scenario, maxGasForQuote);
    expect(response.status).toBe(200);
    expect((await bodyOf(response)).state).toBe('pending');
    expect(harness.senders.broadcasts).toHaveLength(1);
  });

  it.each(SCENARIOS)('refuses $name 1 gas above maxGasForQuote(quote gas) with invalid_fee_quote', async scenario => {
    const { harness, response } = await relayAtEstimate(scenario, quoteGas => maxGasForQuote(quoteGas) + 1n);
    await expectInvalidQuote(response);
    // The relay read the chain to get its own estimate, and then sent nothing.
    expect(harness.reader.relayCalls).toHaveLength(1);
    expect(harness.senders.broadcasts).toHaveLength(0);
  });
});
