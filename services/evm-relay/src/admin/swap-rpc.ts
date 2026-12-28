// Decode the JSON-RPC outcomes of the rebalance reads. The rules are those of src/chain.ts: a revert is told apart from
// an RPC failure, and an RPC failure is `502 rpc_unavailable`. The error never holds the node's message or the URL.
import { hexToBigInt, isHex } from 'viem';

import { priorityFeeOf, type RpcCall, type RpcOutcome } from '../chain';
import { ApiError } from '../errors';
import { isRecord } from '../http';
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

/** True when a JSON-RPC error says that the call reverts, not that the node failed. The rule of src/chain.ts. */
function isRevert({ code, message }: { code: number; message: string }): boolean {
  switch (code) {
    // 3: a revert with data (Geth, Besu). -32015: a VM execution error (Nethermind).
    case 3:
    case -32015:
      return true;
    default:
      return /revert|gas required exceeds/i.test(message);
  }
}

/** The outcome of one call: hex data, `revert`, or an RPC failure that throws. */
export function callResult(outcome: RpcOutcome | undefined): Hex | 'revert' {
  if (outcome === undefined) throw rpcUnavailable();
  if ('error' in outcome) {
    if (isRevert(outcome.error)) return 'revert';
    throw rpcUnavailable();
  }
  if (!isHex(outcome.result)) throw rpcUnavailable();
  return outcome.result;
}

/** A hex quantity, for example a balance or a nonce. Any other answer is an RPC failure. */
export function quantity(outcome: RpcOutcome | undefined): bigint {
  const result = callResult(outcome);
  if (result === 'revert' || result === '0x') throw rpcUnavailable();
  return hexToBigInt(result);
}

/** A gas estimate, or null when the transaction reverts. */
export function gasEstimate(outcome: RpcOutcome | undefined): bigint | null {
  const result = callResult(outcome);
  if (result === 'revert') return null;
  if (result === '0x') throw rpcUnavailable();
  return hexToBigInt(result);
}

/** The base fee of the next block: the last entry of `baseFeePerGas` in `eth_feeHistory`. */
export function nextBaseFee(outcome: RpcOutcome | undefined): bigint {
  if (outcome === undefined || !('result' in outcome) || !isRecord(outcome.result)) throw rpcUnavailable();
  const fees = outcome.result.baseFeePerGas;
  if (!Array.isArray(fees)) throw rpcUnavailable();
  const next: unknown = fees[fees.length - 1];
  if (!isHex(next)) throw rpcUnavailable();
  return hexToBigInt(next);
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
