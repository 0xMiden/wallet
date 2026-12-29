/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { encodeFunctionResult, numberToHex, parseTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  BASE_URL,
  CALIBUR_ADDRESS,
  CALIBUR_PIN,
  FEE_RECIPIENT,
  IMPLEMENTATION_CODE,
  NATIVE,
  TARGET,
  TEST_EXECUTOR,
  bodyOf,
  chainEntry,
  createHarness,
  relayConfigOf,
  type Harness
} from './harness';
import {
  CALIBUR_ABI,
  batchNonceOf,
  batchTypedData,
  buildFeeCall,
  type BatchCall
} from '../../../src/lib/evm-relay/batch';
import {
  MAX_FEE_BASE_MULTIPLE,
  OP_STACK_GAS_PRICE_ORACLE,
  createRpcReader,
  maxFeeOf,
  priorityFeeRuleOf,
  readFees,
  type ChainReader,
  type Fetcher,
  type RelayAuthorization
} from '../src/chain';
import { parseRelayConfig, type ChainConfig } from '../src/config';
import { isRecord } from '../src/http';
import { handleRequest } from '../src/index';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const USER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const EVM: Hex = `0x${USER.address.slice(2).toLowerCase()}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;
const CALLER = { 'CF-Connecting-IP': '203.0.113.7' };
const BRIDGE_CALL: BatchCall = { to: TARGET, value: 0n, data: '0xcafe0001deadbeef' };
const ETHEREUM_FLOOR = 10_000_000n;
const ETHEREUM_CAP = 500_000_000n;

/** Every chain that the relay serves, with its floor in wei. */
const FLOORS: [name: string, chainId: number, floor: bigint][] = [
  ['Ethereum', 1, ETHEREUM_FLOOR],
  ['Polygon', 137, 25_000_000_000n],
  ['Robinhood', 4663, 0n],
  ['Arc', 5042, 0n],
  ['Base', 8453, 1_000_000n],
  ['Arbitrum', 42161, 0n]
];
const CHAINS = FLOORS.map(([, chainId]) => chainId);
const CONFIG = relayConfigOf(Object.fromEntries(CHAINS.map(chainId => [chainId, chainEntry()])));

interface NodeFees {
  baseFee: bigint;
  /** The answer of `eth_maxPriorityFeePerGas`. */
  suggested: bigint;
  /** Optional raw JSON-RPC outcome for `eth_maxPriorityFeePerGas` (for error / malformed fallback tests). */
  suggestedOutcome?: { result: unknown } | { error: { code: number; message: string } };
  /** The `reward` of `eth_feeHistory`. Absent: the node sends none. */
  reward?: unknown;
}

/** The fees of the Ethereum node when it stranded a relay: the newest of the 5 blocks was the first full one. */
const STRANDED: NodeFees = {
  baseFee: 297_300_000n,
  suggested: 65n,
  reward: [1_000_000n, 1_000_000n, 0n, 1_000_000n, 1_955_600_000n].map(tip => [numberToHex(tip)])
};

/** The JSON-RPC result of one call of a chain whose address delegates and whose batches pass. */
function resultOf(chainId: number, fees: NodeFees, method: unknown, first: unknown): unknown {
  switch (method) {
    case 'eth_getCode':
      return first === CALIBUR_ADDRESS ? IMPLEMENTATION_CODE : `0xef0100${CALIBUR_ADDRESS.slice(2)}`;
    case 'eth_getTransactionCount':
      return '0x5';
    case 'eth_getBalance':
      return numberToHex(10n ** 18n);
    case 'eth_feeHistory':
      return { oldestBlock: '0x10', baseFeePerGas: ['0x1', numberToHex(fees.baseFee)], reward: fees.reward };
    case 'eth_maxPriorityFeePerGas':
      return numberToHex(fees.suggested);
    case 'eth_estimateGas':
      return numberToHex(200_000n);
    case 'eth_simulateV1':
      return [];
    case 'eth_call':
      if (!isRecord(first) || typeof first.data !== 'string') throw new Error('Bad eth_call');
      if (first.to === OP_STACK_GAS_PRICE_ORACLE) return numberToHex(0n, { size: 32 });
      if (!first.data.startsWith('0x84b0196e')) return numberToHex(7n, { size: 32 });
      return encodeFunctionResult({
        abi: CALIBUR_ABI,
        functionName: 'eip712Domain',
        result: ['0x1f', CALIBUR_PIN.domainName, CALIBUR_PIN.domainVersion, BigInt(chainId), EVM, SALT, []]
      });
    default:
      throw new Error('Unexpected RPC method');
  }
}

function nodeOf(chainId: number, fees: NodeFees, recorded?: unknown[][]): Fetcher {
  return async (_url, init) => {
    const calls: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    if (!Array.isArray(calls)) throw new Error('The request is not a batch');
    recorded?.push(calls);
    return Response.json(
      calls.map((call: unknown, id) => {
        if (!isRecord(call) || !Array.isArray(call.params)) throw new Error('Bad call');
        if (call.method === 'eth_maxPriorityFeePerGas' && fees.suggestedOutcome !== undefined) {
          return { jsonrpc: '2.0', id, ...fees.suggestedOutcome };
        }
        return { jsonrpc: '2.0', id, result: resultOf(chainId, fees, call.method, call.params[0]) };
      })
    );
  };
}

function harnessOf(): Harness {
  return createHarness({ gasMode: 'deduct', relayConfig: CONFIG, chains: CHAINS });
}

function readerOf(harness: Harness, fetcher: Fetcher): ChainReader {
  return createRpcReader(harness.env, { fetcher, cache: new Map(), decimals: new Map(), balanceSlots: new Map() });
}

function chainOf(chainId: number): ChainConfig {
  const chain = parseRelayConfig(CONFIG, 'deduct', CHAINS).chains.get(chainId);
  if (chain === undefined) throw new Error('The test chain did not parse');
  return chain;
}

/** The priority fee of the four fee reads: the account, the relay, the quote and the Sender. They must agree. */
async function priorityFeeOn(chainId: number, fees: Omit<NodeFees, 'baseFee'>): Promise<bigint> {
  const harness = harnessOf();
  const fetcher = nodeOf(chainId, { baseFee: 1_000n, ...fees });
  const reader = readerOf(harness, fetcher);
  const chain = chainOf(chainId);
  const word: Hex = `0x${'01'.repeat(32)}`;
  const authorization: RelayAuthorization = {
    address: CALIBUR_ADDRESS,
    chainId,
    nonce: 0,
    r: word,
    s: word,
    yParity: 0
  };
  const call = { evmAddress: EVM, relayer: TEST_EXECUTOR, data: BRIDGE_CALL.data };
  const calibration = { address: TARGET, selfData: call.data, signedData: call.data, authorization };
  const [account, relay, quote, sender] = await Promise.all([
    reader.readAccount(chain, EVM, [], TEST_EXECUTOR),
    reader.readRelay(chain, { ...call, authorization: null }),
    reader.readQuote(chain, { ...call, feeToken: NATIVE, calibration }),
    readFees(harness.env, chainId, fetcher)
  ]);
  const { priorityFee } = sender;
  expect([account.relayer?.priorityFee, relay.priorityFee, quote.priorityFee]).toEqual([
    priorityFee,
    priorityFee,
    priorityFee
  ]);
  return priorityFee;
}

const rewards = (...tips: bigint[]) => tips.map(tip => [numberToHex(tip)]);

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the priority fee', () => {
  it.each(FLOORS)('is at least the floor in every fee read on %s (chain %i)', async (_name, chainId, floor) => {
    expect(priorityFeeRuleOf(chainId).floor).toBe(floor);
    await expect(priorityFeeOn(chainId, { suggested: 0n, reward: rewards(0n, 0n) })).resolves.toBe(floor);
  });

  it.each(FLOORS.filter(([, chainId]) => chainId !== 1))(
    'is the suggestion of the node above the floor on %s (chain %i), whatever the blocks paid',
    async (_name, chainId, floor) => {
      const fees = { suggested: floor + 1n, reward: rewards(floor + 5n) };
      await expect(priorityFeeOn(chainId, fees)).resolves.toBe(floor + 1n);
    }
  );

  it.each([
    ['the highest tip of the recent blocks', rewards(0n, 40_000_000n, 20_000_000n), 40_000_000n],
    ['the cap, when the blocks took more', rewards(0n, 1_955_600_000n), ETHEREUM_CAP],
    ['the floor, when the blocks took less', rewards(1n, 65n), ETHEREUM_FLOOR]
  ])('is %s on Ethereum, and not the suggestion of the node', async (_name, reward, expected) => {
    await expect(priorityFeeOn(1, { suggested: 65n, reward })).resolves.toBe(expected);
    await expect(priorityFeeOn(1, { suggested: 2_000_000_000n, reward })).resolves.toBe(expected);
  });

  it.each([
    ['no reward', undefined],
    ['a null reward', null],
    ['an empty reward', []],
    ['an empty hex reward', [['0x']]],
    ['rewards that are not hex', [[], ['x'], 5]]
  ])('uses the suggestion of an Ethereum node that sends %s, inside the limits', async (_name, reward) => {
    await expect(priorityFeeOn(1, { suggested: 30_000_000n, reward })).resolves.toBe(30_000_000n);
    await expect(priorityFeeOn(1, { suggested: 65n, reward })).resolves.toBe(ETHEREUM_FLOOR);
    await expect(priorityFeeOn(1, { suggested: 2_000_000_000n, reward })).resolves.toBe(ETHEREUM_CAP);
  });

  it.each([
    ['an RPC error', { error: { code: -32000, message: 'method unavailable' } }],
    ['a non-hex result', { result: null }]
  ])(
    'uses Ethereum history tips across all four fee reads when eth_maxPriorityFeePerGas returns %s',
    async (_name, suggestedOutcome) => {
      await expect(priorityFeeOn(1, { suggested: 0n, suggestedOutcome, reward: rewards(40_000_000n) })).resolves.toBe(
        40_000_000n
      );
    }
  );

  it('does not retry readQuote without gas simulations when only Ethereum fallback eth_maxPriorityFeePerGas errors', async () => {
    const harness = harnessOf();
    const batches: unknown[][] = [];
    const fetcher = nodeOf(
      1,
      {
        baseFee: STRANDED.baseFee,
        suggested: 0n,
        suggestedOutcome: { error: { code: -32000, message: 'method unavailable' } },
        reward: rewards(40_000_000n)
      },
      batches
    );
    const reader = readerOf(harness, fetcher);
    const chain = chainOf(1);
    const word: Hex = `0x${'01'.repeat(32)}`;
    const authorization: RelayAuthorization = {
      address: CALIBUR_ADDRESS,
      chainId: 1,
      nonce: 0,
      r: word,
      s: word,
      yParity: 0
    };
    const quote = await reader.readQuote(chain, {
      evmAddress: EVM,
      relayer: TEST_EXECUTOR,
      data: BRIDGE_CALL.data,
      feeToken: NATIVE,
      calibration: { address: TARGET, selfData: BRIDGE_CALL.data, signedData: BRIDGE_CALL.data, authorization }
    });
    expect(quote.priorityFee).toBe(40_000_000n);
    expect(batches).toHaveLength(1);
  });

  it.each([
    [1, ['0x5', 'latest', [10]]],
    [137, ['0x1', 'latest', []]],
    [8453, ['0x1', 'latest', []]],
    [42161, ['0x1', 'latest', []]]
  ])('requests eth_feeHistory params for chain %i matching its rewardCap rule', async (chainId, expectedParams) => {
    const harness = harnessOf();
    const batches: unknown[][] = [];
    await readFees(harness.env, chainId, nodeOf(chainId, { baseFee: 1n, suggested: 1n }, batches));
    expect(batches[0]?.[0]).toEqual({ jsonrpc: '2.0', id: 0, method: 'eth_feeHistory', params: expectedParams });
  });

  it('is in the quoted fee and in the relay transaction when an Ethereum node suggests 65 wei', async () => {
    const harness = harnessOf();
    const reader = readerOf(harness, nodeOf(1, STRANDED));
    const post = (path: string, body: Record<string, unknown>): Promise<Response> =>
      handleRequest(
        new Request(`${BASE_URL}${path}`, { method: 'POST', headers: CALLER, body: JSON.stringify(body) }),
        harness.env,
        reader,
        harness.senders.directory,
        harness.prices,
        {},
        harness.controls,
        harness.senders.settings,
        harness.senders.alerts
      );
    const wire = (calls: BatchCall[]) => calls.map(({ to, value, data }) => ({ to, value: value.toString(), data }));

    const quoteResponse = await post('/v1/quote', {
      chainId: 1,
      evmAddress: EVM,
      calls: wire([BRIDGE_CALL]),
      feeToken: NATIVE
    });
    expect(quoteResponse.status).toBe(200);
    const quoted = await bodyOf(quoteResponse);
    const amount = BigInt(String(quoted.fee));
    // The gas cost and the fee margin of 10 %.
    expect(amount * 100n).toBe(BigInt(String(quoted.gas)) * (STRANDED.baseFee + ETHEREUM_CAP) * 110n);

    const calls = [BRIDGE_CALL, buildFeeCall({ token: NATIVE, recipient: FEE_RECIPIENT, amount })];
    const batchNonce = batchNonceOf(7n);
    const deadline = NOW_S + 600;
    const envelope = {
      chainId: 1,
      evmAddress: EVM,
      executor: TEST_EXECUTOR,
      batchNonce,
      salt: SALT,
      deadline: BigInt(deadline)
    };
    const signature = await USER.signTypedData(batchTypedData(CALIBUR_PIN, envelope, calls));
    const relayResponse = await post('/v1/relay', {
      chainId: 1,
      evmAddress: EVM,
      calls: wire(calls),
      batchNonce: batchNonce.toString(),
      salt: SALT,
      deadline,
      signature,
      quote: { gas: quoted.gas, validUntil: quoted.validUntil, signature: quoted.signature }
    });
    expect(relayResponse.status).toBe(200);
    const raw = harness.senders.broadcasts[0]?.raw;
    if (raw === undefined) throw new Error('The relay sent no transaction');
    expect(parseTransaction(raw)).toMatchObject({
      chainId: 1,
      maxPriorityFeePerGas: ETHEREUM_CAP,
      maxFeePerGas: 4n * STRANDED.baseFee + ETHEREUM_CAP
    });
  });
});

describe('maxFeeOf', () => {
  it('is 4 times the base fee plus the priority fee', () => {
    expect(MAX_FEE_BASE_MULTIPLE).toBe(4n);
    expect(maxFeeOf({ baseFee: 2n, priorityFee: 1n })).toBe(9n);
  });

  it('pays the full tip while Ethereum blocks stay full for longer than the 120 seconds of a quote', () => {
    const maxFee = maxFeeOf({ baseFee: STRANDED.baseFee, priorityFee: ETHEREUM_FLOOR });
    // The first block has the base fee of the read. Each full block then raises it by 12.5 %. 120 seconds are 10
    // blocks, and a broadcast can miss one or two.
    let baseFee = STRANDED.baseFee;
    for (let block = 1; block <= 12; block += 1) {
      expect(maxFee - baseFee).toBeGreaterThanOrEqual(ETHEREUM_FLOOR);
      baseFee += baseFee / 8n;
    }
  });

  it.each([
    ['Ethereum at a base fee of 10 gwei', 10_000_000_000n, ETHEREUM_CAP, 52_000_000_000_000_000n],
    ['Base', 5_000_000n, 1_000_000n, 2_500_000_000_000_000n],
    ['Arbitrum and Robinhood at 25 times the usual base fee', 500_000_000n, 0n, 2_500_000_000_000_000n]
  ])('lets a small relayer balance pay a relay of 1,150,000 gas on %s', (_name, baseFee, priorityFee, balance) => {
    expect(1_150_000n * maxFeeOf({ baseFee, priorityFee })).toBeLessThanOrEqual(balance);
  });
});
