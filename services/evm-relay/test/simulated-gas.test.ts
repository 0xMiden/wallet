/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { decodeFunctionData, encodeFunctionResult, numberToHex, type Hex } from 'viem';

import { TARGET, TEST_EXECUTOR, USDC, chainEntry, relayConfigOf } from './harness';
import type { QuoteCall, RpcOutcome } from '../src/chain';
import { parseRelayConfig, type ChainConfig } from '../src/config';
import { isRecord } from '../src/http';
import { calibrationFor } from '../src/quote-gas';
import {
  ARBITRUM_NODE_INTERFACE,
  ARBITRUM_NODE_INTERFACE_ABI,
  MIN_CHARGED_PERCENT,
  ORIGIN_MARGIN_GAS,
  SIGNED_GAS_PER_CALL,
  chargedGasOf,
  isSimulationUnsupported,
  simulatedGasOf,
  simulationCalls
} from '../src/simulated-gas';

const EVM: Hex = `0x${'12'.repeat(20)}`;
const SIGNED_DATA: Hex = '0xc3c16ee4aabb';
const CHAINS = [1, 137, 4663, 5042, 8453, 42161];
const CONFIG = relayConfigOf(Object.fromEntries(CHAINS.map(chainId => [chainId, chainEntry()])));

function chainOf(chainId: number): ChainConfig {
  const chain = parseRelayConfig(CONFIG, 'deduct', CHAINS).chains.get(chainId);
  if (chain === undefined) throw new Error('The test chain did not parse');
  return chain;
}

async function callsOf(chainId: number, extra: Partial<QuoteCall> = {}) {
  const chain = chainOf(chainId);
  const calibration = await calibrationFor(chain, TEST_EXECUTOR);
  const call: QuoteCall = {
    evmAddress: EVM,
    relayer: TEST_EXECUTOR,
    data: '0x99e1d016',
    l1FeeData: SIGNED_DATA,
    feeToken: USDC,
    calibration,
    ...extra
  };
  return { calibration, calls: simulationCalls({ chain, call, storage: {}, authorized: { to: TARGET } }) };
}

/** The outcome of a simulation whose calls pass with these gas values. */
function passed(...gas: bigint[]): RpcOutcome {
  return { result: [{ calls: gas.map(used => ({ status: '0x1', gasUsed: numberToHex(used) })) }] };
}

function l1Outcome(gas: bigint): RpcOutcome {
  const result = encodeFunctionResult({
    abi: ARBITRUM_NODE_INTERFACE_ABI,
    functionName: 'gasEstimateL1Component',
    result: [gas, 20_000_000n, 1n]
  });
  return { result };
}

const MAIN = passed(400_000n, 24_000n, 61_000n);
const AUTHORIZED = passed(86_000n);

describe('simulationCalls', () => {
  it.each([42161, 4663])('reads the L1 part of the signed calldata on chain %i', async chainId => {
    const { calls, calibration } = await callsOf(chainId);
    expect(calls.map(call => call.method)).toEqual(['eth_simulateV1', 'eth_call', 'eth_simulateV1']);
    const read = calls[1]?.params[0];
    if (!isRecord(read)) throw new Error('No L1 read');
    expect(read.to).toBe(ARBITRUM_NODE_INTERFACE);
    const { args } = decodeFunctionData({ abi: ARBITRUM_NODE_INTERFACE_ABI, data: `0x${String(read.data).slice(2)}` });
    // The authorization has no field in the NodeInterface: 104 bytes at the end of the data stand for it.
    const { r, s } = calibration.authorization;
    const tail = [r, s, calibration.address, TEST_EXECUTOR].map(part => part.slice(2)).join('');
    expect(tail).toHaveLength(208);
    expect(args.map(String).map(text => text.toLowerCase())).toEqual([EVM, 'false', `${SIGNED_DATA}${tail}`]);
  });

  it.each([1, 137, 5042, 8453])('reads no L1 part on chain %i', async chainId => {
    const { calls } = await callsOf(chainId);
    expect(calls.map(call => call.method)).toEqual(['eth_simulateV1', 'eth_simulateV1']);
  });

  it('leaves the authorization out when the relay will not carry one', async () => {
    const { calls } = await callsOf(42161, { authorization: false });
    expect(calls.map(call => call.method)).toEqual(['eth_simulateV1', 'eth_call']);
    const read = calls[1]?.params[0];
    if (!isRecord(read)) throw new Error('No L1 read');
    const { args } = decodeFunctionData({ abi: ARBITRUM_NODE_INTERFACE_ABI, data: `0x${String(read.data).slice(2)}` });
    expect(args[2]).toBe(SIGNED_DATA);
  });
});

