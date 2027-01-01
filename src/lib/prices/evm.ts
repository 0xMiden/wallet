import { priceSymbolFor } from 'lib/miden/swap/tokens';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { quotedPrice, type TokenPrices } from './binance';

export type EvmPriceSymbolMissReason =
  | 'evm_chain_missing'
  | 'epoch_asset_unresolved'
  | 'agglayer_registry_not_ok'
  | 'agglayer_network_id_not_ok'
  | 'agglayer_registry_miss'
  | 'faucet_unlisted';

export type EvmPriceSymbolResult = { ok: true; symbol: string } | { ok: false; reason: EvmPriceSymbolMissReason };

/** Resolve an EVM asset by its configured chain and contract, never its claimed ticker, with a closed miss reason. */
export function resolveEvmPriceSymbol(
  chainId: number | undefined,
  address: string | undefined,
  snapshot: BridgeConfigSnapshot = getBridgeConfigSnapshot()
): EvmPriceSymbolResult {
  if (chainId === undefined || address === undefined) return { ok: false, reason: 'evm_chain_missing' };
  const contract = address.toLowerCase();
  const chain = Object.values(snapshot.config?.supportedEvmChains ?? {}).find(entry => entry.chainId === chainId);
  if (!chain) return { ok: false, reason: 'evm_chain_missing' };
  const circle = chain.bridges.usdcx?.tokens.USDC?.contractAddress;
  if (circle && circle.toLowerCase() === contract) return { ok: true, symbol: 'USDC' };
  // An Epoch token is priced as the Miden token it settles into; the route's USDC is USDC whatever it names.
  const epoch = Object.entries(chain.bridges.epoch?.tokens ?? {}).find(
    ([, token]) => token.contractAddress.toLowerCase() === contract
  );
  if (epoch) {
    const [key] = epoch;
    if (key === 'USDC') return { ok: true, symbol: 'USDC' };
    const read = snapshot.derived?.chains[chainId]?.epoch.tokens[key];
    const faucetId = read?.state === 'ok' ? read.value.midenFaucetId : undefined;
    if (faucetId === undefined) return { ok: false, reason: 'epoch_asset_unresolved' };
    const symbol = priceSymbolFor(faucetId, '');
    return symbol === undefined ? { ok: false, reason: 'faucet_unlisted' } : { ok: true, symbol };
  }
  const reads = snapshot.derived?.chains[chainId]?.agglayer;
  const tokens = reads?.tokens;
  if (tokens?.state !== 'ok') return { ok: false, reason: 'agglayer_registry_not_ok' };
  const networkId =
    contract === '0x0000000000000000000000000000000000000000'
      ? 0
      : reads?.evmNetworkId?.state === 'ok'
        ? reads.evmNetworkId.value
        : undefined;
  if (networkId === undefined) return { ok: false, reason: 'agglayer_network_id_not_ok' };
  const token = tokens.value.find(
    entry => entry.originToken.toLowerCase() === contract && entry.originNetwork === networkId
  );
  if (!token) return { ok: false, reason: 'agglayer_registry_miss' };
  const symbol = priceSymbolFor(token.midenFaucetId, '');
  return symbol === undefined ? { ok: false, reason: 'faucet_unlisted' } : { ok: true, symbol };
}

/** Resolve an EVM asset by its configured chain and contract, never its claimed ticker. */
export function evmPriceSymbolFor(
  chainId: number | undefined,
  address: string | undefined,
  snapshot: BridgeConfigSnapshot = getBridgeConfigSnapshot()
): string | undefined {
  const result = resolveEvmPriceSymbol(chainId, address, snapshot);
  return result.ok ? result.symbol : undefined;
}

export function evmQuote(
  prices: TokenPrices,
  chainId: number | undefined,
  address: string | undefined,
  snapshot: BridgeConfigSnapshot = getBridgeConfigSnapshot()
) {
  return quotedPrice(prices, evmPriceSymbolFor(chainId, address, snapshot));
}
