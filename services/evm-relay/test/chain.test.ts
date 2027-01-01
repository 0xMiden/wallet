/**
 * @jest-environment node
 */
import { describe, expect, it, jest } from '@jest/globals';
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  hexToBigInt,
  isHex,
  numberToHex,
  serializeTransaction,
  type Hex
} from 'viem';

import { CALIBUR_ADDRESS, IMPLEMENTATION_CODE, NATIVE, TEST_RPC_URL, USDC, oneChainConfig } from './harness';
import { CALIBUR_ABI, RELAY_NONCE_KEY } from '../../../src/lib/evm-relay/batch';
import {
  BALANCE_SLOT_CANDIDATES,
  MAX_BALANCE_SLOT_ENTRIES,
  SIMULATED_BALANCE,
  balanceSlotKey,
  type BalanceSlots
} from '../src/balance-override';
import {
  ChainIntegrityError,
  OP_STACK_GAS_PRICE_ORACLE,
  OP_STACK_GAS_PRICE_ORACLE_ABI,
  RpcUnavailableError,
  SIMULATION_PAUSE_MS,
  broadcastTransaction,
  createRpcReader,
  readFees,
  readReceipts,
  type CachedCode,
  type Fetcher,
  type RelayCall
} from '../src/chain';
import { parseRelayConfig, type ChainConfig } from '../src/config';
import { ApiError } from '../src/errors';
import { isRecord } from '../src/http';
import { THE_COMPACT, type RecoveryCheck } from '../src/recovery';
import type { Env } from '../src/types';

const ADDRESS: Hex = `0x${'12'.repeat(20)}`;
const SALT: Hex = `0x${'00'.repeat(12)}${CALIBUR_ADDRESS.slice(2)}`;
const DELEGATION: Hex = `0xef0100${CALIBUR_ADDRESS.slice(2)}`;
const ENV: Env = Object.assign({ GAS_MODE: 'sponsor' }, { RPC_URL_8453: TEST_RPC_URL });

interface RpcRequest {
  method: string;
  params: unknown[];
}

interface Domain {
  name: string;
  version: string;
  chainId: bigint;
  verifyingContract: Hex;
  salt: Hex;
}

interface RpcError {
  code: number;
  message: string;
}

const RELAYER: Hex = `0x${'4e'.repeat(20)}`;
const RAW: Hex = `0x02${'ab'.repeat(40)}`;

type Failure = 'reject' | 'status' | 'item';
const FAILURES: Failure[] = ['reject', 'status', 'item'];

const DOMAIN: Domain = { name: 'Calibur', version: '1.0.0', chainId: 8453n, verifyingContract: ADDRESS, salt: SALT };
const TOKENS: Hex[] = [USDC, NATIVE];

function chainOf(): ChainConfig {
  const chain = parseRelayConfig(oneChainConfig(), 'sponsor', [8453]).chains.get(8453);
  if (chain === undefined) throw new Error('The test chain did not parse');
  return chain;
}

/** A fake RPC node. It records each HTTP request as its list of JSON-RPC calls. */
class FakeNode {
  readonly batches: RpcRequest[][] = [];
  readonly urls: string[] = [];
  accountCode: Hex = DELEGATION;
  implementationCode: Hex = IMPLEMENTATION_CODE;
  domain: Domain = DOMAIN;
  failWith: Failure | null = null;
  estimateError: RpcError | null = null;
  /** The error of every `eth_call`, when it is not null. */
  callError: RpcError | null = null;
  /** The raw `getSeq` result, in place of the encoded sequence 9, when it is not null. */
  sequenceResult: Hex | null = null;
  l1Fee: bigint = 0n;
  l1FeeWithAuth: bigint | null = null;
  sendError: RpcError | null = null;
  /** The answer of a read on The Compact: a `result` or an `error`. */
  compactAnswer: Record<string, unknown> = { result: '0x' };
  /** The error of the estimate of the quote batch (from `selfEstimateAccount` to itself), when it is not null. */
  selfEstimateError: RpcError | null = null;
  /** The account whose self-call estimate answers `selfEstimateError`. */
  selfEstimateAccount: Hex = ADDRESS;
  /** The `decimals()` answer of a token: a number, an error, or null (a result that is not hex). */
  decimals: number | RpcError | null = 6;
  /**
   * The base slot of the USDC balance mapping. A `balanceOf` of the relayer with a `stateDiff` at that slot answers the
   * written value. Null: no write changes the balance.
   */
  balanceSlot: bigint | null = null;
  /** The bits of the balance word that `balanceOf` reads (USDG reads the low 64). Null: the whole word. */
  balanceBits: bigint | null = null;
  /** The error of each balance slot probe call, when it is not null. */
  probeError: RpcError | null = null;
  /** Error of one probe candidate base slot (`balanceSlotKey(RELAYER, slot)`), when not null. */
  probeSlotError: { slot: bigint; error: RpcError } | null = null;
  /** Per-slot probe candidate errors, checked when non-empty. */
  probeSlotErrors = new Map<bigint, RpcError>();
  /** Real un-overridden ERC-20 `balanceOf(RELAYER)` returned when a probe writes a non-balance slot. */
  unoverriddenBalance = 2_500_000n;
  /** The failure of a whole batch that holds a balance slot probe call, when it is not null. */
  probeFailWith: Failure | null = null;
  /** The answer of a gas simulation of `count` calls: a `result` or an `error`. */
  simulation: (count: number) => Record<string, unknown> = simulationOf;
  /** The failure of a whole batch that holds a gas simulation, when it is not null. */
  simulationFailWith: Failure | null = null;
  /** The `eth_getTransactionReceipt` result of each hash. A missing hash answers null. */
  readonly receipts = new Map<string, unknown>();

  readonly fetcher: Fetcher = async (url, init) => {
    this.urls.push(url);
    const parsed: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    if (!Array.isArray(parsed)) throw new Error('The request is not a batch');
    const calls = parsed.map(toRequest);
    this.batches.push(calls);
    const simulates = calls.some(call => call.method === 'eth_simulateV1');
    const readFailWith = simulates ? (this.simulationFailWith ?? this.failWith) : this.failWith;
    const failWith = this.probeFailWith !== null && calls.some(isProbeCall) ? this.probeFailWith : readFailWith;
    switch (failWith) {
      case 'reject':
        throw new Error(`connect failed: ${url}`);
      case 'status':
        return new Response('busy', { status: 503 });
      default:
        return Response.json(
          calls.map((call, id) =>
            failWith === 'item' ? { jsonrpc: '2.0', id, error: { code: -32000 } } : this.answer(call, id)
          )
        );
    }
  };

