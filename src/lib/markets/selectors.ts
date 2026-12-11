import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import type { PerpsMarket } from 'lib/perps/types';
import { formatOutcomePrice } from 'lib/predictions/precision';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';

import {
  compareFiniteValues,
  EMPTY_METRIC_DASH,
  formatCentsOrDash,
  formatPriceOrDash,
  parseFiniteNumber
} from './sparkline';
import {
  type MarketKind,
  type MarketSearchResult,
  type PerpsCatalogMarket,
  type PulseMoverItem,
  type RelatedMarketItem,
  type SpotMarketRow,
  type WatchlistItem,
  type WatchlistSnapshot
} from './types';

export function resolvePerpsDisplayPrice(market: PerpsCatalogMarket): string {
  return market.liveMidPrice ?? market.markPx;
}

export function resolvePerpsChange24hPct(
  market: Pick<PerpsMarket, 'markPx' | 'prevDayPx'> & { change24hPct?: number }
): number | undefined {
  if (typeof market.change24hPct === 'number' && Number.isFinite(market.change24hPct)) {
    return market.change24hPct;
  }
  const mark = Number(market.markPx);
  const prev = Number(market.prevDayPx);
  if (Number.isFinite(mark) && Number.isFinite(prev) && mark > 0 && prev > 0) {
    return ((mark - prev) / prev) * 100;
  }
  return undefined;
}

export function computePerpsOpenInterestUsd(openInterestBase: string, markPx: string): number {
  const oi = Number(openInterestBase);
  const px = Number(markPx);
  if (!Number.isFinite(oi) || !Number.isFinite(px) || oi <= 0 || px <= 0) return 0;
  return oi * px;
}

export function formatPerpsFundingRate(fundingRate: string): {
  label: string;
  tone: 'positive' | 'negative' | 'neutral';
} {
  const raw = Number(fundingRate);
  if (!Number.isFinite(raw)) {
    return { label: '—', tone: 'neutral' };
  }
  const pct = raw * 100;
  if (Math.abs(pct) < 1e-6) {
    return { label: '0.0000%/1h', tone: 'neutral' };
  }
  const sign = pct > 0 ? '+' : '';
  return {
    label: `${sign}${pct.toFixed(4)}%/1h`,
    tone: pct > 0 ? 'positive' : 'negative'
  };
}

export interface VenueVisibility {
  perpsAvailable: boolean;
  predictionsAvailable: boolean;
}

const SYMBOL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  BTC: ['bitcoin', 'btc'],
  ETH: ['ethereum', 'eth', 'ieth'],
  SOL: ['solana', 'sol'],
  MIDEN: ['miden'],
  USDC: ['usdc', 'usdcx', 'dollar', 'usd'],
  USDCX: ['usdc', 'usdcx', 'dollar'],
  USDT: ['tether', 'usdt'],
  PAXG: ['gold', 'paxg', 'xau'],
  ARB: ['arbitrum', 'arb'],
  SUI: ['sui'],
  DOGE: ['dogecoin', 'doge'],
  XRP: ['ripple', 'xrp'],
  AVAX: ['avalanche', 'avax'],
  LINK: ['chainlink', 'link']
};

function normalizeBaseCoin(raw: string): string {
  const afterColon = raw.includes(':') ? raw.split(':').slice(1).join(':') : raw;
  return afterColon
    .replace(/-PERP$/i, '')
    .trim()
    .toUpperCase();
}

function keywordsForSymbol(symbolOrCoin: string): string[] {
  const base = normalizeBaseCoin(symbolOrCoin);
  if (!base) return [];
  const aliases = SYMBOL_ALIASES[base] ?? [base.toLowerCase()];
  return Array.from(new Set([base.toLowerCase(), ...aliases]));
}

