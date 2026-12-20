import type { HyperliquidNetwork } from 'lib/miden/perps-key/hyperliquid-digest';
import type { ExchangeOrderResult, ExchangeOrderStatusItem } from 'lib/perps/exchange-client';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';

import type {
  Address,
  CandleBar,
  CandleInterval,
  ClearinghouseState,
  Hex,
  PerpsNonFundingLedgerUpdate,
  PerpsOpenOrder,
  PerpsUserFill,
  PerpsUserRole,
  PredictionMergedOrderBook,
  PredictionOrderTif,
  PredictionOutcomeMarket,
  PredictionQuestionGroup,
  PredictionScalarBounds,
  PredictionSettledOutcome,
  PredictionSideIndex,
  PredictionVenueId,
  SpotClearinghouseState
} from './types';

export interface PlacePredictionOrderInput {
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  outcomeId: number;
  side: PredictionSideIndex;
  isBuy: boolean;
  price: string;
  shares: string;
  tif: PredictionOrderTif;
  closeOnly: boolean;
  builder?: { address: Address; feeBps: number } | null;
  cloid?: Hex;
}

export interface CancelPredictionOrderInput {
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  cancels: Array<{ outcomeId: number; side: PredictionSideIndex; oid: number }>;
}

export interface PredictionMarketSnapshot {
  outcomes: PredictionOutcomeMarket[];
  groups: PredictionQuestionGroup[];
}

export interface PredictionWsConnection {
  subscribeOutcomeBook: (outcomeId: number, onBook: (book: PredictionMergedOrderBook) => void) => () => void;
  subscribeOutcomeCandles: (
    outcomeId: number,
    side: PredictionSideIndex,
    interval: CandleInterval,
    onCandle: (bar: CandleBar) => void
  ) => () => void;
  subscribeUserEvents: (user: Address, onEvent: (data: unknown) => void) => () => void;
  subscribeOrderUpdates: (user: Address, onUpdates: (data: unknown) => void) => () => void;
  getStatus: () => 'disconnected' | 'connecting' | 'connected';
  isFeedStale: (now?: number) => boolean;
  reset: () => void;
}

/**
 * Pluggable Prediction Market venue contract (`hyperliquid-hip4` shipping first;
 * `polymarket` cleanly pluggable next without touching store or UI components).
 */
export interface PredictionVenueClient {
  readonly venueId: PredictionVenueId;
  fetchMarkets: (signal?: AbortSignal) => Promise<PredictionMarketSnapshot>;
  fetchMergedOrderBook: (outcomeId: number, signal?: AbortSignal) => Promise<PredictionMergedOrderBook>;
  fetchOutcomeCandles: (
    outcomeId: number,
    side: PredictionSideIndex,
    interval: CandleInterval,
    startTime: number,
    endTime: number,
    signal?: AbortSignal
  ) => Promise<CandleBar[]>;
  fetchSpotClearinghouseState: (user: Address, signal?: AbortSignal) => Promise<SpotClearinghouseState>;
  fetchClearinghouseState: (user: Address, signal?: AbortSignal) => Promise<ClearinghouseState>;
  fetchFrontendOpenOrders: (user: Address, signal?: AbortSignal) => Promise<PerpsOpenOrder[]>;
  fetchUserFillsByTime: (
    user: Address,
    startTime: number,
    endTime?: number,
    signal?: AbortSignal
  ) => Promise<PerpsUserFill[]>;
  fetchUserNonFundingLedgerUpdates: (
    user: Address,
    startTime: number,
    endTime?: number,
    signal?: AbortSignal
  ) => Promise<PerpsNonFundingLedgerUpdate[]>;
  fetchUserRole: (user: Address, signal?: AbortSignal) => Promise<PerpsUserRole>;
  fetchSettledOutcome: (
    outcomeId: number,
    signal?: AbortSignal,
    scalarBounds?: PredictionScalarBounds
  ) => Promise<PredictionSettledOutcome | null>;
  fetchSettledOutcomesForHoldings: (
    outcomeIds: number[],
    signal?: AbortSignal,
    scalarBoundsByOutcome?: Record<number, PredictionScalarBounds>
  ) => Promise<Record<number, PredictionSettledOutcome>>;
  ensureAgentApproved: (
    accountPublicKey: string,
    burnerIndex: number,
    opts?: { forceRotate?: boolean }
  ) => Promise<Address>;
  placeOrder: (input: PlacePredictionOrderInput) => Promise<ExchangeOrderResult>;
  cancelOrders: (input: CancelPredictionOrderInput) => Promise<ExchangeOrderStatusItem[]>;
  usdClassTransfer: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    amount: string,
    toPerp: boolean,
    signal?: AbortSignal
  ) => Promise<void>;
  withdraw3: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    amount: string,
    credential?: string,
    signal?: AbortSignal,
    platformCredential?: PlatformAuthCredential
  ) => Promise<void>;
  spotSend: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    destination: Address,
    token: string,
    amount: string,
    credential?: string,
    signal?: AbortSignal,
    platformCredential?: PlatformAuthCredential
  ) => Promise<void>;
  approveBuilderFee: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    builder: Address,
    feeBps: number,
    signal?: AbortSignal
  ) => Promise<void>;
  reconcilePendingOrders?: (user: Address) => Promise<{ matched: Hex[]; remaining: number }>;
  getWsConnection: () => PredictionWsConnection;
  dispose?: () => void;
}
