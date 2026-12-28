// The simulation of a stored relay before the Sender signs it again: `eth_estimateGas` on the latest state, with the
// caller, the calldata, the gas limit and the EIP-7702 authorization of the real transaction. A call that depends on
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
  /** The gas limit of the signed transaction. A call that needs more gas counts as a revert. */
  gas: bigint;
  /** Not null for a type 4 transaction. */
  authorizationList: SignedAuthorizationList | null;
}

/** `unknown`: the RPC gave no answer, or an answer that is not a result and not a clear execution revert. */
export type RetrySimulation = 'succeeds' | 'reverts' | 'unknown';

/**
 * The `eth_estimateGas` transaction. It has no fee fields: with them, a node also checks the balance of the relayer,
 * and a low balance would look like a revert of the batch.
 */
function transactionOf({ from, to, data, gas, authorizationList }: RetryCall): Record<string, unknown> {
  const transaction: Record<string, unknown> = { from, to, data, value: '0x0', gas: numberToHex(gas) };
  if (authorizationList === null) return transaction;
  return { ...transaction, authorizationList: authorizationList.map(authorizationRpcOf) };
}

/** Simulate the call on the latest state of the chain. It never throws: each failure is `unknown`. */
export async function simulateRetry(
  env: Env,
  chainId: number,
  call: RetryCall,
  fetcher: Fetcher = defaultFetcher
): Promise<RetrySimulation> {
  try {
    const [outcome] = await senderBatch(
      env,
      chainId,
      [{ method: 'eth_estimateGas', params: [transactionOf(call), 'latest'] }],
      fetcher
    );
    return gasEstimateOf(outcome) === null ? 'reverts' : 'succeeds';
  } catch {
    return 'unknown';
  }
}