  private answer(call: RpcRequest, id: number): Record<string, unknown> {
    switch (call.method) {
      case 'eth_feeHistory':
        return { jsonrpc: '2.0', id, result: { oldestBlock: '0x10', baseFeePerGas: ['0x3b9aca00', '0x77359400'] } };
      case 'eth_estimateGas': {
        const [transaction] = call.params;
        const account = this.selfEstimateAccount;
        const self = isRecord(transaction) && transaction.from === account && transaction.to === account;
        const error = self && this.selfEstimateError !== null ? this.selfEstimateError : this.estimateError;
        return error === null ? { jsonrpc: '2.0', id, result: '0x30d40' } : { jsonrpc: '2.0', id, error };
      }
      case 'eth_simulateV1':
        return { jsonrpc: '2.0', id, ...this.simulation(simulatedCallsOf(call).length) };
      case 'eth_call':
        if (isCompactCall(call)) return { jsonrpc: '2.0', id, ...this.compactAnswer };
        if (isDecimalsCall(call)) {
          if (this.decimals === null) return { jsonrpc: '2.0', id, result: null };
          return typeof this.decimals === 'number'
            ? {
                jsonrpc: '2.0',
                id,
                result: encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: this.decimals })
              }
            : { jsonrpc: '2.0', id, error: this.decimals };
        }
        if (isProbeCall(call)) {
          const slotErr = this.probeSlotError;
          if (slotErr !== null && stateDiffOf(call)[balanceSlotKey(RELAYER, slotErr.slot)] !== undefined) {
            return { jsonrpc: '2.0', id, error: slotErr.error };
          }
          for (const [slot, err] of this.probeSlotErrors) {
            if (stateDiffOf(call)[balanceSlotKey(RELAYER, slot)] !== undefined) {
              return { jsonrpc: '2.0', id, error: err };
            }
          }
          return this.probeError === null
            ? { jsonrpc: '2.0', id, result: this.probeResult(call) }
            : { jsonrpc: '2.0', id, error: this.probeError };
        }
        return this.callError === null
          ? { jsonrpc: '2.0', id, result: this.resultOf(call) }
          : { jsonrpc: '2.0', id, error: this.callError };
      case 'eth_getTransactionReceipt':
        return { jsonrpc: '2.0', id, result: this.receipts.get(String(call.params[0])) ?? null };
      case 'eth_sendRawTransaction':
        return this.sendError === null
          ? { jsonrpc: '2.0', id, result: `0x${'77'.repeat(32)}` }
          : { jsonrpc: '2.0', id, error: this.sendError };
      default:
        return { jsonrpc: '2.0', id, result: this.resultOf(call) };
    }
  }

  private resultOf({ method, params }: RpcRequest): Hex {
    const [first] = params;
    switch (method) {
      case 'eth_getCode':
        return first === CALIBUR_ADDRESS ? this.implementationCode : this.accountCode;
      case 'eth_getTransactionCount':
        return first === RELAYER ? '0x9' : '0x5';
      case 'eth_maxPriorityFeePerGas':
        return '0x5f5e100';
      case 'eth_getBalance':
        return '0x64';
      default:
        return this.callResult(first);
    }
  }

  /** The written value when the probe writes the relayer's balance slot, else the real balance. */
  private probeResult(call: RpcRequest): Hex {
    const written =
      this.balanceSlot === null ? undefined : stateDiffOf(call)[balanceSlotKey(RELAYER, this.balanceSlot)];
    if (!isHex(written)) {
      return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: this.unoverriddenBalance });
    }
    if (this.balanceBits === null) return written;
    const balance = hexToBigInt(written) & ((1n << this.balanceBits) - 1n);
    return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: balance });
  }

  private callResult(transaction: unknown): Hex {
    if (!isRecord(transaction) || typeof transaction.data !== 'string') throw new Error('Bad eth_call');
    if (transaction.to === OP_STACK_GAS_PRICE_ORACLE) {
      let fee = this.l1Fee;
      if (this.l1FeeWithAuth !== null && isHex(transaction.data)) {
        const decodedCall = decodeFunctionData({ abi: OP_STACK_GAS_PRICE_ORACLE_ABI, data: transaction.data });
        if (decodedCall.args[0].startsWith('0x04')) fee = this.l1FeeWithAuth;
      }
      return encodeFunctionResult({
        abi: OP_STACK_GAS_PRICE_ORACLE_ABI,
        functionName: 'getL1Fee',
        result: fee
      });
    }
    if (transaction.to === USDC) {
      return encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: 2_500_000n });
    }
    if (transaction.data.startsWith('0x84b0196e')) {
      const { name, version, chainId, verifyingContract, salt } = this.domain;
      return encodeFunctionResult({
        abi: CALIBUR_ABI,
        functionName: 'eip712Domain',
        result: ['0x1f', name, version, chainId, verifyingContract, salt, []]
      });
    }
    return this.sequenceResult ?? encodeFunctionResult({ abi: CALIBUR_ABI, functionName: 'getSeq', result: 9n });
  }
}

/** The gas of the batch, and of the calibration batch as itself and signed. */
const MAIN_GAS = [150_000n, 24_000n, 61_000n];
/** The gas of the calibration batch with the authorization. */
const AUTHORIZED_GAS = [86_000n];

/** The `eth_simulateV1` result of one block whose calls pass with these gas values. */
function passed(gas: readonly bigint[]): Record<string, unknown> {
  return { result: [{ calls: gas.map(used => ({ status: '0x1', gasUsed: numberToHex(used), returnData: '0x' })) }] };
}

function simulationOf(count: number): Record<string, unknown> {
  return passed(count === 1 ? AUTHORIZED_GAS : MAIN_GAS);
}

/** The calls of the one block of an `eth_simulateV1`. */
function simulatedCallsOf({ params }: RpcRequest): unknown[] {
  const [input] = params;
  if (!isRecord(input) || !Array.isArray(input.blockStateCalls)) throw new Error('Bad eth_simulateV1');
  const block: unknown = input.blockStateCalls[0];
  if (!isRecord(block) || !Array.isArray(block.calls)) throw new Error('Bad eth_simulateV1');
  return block.calls;
}

/** True for an `eth_call` on The Compact. */
function isCompactCall({ params }: RpcRequest): boolean {
  const [transaction] = params;
  return isRecord(transaction) && transaction.to === THE_COMPACT;
}

/** True for an `eth_call` of `decimals()`. */
function isDecimalsCall({ params }: RpcRequest): boolean {
  const [transaction] = params;
  return isRecord(transaction) && transaction.data === DECIMALS_DATA;
}

const DECIMALS_DATA = encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' });

/** The `stateDiff` of USDC in the state override of a call, or an empty object. */
function stateDiffOf({ params }: RpcRequest): Record<string, unknown> {
  const override = params[2];
  if (!isRecord(override)) return {};
  const entry = override[USDC];
  if (!isRecord(entry) || !isRecord(entry.stateDiff)) return {};
  return entry.stateDiff;
}

/** True for an `eth_call` with a `stateDiff` on USDC: a balance slot probe call. */
function isProbeCall(call: RpcRequest): boolean {
  return call.method === 'eth_call' && Object.keys(stateDiffOf(call)).length > 0;
}

function toRequest(value: unknown): RpcRequest {
  if (!isRecord(value) || typeof value.method !== 'string' || !Array.isArray(value.params)) {
    throw new Error('Bad JSON-RPC call');
  }
  return { method: value.method, params: value.params };
}

function setup(
  node = new FakeNode(),
  cache = new Map<string, CachedCode>(),
  decimals = new Map<string, number>(),
  balanceSlots: BalanceSlots = new Map()
) {
  const simulationPauses = new Map<number, number>();
  const reader = createRpcReader(ENV, { fetcher: node.fetcher, cache, decimals, balanceSlots, simulationPauses });
  return { node, cache, decimals, balanceSlots, simulationPauses, reader };
}