export function selectPulseMovers(
  spot: readonly SpotMarketRow[],
  perps: readonly PerpsCatalogMarket[],
  { perpsAvailable, limit = 8 }: { perpsAvailable: boolean; limit?: number }
): PulseMoverItem[] {
  const candidates: PulseMoverItem[] = [];

  for (const row of spot) {
    if (
      typeof row.priceUsd !== 'number' ||
      !Number.isFinite(row.priceUsd) ||
      row.priceUsd <= 0 ||
      typeof row.change24hPct !== 'number' ||
      !Number.isFinite(row.change24hPct)
    ) {
      continue;
    }
    candidates.push({
      kind: 'spot',
      key: `spot:${row.canonicalTokenId}`,
      id: row.tokenId,
      symbol: row.symbol,
      title: row.title,
      priceUsd: row.priceUsd,
      change24hPct: row.change24hPct,
      sparklineSymbol: row.priceSymbol,
      route: `/token-detail/${encodeURIComponent(row.tokenId)}?from=markets`,
      tokenId: row.tokenId
    });
  }

  if (perpsAvailable) {
    for (const market of perps) {
      const price = Number(market.markPx);
      const changePct = resolvePerpsChange24hPct(market);
      if (!Number.isFinite(price) || price <= 0 || changePct === undefined) continue;
      candidates.push({
        kind: 'perps',
        key: `perps:${market.coin}`,
        id: market.coin,
        symbol: normalizeBaseCoin(market.coin),
        title: `${market.coin} Perp`,
        priceUsd: price,
        ...(market.liveMidPrice === undefined ? {} : { displayPriceUsd: Number(market.liveMidPrice) }),
        change24hPct: changePct,
        sparklineSymbol: normalizeBaseCoin(market.coin),
        route: `/perps/market/${encodeURIComponent(market.coin)}`,
        maxLeverage: market.maxLeverage
      });
    }
  }

  // Sort by absolute 24h velocity, preferring spot on exact ties then deterministic key
  candidates.sort((a, b) => {
    const absDiff = Math.abs(b.change24hPct) - Math.abs(a.change24hPct);
    if (Math.abs(absDiff) > 1e-6) return absDiff;
    if (a.kind !== b.kind) return a.kind === 'spot' ? -1 : 1;
    return a.key.localeCompare(b.key);
  });

  // Deduplicate by normalized base coin so SUI + SUI-PERP don't duplicate in Top Movers
  const seen = new Set<string>();
  const deduped: PulseMoverItem[] = [];
  for (const item of candidates) {
    const dedupeKey = normalizeBaseCoin(item.symbol).toUpperCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    deduped.push(item);
    if (deduped.length >= limit) break;
  }
  return deduped;
}

function matchTextScore(queryLower: string, primary: string, secondary?: string): number {
  const p = primary.toLowerCase();
  const s = secondary?.toLowerCase() ?? '';
  if (p === queryLower) return 100;
  if (p.startsWith(queryLower)) return 80;
  if (s === queryLower || s.startsWith(queryLower)) return 65;
  if (p.includes(queryLower)) return 45;
  if (s.includes(queryLower)) return 30;
  return 0;
}

export interface UnifiedSearchOutput {
  results: MarketSearchResult[];
  counts: {
    all: number;
    spot: number;
    perps: number;
    predictions: number;
  };
}

export function selectUnifiedSearchResults(
  rawQuery: string,
  {
    spot,
    perps,
    predictions,
    perpsAvailable,
    predictionsAvailable
  }: {
    spot: readonly SpotMarketRow[];
    perps: readonly PerpsMarket[];
    predictions: readonly PredictionOutcomeMarket[];
  } & VenueVisibility
): UnifiedSearchOutput {
  const query = rawQuery.trim().toLowerCase();
  const results: MarketSearchResult[] = [];
  let spotCount = 0;
  let perpsCount = 0;
  let predictionsCount = 0;

  for (const row of spot) {
    const score = query
      ? Math.max(
          matchTextScore(query, row.symbol, row.title),
          row.priceSymbol ? matchTextScore(query, row.priceSymbol) : 0,
          row.canonicalTokenId.toLowerCase().includes(query) ? 20 : 0
        )
      : row.verified
        ? 50
        : 20;
    if (score <= 0) continue;
    spotCount++;
    results.push({ kind: 'spot', key: `spot:${row.canonicalTokenId}`, score, spot: row });
  }

  if (perpsAvailable) {
    for (const market of perps) {
      const score = query
        ? matchTextScore(query, normalizeBaseCoin(market.coin), `${market.coin} perps perp perpetual`)
        : 40;
      if (score <= 0) continue;
      perpsCount++;
      results.push({ kind: 'perps', key: `perps:${market.coin}`, score, perp: market });
    }
  }

  if (predictionsAvailable) {
    for (const market of predictions) {
      const score = query
        ? Math.max(
            matchTextScore(
              query,
              market.title,
              `${market.shortLabel} ${market.category} predict predictions prediction`
            ),
            String(market.outcomeId) === query ? 90 : 0
          )
        : 30;
      if (score <= 0) continue;
      predictionsCount++;
      results.push({ kind: 'predictions', key: `predictions:${market.outcomeId}`, score, prediction: market });
    }
  }

  results.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));

  return {
    results,
    counts: {
      all: spotCount + perpsCount + predictionsCount,
      spot: spotCount,
      perps: perpsCount,
      predictions: predictionsCount
    }
  };
}

