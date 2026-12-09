import type { TokenBalanceData } from 'lib/miden/front/balance';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { getSwapPartners, priceSymbolFor, type SwapToken } from 'lib/miden/swap/tokens';
import { quotedPrice } from 'lib/prices';
import { basketChange24h } from 'lib/prices/basket';
import type { TokenPrices } from 'lib/prices/binance';
import { selectDisplayQuotes } from 'lib/prices/display-cache';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { peekTokenDecimals, peekTokenLogos, peekTokenSymbols, peekVerifiedFaucetIds } from 'lib/token-list/runtime';

import { resolveSpotTokenMetadata } from './metadata-fallback';
import type { SpotFilter, SpotMarketRow } from './types';

export interface BuildSpotCatalogInput {
  balances?: readonly TokenBalanceData[];
  allTokensMetadata?: Record<string, AssetMetadata>;
  swapTokens: readonly SwapToken[];
  tokenPrices: TokenPrices;
  cachedQuotes?: TokenPrices;
  bridgeConfig: BridgeConfigSnapshot;
  network: string;
  now?: number;
}

export function buildSpotCatalog({
  balances,
  allTokensMetadata,
  swapTokens,
  tokenPrices,
  cachedQuotes,
  bridgeConfig,
  network,
  now = Date.now()
}: BuildSpotCatalogInput): SpotMarketRow[] {
  const verifiedIds = peekVerifiedFaucetIds(network);
  const logos = peekTokenLogos(network);
  const listSymbols = peekTokenSymbols(network);
  const listDecimals = peekTokenDecimals(network);
  const displayPrices = selectDisplayQuotes(tokenPrices, cachedQuotes, now);

  const canonicalVerified = new Set<string>();
  if (verifiedIds) {
    for (const id of verifiedIds) {
      canonicalVerified.add(normalizedFaucetId(id));
    }
  }

  const findLogo = (rawId: string, canonicalId: string): string | undefined => {
    if (!logos) return undefined;
    if (logos.has(rawId)) return logos.get(rawId);
    if (logos.has(canonicalId)) return logos.get(canonicalId);
    for (const [k, v] of logos.entries()) {
      if (normalizedFaucetId(k) === canonicalId) return v;
    }
    return undefined;
  };

  const candidates = new Map<string, { tokenId: string; balanceRow?: TokenBalanceData; swapToken?: SwapToken }>();

  for (const row of balances ?? []) {
    const canonical = normalizedFaucetId(row.tokenId);
    if (!candidates.has(canonical)) {
      candidates.set(canonical, { tokenId: row.tokenId, balanceRow: row });
    }
  }

  for (const swap of swapTokens) {
    const canonical = normalizedFaucetId(swap.faucetId);
    const existing = candidates.get(canonical);
    if (existing) {
      existing.swapToken = swap;
    } else {
      candidates.set(canonical, { tokenId: swap.faucetId, swapToken: swap });
    }
  }

  if (listSymbols) {
    for (const [faucetId] of listSymbols.entries()) {
      const canonical = normalizedFaucetId(faucetId);
      if (!candidates.has(canonical)) {
        candidates.set(canonical, { tokenId: faucetId });
      }
    }
  }

  const rows: SpotMarketRow[] = [];
  for (const [canonicalTokenId, entry] of candidates.entries()) {
    const meta = resolveSpotTokenMetadata(entry.tokenId, {
      balanceMeta: entry.balanceRow?.metadata,
      allTokensMetadata,
      swapTokens,
      network
    });
    const listDecimal = listDecimals?.get(entry.tokenId) ?? listDecimals?.get(canonicalTokenId);
    const symbol = meta?.symbol ?? entry.swapToken?.symbol ?? listSymbols?.get(entry.tokenId);
    if (!symbol) continue;

    const scaleKnown = meta ? hasKnownScale(meta) : Boolean(entry.swapToken || listDecimal !== undefined);
    const decimals = meta?.decimals ?? entry.swapToken?.decimals ?? listDecimal ?? 6;
    const priceSymbol = entry.swapToken?.priceSymbol ?? priceSymbolFor(entry.tokenId, symbol);
    const quote = priceSymbol ? quotedPrice(displayPrices, priceSymbol) : undefined;
    const isBasket = quote?.kind === 'basket';
    const validQuote = quote && quote.kind !== 'nominal' ? quote : undefined;
    const priceUsd =
      validQuote && typeof validQuote.price === 'number' && Number.isFinite(validQuote.price) && validQuote.price > 0
        ? validQuote.price
        : undefined;
    const basketDelta = isBasket && quote?.composition ? basketChange24h(quote.composition, displayPrices) : undefined;
    const rawChange = basketDelta !== undefined ? basketDelta : validQuote?.percentageChange24h;
    const change24hPct = typeof rawChange === 'number' && Number.isFinite(rawChange) ? rawChange : undefined;

    const balance = entry.balanceRow ? entry.balanceRow.balance : balances ? 0 : null;
    const balanceUsd = !scaleKnown
      ? null
      : balance !== null && priceUsd !== undefined
        ? balance * priceUsd
        : balance === 0
          ? 0
          : null;
    const swappable = entry.swapToken !== undefined || getSwapPartners(entry.tokenId).length > 0;
    const verified =
      canonicalVerified.size > 0
        ? canonicalVerified.has(canonicalTokenId) || Boolean(entry.swapToken)
        : Boolean(entry.swapToken);

    rows.push({
      kind: 'spot',
      tokenId: entry.tokenId,
      canonicalTokenId,
      symbol,
      title: midenTokenLabel(bridgeConfig, entry.tokenId, symbol),
      decimals,
      ...(priceSymbol ? { priceSymbol } : {}),
      ...(priceUsd !== undefined ? { priceUsd } : {}),
      ...(change24hPct !== undefined ? { change24hPct } : {}),
      balance,
      balanceUsd,
      scaleKnown,
      isBasket,
      verified,
      swappable,
      ...(findLogo(entry.tokenId, canonicalTokenId) ? { logoUrl: findLogo(entry.tokenId, canonicalTokenId) } : {})
    });
  }

  rows.sort((a, b) => {
    const aHeld = a.balanceUsd ?? 0;
    const bHeld = b.balanceUsd ?? 0;
    if (bHeld !== aHeld) return bHeld - aHeld;
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    if (a.swappable !== b.swappable) return a.swappable ? -1 : 1;
    return a.symbol.localeCompare(b.symbol);
  });

  return rows;
}

export function filterSpotCatalog(
  rows: readonly SpotMarketRow[],
  filter: SpotFilter,
  isWatchlisted: (tokenId: string) => boolean
): SpotMarketRow[] {
  if (filter === 'held') {
    return rows.filter(r => typeof r.balance === 'number' && r.balance > 0);
  }
  if (filter === 'watchlist') {
    return rows.filter(r => isWatchlisted(r.tokenId) || isWatchlisted(r.canonicalTokenId));
  }
  if (filter === 'gainers') {
    return [...rows]
      .filter(r => typeof r.change24hPct === 'number' && r.change24hPct > 0)
      .sort((a, b) => (b.change24hPct ?? 0) - (a.change24hPct ?? 0));
  }
  if (filter === 'losers') {
    return [...rows]
      .filter(r => typeof r.change24hPct === 'number' && r.change24hPct < 0)
      .sort((a, b) => (a.change24hPct ?? 0) - (b.change24hPct ?? 0));
  }
  return [...rows];
}
