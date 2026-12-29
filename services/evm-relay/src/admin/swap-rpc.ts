// Decode the JSON-RPC outcomes of the rebalance reads. The rules are those of src/chain.ts: a revert is told apart from
// an RPC failure, and an RPC failure is `502 rpc_unavailable`. The error never holds the node's message or the URL.
import { isHex } from 'viem';

import { isRpcRevertError } from '../balance-override';
import {
  gasEstimateOf,
  nextBaseFee as nextBaseFeeOf,
  priorityFeeOf,
  quantityResultOf,
  type RpcCall,
  type RpcOutcome
} from '../chain';
import { ApiError } from '../errors';
import type { Hex } from '../parse';

export function rpcUnavailable(): ApiError {
  return new ApiError(502, 'rpc_unavailable', 'The chain RPC does not answer.');
}

export function ethCall(to: Hex, data: Hex): RpcCall {
  return { method: 'eth_call', params: [{ to, data }, 'latest'] };
}

/** `eth_estimateGas` of a transaction from the relayer with no value. */
export function estimateCall(from: Hex, to: Hex, data: Hex): RpcCall {
  return { method: 'eth_estimateGas', params: [{ from, to, data, value: '0x0' }] };
}

/** The outcome of one call: hex data, `revert`, or an RPC failure that throws. */
export function callResult(outcome: RpcOutcome | undefined): Hex | 'revert' {
  if (outcome === undefined) throw rpcUnavailable();
  if ('error' in outcome) {
    if (isRpcRevertError(outcome.error)) return 'revert';
    throw rpcUnavailable();
  }
  if (!isHex(outcome.result)) throw rpcUnavailable();
  return outcome.result;
}

/** A hex quantity, for example a balance or a nonce. Any other answer is an RPC failure. */
export function quantity(outcome: RpcOutcome | undefined): bigint {
  return decoded(() => quantityResultOf(outcome));
}

/** A gas estimate, or null when the transaction reverts. */
export function gasEstimate(outcome: RpcOutcome | undefined): bigint | null {
  return decoded(() => gasEstimateOf(outcome));
}

/** The base fee of the next block. */
export function nextBaseFee(outcome: RpcOutcome | undefined): bigint {
  return decoded(() => nextBaseFeeOf(outcome));
}

/** The tip of a transaction on the chain, by the rule of src/chain.ts. */
export function priorityFee(
  chainId: number,
  history: RpcOutcome | undefined,
  suggestion: RpcOutcome | undefined
): bigint {
  return decoded(() => priorityFeeOf(chainId, history, suggestion));
}

/** Run a decode of a result. A result that does not decode is an RPC failure. */
export function decoded<T>(decode: () => T): T {
  try {
    return decode();
  } catch {
    throw rpcUnavailable();
  }
}
