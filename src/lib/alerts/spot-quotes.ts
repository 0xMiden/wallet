import { getSwapTokenByFaucetId, priceSymbolFor } from 'lib/miden/swap/tokens';
import type { TokenPrices } from 'lib/prices/binance';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectSwapPairs } from 'lib/remote-config/values';
import { peekTokenPriceAssets } from 'lib/token-list/runtime';

import type { AlertRuleBase, SpotPriceTargetParams } from './types';

type SpotQuoteIdentity = Pick<SpotPriceTargetParams, 'symbol' | 'tokenId'>;

export function spotQuoteSymbol({ symbol, tokenId }: SpotQuoteIdentity): string | undefined {
  if (!tokenId || tokenId === 'MIDEN') return symbol;
  return getSwapTokenByFaucetId(tokenId)?.priceSymbol ?? priceSymbolFor(tokenId, symbol);
}

export function spotRuleQuote(prices: TokenPrices, identity: SpotQuoteIdentity) {
  const symbol = spotQuoteSymbol(identity);
  if (symbol !== undefined) return prices[symbol] ?? prices[symbol.toUpperCase()];
  return identity.tokenId ? prices[identity.tokenId] : undefined;
}

function spotQuoteProjection(
  identity: SpotQuoteIdentity,
  ruleNetwork: string,
  network: string
): { symbol: string; quoteState?: 'unlisted' | 'unknown' } {
  const { symbol, tokenId } = identity;
  if (!tokenId || tokenId === 'MIDEN') return { symbol };
  if (ruleNetwork !== network) return { symbol, quoteState: 'unknown' };

  const resolved = spotQuoteSymbol(identity);
  if (resolved !== undefined) return { symbol: resolved };

  const snapshot = getBridgeConfigSnapshot();
  const registryKnown =
    snapshot.status === 'ready' &&
    snapshot.network === network &&
    snapshot.config &&
    (!snapshot.config.swap?.etaUrl || selectSwapPairs(snapshot) !== null) &&
    peekTokenPriceAssets(network) instanceof Map;
  return { symbol, quoteState: registryKnown ? 'unlisted' : 'unknown' };
}

export function withSpotQuoteProjection<K extends 'spot_price_target' | 'spot_pct_move_24h'>(
  rule: AlertRuleBase<K>,
  network: string
): AlertRuleBase<K> {
  const quote = spotQuoteProjection(rule.params, rule.network, network);
  return quote.symbol === rule.params.symbol && quote.quoteState === undefined
    ? rule
    : { ...rule, params: { ...rule.params, ...quote } };
}
