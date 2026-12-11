import type { Address } from 'viem';

import { postPerpsJson } from './transport';
import type {
  CandleBar,
  CandleInterval,
  ClearinghouseState,
  L2BookSnapshot,
  MarginTableTier,
  PerpsAssetCtx,
  PerpsAssetMeta,
  PerpsFundingPayment,
  PerpsMarket,
  PerpsNonFundingLedgerUpdate,
  PerpsOpenOrder,
  PerpsUserFill,
  PerpsUserRole,
  SpotClearinghouseState
} from './types';

export interface PerpsMetaResponse {
  universe: PerpsAssetMeta[];
  marginTables?: Array<[number, { marginTiers?: MarginTableTier[] }]>;
}

export interface PerpsActiveAssetData {
  user: Address;
  coin: string;
  leverage: { type: 'cross' | 'isolated'; value: number };
  maxTradeSzs: [string, string];
  availableToTrade: [string, string];
  markPx: string;
}

export interface PerpsInfoClient {
  fetchMetaAndAssetCtxs: (signal?: AbortSignal) => Promise<{
    meta: PerpsMetaResponse;
    assetCtxs: PerpsAssetCtx[];
    markets: PerpsMarket[];
  }>;
  fetchClearinghouseState: (user: Address, signal?: AbortSignal) => Promise<ClearinghouseState>;
  fetchSpotClearinghouseState: (user: Address, signal?: AbortSignal) => Promise<SpotClearinghouseState>;
  fetchFrontendOpenOrders: (user: Address, signal?: AbortSignal) => Promise<PerpsOpenOrder[]>;
  fetchUserFillsByTime: (
    user: Address,
    startTime: number,
    endTime?: number,
    signal?: AbortSignal
  ) => Promise<PerpsUserFill[]>;
  fetchUserFunding: (
    user: Address,
    startTime: number,
    endTime?: number,
    signal?: AbortSignal
  ) => Promise<PerpsFundingPayment[]>;
  fetchUserNonFundingLedgerUpdates: (
    user: Address,
    startTime: number,
    endTime?: number,
    signal?: AbortSignal
  ) => Promise<PerpsNonFundingLedgerUpdate[]>;
  fetchL2Book: (coin: string, nSigFigs?: number, signal?: AbortSignal) => Promise<L2BookSnapshot>;
  fetchCandleSnapshot: (
    coin: string,
    interval: CandleInterval,
    startTime: number,
    endTime: number,
    signal?: AbortSignal
  ) => Promise<CandleBar[]>;
  fetchUserRole: (user: Address, signal?: AbortSignal) => Promise<PerpsUserRole>;
  fetchMaxBuilderFee: (user: Address, builder: Address, signal?: AbortSignal) => Promise<number>;
  fetchExtraAgents: (
    user: Address,
    signal?: AbortSignal
  ) => Promise<Array<{ name: string; address: Address; validUntil: number }>>;
  fetchActiveAssetData: (user: Address, coin: string, signal?: AbortSignal) => Promise<PerpsActiveAssetData>;
  fetchAllMids: (signal?: AbortSignal) => Promise<Record<string, string>>;
}

function nextHourlyFundingTimestamp(nowMs = Date.now()): number {
  return (Math.floor(nowMs / 3_600_000) + 1) * 3_600_000;
}

export function normalizeMarkets(meta: PerpsMetaResponse, assetCtxs: PerpsAssetCtx[]): PerpsMarket[] {
  const nextFundingTime = nextHourlyFundingTimestamp();
  const markets: PerpsMarket[] = [];
  for (let i = 0; i < meta.universe.length; i += 1) {
    const asset = meta.universe[i];
    const ctx = assetCtxs[i];
    if (!asset || !ctx || asset.isDelisted === true) continue;
    const prev = Number(ctx.prevDayPx);
    const mark = Number(ctx.markPx);
    const change24hPct = Number.isFinite(prev) && prev > 0 && Number.isFinite(mark) ? ((mark - prev) / prev) * 100 : 0;
    markets.push({
      assetIndex: i,
      coin: asset.name,
      szDecimals: asset.szDecimals,
      maxLeverage: asset.maxLeverage,
      onlyIsolated: asset.onlyIsolated === true,
      marginTableId: asset.marginTableId,
      markPx: ctx.markPx,
      oraclePx: ctx.oraclePx,
      midPx: ctx.midPx ?? ctx.markPx,
      prevDayPx: ctx.prevDayPx,
      change24hPct,
      dayNtlVlm: ctx.dayNtlVlm,
      openInterest: ctx.openInterest,
      fundingRate: ctx.funding,
      nextFundingTime
    });
  }
  return markets;
}

