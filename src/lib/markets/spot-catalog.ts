import { isSwapEnabled } from 'lib/feature-flags';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { getSwapPartners, priceSymbolFor, type SwapToken } from 'lib/miden/swap/tokens';
import { quotedPrice } from 'lib/prices';
import { holdingValue } from 'lib/prices/amount';
import { basketChange24h } from 'lib/prices/basket';
import type { TokenPrices } from 'lib/prices/binance';
import { selectDisplayQuotes } from 'lib/prices/display-cache';
import { geoFeatureGate } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { peekTokenDecimals, peekTokenLogos, peekTokenSymbols, peekVerifiedFaucetIds } from 'lib/token-list/runtime';

import { findMapValueByFaucetId, resolveSpotTokenMetadata, type SpotTokenListSnapshot } from './metadata-fallback';
import { compareFiniteValues, parseFiniteNumber } from './sparkline';
import type { SpotFilter, SpotMarketRow } from './types';

export interface BuildSpotCatalogInput {
  balances?: readonly TokenBalanceData[];
  allTokensMetadata?: Record<string, AssetMetadata>;
  swapTokens: readonly SwapToken[];
  tokenPrices: TokenPrices;
  cachedQuotes?: TokenPrices;
  bridgeConfig: BridgeConfigSnapshot;
  network: string;
  tokenList?: SpotTokenListSnapshot;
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
  tokenList,
  now = Date.now()
}: BuildSpotCatalogInput): SpotMarketRow[] {
  const verifiedIds = tokenList?.verifiedFaucetIds ?? peekVerifiedFaucetIds(network);
  const logos = tokenList?.logos ?? peekTokenLogos(network);
  const listSymbols = tokenList?.symbols ?? peekTokenSymbols(network);
  const listDecimals = tokenList?.decimals ?? peekTokenDecimals(network);
  const displayPrices = selectDisplayQuotes(tokenPrices, cachedQuotes, now);

  const canonicalVerified = new Set<string>();
  if (verifiedIds) {
    for (const id of verifiedIds) {
      canonicalVerified.add(normalizedFaucetId(id));
    }
  }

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
      network,
      tokenList
    });
    const listDecimal = findMapValueByFaucetId(listDecimals, entry.tokenId, canonicalTokenId);
    if (!meta?.symbol) continue;
    const symbol = meta.symbol;

    const hasHeldUnknownScale = Boolean(entry.balanceRow && !hasKnownScale(entry.balanceRow.metadata));
    const listDecimalKnown = typeof listDecimal === 'number' && Number.isFinite(listDecimal);
    const scaleKnown = hasHeldUnknownScale ? false : hasKnownScale(meta) || listDecimalKnown;
    const decimals = !hasHeldUnknownScale && !hasKnownScale(meta) && listDecimalKnown ? listDecimal : meta.decimals;
    const priceSymbol = entry.swapToken?.priceSymbol ?? priceSymbolFor(entry.tokenId, symbol);
    const quote = priceSymbol ? quotedPrice(displayPrices, priceSymbol) : undefined;
    const isBasket = quote?.kind === 'basket';
    const validQuote = quote && quote.kind !== 'nominal' ? quote : undefined;
    const priceUsd =
      validQuote && typeof validQuote.price === 'number' && Number.isFinite(validQuote.price) && validQuote.price > 0
        ? validQuote.price
        : undefined;
    const basketDelta = isBasket && quote?.composition ? basketChange24h(quote.composition, displayPrices) : undefined;
    const rawChange = isBasket ? basketDelta : validQuote?.percentageChange24h;
    const change24hPct = typeof rawChange === 'number' && Number.isFinite(rawChange) ? rawChange : undefined;

    const balance = entry.balanceRow ? parseFiniteNumber(entry.balanceRow.balance) : balances ? 0 : null;
    const rawBalanceUsd =
      scaleKnown && balance !== null && priceUsd !== undefined ? holdingValue(balance, priceUsd) : null;
    const balanceUsd = !scaleKnown
      ? null
      : rawBalanceUsd !== null && Number.isFinite(rawBalanceUsd)
        ? rawBalanceUsd
        : balance === 0
          ? 0
          : null;
    const swappable =
      geoFeatureGate('swap', bridgeConfig.geo) === null && isSwapEnabled() && getSwapPartners(entry.tokenId).length > 0;
    const verified =
      canonicalVerified.size > 0
        ? canonicalVerified.has(canonicalTokenId) || Boolean(entry.swapToken)
        : Boolean(entry.swapToken);
    const logoUrl = findMapValueByFaucetId(logos, entry.tokenId, canonicalTokenId);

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
      ...(logoUrl ? { logoUrl } : {})
    });
  }

  rows.sort((a, b) => {
    const aHeld = parseFiniteNumber(a.balanceUsd) ?? 0;
    const bHeld = parseFiniteNumber(b.balanceUsd) ?? 0;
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
    return rows.filter(r => {
      const bal = parseFiniteNumber(r.balance);
      return bal !== null && bal > 0;
    });
  }
  if (filter === 'watchlist') {
    return rows.filter(r => isWatchlisted(r.tokenId) || isWatchlisted(r.canonicalTokenId));
  }
  if (filter === 'gainers') {
    return [...rows]
      .filter(r => {
        const change = parseFiniteNumber(r.change24hPct);
        return change !== null && change > 0;
      })
      .sort((a, b) =>
        compareFiniteValues(parseFiniteNumber(a.change24hPct), parseFiniteNumber(b.change24hPct), 'desc')
      );
  }
  if (filter === 'losers') {
    return [...rows]
      .filter(r => {
        const change = parseFiniteNumber(r.change24hPct);
        return change !== null && change < 0;
      })
      .sort((a, b) => compareFiniteValues(parseFiniteNumber(a.change24hPct), parseFiniteNumber(b.change24hPct), 'asc'));
  }
  return [...rows];
}
