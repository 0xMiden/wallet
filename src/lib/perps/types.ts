import type { Address, Hex } from 'viem';

export interface PerpsAssetMeta {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  onlyIsolated?: boolean;
  isDelisted?: boolean;
  marginTableId?: number;
}

export interface PerpsAssetCtx {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  premium?: string | null;
  oraclePx: string;
  markPx: string;
  midPx?: string | null;
  impactPxs?: [string, string] | null;
}

export interface PerpsMarket {
  assetIndex: number;
  coin: string;
  szDecimals: number;
  maxLeverage: number;
  onlyIsolated: boolean;
  marginTableId?: number;
  markPx: string;
  oraclePx: string;
  midPx: string;
  prevDayPx: string;
  change24hPct: number;
  dayNtlVlm: string;
  openInterest: string;
  fundingRate: string;
  nextFundingTime: number;
}

export interface MarginTableTier {
  lowerBound: number | string;
  maxLeverage: number;
}

export interface AssetPosition {
  type: 'oneWay';
  position: {
    coin: string;
    szi: string;
    leverage: {
      type: 'cross' | 'isolated';
      value: number;
      rawUsd?: string;
    };
    entryPx: string;
    positionValue: string;
    unrealizedPnl: string;
    returnOnEquity: string;
    liquidationPx: string | null;
    marginUsed: string;
    maxLeverage: number;
    cumFunding?: {
      allTime: string;
      sinceOpen: string;
      sinceChange: string;
    };
  };
}

export interface ClearinghouseState {
  marginSummary: {
    accountValue: string;
    totalNtlPos: string;
    totalRawUsd: string;
    totalMarginUsed: string;
  };
  crossMarginSummary: {
    accountValue: string;
    totalNtlPos: string;
    totalRawUsd: string;
    totalMarginUsed: string;
  };
  crossMaintenanceMarginUsed: string;
  withdrawable: string;
  assetPositions: AssetPosition[];
  time: number;
}

export interface SpotBalance {
  coin: string;
  token: number;
  total: string;
  hold: string;
  entryNtl?: string;
}

export interface SpotClearinghouseState {
  balances: SpotBalance[];
}

export interface PerpsOpenOrder {
  coin: string;
  side: 'B' | 'A';
  limitPx: string;
  sz: string;
  oid: number;
  timestamp: number;
  origSz: string;
  cloid?: Hex;
  reduceOnly?: boolean;
  orderType?: string;
  triggerCondition?: string;
  triggerPx?: string;
  isPositionTpsl?: boolean;
  isTrigger?: boolean;
}

export interface PerpsUserFill {
  coin: string;
  px: string;
  sz: string;
  side: 'B' | 'A';
  time: number;
  startPosition: string;
  dir: string;
  closedPnl: string;
  hash: string;
  oid: number;
  crossed: boolean;
  fee: string;
  tid: number;
  feeToken?: string;
  cloid?: Hex;
}

export interface PerpsFundingPayment {
  time: number;
  hash: string;
  delta: {
    type: 'funding';
    coin: string;
    usdc: string;
    szi: string;
    fundingRate: string;
  };
}

export interface PerpsNonFundingLedgerUpdate {
  time: number;
  hash: string;
  delta: {
    type: string;
    usdc?: string;
    fee?: string;
    nonce?: number;
    amount?: string;
    token?: string;
    destination?: string;
    user?: string;
    toPerp?: boolean;
  };
}

export interface L2BookLevel {
  px: string;
  sz: string;
  n: number;
}

export interface L2BookSnapshot {
  coin: string;
  time: number;
  levels: [L2BookLevel[], L2BookLevel[]];
}

export type CandleInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export interface CandleBar {
  t: number;
  T: number;
  s: string;
  i: CandleInterval;
  o: string;
  c: string;
  h: string;
  l: string;
  v: string;
  n: number;
}

export type PerpsUserRole = 'missing' | 'user' | 'agent' | 'vault' | 'subAccount';

export type PerpsHealthState = 'safe' | 'moderate' | 'caution' | 'danger';

export type PerpsOrderType = 'market' | 'limit' | 'stopMarket' | 'stopLimit';

export type PerpsTif = 'Gtc' | 'Ioc' | 'Alo' | 'FrontendMarket';

export interface PerpsOrderDraft {
  coin: string;
  side: 'long' | 'short';
  orderType: PerpsOrderType;
  size: string;
  limitPrice?: string;
  triggerPrice?: string;
  tif?: PerpsTif;
  reduceOnly: boolean;
  leverage: number;
  marginMode: 'cross' | 'isolated';
  takeProfit?: string;
  stopLoss?: string;
}

export interface OneWayPreview {
  effect: 'open' | 'increase' | 'reduce' | 'close' | 'flip';
  resultingSide: 'long' | 'short' | null;
  resultingSzi: string;
  resultingEntryPx: string | null;
  closedSize: string;
  estimatedRealizedPnl: string;
}

export interface PerpsBurnerAccountSnapshot {
  burnerIndex: number;
  address: Address;
  userRole: PerpsUserRole;
  activated: boolean;
  accountValueUsd: string;
  withdrawableUsd: string;
  spotUsdcUsd: string;
  clearinghouse: ClearinghouseState | null;
  openOrders: PerpsOpenOrder[];
  updatedAt: number;
}
