import { getSwapTokenByFaucetId, priceSymbolFor } from 'lib/miden/swap/tokens';
import type { TokenPrices } from 'lib/prices/binance';

import type { SpotPriceTargetParams } from './types';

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