export function selectRelatedMarkets(
  current: { kind: MarketKind; id: string; symbol?: string; title?: string; priceSymbol?: string },
  {
    spot,
    perps,
    predictions,
    perpsAvailable,
    predictionsAvailable,
    limit = 6
  }: {
    spot: readonly SpotMarketRow[];
    perps: readonly PerpsCatalogMarket[];
    predictions: readonly PredictionOutcomeMarket[];
    limit?: number;
  } & VenueVisibility
): RelatedMarketItem[] {
  const tokenText = `${current.symbol ?? ''} ${current.priceSymbol ?? ''} ${current.title ?? ''}`.trim();
  const baseKeywords = new Set<string>([
    ...keywordsForSymbol(current.symbol ?? ''),
    ...keywordsForSymbol(current.priceSymbol ?? ''),
    ...(current.kind === 'perps' ? keywordsForSymbol(current.id) : [])
  ]);

  // Also scan title words against known asset aliases when starting from a Prediction question
  if (current.kind === 'predictions' && tokenText) {
    const lower = tokenText.toLowerCase();
    for (const [sym, aliases] of Object.entries(SYMBOL_ALIASES)) {
      if (aliases.some(alias => new RegExp(`\\b${alias}\\b`, 'i').test(lower))) {
        baseKeywords.add(sym.toLowerCase());
        for (const a of aliases) baseKeywords.add(a);
      }
    }
  }

  if (baseKeywords.size === 0) return [];

  const matchesKeyword = (haystack: string): boolean => {
    const lower = haystack.toLowerCase();
    for (const kw of baseKeywords) {
      if (kw.length <= 2) continue;
      if (new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)) return true;
    }
    return false;
  };

  const related: RelatedMarketItem[] = [];

  if (current.kind !== 'spot') {
    for (const row of spot) {
      if (!row.verified) continue;
      const symKw = new Set([...keywordsForSymbol(row.symbol), ...keywordsForSymbol(row.priceSymbol ?? '')]);
      let overlap = false;
      for (const kw of symKw) {
        if (baseKeywords.has(kw)) {
          overlap = true;
          break;
        }
      }
      if (!overlap) continue;
      related.push({
        kind: 'spot',
        key: `spot:${row.canonicalTokenId}`,
        id: row.tokenId,
        title: row.title,
        subtitle: row.swappable ? 'Spot • Swap' : 'Spot',
        subtitleKind: row.swappable ? 'spot-swap' : 'spot',
        metricLabel: typeof row.priceUsd === 'number' ? formatUsdDisplay(row.priceUsd) : undefined,
        deltaPct: row.change24hPct,
        route: `/token-detail/${encodeURIComponent(row.tokenId)}?from=markets`
      });
    }
  }

  if (perpsAvailable && current.kind !== 'perps') {
    for (const market of perps) {
      const coinKw = keywordsForSymbol(market.coin);
      if (!coinKw.some(kw => baseKeywords.has(kw))) continue;
      const px = Number(resolvePerpsDisplayPrice(market));
      related.push({
        kind: 'perps',
        key: `perps:${market.coin}`,
        id: market.coin,
        title: `${market.coin}-PERP`,
        subtitle: `Up to ${market.maxLeverage}x`,
        subtitleKind: 'perps',
        maxLeverage: market.maxLeverage,
        metricLabel: Number.isFinite(px) && px > 0 ? formatUsdDisplay(px) : undefined,
        deltaPct: resolvePerpsChange24hPct(market),
        route: `/perps/market/${encodeURIComponent(market.coin)}`
      });
    }
  }

  if (predictionsAvailable && current.kind !== 'predictions') {
    for (const market of predictions) {
      if (market.settled) continue;
      if (!matchesKeyword(`${market.title} ${market.shortLabel}`)) continue;
      const yesPxNum = market.yesPx === '' ? Number.NaN : Number(market.yesPx);
      related.push({
        kind: 'predictions',
        key: `predictions:${market.outcomeId}`,
        id: String(market.outcomeId),
        title: market.shortLabel || market.title,
        subtitle: 'Predict',
        subtitleKind: 'predictions',
        metricLabel: Number.isFinite(yesPxNum) ? formatOutcomePrice(yesPxNum, { mode: 'cents' }) : undefined,
        deltaPct: Number.isFinite(market.change24hPct) ? market.change24hPct : undefined,
        route: `/predictions/event/${market.outcomeId}`
      });
    }
  }

  return related.slice(0, limit);
}

