// The simulation of stored relays before the Sender signs them again: `eth_estimateGas` on the latest state, with the
// caller, the calldata, the gas limit and the EIP-7702 authorization of each real transaction. A call that depends on
// time (for example a fee quote inside the batch) can pass at the submit and revert some minutes later. This file never
// logs: the calldata holds the user's signature, and the RPC URL is a secret.
import { numberToHex, type SignedAuthorizationList } from 'viem';

import { authorizationRpcOf, defaultFetcher, gasEstimateOf, senderBatch, type Fetcher } from './chain';
import type { Hex } from './parse';
import type { Env } from './types';

/** The transaction to simulate, as the relayer signed it. */
export interface RetryCall {
  /** The relayer. */
  from: Hex;
  to: Hex;
  data: Hex;
  /** In wei. Only a gas bridge has a value: without it, its simulation can revert and the Sender would cancel it. */
  value: bigint;
  /** The gas limit of the signed transaction. A call that needs more gas counts as a revert. */
  gas: bigint;
  /** Not null for a type 4 transaction. */
  authorizationList: SignedAuthorizationList | null;
}

/** `unknown`: the RPC gave no answer, or an answer that is not a result and not a clear execution revert. */
export type RetrySimulation = 'succeeds' | 'reverts' | 'unknown';

/** Maximum number of `eth_estimateGas` calls sent in one JSON-RPC batch. */
export const SIMULATE_BATCH_SIZE = 10;

/**
 * The `eth_estimateGas` transaction. It has no fee fields: with them, a node also checks the balance of the relayer,
 * and a low balance would look like a revert of the batch.
 */
function transactionOf({ from, to, data, value, gas, authorizationList }: RetryCall): Record<string, unknown> {
  const transaction: Record<string, unknown> = {
    from,
    to,
    data,
    value: numberToHex(value),
    gas: numberToHex(gas)
  };
  if (authorizationList === null) return transaction;
  return { ...transaction, authorizationList: authorizationList.map(authorizationRpcOf) };
}

/** Simulate calls on the latest state in sequential JSON-RPC batches. Never throws; failed chunks yield `unknown`. */
export async function simulateRetries(
  env: Env,
  chainId: number,
  calls: readonly RetryCall[],
  fetcher: Fetcher = defaultFetcher
): Promise<RetrySimulation[]> {
  const results: RetrySimulation[] = [];
  for (let start = 0; start < calls.length; start += SIMULATE_BATCH_SIZE) {
    const chunk = calls.slice(start, start + SIMULATE_BATCH_SIZE);
    try {
      const outcomes = await senderBatch(
        env,
        chainId,
        chunk.map(call => ({ method: 'eth_estimateGas', params: [transactionOf(call), 'latest'] })),
        fetcher
      );
      for (let index = 0; index < chunk.length; index += 1) {
        try {
          results.push(gasEstimateOf(outcomes[index]) === null ? 'reverts' : 'succeeds');
        } catch {
          results.push('unknown');
        }
      }
    } catch {
      results.push(...chunk.map((): RetrySimulation => 'unknown'));
    }
  }
  return results;
}

/** Simulate one call on the latest state of the chain. It never throws: each failure is `unknown`. */
export async function simulateRetry(
  env: Env,
  chainId: number,
  call: RetryCall,
  fetcher: Fetcher = defaultFetcher
): Promise<RetrySimulation> {
  const [result] = await simulateRetries(env, chainId, [call], fetcher);
  return result ?? 'unknown';
}
