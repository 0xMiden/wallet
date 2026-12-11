import type { PerpsMarket } from 'lib/perps/types';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';

export type MarketKind = 'spot' | 'perps' | 'predictions';

export type MarketLensId = 'pulse' | 'spot' | 'perps' | 'predictions';

export type SpotFilter = 'all' | 'held' | 'gainers' | 'losers' | 'watchlist';

export type PerpsCatalogMarket = PerpsMarket & { liveMidPrice?: string };

export interface WatchlistSnapshot {
  title: string;
  subtitle?: string;
  priceText?: string;
  changePct?: number;
}

export interface WatchlistItem {
  key: string;
  kind: MarketKind;
  id: string;
  addedAt: number;
  membershipId?: string;
  snapshot?: WatchlistSnapshot;
}

export interface SpotMarketRow {
  kind: 'spot';
  tokenId: string;
  canonicalTokenId: string;
  symbol: string;
  title: string;
  decimals: number;
  priceSymbol?: string;
  priceUsd?: number;
  change24hPct?: number;
  balance: number | null;
  balanceUsd: number | null;
  scaleKnown?: boolean;
  isBasket?: boolean;
  verified: boolean;
  swappable: boolean;
  logoUrl?: string;
}

export type MarketSearchResult =
  | {
      kind: 'spot';
      key: string;
      score: number;
      spot: SpotMarketRow;
    }
  | {
      kind: 'perps';
      key: string;
      score: number;
      perp: PerpsMarket;
    }
  | {
      kind: 'predictions';
      key: string;
      score: number;
      prediction: PredictionOutcomeMarket;
    };

export interface RelatedMarketItem {
  kind: MarketKind;
  key: string;
  id: string;
  title: string;
  subtitle: string;
  subtitleKind?: 'spot-swap' | 'spot' | 'perps' | 'predictions';
  maxLeverage?: number;
  metricLabel?: string;
  deltaPct?: number;
  route: string;
}

export interface PulseMoverItem {
  kind: 'spot' | 'perps';
  key: string;
  id: string;
  symbol: string;
  title: string;
  priceUsd: number;
  displayPriceUsd?: number;
  change24hPct: number;
  sparklineSymbol?: string;
  route: string;
  maxLeverage?: number;
  tokenId?: string;
}
