import type { Address, Hex } from 'viem';

import type {
  CandleBar,
  CandleInterval,
  ClearinghouseState,
  L2BookLevel,
  L2BookSnapshot,
  PerpsNonFundingLedgerUpdate,
  PerpsOpenOrder,
  PerpsUserFill,
  PerpsUserRole,
  SpotBalance,
  SpotClearinghouseState
} from 'lib/perps/types';

export type PredictionVenueId = 'hyperliquid-hip4' | 'polymarket';

export type PredictionCategory = 'sports' | 'crypto' | 'macro' | 'other';

export type PredictionSideIndex = 0 | 1;

export type PredictionOrderTif = 'Gtc' | 'Ioc' | 'Alo' | 'FrontendMarket';

export interface PredictionSideSpec {
  side: PredictionSideIndex;
  label: string;
  shortLabel: string;
  encoding: number;
  coin: string;
  balanceCoin: string;
  assetId: number;
}

export interface PredictionScalarBounds {
  isScalar: boolean;
  low: number;
  high: number;
  unit?: string;
}

export interface PredictionOutcomeMarket {
  venue: PredictionVenueId;
  outcomeId: number;
  questionId?: number;
  title: string;
  shortLabel: string;
  description: string;
  category: PredictionCategory;
  sideSpecs: [PredictionSideSpec, PredictionSideSpec];
  scalarBounds?: PredictionScalarBounds;
  yesPx: string;
  /** Unit-interval Yes quote for alerts. Null when the provider value is missing or invalid. */
  observedYesProbability?: number | null;
  noPx: string;
  prevYesPx: string;
  change24hPct: number;
  dayNtlVlm: string;
  midPx: string;
  markPx: string;
  settled: boolean;
  winningSide?: PredictionSideIndex | null;
  settleFraction?: number | null;
  closeTime?: number;
}

export interface PredictionQuestionGroup {
  groupKey: string;
  questionId?: number;
  title: string;
  category: PredictionCategory;
  outcomes: PredictionOutcomeMarket[];
  totalDayNtlVlm: number;
  settled: boolean;
}

export interface PredictionMergedOrderBook {
  outcomeId: number;
  yesCoin: string;
  time: number;
  yesBids: L2BookLevel[];
  yesAsks: L2BookLevel[];
  noBids: L2BookLevel[];
  noAsks: L2BookLevel[];
}

export interface PredictionHoldingPosition {
  outcomeId: number;
  side: PredictionSideIndex;
  encoding: number;
  balanceCoin: string;
  coin: string;
  assetId: number;
  shares: string;
  holdShares: string;
  availableShares: string;
  markPx: string;
  entryNtlUsd?: string;
  marketValueUsd: string;
  settled?: PredictionSettledOutcome;
}

export interface PredictionSettledOutcome {
  outcomeId: number;
  settledPxBySide: [string, string];
  settleFractionSide0: number;
  winningSide: PredictionSideIndex | null;
  settledAt?: number;
}

export interface PredictionBurnerAccountSnapshot {
  burnerIndex: number;
  address: Address;
  userRole: PerpsUserRole;
  activated: boolean;
  spotUsdcUsd: string;
  spotUsdcAvailableUsd?: string;
  perpWithdrawableUsd: string;
  perpAccountValueUsd: string;
  outcomeSharesValueUsd: string;
  clearinghouse: ClearinghouseState | null;
  spotBalances: SpotBalance[];
  holdings: PredictionHoldingPosition[];
  openOrders: PerpsOpenOrder[];
  updatedAt: number;
}

export interface PredictionAlertPayload {
  idOffset: number;
  kind: 'fill' | 'settled';
  title: string;
  body: string;
  route: string;
}

export type {
  CandleBar,
  CandleInterval,
  ClearinghouseState,
  L2BookLevel,
  L2BookSnapshot,
  PerpsNonFundingLedgerUpdate,
  PerpsOpenOrder,
  PerpsUserFill,
  PerpsUserRole,
  SpotBalance,
  SpotClearinghouseState,
  Address,
  Hex
};
