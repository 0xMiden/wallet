// The simulation of a stored relay before the Sender signs it again: `eth_estimateGas` on the latest state, with the
// caller, the calldata, the gas limit and the EIP-7702 authorization of the real transaction. A call that depends on
// time (for example a fee quote inside the batch) can pass at the submit and revert some minutes later. This file never
// logs: the calldata holds the user's signature, and the RPC URL is a secret.
import { hexToBigInt, isHex, numberToHex, type SignedAuthorizationList } from 'viem';

import { isRpcRevertError } from './balance-override';
import { RPC_TIMEOUT_MS, type Fetcher } from './chain';
import { isRecord } from './http';
import type { Hex } from './parse';
import { rpcUrlOf } from './secrets';
import type { Env } from './types';

/** The transaction to simulate, as the relayer signed it. */
export interface RetryCall {
  /** The relayer. */
  from: Hex;
  to: Hex;
  data: Hex;
  value: bigint;
  /** The gas limit of the signed transaction. A call that needs more gas counts as a revert. */
  gas: bigint;
  /** Not null for a type 4 transaction. */
  authorizationList: SignedAuthorizationList | null;
}

/** `unknown`: the RPC gave no answer, or an answer that is not a result and not a clear execution revert. */
export type RetrySimulation = 'succeeds' | 'reverts' | 'unknown';

const defaultFetcher: Fetcher = (url, init) => fetch(url, init);

/**
 * The `eth_estimateGas` transaction. It has no fee fields: with them, a node also checks the balance of the relayer,
 * and a low balance would look like a revert of the batch.
 */
function transactionOf({ from, to, data, value, gas, authorizationList }: RetryCall): Record<string, unknown> {
  const transaction = { from, to, data, value: numberToHex(value), gas: numberToHex(gas) };
  if (authorizationList === null) return transaction;
  return {
    ...transaction,
    // The RPC reads the signature values as quantities. Remove leading zeros.
    authorizationList: authorizationList.map(({ address, chainId, nonce, r, s, yParity }) => {
      if (yParity === undefined) throw new Error('The authorization has no yParity.');
      return {
        address,
        chainId: numberToHex(chainId),
        nonce: numberToHex(nonce),
        r: numberToHex(hexToBigInt(r)),
        s: numberToHex(hexToBigInt(s)),
        yParity: numberToHex(yParity)
      };
    })
  };
}

/** The verdict of the JSON-RPC answer to the one call. */
function verdictOf(payload: unknown): RetrySimulation {
  const answer: unknown = Array.isArray(payload) ? payload[0] : null;
  if (!isRecord(answer)) return 'unknown';
  const { result, error } = answer;
  if (isHex(result)) return 'succeeds';
  if (!isRecord(error) || typeof error.code !== 'number') return 'unknown';
  const message = typeof error.message === 'string' ? error.message : '';
  return isRpcRevertError({ code: error.code, message }) ? 'reverts' : 'unknown';
}

/** Simulate the call on the latest state of the chain. It never throws: each failure is `unknown`. */
export async function simulateRetry(
  env: Env,
  chainId: number,
  call: RetryCall,
  fetcher: Fetcher = defaultFetcher
): Promise<RetrySimulation> {
  const url = rpcUrlOf(env, chainId);
  if (url === null) return 'unknown';
  try {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 0, method: 'eth_estimateGas', params: [transactionOf(call), 'latest'] }
      ]),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
    });
    return response.ok ? verdictOf(await response.json()) : 'unknown';
  } catch {
    return 'unknown';
  }
}
