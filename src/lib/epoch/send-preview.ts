import { isAddress } from 'viem';

import { getEVMToMidenSendQuote } from './bridge';
import { getEpochSdk } from './sdk';
import type { EVMToMidenSendParams } from './types';

/**
 * What a relay deposit through Epoch would deliver on Miden (base units), to show next to the other routes. It keeps
 * nothing: the quote that a deposit signs is the store's (`quoteEVMToMidenSend`).
 */
export async function previewRelaySendQuote(params: EVMToMidenSendParams): Promise<bigint> {
  const account = params.evmSourceAddress;
  if (!isAddress(account, { strict: false })) throw new Error('The Epoch preview has no source address');
  const sdk = await getEpochSdk({ chainId: params.sourceChainId, account });
  if (!sdk) throw new Error('The relay does not serve this chain');
  const quote = await getEVMToMidenSendQuote(sdk, params, account);
  return BigInt(quote.params.minTokenOut);
}
