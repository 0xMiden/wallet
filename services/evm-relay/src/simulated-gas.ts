// The gas that the fee of a quote pays for. `eth_estimateGas` gives the smallest gas LIMIT at which a batch passes. That
// is up to 28 % more than the gas that a Circle deposit uses, because of storage refunds and the 63/64 rule of nested
// calls. `eth_simulateV1` runs the batch and gives the gas that it USES, as the receipt does. quote-gas.ts still gives
// the gas of the answer and of the signed quote: the relay route checks a limit, so it needs the estimate.
//
// The method is the one of quote-gas.ts: the unsigned batch as the address itself, plus what the signed path adds. One
// `eth_simulateV1` runs the batch, the empty calibration batch as a self-call and the empty calibration batch signed.
// A second one runs the signed calibration batch with its EIP-7702 authorization. An Arbitrum chain also reads the L1
// data part from its NodeInterface: the simulation does not have it, and the receipt does.
//
// Nothing here can fail a quote: each problem gives null, and the fee then pays for the gas of the quote.
import { concat, decodeFunctionResult, encodeFunctionData, isHex, parseAbi } from 'viem';

import type { StorageOverride } from './balance-override';
import type { QuoteCall, RpcCall, RpcOutcome } from './chain';
import type { ChainConfig, Hex } from './config';
import { isRecord } from './http';
import { caliburDelegationCode } from '../../../src/lib/evm-relay/batch';

/** Arbitrum One and Robinhood. Their gas has an L1 data part (`gasUsedForL1`). */
export const ARBITRUM_CHAIN_IDS: ReadonlySet<number> = new Set([42161, 4663]);
export const ARBITRUM_NODE_INTERFACE: Hex = '0x00000000000000000000000000000000000000c8';
export const ARBITRUM_NODE_INTERFACE_ABI = parseAbi([
  'function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)'
]);

/** The base cost of each transaction. A simulation that gives less is wrong. */
const MIN_TRANSACTION_GAS = 21_000n;
/**
 * What the signed path adds for each call of the batch (its EIP-712 hash), and for each 2 bytes of the self-call
 * calldata (the hash and one more copy into memory). The empty calibration batch has neither. The README (Charged gas)
 * gives the source of these constants.
 */
export const SIGNED_GAS_PER_CALL = 1_650n;
export const BYTES_PER_SIGNED_GAS = 2n;
/** The authorization of an empty account (`PER_EMPTY_ACCOUNT_COST` of EIP-7702), when its simulation gives no gas. */
export const AUTHORIZATION_GAS = 25_000n;
/** The calibration batch writes the nonce slot for the first time. A write after that costs this much less. */
export const LATER_NONCE_WRITE_SAVING = 17_000n;
/**
 * A flat margin. In the self-call the address is `tx.origin`, but in a relay the relayer is, and a contract can do more
 * checks when `tx.origin` is not its caller: 7,119 gas on a real Ethereum deposit.
 */
export const ORIGIN_MARGIN_GAS = 8_000n;
/**
 * The least part of the quote gas that the fee pays for. The quote does not bind the calls, and the relay route takes
 * a batch up to `maxGasForQuote(quote gas)`. A call can need a high gas limit and use almost no gas (a check of
 * `gasleft()`). With no lower limit, a caller could thus get a quote for a high gas and pay for a low one, then relay
 * other calls that use all of it. The measured Circle deposits use 78 % or more of their quote gas.
 */
export const MIN_CHARGED_PERCENT = 70n;

/** The gas of the simulations of one quote, in the units of a receipt. */
export interface SimulatedGas {
  /** The batch as the address itself. */
  batch: bigint;
  /** What the signed path adds to an empty batch, with the authorization when the relay will carry one. */
  overhead: bigint;
  /** The L1 data part of an Arbitrum chain. 0 on every other chain. */
  l1: bigint;
}

/** What the relay transaction will be, from the reads of the same quote. */
export interface SimulatedRelay {
  authorization: boolean;
  /** `getSeq` of the address. 0: the relay writes the nonce slot for the first time. */
  sequence: bigint;
}

export interface SimulationInput {
  chain: ChainConfig;
  call: QuoteCall;
  /** The simulated fee token balance of an estimate. */
  storage: StorageOverride;
  /** The signed calibration transaction with the authorization, as its `eth_estimateGas` has it. */
  authorized: Record<string, unknown>;
}

function simulate(calls: Record<string, unknown>[], stateOverrides: Record<string, unknown> = {}): RpcCall {
  return { method: 'eth_simulateV1', params: [{ blockStateCalls: [{ stateOverrides, calls }] }, 'latest'] };
}

function l1Call(call: QuoteCall): RpcCall {
  const { address, authorization } = call.calibration;
  const signed = call.l1FeeData ?? call.data;
  // The NodeInterface takes no authorization list. 104 bytes that do not compress stand for it (a real one: about 110).
  const data =
    call.authorization === false ? signed : concat([signed, authorization.r, authorization.s, address, call.relayer]);
  return {
    method: 'eth_call',
    params: [
      {
        to: ARBITRUM_NODE_INTERFACE,
        data: encodeFunctionData({
          abi: ARBITRUM_NODE_INTERFACE_ABI,
          functionName: 'gasEstimateL1Component',
          args: [call.evmAddress, false, data]
        })
      },
      'latest'
    ]
  };
}