describe('createRpcReader', () => {
  it('reads a delegated address in two batches and sends no state override', async () => {
    const { node, reader } = setup();
    const state = await reader.readAccount(chainOf(), ADDRESS, TOKENS);
    expect(state).toEqual({
      delegated: true,
      authorizationNonce: 5,
      salt: SALT,
      balances: [2_500_000n, 100n],
      sequence: 9n,
      relayer: null
    });
    expect(node.urls).toEqual([TEST_RPC_URL, TEST_RPC_URL]);
    const [first, second] = node.batches;
    expect(first?.map(call => call.method)).toEqual([
      'eth_getCode',
      'eth_getTransactionCount',
      'eth_call',
      'eth_getBalance',
      'eth_getCode'
    ]);
    expect(first?.[1]?.params).toEqual([ADDRESS, 'pending']);
    expect(first?.[4]?.params).toEqual([CALIBUR_ADDRESS, 'latest']);
    expect(second?.map(call => call.params.length)).toEqual([2, 2]);
    const getSeq = second?.[0]?.params[0];
    expect(
      isRecord(getSeq) &&
        typeof getSeq.data === 'string' &&
        getSeq.data.endsWith(RELAY_NONCE_KEY.toString(16).padStart(64, '0'))
    ).toBe(true);
  });

  it('reads the funds of the relayer at the end of the first batch, cold and warm', async () => {
    const { node, reader } = setup();
    const funds = { balance: 100n, baseFee: 2_000_000_000n, priorityFee: 100_000_000n };
    const cold = await reader.readAccount(chainOf(), ADDRESS, [USDC], RELAYER);
    expect(cold.relayer).toEqual(funds);
    expect(cold.balances).toEqual([2_500_000n]);
    expect(node.batches[0]?.map(call => call.method)).toEqual([
      'eth_getCode',
      'eth_getTransactionCount',
      'eth_call',
      'eth_getCode',
      'eth_getBalance',
      'eth_feeHistory',
      'eth_maxPriorityFeePerGas'
    ]);
    expect(node.batches[0]?.[4]?.params).toEqual([RELAYER, 'latest']);
    // The Calibur code is in memory now, so the funds calls move one place up.
    const warm = await reader.readAccount(chainOf(), ADDRESS, [USDC], RELAYER);
    expect(warm.relayer).toEqual(funds);
    expect(node.batches[2]?.map(call => call.method)).toEqual([
      'eth_getCode',
      'eth_getTransactionCount',
      'eth_call',
      'eth_getBalance',
      'eth_feeHistory',
      'eth_maxPriorityFeePerGas'
    ]);
    expect(node.urls).toHaveLength(4);
  });

  it('reads the balances in the order of the tokens', async () => {
    const { node, reader } = setup();
    const state = await reader.readAccount(chainOf(), ADDRESS, [NATIVE, USDC]);
    expect(state.balances).toEqual([100n, 2_500_000n]);
    expect(node.batches[0]?.map(call => call.method)).toEqual([
      'eth_getCode',
      'eth_getTransactionCount',
      'eth_getBalance',
      'eth_call',
      'eth_getCode'
    ]);
  });

  it('reads no balance and still the sequence and the domain when no token is asked', async () => {
    const { node, reader } = setup();
    const state = await reader.readAccount(chainOf(), ADDRESS, []);
    expect(state.balances).toEqual([]);
    expect(state.sequence).toBe(9n);
    expect(node.batches[0]?.map(call => call.method)).toEqual([
      'eth_getCode',
      'eth_getTransactionCount',
      'eth_getCode'
    ]);
    expect(node.batches[1]).toHaveLength(2);
  });

  it('reads a non-delegated address with the Calibur code as a state override', async () => {
    const node = new FakeNode();
    node.accountCode = '0x';
    const state = await setup(node).reader.readAccount(chainOf(), ADDRESS, TOKENS);
    expect(state.delegated).toBe(false);
    const override = { [ADDRESS]: { code: IMPLEMENTATION_CODE } };
    expect(node.batches[1]?.map(call => call.params[2])).toEqual([override, override]);
  });

  it('treats a delegation to another contract as not delegated', async () => {
    const node = new FakeNode();
    node.accountCode = `0xef0100${'99'.repeat(20)}`;
    expect((await setup(node).reader.readAccount(chainOf(), ADDRESS, [])).delegated).toBe(false);
  });

  it('keeps the verified Calibur code in memory and leaves it out of the next batch', async () => {
    const { node, cache, reader } = setup();
    await reader.readAccount(chainOf(), ADDRESS, TOKENS);
    await reader.readAccount(chainOf(), ADDRESS, TOKENS);
    expect(node.batches).toHaveLength(4);
    expect(node.batches[2]?.map(call => call.method)).toEqual([
      'eth_getCode',
      'eth_getTransactionCount',
      'eth_call',
      'eth_getBalance'
    ]);
    expect([...cache.values()].map(entry => entry.code)).toEqual([IMPLEMENTATION_CODE]);
  });

  it('refuses a Calibur code with another hash after one batch and caches nothing', async () => {
    const node = new FakeNode();
    node.implementationCode = '0x6000';
    const { cache, reader } = setup(node);
    await expect(reader.readAccount(chainOf(), ADDRESS, [])).rejects.toBeInstanceOf(ChainIntegrityError);
    expect(node.batches).toHaveLength(1);
    expect(cache.size).toBe(0);
  });

  const domainChanges: [string, Partial<Domain>][] = [
    ['name', { name: 'Other' }],
    ['version', { version: '2.0.0' }],
    ['chain id', { chainId: 1n }],
    ['verifying contract', { verifyingContract: `0x${'34'.repeat(20)}` }],
    ['salt', { salt: `0x${'00'.repeat(32)}` }]
  ];
  it.each(domainChanges)('refuses a domain with another %s', async (_name, change) => {
    const node = new FakeNode();
    node.domain = { ...DOMAIN, ...change };
    await expect(setup(node).reader.readAccount(chainOf(), ADDRESS, [])).rejects.toBeInstanceOf(ChainIntegrityError);
  });

  it.each(FAILURES)('maps an RPC failure (%s) to RpcUnavailableError', async failWith => {
    const node = new FakeNode();
    node.failWith = failWith;
    const error = await setup(node)
      .reader.readAccount(chainOf(), ADDRESS, [])
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect(String(error)).not.toContain('secret');
  });

  it('answers 503 when the chain has no RPC URL', async () => {
    const reader = createRpcReader({}, { fetcher: new FakeNode().fetcher });
    const error = await reader.readAccount(chainOf(), ADDRESS, []).catch((caught: unknown) => caught);
    expect(error instanceof ApiError && error.code).toBe('service_unavailable');
  });
});

