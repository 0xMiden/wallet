import type { Address } from 'viem';

import { postPerpsJson } from 'lib/perps/transport';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import { computeScalarSettleFraction, invertYesBookToNoLevels } from 'lib/predictions/math';
import { complementPrice, isValidOutcomePriceString, quantizeOutcomePrice } from 'lib/predictions/precision';
import type {
  CandleBar,
  CandleInterval,
  ClearinghouseState,
  L2BookSnapshot,
  PerpsNonFundingLedgerUpdate,
  PerpsOpenOrder,
  PerpsUserFill,
  PerpsUserRole,
  PredictionMergedOrderBook,
  PredictionOutcomeMarket,
  PredictionQuestionGroup,
  PredictionScalarBounds,
  PredictionSettledOutcome,
  PredictionSideIndex,
  SpotClearinghouseState
} from 'lib/predictions/types';
import type { PredictionMarketSnapshot } from 'lib/predictions/venue';

import { encodeOutcome, outcomeAssetId, outcomeBalanceCoin, outcomeCoin, parseOutcomeCoin } from './encoding';
import {
  readCachedOutcomeTitles,
  resolveHip4OutcomeCopy,
  writeCachedOutcomeTitles,
  type CachedOutcomeTitleEntry,
  type RawHip4OutcomeMetaEntry,
  type RawHip4OutcomeTemplate
} from './templates';

export interface RawHip4QuestionMeta {
  question: number;
  name?: string;
  description?: string;
  outcomes?: number[];
  fallbackOutcome?: number;
  namedOutcomes?: number[];
  settledNamedOutcomes?: number[];
}

export interface RawOutcomeMetaResponse {
  outcomes?: RawHip4OutcomeMetaEntry[];
  questions?: RawHip4QuestionMeta[];
}

export interface RawSpotMetaToken {
  name: string;
  index: number;
  tokenId?: string;
}

export interface RawSpotMetaUniverseEntry {
  name: string;
  tokens: [number, number];
  index: number;
}

export interface RawSpotAssetCtx {
  coin?: string;
  midPx?: string | null;
  markPx?: string | null;
  prevDayPx?: string | null;
  dayNtlVlm?: string | null;
}

export interface RawSpotMetaAndAssetCtxsResponse extends Array<unknown> {
  0: {
    tokens?: RawSpotMetaToken[];
    universe?: RawSpotMetaUniverseEntry[];
  };
  1: RawSpotAssetCtx[];
}

export interface RawSettledOutcomeResponse {
  settledPx?: [string, string];
  outcome?: number;
  winningSide?: number;
  settledAt?: number;
  finalValue?: number | string;
}

export interface Hip4InfoClient {
  fetchOutcomeMeta: (signal?: AbortSignal) => Promise<RawOutcomeMetaResponse>;
  fetchOutcomeTemplates: (signal?: AbortSignal) => Promise<RawHip4OutcomeTemplate[]>;
  fetchSpotMetaAndAssetCtxs: (signal?: AbortSignal) => Promise<RawSpotMetaAndAssetCtxsResponse>;
  fetchMarkets: (signal?: AbortSignal) => Promise<PredictionMarketSnapshot>;
  fetchMergedOrderBook: (
    outcomeId: number,
    nSigFigs?: number,
    signal?: AbortSignal
  ) => Promise<PredictionMergedOrderBook>;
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
  fetchMaxBuilderFee: (user: Address, builder: Address, signal?: AbortSignal) => Promise<number>;
  fetchSettledOutcome: (
    outcomeId: number,
    signal?: AbortSignal,
    scalarBounds?: PredictionScalarBounds
  ) => Promise<PredictionSettledOutcome | null>;
  fetchSettledOutcomesForHoldings: (
    outcomeIds: number[],
    signal?: AbortSignal
  ) => Promise<Record<number, PredictionSettledOutcome>>;
}