/** The simulation calls of a quote, for the end of its JSON-RPC batch. `simulatedGasOf` reads their outcomes. */
export function simulationCalls({ chain, call, storage, authorized }: SimulationInput): RpcCall[] {
  const { address, selfData, signedData } = call.calibration;
  const account = call.simulateAs ?? call.evmAddress;
  const delegation = { code: caliburDelegationCode(chain.calibur) };
  const main = simulate(
    [
      { from: account, to: account, data: call.data, value: '0x0' },
      { from: address, to: address, data: selfData, value: '0x0' },
      { from: call.relayer, to: address, data: signedData, value: '0x0' }
    ],
    { ...storage, [account]: delegation, [address]: delegation }
  );
  return [
    main,
    ...(ARBITRUM_CHAIN_IDS.has(chain.chainId) ? [l1Call(call)] : []),
    ...(call.authorization === false ? [] : [simulate([authorized])])
  ];
}

/** The gas that each of the `count` calls of a simulation used. Null when a call reverts or the answer is not valid. */
function gasUsedOf(outcome: RpcOutcome | undefined, count: number): bigint[] | null {
  if (outcome === undefined || !('result' in outcome) || !Array.isArray(outcome.result)) return null;
  const block: unknown = outcome.result[0];
  if (!isRecord(block) || !Array.isArray(block.calls) || block.calls.length !== count) return null;
  const used = block.calls.flatMap((call: unknown) => {
    if (!isRecord(call) || call.status !== '0x1' || typeof call.gasUsed !== 'string') return [];
    if (!/^0x[0-9a-f]{1,16}$/i.test(call.gasUsed)) return [];
    const gas = BigInt(call.gasUsed);
    return gas < MIN_TRANSACTION_GAS ? [] : [gas];
  });
  return used.length === count ? used : null;
}

function l1GasOf(outcome: RpcOutcome | undefined): bigint | null {
  if (outcome === undefined || !('result' in outcome) || !isHex(outcome.result)) return null;
  try {
    const [gas] = decodeFunctionResult({
      abi: ARBITRUM_NODE_INTERFACE_ABI,
      functionName: 'gasEstimateL1Component',
      data: outcome.result
    });
    return gas;
  } catch {
    return null;
  }
}

/** Read the outcomes of `simulationCalls`, in the same order. Null when one that the fee needs is not there. */
export function simulatedGasOf(
  chainId: number,
  outcomes: readonly RpcOutcome[],
  { authorization, sequence }: SimulatedRelay
): SimulatedGas | null {
  const arbitrum = ARBITRUM_CHAIN_IDS.has(chainId);
  const l1 = arbitrum ? l1GasOf(outcomes[1]) : 0n;
  const main = gasUsedOf(outcomes[0], 3);
  if (main === null || l1 === null) return null;
  const [batch, self, signed] = main;
  if (batch === undefined || self === undefined || signed === undefined) return null;
  let overhead = signed - self;
  if (sequence > 0n) overhead -= LATER_NONCE_WRITE_SAVING;
  if (overhead <= 0n) return null;
  if (authorization) {
    const authorized = gasUsedOf(outcomes[arbitrum ? 2 : 1], 1)?.[0];
    overhead += authorized !== undefined && authorized > signed ? authorized - signed : AUTHORIZATION_GAS;
  }
  return { batch, overhead, l1 };
}

/** True when the node does not know `eth_simulateV1`. Another error can come from the calls of one caller. */
export function isSimulationUnsupported(outcome: RpcOutcome | undefined): boolean {
  if (outcome === undefined || !('error' in outcome)) return false;
  const { code, message } = outcome.error;
  switch (code) {
    // -32601: method not found. -32004: method not supported (EIP-1474).
    case -32601:
    case -32004:
      return true;
    default:
      return /method .*(not found|not supported|not available|does not exist)|unsupported method/i.test(message);
  }
}

export interface ChargedGasInput {
  /** The gas of the quote (`quoteGasOf`). */
  quoteGas: bigint;
  simulated: SimulatedGas | null;
  /** The number of calls of the batch, the fee call included. */
  calls: number;
  /** The byte length of the self-call calldata. */
  dataBytes: number;
}

/**
 * The gas that the fee pays for: the simulated gas and the margin, at most the gas of the quote and at least
 * MIN_CHARGED_PERCENT of it. With no simulation it is the gas of the quote. POST /v1/estimate and POST /v1/quote both
 * use this rule.
 */
export function chargedGasOf({ quoteGas, simulated, calls, dataBytes }: ChargedGasInput): bigint {
  if (simulated === null) return quoteGas;
  const used =
    simulated.batch +
    simulated.overhead +
    simulated.l1 +
    SIGNED_GAS_PER_CALL * BigInt(calls) +
    BigInt(dataBytes) / BYTES_PER_SIGNED_GAS +
    ORIGIN_MARGIN_GAS;
  const least = (quoteGas * MIN_CHARGED_PERCENT + 99n) / 100n;
  if (used < least) return least;
  return used < quoteGas ? used : quoteGas;
}