describe('simulatedGasOf', () => {
  it('has the first nonce write at sequence 0, and takes 17000 off after it', () => {
    const relay = { authorization: false };
    expect(simulatedGasOf(1, [MAIN], { ...relay, sequence: 0n })).toEqual({
      batch: 400_000n,
      overhead: 61_000n - 24_000n,
      l1: 0n
    });
    expect(simulatedGasOf(1, [MAIN], { ...relay, sequence: 3n })?.overhead).toBe(61_000n - 24_000n - 17_000n);
  });

  it('adds the authorization only when the relay carries one', () => {
    const outcomes = [MAIN, AUTHORIZED];
    expect(simulatedGasOf(1, outcomes, { authorization: true, sequence: 0n })?.overhead).toBe(86_000n - 24_000n);
    expect(simulatedGasOf(1, outcomes, { authorization: false, sequence: 0n })?.overhead).toBe(61_000n - 24_000n);
  });

  it.each([42161, 4663])('adds the L1 part on chain %i', chainId => {
    const outcomes = [MAIN, l1Outcome(3_204n), AUTHORIZED];
    expect(simulatedGasOf(chainId, outcomes, { authorization: true, sequence: 0n })).toEqual({
      batch: 400_000n,
      overhead: 86_000n - 24_000n,
      l1: 3_204n
    });
  });

  const error: RpcOutcome = { error: { code: -32000, message: 'failed' } };
  const reverted: RpcOutcome = {
    result: [{ calls: [24_000n, 24_000n, 61_000n].map(gas => ({ status: '0x0', gasUsed: numberToHex(gas) })) }]
  };

  it.each<[string, RpcOutcome]>([
    ['fails', error],
    ['costs nothing', passed(61_000n)]
  ])('uses 25000 for the authorization when its simulation %s', (_name, authorized) => {
    const relay = { authorization: true, sequence: 0n };
    expect(simulatedGasOf(1, [MAIN, authorized], relay)?.overhead).toBe(61_000n - 24_000n + 25_000n);
  });

  it.each<[string, number, RpcOutcome[]]>([
    ['no answer', 1, []],
    ['an error', 1, [error, AUTHORIZED]],
    ['a revert', 1, [reverted, AUTHORIZED]],
    ['too few calls', 1, [passed(400_000n), AUTHORIZED]],
    ['a gas below 21000', 1, [passed(400_000n, 0n, 61_000n), AUTHORIZED]],
    ['a gas that is not hex', 1, [{ result: [{ calls: [{ status: '0x1', gasUsed: 5 }] }] }, AUTHORIZED]],
    ['a result that is not a list', 1, [{ result: { calls: [] } }, AUTHORIZED]],
    ['a null result', 1, [{ result: null }, AUTHORIZED]],
    ['an error of the L1 read', 42161, [MAIN, error, AUTHORIZED]],
    ['an empty L1 read', 42161, [MAIN, { result: '0x' }, AUTHORIZED]]
  ])('gives null for %s', (_name, chainId, outcomes) => {
    expect(simulatedGasOf(chainId, outcomes, { authorization: true, sequence: 0n })).toBeNull();
  });
});

describe('isSimulationUnsupported', () => {
  it.each<[string, RpcOutcome | undefined, boolean]>([
    ['method not found', { error: { code: -32601, message: 'no' } }, true],
    ['method not supported', { error: { code: -32004, message: 'no' } }, true],
    ['a message of the same meaning', { error: { code: -32000, message: 'Unsupported method: eth_simulateV1' } }, true],
    ['another error', { error: { code: -32000, message: 'execution timeout' } }, false],
    ['a result', { result: [] }, false],
    ['no answer', undefined, false]
  ])('reads %s', (_name, outcome, unsupported) => {
    expect(isSimulationUnsupported(outcome)).toBe(unsupported);
  });
});

describe('chargedGasOf', () => {
  const simulated = { batch: 400_000n, overhead: 62_000n, l1: 3_000n };
  const size = { calls: 3, dataBytes: 1_600 };
  const used = 465_000n + 3n * SIGNED_GAS_PER_CALL + 800n + ORIGIN_MARGIN_GAS;

  it('is the simulated gas with the cost of the signed path for each call and for the data, and the margin', () => {
    expect(chargedGasOf({ quoteGas: 600_000n, simulated, ...size })).toBe(used);
  });

  // The Circle deposit 0xf9dfbfea46fc69c2572d5226ad7a219b98dbb686183ce302239ed89d20c9acd7 on Ethereum. The self-call
  // with the real fee used 730901 gas, thus 49515 less than the receipt. With a fee of 1, as in a quote, it used 735677.
  it.each([730_901n, 735_677n])('covers a real Circle deposit and is at most 3 % above it (self-call %s)', batch => {
    const real = 780_416n;
    const charged = chargedGasOf({
      // The estimate of the relay is a lower bound of the gas of its quote.
      quoteGas: 936_790n,
      simulated: { batch, overhead: 36_705n, l1: 0n },
      calls: 3,
      dataBytes: 2_660
    });
    expect(charged).toBeGreaterThanOrEqual(real);
    expect(charged * 100n).toBeLessThanOrEqual(real * 103n);
  });

  it('is never above the gas of the quote', () => {
    expect(chargedGasOf({ quoteGas: used - 1n, simulated, ...size })).toBe(used - 1n);
  });

  it('is the gas of the quote with no simulation', () => {
    expect(chargedGasOf({ quoteGas: 600_000n, simulated: null, ...size })).toBe(600_000n);
  });

  it('is at least 70 % of the gas of the quote', () => {
    expect(MIN_CHARGED_PERCENT).toBe(70n);
    expect(chargedGasOf({ quoteGas: 2_000_001n, simulated, ...size })).toBe(1_400_001n);
  });
});