export function buildStarterWatchlistItems({
  spot,
  perps,
  predictions,
  perpsAvailable,
  predictionsAvailable
}: {
  spot: readonly SpotMarketRow[];
  perps: readonly PerpsMarket[];
  predictions: readonly PredictionOutcomeMarket[];
} & VenueVisibility): Array<{ kind: MarketKind; id: string }> {
  const picks: Array<{ kind: MarketKind; id: string }> = [];

  const preferredSpot = spot.filter(s => s.verified).slice(0, 2);
  for (const s of preferredSpot) {
    picks.push({ kind: 'spot', id: s.tokenId });
  }
  if (picks.length === 0 && spot[0]) {
    picks.push({ kind: 'spot', id: spot[0].tokenId });
  }

  if (perpsAvailable) {
    const preferredCoins = ['BTC', 'ETH', 'SOL'];
    for (const coin of preferredCoins) {
      if (perps.some(m => m.coin === coin)) {
        picks.push({ kind: 'perps', id: coin });
      }
    }
    if (!picks.some(p => p.kind === 'perps') && perps[0]) {
      picks.push({ kind: 'perps', id: perps[0].coin });
    }
  }

  if (predictionsAvailable) {
    const topPred = [...predictions]
      .filter(p => !p.settled)
      .sort((a, b) => compareFiniteValues(parseFiniteNumber(a.dayNtlVlm), parseFiniteNumber(b.dayNtlVlm), 'desc'))[0];
    if (topPred) {
      picks.push({ kind: 'predictions', id: String(topPred.outcomeId) });
    }
  }

  return picks.slice(0, 6);
}

export type CanonicalWatchlistSnapshotInput =
  | { kind: 'spot'; row: SpotMarketRow; venueLabel: string }
  | { kind: 'perps'; market: PerpsMarket; title: string; subtitle: string }
  | { kind: 'predictions'; market: PredictionOutcomeMarket; venueLabel: string };

function finiteOrUndefined(val: number | undefined): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

export function buildCanonicalWatchlistSnapshot(input: CanonicalWatchlistSnapshotInput): WatchlistSnapshot {
  if (input.kind === 'spot') {
    return {
      title: input.row.symbol,
      subtitle: input.venueLabel,
      priceText: formatPriceOrDash(input.row.priceUsd),
      changePct: finiteOrUndefined(input.row.change24hPct)
    };
  }
  if (input.kind === 'perps') {
    return {
      title: input.title,
      subtitle: input.subtitle,
      priceText: formatPriceOrDash(input.market.markPx),
      changePct: finiteOrUndefined(resolvePerpsChange24hPct(input.market))
    };
  }
  return {
    title: input.market.shortLabel || input.market.title,
    subtitle: input.venueLabel,
    priceText: formatCentsOrDash(input.market.yesPx),
    changePct: finiteOrUndefined(input.market.change24hPct)
  };
}

export interface ResolvedWatchlistEntry {
  kind: MarketKind;
  key: string;
  id: string;
  title: string;
  subtitle: string;
  priceLabel: string;
  deltaPct?: number;
  route: string;
  tokenId?: string;
}

export interface ResolveWatchlistEntriesOptions {
  items: readonly WatchlistItem[];
  spotRows: readonly SpotMarketRow[];
  perpsMarkets: readonly PerpsCatalogMarket[];
  predictionMarkets: readonly PredictionOutcomeMarket[];
  perpsAvailable: boolean;
  predictionsAvailable: boolean;
  venueLabels: { spot: string; perps: string; predictions: string };
  formatPerpTitle: (coin: string) => string;
  formatPerpLeverage: (leverage: number) => string;
  spotTitleMode?: 'title' | 'symbol';
  formatSpotHeldSubtitle?: (row: SpotMarketRow) => string | undefined;
  includePerpsVenueInSubtitle?: boolean;
  limit?: number;
}