describe('readRelay', () => {
  const call: RelayCall = { evmAddress: ADDRESS, relayer: RELAYER, data: '0xabcd', authorization: null };
  const authorization = {
    address: CALIBUR_ADDRESS,
    chainId: 8453,
    nonce: 5,
    r: `0x${'01'.repeat(32)}`,
    s: `0x${'02'.repeat(32)}`,
    yParity: 1
  } satisfies RelayCall['authorization'];

  const getSeq = {
    method: 'eth_call',
    params: [
      {
        to: ADDRESS,
        data: encodeFunctionData({ abi: CALIBUR_ABI, functionName: 'getSeq', args: [RELAY_NONCE_KEY] })
      },
      'latest',
      { [ADDRESS]: { code: DELEGATION } }
    ]
  };

  it('reads the address, the relayer, the fees, the estimate and the sequence in one batch', async () => {
    const { node, reader } = setup();
    const expectedL1Call = {
      method: 'eth_call',
      params: [
        {
          to: OP_STACK_GAS_PRICE_ORACLE,
          data: encodeFunctionData({
            abi: OP_STACK_GAS_PRICE_ORACLE_ABI,
            functionName: 'getL1Fee',
            args: [
              serializeTransaction({
                type: 'eip1559',
                chainId: 8453,
                to: ADDRESS,
                data: '0xabcd',
                value: 0n,
                nonce: 0,
                gas: 0n,
                maxFeePerGas: 0n,
                maxPriorityFeePerGas: 0n
              })
            ]
          })
        },
        'latest'
      ]
    };
    await expect(reader.readRelay(chainOf(), call)).resolves.toEqual({
      delegated: true,
      authorizationNonce: 5,
      relayerNonce: 9,
      relayerBalance: 100n,
      baseFee: 2_000_000_000n,
      priorityFee: 100_000_000n,
      gasEstimate: 200_000n,
      sequence: 9n,
      l1Fee: 0n
    });
    expect(node.batches).toHaveLength(1);
    expect(node.batches[0]).toEqual([
      { method: 'eth_getCode', params: [ADDRESS, 'latest'] },
      { method: 'eth_getTransactionCount', params: [ADDRESS, 'pending'] },
      { method: 'eth_getTransactionCount', params: [RELAYER, 'pending'] },
      { method: 'eth_getBalance', params: [RELAYER, 'latest'] },
      { method: 'eth_feeHistory', params: ['0x1', 'latest', []] },
      { method: 'eth_maxPriorityFeePerGas', params: [] },
      { method: 'eth_estimateGas', params: [{ from: RELAYER, to: ADDRESS, data: '0xabcd', value: '0x0' }] },
      getSeq,
      expectedL1Call
    ]);
  });

  it.each<[string, Hex]>([
    ['no code', '0x'],
    ['a delegation to another contract', `0xef0100${'99'.repeat(20)}`]
  ])(
    'reads the sequence of an address with %s through the Calibur delegation as a state override',
    async (_name, code) => {
      const node = new FakeNode();
      node.accountCode = code;
      const state = await setup(node).reader.readRelay(chainOf(), call);
      expect(state).toMatchObject({ delegated: false, sequence: 9n });
      expect(node.batches).toHaveLength(1);
      expect(node.batches[0]?.[7]).toEqual(getSeq);
    }
  );

  it.each<[string, RpcError | null, Hex | null]>([
    ['an RPC error', { code: -32000, message: 'execution reverted' }, null],
    ['an empty result', null, '0x'],
    ['a result that is not hex', null, '0xzz']
  ])('maps a getSeq read with %s to RpcUnavailableError', async (_name, callError, sequenceResult) => {
    const node = new FakeNode();
    node.callError = callError;
    node.sequenceResult = sequenceResult;
    await expect(setup(node).reader.readRelay(chainOf(), call)).rejects.toBeInstanceOf(RpcUnavailableError);
  });

  it('simulates with the authorization list when the request has an authorization', async () => {
    const node = new FakeNode();
    node.accountCode = '0x';
    node.l1Fee = 100n;
    node.l1FeeWithAuth = 250n;
    const state = await setup(node).reader.readRelay(chainOf(), { ...call, authorization });
    expect(state.delegated).toBe(false);
    expect(state.l1Fee).toBe(250n);
    expect(node.batches[0]?.[6]?.params).toEqual([
      {
        from: RELAYER,
        to: ADDRESS,
        data: '0xabcd',
        value: '0x0',
        authorizationList: [
          {
            ...authorization,
            chainId: '0x2105',
            nonce: '0x5',
            r: `0x1${'01'.repeat(31)}`,
            s: `0x2${'02'.repeat(31)}`,
            yParity: '0x1'
          }
        ]
      }
    ]);
    expect(node.batches[0]?.[8]).toEqual({
      method: 'eth_call',
      params: [
        {
          to: OP_STACK_GAS_PRICE_ORACLE,
          data: encodeFunctionData({
            abi: OP_STACK_GAS_PRICE_ORACLE_ABI,
            functionName: 'getL1Fee',
            args: [
              serializeTransaction({
                type: 'eip7702',
                chainId: 8453,
                to: ADDRESS,
                data: '0xabcd',
                value: 0n,
                nonce: 0,
                gas: 0n,
                maxFeePerGas: 0n,
                maxPriorityFeePerGas: 0n,
                authorizationList: [authorization]
              })
            ]
          })
        },
        'latest'
      ]
    });
  });

  it.each([
    [3, 'execution reverted'],
    [-32000, 'execution reverted'],
    [-32015, 'VM execution error'],
    [-32000, 'gas required exceeds allowance (30000000)']
  ])('reads an estimate error %d "%s" as a revert', async (code, message) => {
    const node = new FakeNode();
    node.estimateError = { code, message };
    expect((await setup(node).reader.readRelay(chainOf(), call)).gasEstimate).toBeNull();
  });

  it.each([
    [-32603, 'internal error'],
    [-32005, 'request limit exceeded']
  ])('reads an estimate error %d "%s" as an RPC failure', async (code, message) => {
    const node = new FakeNode();
    node.estimateError = { code, message };
    await expect(setup(node).reader.readRelay(chainOf(), call)).rejects.toBeInstanceOf(RpcUnavailableError);
  });

  describe('of a recovery', () => {
    const LOCK_ID = (0xabn << 160n) | BigInt(USDC);
    const word = (value: bigint): string => value.toString(16).padStart(64, '0');
    /** The `getForcedWithdrawalStatus` result: the status and a time. */
    const statusOf = (status: bigint): Hex => `0x${word(status)}${word(status === 0n ? 0n : 1_800_000_000n)}`;
    const EMPTY = { result: '0x' };
    const cases: [string, RecoveryCheck['evidence'], Record<string, unknown>, boolean][] = [
      ['a balance', 'balance', { result: `0x${word(1n)}` }, true],
      ['no balance', 'balance', { result: `0x${word(0n)}` }, false],
      ['no contract, for the balance', 'balance', EMPTY, false],
      ['a forced withdrawal that waits', 'forced_withdrawal', { result: statusOf(1n) }, true],
      ['a forced withdrawal that is ready', 'forced_withdrawal', { result: statusOf(2n) }, true],
      ['no forced withdrawal', 'forced_withdrawal', { result: statusOf(0n) }, false],
      ['no contract, for the forced withdrawal', 'forced_withdrawal', EMPTY, false],
      ['a revert', 'balance', { error: { code: 3, message: 'execution reverted' } }, false]
    ];

    it.each(cases)('reads the lock in the same batch: %s', async (_name, evidence, answer, expected) => {
      const node = new FakeNode();
      node.compactAnswer = answer;
      const state = await setup(node).reader.readRelay(chainOf(), { ...call, recovery: { lockId: LOCK_ID, evidence } });
      expect(state).toMatchObject({ recoveryShown: expected, sequence: 9n, l1Fee: 0n });
      expect(node.batches).toHaveLength(1);
      const selector = evidence === 'balance' ? '00fdd58e' : '144bd5b5';
      expect(node.batches[0]).toHaveLength(10);
      expect(node.batches[0]?.[9]).toEqual({
        method: 'eth_call',
        params: [{ to: THE_COMPACT, data: `0x${selector}${word(BigInt(ADDRESS))}${word(LOCK_ID)}` }, 'latest']
      });
    });

    it('reads the lock on a chain without an L1 fee read', async () => {
      const node = new FakeNode();
      node.compactAnswer = { result: `0x${word(5n)}` };
      const chain: ChainConfig = { ...chainOf(), chainId: 1 };
      const env: Env = Object.assign({ GAS_MODE: 'deduct' }, { RPC_URL_1: TEST_RPC_URL });
      const reader = createRpcReader(env, { fetcher: node.fetcher });
      const state = await reader.readRelay(chain, { ...call, recovery: { lockId: LOCK_ID, evidence: 'balance' } });
      expect(state.recoveryShown).toBe(true);
      expect(node.batches[0]).toHaveLength(9);
    });

    it.each<[string, Record<string, unknown>]>([
      ['an RPC error', { error: { code: -32005, message: 'request limit exceeded' } }],
      ['a result that is not hex', { result: null }],
      ['a result that does not decode', { result: '0x01' }]
    ])('maps %s of the lock read to RpcUnavailableError', async (_name, answer) => {
      const node = new FakeNode();
      node.compactAnswer = answer;
      const recovery: RecoveryCheck = { lockId: LOCK_ID, evidence: 'balance' };
      await expect(setup(node).reader.readRelay(chainOf(), { ...call, recovery })).rejects.toBeInstanceOf(
        RpcUnavailableError
      );
    });
  });

  // The message reaches a log line (routes/quote.ts), so it must never hold the RPC URL, which is a secret.
  it.each(FAILURES)('maps an RPC failure (%s) to RpcUnavailableError with no secret in its message', async failWith => {
    const node = new FakeNode();
    node.failWith = failWith;
    const error = await setup(node)
      .reader.readRelay(chainOf(), call)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect(String(error)).not.toContain(TEST_RPC_URL);
    expect(String(error)).not.toContain('secret');
  });
});

