/**
 * The wallet's own USD price of a relay fee token. The relay service gives no value here: the wallet checks the fee
 * of a quote against its USD fee limit with this price.
 */
import type { Address } from 'viem';

import { type EvmPriceSymbolMissReason, resolveEvmPriceSymbol } from 'lib/prices/evm';
import { getPriceMicro } from 'lib/prices/usd';

export type RelayFeeTokenPriceResult =
  | { ok: true; priceMicroUsd: bigint }
  | { ok: false; cause: EvmPriceSymbolMissReason | 'price_missing' };

/**
 * The price of one whole `token` on `chainId` in micro-dollars, from the wallet's price feed (Binance, then Kraken),
 * or a closed cause when the config does not resolve the token or no fresh price is available.
 */
export async function readRelayFeeTokenPriceMicroUsd(
  chainId: number,
  token: Address
): Promise<RelayFeeTokenPriceResult> {
  const resolved = resolveEvmPriceSymbol(chainId, token);
  if (!resolved.ok) return { ok: false, cause: resolved.reason };
  const priceMicroUsd = await getPriceMicro(resolved.symbol);
  return priceMicroUsd === undefined ? { ok: false, cause: 'price_missing' } : { ok: true, priceMicroUsd };
}

/**
 * The price of one whole `token` on `chainId` in micro-dollars, from the wallet's price feed (Binance, then Kraken).
 * The zero address is the native coin. The token is found by its chain and contract in the wallet config, never by a
 * symbol that it claims. Undefined when the config does not name the token, or when no fresh price is available.
 */
export async function relayFeeTokenPriceMicroUsd(chainId: number, token: Address): Promise<bigint | undefined> {
  const result = await readRelayFeeTokenPriceMicroUsd(chainId, token);
  return result.ok ? result.priceMicroUsd : undefined;
}