export function resolveWatchlistEntries({
  items,
  spotRows,
  perpsMarkets,
  predictionMarkets,
  perpsAvailable,
  predictionsAvailable,
  venueLabels,
  formatPerpTitle,
  formatPerpLeverage,
  spotTitleMode = 'title',
  formatSpotHeldSubtitle,
  includePerpsVenueInSubtitle = false,
  limit
}: ResolveWatchlistEntriesOptions): {
  entries: ResolvedWatchlistEntry[];
  liveSnapshots: Record<string, WatchlistSnapshot>;
} {
  const spotMap = new Map(spotRows.map(r => [r.canonicalTokenId, r] as const));
  const spotRawMap = new Map(spotRows.map(r => [r.tokenId, r] as const));
  const perpsMap = new Map(perpsMarkets.map(m => [m.coin, m] as const));
  const predMap = new Map(predictionMarkets.map(m => [String(m.outcomeId), m] as const));

  const entries: ResolvedWatchlistEntry[] = [];
  const liveSnapshots: Record<string, WatchlistSnapshot> = {};

  for (const item of items) {
    if (limit !== undefined && entries.length >= limit) break;
    if (item.kind === 'spot') {
      const s = spotRawMap.get(item.id) ?? spotMap.get(item.id) ?? spotMap.get(normalizedFaucetId(item.id));
      if (s) {
        const canonicalSnap = buildCanonicalWatchlistSnapshot({
          kind: 'spot',
          row: s,
          venueLabel: venueLabels.spot
        });
        liveSnapshots[item.key] = canonicalSnap;
        const heldSubtitle = formatSpotHeldSubtitle?.(s);
        const pulseSubtitle =
          s.title.trim().toUpperCase() === s.symbol.trim().toUpperCase() ? venueLabels.spot : s.symbol;
        entries.push({
          kind: 'spot',
          key: item.key,
          id: item.id,
          title: spotTitleMode === 'symbol' ? s.symbol : s.title,
          subtitle:
            spotTitleMode === 'symbol' ? (heldSubtitle ?? canonicalSnap.subtitle ?? venueLabels.spot) : pulseSubtitle,
          priceLabel: canonicalSnap.priceText ?? EMPTY_METRIC_DASH,
          deltaPct: finiteOrUndefined(s.change24hPct),
          route: `/token-detail/${encodeURIComponent(s.tokenId)}?from=markets`,
          tokenId: s.tokenId
        });
      } else if (item.snapshot) {
        entries.push({
          kind: 'spot',
          key: item.key,
          id: item.id,
          title: item.snapshot.title,
          subtitle: item.snapshot.subtitle ?? venueLabels.spot,
          priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
          deltaPct: item.snapshot.changePct,
          route: `/token-detail/${encodeURIComponent(item.id)}?from=markets`,
          tokenId: item.id
        });
      }
    } else if (item.kind === 'perps' && perpsAvailable) {
      const p = perpsMap.get(item.id);
      if (p) {
        const title = formatPerpTitle(p.coin);
        const leverageText = formatPerpLeverage(p.maxLeverage);
        const canonicalSubtitle = `${leverageText} ${venueLabels.perps}`;
        const canonicalSnap = buildCanonicalWatchlistSnapshot({
          kind: 'perps',
          market: p,
          title,
          subtitle: canonicalSubtitle
        });
        liveSnapshots[item.key] = canonicalSnap;
        entries.push({
          kind: 'perps',
          key: item.key,
          id: item.id,
          title,
          subtitle: includePerpsVenueInSubtitle ? canonicalSubtitle : leverageText,
          priceLabel: formatPriceOrDash(resolvePerpsDisplayPrice(p)),
          deltaPct: canonicalSnap.changePct,
          route: `/perps/market/${encodeURIComponent(p.coin)}`
        });
      } else if (item.snapshot) {
        entries.push({
          kind: 'perps',
          key: item.key,
          id: item.id,
          title: item.snapshot.title,
          subtitle: item.snapshot.subtitle ?? venueLabels.perps,
          priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
          deltaPct: item.snapshot.changePct,
          route: `/perps/market/${encodeURIComponent(item.id)}`
        });
      }
    } else if (item.kind === 'predictions' && predictionsAvailable) {
      const pr = predMap.get(item.id);
      if (pr) {
        const canonicalSnap = buildCanonicalWatchlistSnapshot({
          kind: 'predictions',
          market: pr,
          venueLabel: venueLabels.predictions
        });
        liveSnapshots[item.key] = canonicalSnap;
        entries.push({
          kind: 'predictions',
          key: item.key,
          id: item.id,
          title: canonicalSnap.title,
          subtitle: canonicalSnap.subtitle ?? venueLabels.predictions,
          priceLabel: canonicalSnap.priceText ?? EMPTY_METRIC_DASH,
          deltaPct: canonicalSnap.changePct,
          route: `/predictions/event/${pr.outcomeId}`
        });
      } else if (item.snapshot) {
        entries.push({
          kind: 'predictions',
          key: item.key,
          id: item.id,
          title: item.snapshot.title,
          subtitle: item.snapshot.subtitle ?? venueLabels.predictions,
          priceLabel: item.snapshot.priceText ?? EMPTY_METRIC_DASH,
          deltaPct: item.snapshot.changePct,
          route: `/predictions/event/${encodeURIComponent(item.id)}`
        });
      }
    }
  }

  return { entries, liveSnapshots };
}