describe('createRpcReader quote read', () => {
  const DATA: Hex = '0x99e1d016abcd';
  const CALIBRATION_ADDRESS: Hex = `0x${'c0'.repeat(20)}`;
  const authorization = {
    address: CALIBUR_ADDRESS,
    chainId: 8453,
    nonce: 0,
    r: `0x${'01'.repeat(32)}`,
    s: `0x${'02'.repeat(32)}`,
    yParity: 0
  } satisfies RelayCall['authorization'];
  const quoteCall = {
    evmAddress: ADDRESS,
    relayer: RELAYER,
    data: DATA,
    feeToken: USDC,
    calibration: { address: CALIBRATION_ADDRESS, selfData: '0x99e1d0', signedData: '0xc3c16e', authorization }
  } satisfies Parameters<ReturnType<typeof createRpcReader>['readQuote']>[1];

  it('reads the code, fees, four estimates, sequence and decimals in one batch', async () => {
    const { node, reader } = setup();
    await expect(reader.readQuote(chainOf(), quoteCall)).resolves.toEqual({
      delegated: true,
      baseFee: 2_000_000_000n,
      priorityFee: 100_000_000n,
      batchEstimate: 200_000n,
      sequence: 9n,
      calibration: { self: 200_000n, signed: 200_000n, signedWithAuthorization: 200_000n },
      // Sequence 9 and no authorization: signed less self, less the first nonce write.
      simulated: { batch: 150_000n, overhead: 61_000n - 24_000n - 17_000n, l1: 0n },
      relayerBalance: 100n,
      feeTokenDecimals: 6,
      l1Fee: 0n
    });
    expect(node.batches).toHaveLength(1);
    const override = (account: Hex) => ({ [account]: { code: DELEGATION } });
    const expectedQuoteL1Call = (withAuth: boolean) => ({
      method: 'eth_call',
      params: [
        {
          to: OP_STACK_GAS_PRICE_ORACLE,
          data: encodeFunctionData({
            abi: OP_STACK_GAS_PRICE_ORACLE_ABI,
            functionName: 'getL1Fee',
            args: [
              withAuth
                ? serializeTransaction({
                    type: 'eip7702',
                    chainId: 8453,
                    to: ADDRESS,
                    data: DATA,
                    value: 0n,
                    nonce: 0,
                    gas: 0n,
                    maxFeePerGas: 0n,
                    maxPriorityFeePerGas: 0n,
                    authorizationList: [authorization]
                  })
                : serializeTransaction({
                    type: 'eip1559',
                    chainId: 8453,
                    to: ADDRESS,
                    data: DATA,
                    value: 0n,
                    nonce: 0,
                    gas: 0n,
                    maxFeePerGas: 0n,
                    maxPriorityFeePerGas: 0n
                  })
            ]
          })
        },
        'latest'
      ]
    });
    // The two gas simulations are at the end.
    expect(node.batches[0]?.slice(12).map(call => call.method)).toEqual(['eth_simulateV1', 'eth_simulateV1']);
    expect(node.batches[0]?.slice(0, 12)).toEqual([
      { method: 'eth_getCode', params: [ADDRESS, 'latest'] },
      { method: 'eth_feeHistory', params: ['0x1', 'latest', []] },
      { method: 'eth_maxPriorityFeePerGas', params: [] },
      {
        method: 'eth_estimateGas',
        params: [{ from: ADDRESS, to: ADDRESS, data: DATA, value: '0x0' }, 'latest', override(ADDRESS)]
      },
      {
        method: 'eth_estimateGas',
        params: [
          { from: CALIBRATION_ADDRESS, to: CALIBRATION_ADDRESS, data: '0x99e1d0', value: '0x0' },
          'latest',
          override(CALIBRATION_ADDRESS)
        ]
      },
      {
        method: 'eth_estimateGas',
        params: [
          { from: RELAYER, to: CALIBRATION_ADDRESS, data: '0xc3c16e', value: '0x0' },
          'latest',
          override(CALIBRATION_ADDRESS)
        ]
      },
      {
        method: 'eth_estimateGas',
        params: [
          {
            from: RELAYER,
            to: CALIBRATION_ADDRESS,
            data: '0xc3c16e',
            value: '0x0',
            authorizationList: [
              {
                ...authorization,
                chainId: '0x2105',
                nonce: '0x0',
                r: `0x1${'01'.repeat(31)}`,
                s: `0x2${'02'.repeat(31)}`,
                yParity: '0x0'
              }
            ]
          }
        ]
      },
      {
        method: 'eth_call',
        params: [
          {
            to: ADDRESS,
            data: encodeFunctionData({ abi: CALIBUR_ABI, functionName: 'getSeq', args: [RELAY_NONCE_KEY] })
          },
          'latest',
          override(ADDRESS)
        ]
      },
      { method: 'eth_getBalance', params: [RELAYER, 'latest'] },
      { method: 'eth_call', params: [{ to: USDC, data: DECIMALS_DATA }, 'latest'] },
      expectedQuoteL1Call(false),
      expectedQuoteL1Call(true)
    ]);
  });

  it('reads an address that does not delegate, and asks no decimals for the native coin', async () => {
    const node = new FakeNode();
    node.accountCode = '0x';
    node.l1Fee = 100n;
    node.l1FeeWithAuth = 250n;
    const state = await setup(node).reader.readQuote(chainOf(), { ...quoteCall, feeToken: NATIVE });
    expect(state.delegated).toBe(false);
    expect(state.feeTokenDecimals).toBe(18);
    expect(state.l1Fee).toBe(250n);
    expect(node.batches[0]).toHaveLength(13);
  });

  it('sends only the requested OP-Stack L1 fee transaction type when authorization is explicit, and selects by delegation otherwise', async () => {
    const delegatedNoAuth = new FakeNode();
    delegatedNoAuth.l1Fee = 100n;
    delegatedNoAuth.l1FeeWithAuth = 250n;
    const autoDelegated = await setup(delegatedNoAuth).reader.readQuote(chainOf(), {
      ...quoteCall,
      authorization: null
    });
    expect(autoDelegated.l1Fee).toBe(100n);
    expect(delegatedNoAuth.batches[0]).toHaveLength(14);

    const explicitAuth = new FakeNode();
    explicitAuth.l1Fee = 100n;
    explicitAuth.l1FeeWithAuth = 250n;
    const withAuth = await setup(explicitAuth).reader.readQuote(chainOf(), { ...quoteCall, authorization: true });
    expect(withAuth.l1Fee).toBe(250n);
    expect(explicitAuth.batches[0]).toHaveLength(13);

    const explicitNoAuth = new FakeNode();
    explicitNoAuth.accountCode = '0x';
    explicitNoAuth.l1Fee = 100n;
    explicitNoAuth.l1FeeWithAuth = 250n;
    const withoutAuth = await setup(explicitNoAuth).reader.readQuote(chainOf(), { ...quoteCall, authorization: false });
    expect(withoutAuth.l1Fee).toBe(100n);
    // No simulation with the authorization.
    expect(explicitNoAuth.batches[0]).toHaveLength(12);
  });

  it('caches the fee token decimals after the first quote', async () => {
    const { node, reader, decimals } = setup();
    await reader.readQuote(chainOf(), quoteCall);
    expect(decimals.get(`8453:${USDC}`)).toBe(6);
    expect((await reader.readQuote(chainOf(), quoteCall)).feeTokenDecimals).toBe(6);
    expect(node.batches[1]).toHaveLength(13);
  });

  it.each([37, { code: -32000, message: 'execution reverted' }])(
    'rejects an invalid decimals() answer (%p)',
    async decimals => {
      const node = new FakeNode();
      node.decimals = decimals;
      const { reader } = setup(node);
      await expect(reader.readQuote(chainOf(), quoteCall)).rejects.toBeInstanceOf(ChainIntegrityError);
    }
  );

  it('maps a decimals() result that is not hex to RpcUnavailableError without caching it', async () => {
    const node = new FakeNode();
    node.decimals = null;
    const { reader, decimals } = setup(node);
    await expect(reader.readQuote(chainOf(), quoteCall)).rejects.toBeInstanceOf(RpcUnavailableError);
    expect(decimals.size).toBe(0);
  });

  it('maps a non-revert decimals() RPC error to RpcUnavailableError without caching it', async () => {
    const node = new FakeNode();
    node.decimals = { code: -32005, message: 'request limit exceeded' };
    const { reader, decimals } = setup(node);
    await expect(reader.readQuote(chainOf(), quoteCall)).rejects.toBeInstanceOf(RpcUnavailableError);
    expect(decimals.size).toBe(0);
  });

  it('reads a revert of the batch as a null estimate', async () => {
    const node = new FakeNode();
    node.selfEstimateError = { code: 3, message: 'execution reverted' };
    const state = await setup(node).reader.readQuote(chainOf(), quoteCall);
    expect(state.batchEstimate).toBeNull();
    expect(state.calibration.self).toBe(200_000n);
  });

  it('runs only the batch self-call as `simulateAs`, and reads the code and the sequence of the address', async () => {
    const node = new FakeNode();
    // The batch reverts as the address (no funds there yet), and not as the relayer.
    node.selfEstimateError = { code: 3, message: 'execution reverted' };
    // The native fee token: no balance slot probe, so the read is one batch.
    const state = await setup(node).reader.readQuote(chainOf(), {
      ...quoteCall,
      feeToken: NATIVE,
      simulateAs: RELAYER
    });
    expect(state.batchEstimate).toBe(200_000n);
    expect(state.delegated).toBe(true);
    expect(node.batches).toHaveLength(1);
    const [batch] = node.batches;
    expect(batch).toHaveLength(13);
    expect(batch?.[0]).toEqual({ method: 'eth_getCode', params: [ADDRESS, 'latest'] });
    expect(batch?.[3]).toEqual({
      method: 'eth_estimateGas',
      params: [{ from: RELAYER, to: RELAYER, data: DATA, value: '0x0' }, 'latest', { [RELAYER]: { code: DELEGATION } }]
    });
    expect(batch?.[7]).toEqual({
      method: 'eth_call',
      params: [
        {
          to: ADDRESS,
          data: encodeFunctionData({ abi: CALIBUR_ABI, functionName: 'getSeq', args: [RELAY_NONCE_KEY] })
        },
        'latest',
        { [ADDRESS]: { code: DELEGATION } }
      ]
    });
  });

  it('reads a revert of the batch as the relayer as a null estimate', async () => {
    const node = new FakeNode();
    node.selfEstimateAccount = RELAYER;
    node.selfEstimateError = { code: 3, message: 'execution reverted' };
    const state = await setup(node).reader.readQuote(chainOf(), {
      ...quoteCall,
      feeToken: NATIVE,
      simulateAs: RELAYER
    });
    expect(state.batchEstimate).toBeNull();
  });

  describe('the gas simulations', () => {
    const DELEGATED = { code: DELEGATION };
    const UNSUPPORTED: RpcError = { code: -32601, message: 'the method eth_simulateV1 does not exist' };
    const simulate = (block: Record<string, unknown>) => ({
      method: 'eth_simulateV1',
      params: [{ blockStateCalls: [block] }, 'latest']
    });

    it('run the batch as the address itself, then the calibration batch as itself and signed', async () => {
      const { node, reader } = setup();
      await reader.readQuote(chainOf(), quoteCall);
      const batch = node.batches[0] ?? [];
      expect(batch[12]).toEqual(
        simulate({
          stateOverrides: { [ADDRESS]: DELEGATED, [CALIBRATION_ADDRESS]: DELEGATED },
          calls: [
            { from: ADDRESS, to: ADDRESS, data: DATA, value: '0x0' },
            { from: CALIBRATION_ADDRESS, to: CALIBRATION_ADDRESS, data: '0x99e1d0', value: '0x0' },
            { from: RELAYER, to: CALIBRATION_ADDRESS, data: '0xc3c16e', value: '0x0' }
          ]
        })
      );
      // The same transaction as the estimate with the authorization.
      expect(batch[13]).toEqual(simulate({ stateOverrides: {}, calls: [batch[6]?.params[0]] }));
    });

    it('run the batch of an estimate as the relayer, with the simulated balance', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      await setup(node).reader.readQuote(chainOf(), { ...quoteCall, simulateAs: RELAYER });
      const batch = node.batches[1] ?? [];
      const [input] = batch.find(call => call.method === 'eth_simulateV1')?.params ?? [];
      const balance = numberToHex(SIMULATED_BALANCE, { size: 32 });
      expect(input).toMatchObject({
        blockStateCalls: [
          {
            stateOverrides: {
              [USDC]: { stateDiff: { [balanceSlotKey(RELAYER, 9n)]: balance } },
              [RELAYER]: DELEGATED,
              [CALIBRATION_ADDRESS]: DELEGATED
            },
            calls: [
              { from: RELAYER, to: RELAYER, data: DATA },
              { from: CALIBRATION_ADDRESS, to: CALIBRATION_ADDRESS },
              { from: RELAYER, to: CALIBRATION_ADDRESS }
            ]
          }
        ]
      });
    });

    it('add the authorization when the relay carries one', async () => {
      const node = new FakeNode();
      node.accountCode = '0x';
      const state = await setup(node).reader.readQuote(chainOf(), quoteCall);
      expect(state.simulated?.overhead).toBe(86_000n - 24_000n - 17_000n);
    });

    it('stop for 5 minutes on a node that does not know the method, with one log line', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const node = new FakeNode();
      node.simulation = () => ({ error: UNSUPPORTED });
      let clock = 1_000;
      const reader = createRpcReader(ENV, {
        fetcher: node.fetcher,
        simulationPauses: new Map(),
        now: () => clock
      });
      const state = await reader.readQuote(chainOf(), quoteCall);
      expect(state).toMatchObject({ batchEstimate: 200_000n, simulated: null });
      const simulations = () => node.batches.map(calls => calls.some(call => call.method === 'eth_simulateV1'));
      await reader.readQuote(chainOf(), quoteCall);
      expect(simulations()).toEqual([true, false]);
      clock += SIMULATION_PAUSE_MS + 1;
      await reader.readQuote(chainOf(), quoteCall);
      expect(simulations()).toEqual([true, false, true]);
      const line = 'evm-relay: no gas simulation on chain 8453 (method not supported): the fees use the gas estimate.';
      expect(warn.mock.calls).toEqual([[line], [line]]);
      warn.mockRestore();
    });

    it.each<[string, (count: number) => Record<string, unknown>]>([
      ['an error', () => ({ error: { code: -32000, message: 'out of gas budget' } })],
      ['a revert of the batch', () => ({ result: [{ calls: [{ status: '0x0', gasUsed: '0x30d40' }] }] })],
      ['a malformed answer', () => ({ result: 'nothing' })]
    ])('give no gas and do not fail the quote or stop the next one after %s', async (_name, simulation) => {
      const node = new FakeNode();
      node.simulation = simulation;
      const { reader, simulationPauses } = setup(node);
      const state = await reader.readQuote(chainOf(), quoteCall);
      expect(state).toMatchObject({ batchEstimate: 200_000n, simulated: null });
      expect(node.batches).toHaveLength(1);
      expect(simulationPauses.size).toBe(0);
    });

    it.each(FAILURES)(
      'go away when the node refuses the whole batch (%s): the reads go again alone',
      async failWith => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const node = new FakeNode();
        node.simulationFailWith = failWith;
        const { reader } = setup(node);
        const state = await reader.readQuote(chainOf(), quoteCall);
        expect(state).toMatchObject({ batchEstimate: 200_000n, simulated: null });
        expect(node.batches.map(calls => calls.length)).toEqual([14, 12]);
        // The next quote does not try the simulations.
        await reader.readQuote(chainOf(), quoteCall);
        expect(node.batches).toHaveLength(3);
        expect(warn.mock.calls).toEqual([
          ['evm-relay: no gas simulation on chain 8453 (batch refused): the fees use the gas estimate.']
        ]);
        warn.mockRestore();
      }
    );

    it('are not blamed when the reads fail without them too', async () => {
      const node = new FakeNode();
      node.failWith = 'status';
      const { reader, simulationPauses } = setup(node);
      await expect(reader.readQuote(chainOf(), quoteCall)).rejects.toBeInstanceOf(RpcUnavailableError);
      expect(node.batches).toHaveLength(2);
      expect(simulationPauses.size).toBe(0);
    });
  });

  describe('the simulated fee token balance of an estimate', () => {
    const ERC7201_BALANCES = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
    const SIMULATED_WORD = numberToHex(SIMULATED_BALANCE, { size: 32 });
    const estimateCall = { ...quoteCall, simulateAs: RELAYER };
    const BALANCE_OF_RELAYER = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [RELAYER] });

    /** The batch self-call estimate of a quote batch, with the state override that it must carry. */
    const batchEstimateWith = (override: Record<string, unknown>) => ({
      method: 'eth_estimateGas',
      params: [{ from: RELAYER, to: RELAYER, data: DATA, value: '0x0' }, 'latest', override]
    });

    /** Run with console.warn captured. Return the warn lines. */
    async function withWarnings(run: () => Promise<void>): Promise<unknown[][]> {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await run();
        return warn.mock.calls;
      } finally {
        warn.mockRestore();
      }
    }

    it('probes each candidate in its own call and puts the found slot into the batch estimate', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      const { reader, balanceSlots } = setup(node);
      const state = await reader.readQuote(chainOf(), estimateCall);
      expect(state.batchEstimate).toBe(200_000n);
      expect(node.batches).toHaveLength(2);
      const [probe, read] = node.batches;
      expect(probe).toEqual(
        BALANCE_SLOT_CANDIDATES.map(slot => ({
          method: 'eth_call',
          params: [
            { to: USDC, data: BALANCE_OF_RELAYER },
            'latest',
            { [USDC]: { stateDiff: { [balanceSlotKey(RELAYER, slot)]: SIMULATED_WORD } } }
          ]
        }))
      );
      expect(read?.[3]).toEqual(
        batchEstimateWith({
          [USDC]: { stateDiff: { [balanceSlotKey(RELAYER, 9n)]: SIMULATED_WORD } },
          [RELAYER]: { code: DELEGATION }
        })
      );
      // The other simulations of the batch get no balance.
      expect(read?.slice(4).some(isProbeCall)).toBe(false);
      expect(balanceSlots.get(`8453:${USDC}`)).toBe(9n);
    });

    it('finds the ERC-7201 balances of an OpenZeppelin v5 upgradeable ERC20', async () => {
      const node = new FakeNode();
      node.balanceSlot = ERC7201_BALANCES;
      const { reader } = setup(node);
      await reader.readQuote(chainOf(), estimateCall);
      expect(node.batches[1]?.[3]).toEqual(
        batchEstimateWith({
          [USDC]: { stateDiff: { [balanceSlotKey(RELAYER, ERC7201_BALANCES)]: SIMULATED_WORD } },
          [RELAYER]: { code: DELEGATION }
        })
      );
    });

    it('finds the balance of a token whose balanceOf reads only the low 64 bits (USDG)', async () => {
      expect(SIMULATED_BALANCE < 1n << 64n).toBe(true);
      const node = new FakeNode();
      node.balanceSlot = 1n;
      node.balanceBits = 64n;
      const { reader, balanceSlots } = setup(node);
      await reader.readQuote(chainOf(), estimateCall);
      expect(balanceSlots.get(`8453:${USDC}`)).toBe(1n);
      expect(node.batches[1]?.[3]).toEqual(
        batchEstimateWith({
          [USDC]: { stateDiff: { [balanceSlotKey(RELAYER, 1n)]: SIMULATED_WORD } },
          [RELAYER]: { code: DELEGATION }
        })
      );
    });

    it('sends no probe for the second estimate in the same chain and token', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      const { reader } = setup(node);
      await reader.readQuote(chainOf(), estimateCall);
      await reader.readQuote(chainOf(), estimateCall);
      expect(node.batches).toHaveLength(3);
      expect(node.batches[2]?.some(isProbeCall)).toBe(false);
      expect(node.batches[2]?.[3]).toEqual(node.batches[1]?.[3]);
    });

    it('sends no probe and no balance for a quote', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      const { reader, balanceSlots } = setup(node);
      await reader.readQuote(chainOf(), quoteCall);
      expect(node.batches).toHaveLength(1);
      expect(node.batches[0]?.[3]).toEqual({
        method: 'eth_estimateGas',
        params: [
          { from: ADDRESS, to: ADDRESS, data: DATA, value: '0x0' },
          'latest',
          { [ADDRESS]: { code: DELEGATION } }
        ]
      });
      expect(balanceSlots.size).toBe(0);
    });

    it('sends no probe for the native coin', async () => {
      const node = new FakeNode();
      const { reader, balanceSlots } = setup(node);
      await reader.readQuote(chainOf(), { ...estimateCall, feeToken: NATIVE });
      expect(node.batches).toHaveLength(1);
      expect(node.batches[0]?.[3]).toEqual(batchEstimateWith({ [RELAYER]: { code: DELEGATION } }));
      expect(balanceSlots.size).toBe(0);
    });

    it('estimates with no balance when no candidate matches, and keeps that result', async () => {
      const node = new FakeNode();
      const { reader, balanceSlots } = setup(node);
      const warnings = await withWarnings(async () => {
        const state = await reader.readQuote(chainOf(), estimateCall);
        expect(state.batchEstimate).toBe(200_000n);
        await reader.readQuote(chainOf(), estimateCall);
      });
      expect(node.batches).toHaveLength(3);
      expect(node.batches[1]?.[3]).toEqual(batchEstimateWith({ [RELAYER]: { code: DELEGATION } }));
      expect(node.batches[2]?.some(isProbeCall)).toBe(false);
      expect(balanceSlots.has(`8453:${USDC}`)).toBe(true);
      expect(balanceSlots.get(`8453:${USDC}`)).toBeNull();
      expect(warnings).toEqual([
        [`evm-relay: no balance slot of the fee token ${USDC} on chain 8453; estimates use the real balance.`]
      ]);
    });

    it.each<[string, string, (node: FakeNode) => void]>([
      [
        'a rejected request',
        'batch error',
        node => {
          node.probeFailWith = 'reject';
        }
      ],
      [
        'an HTTP error',
        'batch error',
        node => {
          node.probeFailWith = 'status';
        }
      ],
      [
        'an error item',
        'undecided result',
        node => {
          node.probeFailWith = 'item';
        }
      ],
      [
        'a rate limit of each call',
        'undecided result',
        node => {
          node.probeError = { code: -32005, message: 'request limit exceeded' };
        }
      ]
    ])(
      'estimates with no balance after %s of the probe, and probes again next time',
      async (_name, failureMode, arrange) => {
        const node = new FakeNode();
        node.balanceSlot = 9n;
        arrange(node);
        const { reader, balanceSlots } = setup(node);
        const warnings = await withWarnings(async () => {
          const state = await reader.readQuote(chainOf(), estimateCall);
          expect(state.batchEstimate).toBe(200_000n);
        });
        expect(node.batches).toHaveLength(2);
        expect(node.batches[1]?.[3]).toEqual(batchEstimateWith({ [RELAYER]: { code: DELEGATION } }));
        expect(balanceSlots.size).toBe(0);
        // The log line names only the token, chain, and failure mode: it never holds the RPC URL.
        expect(warnings).toEqual([
          [`evm-relay: the fee token balance probe failed for ${USDC} on chain 8453 (${failureMode}).`]
        ]);
        expect(String(warnings)).not.toContain(TEST_RPC_URL);

        node.probeFailWith = null;
        node.probeError = null;
        await reader.readQuote(chainOf(), estimateCall);
        expect(node.batches).toHaveLength(4);
        expect(node.batches[2]?.every(isProbeCall)).toBe(true);
        expect(balanceSlots.get(`8453:${USDC}`)).toBe(9n);
      }
    );

    it('keeps the slot cache bounded and removes the oldest entry first', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      const balanceSlots: BalanceSlots = new Map();
      for (let index = 0; index < MAX_BALANCE_SLOT_ENTRIES; index += 1) balanceSlots.set(`1:${index}`, null);
      const { reader } = setup(node, new Map(), new Map(), balanceSlots);
      await reader.readQuote(chainOf(), estimateCall);
      expect(balanceSlots.size).toBe(MAX_BALANCE_SLOT_ENTRIES);
      expect(balanceSlots.has('1:0')).toBe(false);
      expect(balanceSlots.get(`8453:${USDC}`)).toBe(9n);
    });

    it('disambiguates the true slot with SIMULATED_BALANCE + 1n when the real balance equals SIMULATED_BALANCE', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      node.unoverriddenBalance = SIMULATED_BALANCE;
      const { reader, balanceSlots } = setup(node);
      const state = await reader.readQuote(chainOf(), estimateCall);

      expect(state.batchEstimate).toBe(200_000n);
      expect(balanceSlots.get(`8453:${USDC}`)).toBe(9n);
      expect(node.batches).toHaveLength(3);
      expect(node.batches[2]?.[3]).toEqual(
        batchEstimateWith({
          [USDC]: { stateDiff: { [balanceSlotKey(RELAYER, 9n)]: SIMULATED_WORD } },
          [RELAYER]: { code: DELEGATION }
        })
      );
    });

    it('re-probes a single passive match when unknown errors occurred and refuses to cache slot 0n', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      node.unoverriddenBalance = SIMULATED_BALANCE;
      for (const candidate of BALANCE_SLOT_CANDIDATES) {
        if (candidate === 9n) node.probeSlotErrors.set(candidate, { code: -32005, message: 'request limit exceeded' });
        else if (candidate !== 0n) node.probeSlotErrors.set(candidate, { code: 3, message: 'execution reverted' });
      }
      const { reader, balanceSlots } = setup(node);
      const warnings = await withWarnings(async () => {
        const state = await reader.readQuote(chainOf(), estimateCall);
        expect(state.batchEstimate).toBe(200_000n);
      });

      expect(balanceSlots.size).toBe(0);
      expect(warnings).toEqual([
        [`evm-relay: the fee token balance probe failed for ${USDC} on chain 8453 (undecided result).`]
      ]);
      expect(node.batches.filter(batch => batch.some(isProbeCall))).toHaveLength(2);

      node.probeSlotErrors.clear();
      await reader.readQuote(chainOf(), estimateCall);
      expect(balanceSlots.get(`8453:${USDC}`)).toBe(9n);
    });

    it('re-probes and caches a true single match verified by SIMULATED_BALANCE + 1n despite unrelated unknown error', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      node.probeSlotErrors.set(3n, { code: -32005, message: 'request limit exceeded' });
      const { reader, balanceSlots } = setup(node);
      await reader.readQuote(chainOf(), estimateCall);

      expect(balanceSlots.get(`8453:${USDC}`)).toBe(9n);
      const probeBatches = node.batches.filter(batch => batch.some(isProbeCall));
      expect(probeBatches).toHaveLength(2);
      expect(probeBatches[1]).toHaveLength(1);
    });

    it('preserves first.hasUnknown across disambiguation so partial-batch errors never poison the cache with null', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      node.unoverriddenBalance = SIMULATED_BALANCE;
      node.probeSlotErrors.set(9n, { code: -32005, message: 'request limit exceeded' });
      const { reader, balanceSlots } = setup(node);
      const warnings = await withWarnings(async () => {
        await reader.readQuote(chainOf(), estimateCall);
      });

      expect(balanceSlots.size).toBe(0);
      expect(warnings).toEqual([
        [`evm-relay: the fee token balance probe failed for ${USDC} on chain 8453 (undecided result).`]
      ]);
      expect(node.batches.filter(batch => batch.some(isProbeCall))).toHaveLength(2);

      node.probeSlotErrors.clear();
      await reader.readQuote(chainOf(), estimateCall);
      expect(balanceSlots.get(`8453:${USDC}`)).toBe(9n);
    });

    it('keeps concurrent cold balance slot probes isolated per call and reuses cached slot afterward', async () => {
      const node = new FakeNode();
      node.balanceSlot = 9n;
      const { reader, balanceSlots } = setup(node);
      const [first, second] = await Promise.all([
        reader.readQuote(chainOf(), estimateCall),
        reader.readQuote(chainOf(), estimateCall)
      ]);

      expect(first.batchEstimate).toBe(200_000n);
      expect(second.batchEstimate).toBe(200_000n);
      expect(balanceSlots.get(`8453:${USDC}`)).toBe(9n);
      const coldProbeBatches = node.batches.filter(batch => batch.some(isProbeCall));
      expect(coldProbeBatches).toHaveLength(2);

      await reader.readQuote(chainOf(), estimateCall);
      expect(node.batches.filter(batch => batch.some(isProbeCall))).toHaveLength(2);
    });

    it('caches null when unrelated candidate slots revert and no slot matches', async () => {
      const node = new FakeNode();
      node.probeSlotError = { slot: 3n, error: { code: 3, message: 'execution reverted' } };
      const { reader, balanceSlots } = setup(node);
      const warnings = await withWarnings(async () => {
        await reader.readQuote(chainOf(), estimateCall);
        await reader.readQuote(chainOf(), estimateCall);
      });

      expect(balanceSlots.has(`8453:${USDC}`)).toBe(true);
      expect(balanceSlots.get(`8453:${USDC}`)).toBeNull();
      const probeBatches = node.batches.filter(batch => batch.some(isProbeCall));
      expect(probeBatches).toHaveLength(1);
      expect(warnings).toEqual([
        [`evm-relay: no balance slot of the fee token ${USDC} on chain 8453; estimates use the real balance.`]
      ]);
    });
  });

  it('maps a revert of the calibration batch to ChainIntegrityError', async () => {
    const node = new FakeNode();
    node.estimateError = { code: 3, message: 'execution reverted' };
    await expect(setup(node).reader.readQuote(chainOf(), quoteCall)).rejects.toBeInstanceOf(ChainIntegrityError);
  });

  it.each([
    ['a node error of an estimate', { code: -32602, message: 'too many arguments, want at most 2' }],
    ['a rate limit of an estimate', { code: -32005, message: 'request limit exceeded' }]
  ])('maps %s to RpcUnavailableError: a node without state overrides in eth_estimateGas', async (_name, error) => {
    const node = new FakeNode();
    node.selfEstimateError = error;
    await expect(setup(node).reader.readQuote(chainOf(), quoteCall)).rejects.toBeInstanceOf(RpcUnavailableError);
  });

  // The message reaches the quote route's log line: it names the call that failed, never a revert that the read took.
  it.each<[string, (node: FakeNode) => void, string]>([
    [
      'a decimals() result that is not hex, with a batch that reverts',
      node => {
        node.selfEstimateError = { code: 3, message: 'execution reverted' };
        node.decimals = null;
      },
      'quote batch result 9 (decimals): invalid result'
    ],
    [
      'a rate limit of the calibration self estimate',
      node => {
        node.selfEstimateAccount = CALIBRATION_ADDRESS;
        node.selfEstimateError = { code: -32005, message: 'request limit exceeded' };
      },
      'quote batch result 4 (calibration self estimate): RPC error -32005'
    ]
  ])('names the failing call of %s', async (_name, arrange, message) => {
    const node = new FakeNode();
    arrange(node);
    const error = await setup(node)
      .reader.readQuote(chainOf(), quoteCall)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect(error).toHaveProperty('message', message);
  });

  // The message reaches a log line (routes/quote.ts), so it must never hold the RPC URL, which is a secret.
  it.each(FAILURES)('maps an RPC failure (%s) to RpcUnavailableError with no secret in its message', async failWith => {
    const node = new FakeNode();
    node.failWith = failWith;
    const error = await setup(node)
      .reader.readQuote(chainOf(), quoteCall)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect(String(error)).not.toContain(TEST_RPC_URL);
    expect(String(error)).not.toContain('secret');
  });
});