function buildUsdcSpotCtxMap(spotTuple: RawSpotMetaAndAssetCtxsResponse): Map<string, RawSpotAssetCtx> {
  const map = new Map<string, RawSpotAssetCtx>();
  const meta = spotTuple[0];
  const ctxs = Array.isArray(spotTuple[1]) ? spotTuple[1] : [];
  const tokens = Array.isArray(meta?.tokens) ? meta.tokens : [];
  const universe = Array.isArray(meta?.universe) ? meta.universe : [];

  const tokenByIndex = new Map<number, RawSpotMetaToken>();
  for (const token of tokens) {
    tokenByIndex.set(token.index, token);
  }

  // Track which coins/universe names are genuinely USDC-quoted vs explicitly listed with another quote asset.
  const usdcPairCoins = new Set<string>();
  const allUniverseBaseCoins = new Set<string>();
  const universeNameByIndex = new Map<number, string>();
  const coinFromUniverseName = new Map<string, string>();
  for (const pair of universe) {
    const pairBase = pair.name.split('/')[0] ?? pair.name;
    allUniverseBaseCoins.add(pair.name);
    allUniverseBaseCoins.add(pairBase);
    const baseToken = tokenByIndex.get(pair.tokens[0]);
    const quoteToken = tokenByIndex.get(pair.tokens[1]);
    if (!quoteToken || quoteToken.name.toUpperCase() !== 'USDC') continue;
    usdcPairCoins.add(pair.name);
    usdcPairCoins.add(pairBase);
    universeNameByIndex.set(pair.index, pair.name);
    if (baseToken?.name && /^[+#]\d+$/.test(baseToken.name)) {
      coinFromUniverseName.set(
        pair.name,
        baseToken.name.startsWith('+') ? `#${baseToken.name.slice(1)}` : baseToken.name
      );
    }
  }

  for (let i = 0; i < ctxs.length; i += 1) {
    const ctx = ctxs[i];
    if (!ctx) continue;
    const rawCoin = ctx.coin ?? universeNameByIndex.get(i);
    if (!rawCoin) continue;

    // Accept when quote is USDC (or when universe lookup identifies it as a USDC-quoted outcome coin,
    // or when Hyperliquid appends live bare `#<enc>` outcome ctx entries beyond spotMeta.universe).
    const pairKey = rawCoin.split('/')[0] ?? rawCoin;
    const resolvedBase = coinFromUniverseName.get(rawCoin) ?? (parseOutcomeCoin(pairKey) ? pairKey : undefined);
    const listedInUniverse = allUniverseBaseCoins.has(rawCoin) || allUniverseBaseCoins.has(pairKey);
    const explicitNonUsdcPair = rawCoin.includes('/') && !rawCoin.toUpperCase().endsWith('/USDC');
    const isUsdcPair = explicitNonUsdcPair
      ? usdcPairCoins.has(rawCoin)
      : universe.length === 0 || !listedInUniverse
        ? Boolean(resolvedBase)
        : usdcPairCoins.has(rawCoin) || usdcPairCoins.has(pairKey);
    if (!isUsdcPair || !resolvedBase) continue;
    map.set(resolvedBase, ctx);
  }

  return map;
}

function safeProbabilityString(raw: string | null | undefined, fallback = '0.5'): string {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return fallback;
  return isValidOutcomePriceString(raw) ? raw : quantizeOutcomePrice(n, 'nearest');
}

export function invertCandlesForSide1(bars: CandleBar[]): CandleBar[] {
  return bars.map(bar => {
    const invLow = complementPrice(bar.h) ?? '0.0001';
    const invHigh = complementPrice(bar.l) ?? '0.9999';
    return {
      ...bar,
      o: complementPrice(bar.o) ?? bar.o,
      c: complementPrice(bar.c) ?? bar.c,
      h: Number(invHigh) >= Number(invLow) ? invHigh : invLow,
      l: Number(invLow) <= Number(invHigh) ? invLow : invHigh
    };
  });
}

export function normalizeHip4Markets(
  outcomeMeta: RawOutcomeMetaResponse,
  templates: RawHip4OutcomeTemplate[],
  spotTuple: RawSpotMetaAndAssetCtxsResponse,
  cachedTitles?: Record<string, CachedOutcomeTitleEntry>
): {
  outcomes: PredictionOutcomeMarket[];
  groups: PredictionQuestionGroup[];
  titleUpdates: Record<string, CachedOutcomeTitleEntry>;
} {
  const ctxByCoin = buildUsdcSpotCtxMap(spotTuple);
  const rawOutcomes = Array.isArray(outcomeMeta.outcomes) ? outcomeMeta.outcomes : [];
  const rawQuestions = Array.isArray(outcomeMeta.questions) ? outcomeMeta.questions : [];
  const questionIdByOutcomeId = new Map<number, number>();
  const settledOutcomeIds = new Set<number>();
  for (const q of rawQuestions) {
    if (typeof q?.question !== 'number' || !Number.isSafeInteger(q.question)) continue;
    for (const oid of q.namedOutcomes ?? []) questionIdByOutcomeId.set(oid, q.question);
    for (const oid of q.outcomes ?? []) questionIdByOutcomeId.set(oid, q.question);
    if (typeof q.fallbackOutcome === 'number' && Number.isSafeInteger(q.fallbackOutcome)) {
      questionIdByOutcomeId.set(q.fallbackOutcome, q.question);
    }
    for (const oid of q.settledNamedOutcomes ?? []) settledOutcomeIds.add(oid);
  }
  const outcomes: PredictionOutcomeMarket[] = [];
  const titleUpdates: Record<string, CachedOutcomeTitleEntry> = {};

  for (const raw of rawOutcomes) {
    if (typeof raw?.outcome !== 'number' || !Number.isSafeInteger(raw.outcome) || raw.outcome < 0) continue;
    if (raw.quoteToken && raw.quoteToken.toUpperCase() !== 'USDC') continue;
    const settled = raw.settled === true || settledOutcomeIds.has(raw.outcome);
    const yesEnc = encodeOutcome(raw.outcome, 0);
    const noEnc = encodeOutcome(raw.outcome, 1);
    const yesCoin = outcomeCoin(yesEnc);
    const noCoin = outcomeCoin(noEnc);
    const ctx = ctxByCoin.get(yesCoin);
    if (!ctx && !settled) {
      // Skip non-USDC-quoted or unquoted live outcomes.
      if (spotTuple[1].length > 0) continue;
    }

    const copy = resolveHip4OutcomeCopy(raw, templates, cachedTitles);
    const resolvedQuestionId = raw.question ?? questionIdByOutcomeId.get(raw.outcome);
    const yesPx = safeProbabilityString(ctx?.midPx ?? ctx?.markPx, '0.5');
    const noPx = complementPrice(yesPx) ?? '0.5';
    const prevRaw = Number(ctx?.prevDayPx);
    const prevYesPx =
      Number.isFinite(prevRaw) && prevRaw > 0 && prevRaw < 1 ? safeProbabilityString(ctx?.prevDayPx, yesPx) : yesPx;
    const change24hPct = Number.isFinite(prevRaw) && prevRaw > 0 ? ((Number(yesPx) - prevRaw) / prevRaw) * 100 : 0;

    titleUpdates[String(raw.outcome)] = {
      title: copy.title,
      shortLabel: copy.shortLabel,
      category: copy.category,
      sideLabels: copy.sideLabels,
      scalarBounds: copy.scalarBounds,
      updatedAt: Date.now()
    };

    outcomes.push({
      venue: 'hyperliquid-hip4',
      outcomeId: raw.outcome,
      questionId: resolvedQuestionId,
      title: copy.title,
      shortLabel: copy.shortLabel,
      description: copy.description,
      category: copy.category,
      sideSpecs: [
        {
          side: 0,
          label: copy.sideLabels[0],
          shortLabel: copy.sideShortLabels[0],
          encoding: yesEnc,
          coin: yesCoin,
          balanceCoin: outcomeBalanceCoin(yesEnc),
          assetId: outcomeAssetId(yesEnc)
        },
        {
          side: 1,
          label: copy.sideLabels[1],
          shortLabel: copy.sideShortLabels[1],
          encoding: noEnc,
          coin: noCoin,
          balanceCoin: outcomeBalanceCoin(noEnc),
          assetId: outcomeAssetId(noEnc)
        }
      ],
      scalarBounds: copy.scalarBounds,
      yesPx,
      noPx,
      prevYesPx,
      change24hPct,
      dayNtlVlm: ctx?.dayNtlVlm ?? '0',
      midPx: ctx?.midPx ?? yesPx,
      markPx: ctx?.markPx ?? yesPx,
      settled,
      closeTime: raw.closeTime
    });
  }

  // Group outcomes sharing the same `questionId` into PredictionQuestionGroup buckets.
  const groupsByKey = new Map<string, PredictionQuestionGroup>();
  const questionMetaById = new Map(rawQuestions.map(q => [q.question, q]));

  for (const outcome of outcomes) {
    const key = outcome.questionId !== undefined ? `q:${outcome.questionId}` : `o:${outcome.outcomeId}`;
    const existing = groupsByKey.get(key);
    const vlm = Number(outcome.dayNtlVlm);
    const addVlm = Number.isFinite(vlm) ? vlm : 0;
    if (existing) {
      existing.outcomes.push(outcome);
      existing.totalDayNtlVlm += addVlm;
      existing.settled = existing.settled && outcome.settled;
    } else {
      const qMeta = outcome.questionId !== undefined ? questionMetaById.get(outcome.questionId) : undefined;
      const groupTitle = qMeta?.name
        ? resolveHip4OutcomeCopy(
            { outcome: qMeta.question, name: qMeta.name, description: qMeta.description },
            templates,
            cachedTitles
          ).title
        : outcome.title;
      groupsByKey.set(key, {
        groupKey: key,
        questionId: outcome.questionId,
        title: groupTitle || outcome.title,
        category: outcome.category,
        outcomes: [outcome],
        totalDayNtlVlm: addVlm,
        settled: outcome.settled
      });
    }
  }

  return {
    outcomes,
    groups: [...groupsByKey.values()],
    titleUpdates
  };
}

function parseSettledOutcomeResponse(
  outcomeId: number,
  res: RawSettledOutcomeResponse | null,
  scalarBounds?: PredictionScalarBounds
): PredictionSettledOutcome | null {
  if (!res || typeof res !== 'object') return null;
  let px0 = '0';
  let px1 = '0';
  let fraction0 = 0;

  if (Array.isArray(res.settledPx) && res.settledPx.length >= 2) {
    px0 = String(res.settledPx[0] ?? '0');
    px1 = String(res.settledPx[1] ?? '0');
    const n0 = Number(px0);
    fraction0 = Number.isFinite(n0) ? Math.min(1, Math.max(0, n0)) : 0;
  } else if (res.finalValue !== undefined && scalarBounds?.isScalar) {
    const finalNum = Number(res.finalValue);
    fraction0 = computeScalarSettleFraction(finalNum, scalarBounds.low, scalarBounds.high);
    const frac1 = Math.max(0, 1 - fraction0);
    px0 = fraction0.toString();
    px1 = frac1.toString();
  } else if (res.winningSide === 0 || res.winningSide === 1) {
    fraction0 = res.winningSide === 0 ? 1 : 0;
    px0 = res.winningSide === 0 ? '1' : '0';
    px1 = res.winningSide === 1 ? '1' : '0';
  } else {
    return null;
  }

  const winningSide: PredictionSideIndex | null =
    res.winningSide === 0 || fraction0 >= 0.9999 ? 0 : res.winningSide === 1 || fraction0 <= 0.0001 ? 1 : null;

  return {
    outcomeId,
    settledPxBySide: [px0, px1],
    settleFractionSide0: fraction0,
    winningSide,
    settledAt: res.settledAt
  };
}

export function buildHip4InfoClient(opts: {
  apiUrl: string;
  fetchImpl?: typeof fetch;
  storage?: StorageProvider;
}): Hip4InfoClient {
  const titleCacheScope = opts.apiUrl.replace(/\/$/, '').toLowerCase();
  const infoUrl = `${opts.apiUrl.replace(/\/$/, '')}/info`;
  const storage = opts.storage ?? getStorageProvider();
  const postInfo = <T>(body: unknown, signal?: AbortSignal): Promise<T> =>
    postPerpsJson<T>(infoUrl, body, { retryable: true, signal, fetchImpl: opts.fetchImpl });

  // Permanent immutable cache for already-settled outcome resolutions + known scalar bounds.
  const settledCache = new Map<number, PredictionSettledOutcome>();
  const scalarBoundsByOutcome = new Map<number, PredictionScalarBounds>();

  return {
    fetchOutcomeMeta(signal) {
      return postInfo<RawOutcomeMetaResponse>({ type: 'outcomeMeta' }, signal);
    },

    async fetchOutcomeTemplates(signal) {
      const res = await postInfo<RawHip4OutcomeTemplate[]>({ type: 'outcomeTemplates' }, signal);
      return Array.isArray(res) ? res : [];
    },

    fetchSpotMetaAndAssetCtxs(signal) {
      return postInfo<RawSpotMetaAndAssetCtxsResponse>({ type: 'spotMetaAndAssetCtxs' }, signal);
    },

    async fetchMarkets(signal) {
      const [outcomeMeta, templates, spotTuple, cachedTitles] = await Promise.all([
        this.fetchOutcomeMeta(signal),
        this.fetchOutcomeTemplates(signal).catch(() => []),
        this.fetchSpotMetaAndAssetCtxs(signal),
        readCachedOutcomeTitles(storage, titleCacheScope)
      ]);

      const normalized = normalizeHip4Markets(outcomeMeta, templates, spotTuple, cachedTitles);
      for (const m of normalized.outcomes) {
        if (m.scalarBounds) scalarBoundsByOutcome.set(m.outcomeId, m.scalarBounds);
      }
      void writeCachedOutcomeTitles(normalized.titleUpdates, storage, titleCacheScope);
      return {
        outcomes: normalized.outcomes,
        groups: normalized.groups
      };
    },

    async fetchMergedOrderBook(outcomeId, nSigFigs, signal) {
      const yesCoin = outcomeCoin(encodeOutcome(outcomeId, 0));
      const snap = await postInfo<L2BookSnapshot>(
        { type: 'l2Book', coin: yesCoin, ...(nSigFigs !== undefined ? { nSigFigs } : {}) },
        signal
      );
      const yesBids = snap.levels?.[0] ?? [];
      const yesAsks = snap.levels?.[1] ?? [];
      const { noBids, noAsks } = invertYesBookToNoLevels(yesBids, yesAsks);
      return {
        outcomeId,
        yesCoin,
        time: snap.time,
        yesBids,
        yesAsks,
        noBids,
        noAsks
      };
    },

    async fetchOutcomeCandles(outcomeId, side, interval, startTime, endTime, signal) {
      const yesCoin = outcomeCoin(encodeOutcome(outcomeId, 0));
      const bars = await postInfo<CandleBar[]>(
        { type: 'candleSnapshot', req: { coin: yesCoin, interval, startTime, endTime } },
        signal
      );
      return side === 1 ? invertCandlesForSide1(bars) : bars;
    },

    fetchSpotClearinghouseState(user, signal) {
      return postInfo<SpotClearinghouseState>({ type: 'spotClearinghouseState', user: user.toLowerCase() }, signal);
    },

    fetchClearinghouseState(user, signal) {
      return postInfo<ClearinghouseState>({ type: 'clearinghouseState', user: user.toLowerCase() }, signal);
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

    async fetchSettledOutcome(outcomeId, signal, scalarBounds) {
      const cached = settledCache.get(outcomeId);
      if (cached) return cached;
      const res = await postInfo<RawSettledOutcomeResponse | null>(
        { type: 'settledOutcome', outcome: outcomeId },
        signal
      );
      const parsed = parseSettledOutcomeResponse(outcomeId, res, scalarBounds ?? scalarBoundsByOutcome.get(outcomeId));
      if (parsed) {
        settledCache.set(outcomeId, parsed);
      }
      return parsed;
    },

    async fetchSettledOutcomesForHoldings(outcomeIds, signal) {
      const uniqueIds = [...new Set(outcomeIds.filter(id => Number.isSafeInteger(id) && id >= 0))];
      const out: Record<number, PredictionSettledOutcome> = {};
      if (uniqueIds.length === 0) return out;

      await Promise.allSettled(
        uniqueIds.map(async id => {
          const settled = await this.fetchSettledOutcome(id, signal);
          if (settled) {
            out[id] = settled;
          }
        })
      );
      return out;
    }
  };
}