export function buildPerpsInfoClient(opts: { apiUrl: string; fetchImpl?: typeof fetch }): PerpsInfoClient {
  const infoUrl = `${opts.apiUrl.replace(/\/$/, '')}/info`;
  const postInfo = <T>(body: unknown, signal?: AbortSignal): Promise<T> =>
    postPerpsJson<T>(infoUrl, body, { retryable: true, signal, fetchImpl: opts.fetchImpl });

  return {
    async fetchMetaAndAssetCtxs(signal) {
      const [meta, assetCtxs] = await postInfo<[PerpsMetaResponse, PerpsAssetCtx[]]>(
        { type: 'metaAndAssetCtxs' },
        signal
      );
      return {
        meta,
        assetCtxs,
        markets: normalizeMarkets(meta, assetCtxs)
      };
    },

    fetchClearinghouseState(user, signal) {
      return postInfo<ClearinghouseState>({ type: 'clearinghouseState', user: user.toLowerCase() }, signal);
    },

    fetchSpotClearinghouseState(user, signal) {
      return postInfo<SpotClearinghouseState>({ type: 'spotClearinghouseState', user: user.toLowerCase() }, signal);
    },

    fetchFrontendOpenOrders(user, signal) {
      return postInfo<PerpsOpenOrder[]>({ type: 'frontendOpenOrders', user: user.toLowerCase() }, signal);
    },

    fetchUserFillsByTime(user, startTime, endTime, signal) {
      return postInfo<PerpsUserFill[]>(
        {
          type: 'userFillsByTime',
          user: user.toLowerCase(),
          startTime,
          ...(endTime !== undefined ? { endTime } : {})
        },
        signal
      );
    },

    fetchUserFunding(user, startTime, endTime, signal) {
      return postInfo<PerpsFundingPayment[]>(
        {
          type: 'userFunding',
          user: user.toLowerCase(),
          startTime,
          ...(endTime !== undefined ? { endTime } : {})
        },
        signal
      );
    },

    fetchUserNonFundingLedgerUpdates(user, startTime, endTime, signal) {
      return postInfo<PerpsNonFundingLedgerUpdate[]>(
        {
          type: 'userNonFundingLedgerUpdates',
          user: user.toLowerCase(),
          startTime,
          ...(endTime !== undefined ? { endTime } : {})
        },
        signal
      );
    },

    fetchL2Book(coin, nSigFigs, signal) {
      return postInfo<L2BookSnapshot>(
        { type: 'l2Book', coin, ...(nSigFigs !== undefined ? { nSigFigs } : {}) },
        signal
      );
    },

    fetchCandleSnapshot(coin, interval, startTime, endTime, signal) {
      return postInfo<CandleBar[]>({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } }, signal);
    },

    async fetchUserRole(user, signal) {
      const res = await postInfo<{ role?: PerpsUserRole } | PerpsUserRole>(
        { type: 'userRole', user: user.toLowerCase() },
        signal
      );
      if (typeof res === 'string') return res;
      return res?.role ?? 'missing';
    },

    fetchMaxBuilderFee(user, builder, signal) {
      return postInfo<number>(
        { type: 'maxBuilderFee', user: user.toLowerCase(), builder: builder.toLowerCase() },
        signal
      );
    },

    fetchExtraAgents(user, signal) {
      return postInfo<Array<{ name: string; address: Address; validUntil: number }>>(
        { type: 'extraAgents', user: user.toLowerCase() },
        signal
      );
    },

    fetchActiveAssetData(user, coin, signal) {
      return postInfo<PerpsActiveAssetData>({ type: 'activeAssetData', user: user.toLowerCase(), coin }, signal);
    },

    fetchAllMids(signal) {
      return postInfo<Record<string, string>>({ type: 'allMids' }, signal);
    }
  };
}