describe('broadcastTransaction', () => {
  it('sends the signed bytes and treats "already known" as a success', async () => {
    const node = new FakeNode();
    await expect(broadcastTransaction(ENV, 8453, RAW, node.fetcher)).resolves.toBe('accepted');
    node.sendError = { code: -32000, message: 'already known' };
    await expect(broadcastTransaction(ENV, 8453, RAW, node.fetcher)).resolves.toBe('accepted');
    node.sendError = { code: -32010, message: 'AlreadyKnown' };
    await expect(broadcastTransaction(ENV, 8453, RAW, node.fetcher)).resolves.toBe('accepted');
    expect(node.batches).toHaveLength(3);
    expect(node.batches[0]).toEqual([{ method: 'eth_sendRawTransaction', params: [RAW] }]);
  });

  it.each(['nonce too low: next nonce 6, tx nonce 5', 'NONCE_TOO_LOW', 'OldNonce'])(
    'reads "%s" as a nonce that a mined transaction holds',
    async message => {
      const node = new FakeNode();
      node.sendError = { code: -32000, message };
      await expect(broadcastTransaction(ENV, 8453, RAW, node.fetcher)).resolves.toBe('nonce_used');
    }
  );

  it('fails without the URL or the bytes in the error', async () => {
    const node = new FakeNode();
    node.sendError = { code: -32000, message: `insufficient funds for gas ${RAW}` };
    const error = await broadcastTransaction(ENV, 8453, RAW, node.fetcher).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect(String(error)).not.toContain('secret');
    expect(String(error)).not.toContain(RAW);
    await expect(broadcastTransaction({}, 8453, RAW, node.fetcher)).rejects.toBeInstanceOf(RpcUnavailableError);
  });
});

describe('readReceipts', () => {
  const MINED: Hex = `0x${'01'.repeat(32)}`;
  const REVERTED: Hex = `0x${'02'.repeat(32)}`;
  const WAITING: Hex = `0x${'03'.repeat(32)}`;

  it('reads every hash in one batch, in hash order', async () => {
    const node = new FakeNode();
    node.receipts.set(MINED, { transactionHash: MINED, status: '0x1' });
    node.receipts.set(REVERTED, { transactionHash: REVERTED, status: '0x0' });
    await expect(readReceipts(ENV, 8453, [MINED, WAITING, REVERTED], node.fetcher)).resolves.toEqual([
      'success',
      null,
      'reverted'
    ]);
    expect(node.batches).toEqual([
      [MINED, WAITING, REVERTED].map(hash => ({ method: 'eth_getTransactionReceipt', params: [hash] }))
    ]);
  });

  it('sends nothing for no hash', async () => {
    const node = new FakeNode();
    await expect(readReceipts(ENV, 8453, [], node.fetcher)).resolves.toEqual([]);
    expect(node.batches).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['a receipt without a status', { transactionHash: MINED }],
    ['a receipt that is not an object', '0x1']
  ])('reads %s as an RPC failure', async (_name, receipt) => {
    const node = new FakeNode();
    node.receipts.set(MINED, receipt);
    await expect(readReceipts(ENV, 8453, [MINED], node.fetcher)).rejects.toBeInstanceOf(RpcUnavailableError);
  });

  it.each(FAILURES)('maps an RPC failure (%s) to RpcUnavailableError', async failWith => {
    const node = new FakeNode();
    node.failWith = failWith;
    await expect(readReceipts(ENV, 8453, [MINED], node.fetcher)).rejects.toBeInstanceOf(RpcUnavailableError);
  });
});

describe('readFees', () => {
  it('reads the next base fee and the priority fee in one batch', async () => {
    const node = new FakeNode();
    await expect(readFees(ENV, 8453, node.fetcher)).resolves.toEqual({
      baseFee: 2_000_000_000n,
      priorityFee: 100_000_000n
    });
    expect(node.batches).toEqual([
      [
        { method: 'eth_feeHistory', params: ['0x1', 'latest', []] },
        { method: 'eth_maxPriorityFeePerGas', params: [] }
      ]
    ]);
  });

  it('fails when the chain has no RPC URL', async () => {
    await expect(readFees({}, 8453, new FakeNode().fetcher)).rejects.toBeInstanceOf(RpcUnavailableError);
  });

  it.each([429, 503])('cancels response.body on HTTP %i before throwing RpcUnavailableError', async status => {
    const cancel = jest.fn(async () => undefined);
    const fetcher: Fetcher = async () => {
      const response = new Response('rate limited', { status });
      Object.defineProperty(response, 'body', { value: { cancel } });
      return response;
    };
    await expect(readFees(ENV, 8453, fetcher)).rejects.toBeInstanceOf(RpcUnavailableError);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
