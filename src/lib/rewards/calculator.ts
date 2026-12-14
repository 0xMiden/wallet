import { computeEffectiveBuilderFee } from './fee-tier';
import {
  getIsoWeekInfo,
  isoWeekDistance,
  resolveActiveSeason,
  seasonIdForTimestamp,
  toUtcDayKey,
  DAY_MS
} from './seasons';
import { REWARDS_TIER_BY_ID, resolveCarryoverTier, resolveEffectiveFeeTier, tierForPoints } from './tiers';
import type {
  IRewardsReceipt,
  RewardsPersistedState,
  RewardsRemoteSeasonOverride,
  RewardsTierId,
  RewardsVertical,
  SeasonArchive
} from './types';

export const MAX_STREAK_SHIELDS_HELD = 2;
export const MAX_CARRYOVER_SHIELDS = 1;
export const MAX_MULTIPLIER_BPS = 17_000;
export const AT_RISK_WINDOW_MS = 48 * 60 * 60 * 1000;

export const MIN_NOTIONAL_USD = {
  perps: 10,
  predictions: 5,
  swap: 5,
  earnDeposit: 10,
  earnHold: 25,
  bridgeIn: 10,
  send: 5,
  predWinProfit: 2,
  predWinRoi: 0.15
} as const;

export const DAILY_BASE_CAPS = {
  perps: 2_000,
  predictions: 1_000,
  swap: 600,
  earnDeposit: 500,
  bridgeIn: 350,
  predWinCount: 2
} as const;

export const WEEKLY_CAPS = {
  predWinCount: 6,
  sendCount: 3,
  arcadeGcCount: 2,
  earnHold: 500
} as const;

export const FLAT_REWARDS = {
  predWin: 25,
  send: 20,
  midenName: 250,
  arcadeGc: 25,
  legacyBadge: 150
} as const;

export type RewardsCandidateEvent =
  | {
      kind: 'perps-fill';
      id: string;
      accountId: string;
      burnerLower: string;
      oid: number;
      coin: string;
      side: 'B' | 'A';
      dir: string;
      notionalUsd: number;
      feeUsd: number;
      settledAt: number;
    }
  | {
      kind: 'pred-fill';
      id: string;
      accountId: string;
      burnerLower: string;
      oid: number;
      outcomeId: number;
      outcomeSide: 0 | 1;
      action: 'buy' | 'sell';
      notionalUsd: number;
      settledAt: number;
      minOrderNotionalUsd?: number;
    }
  | {
      kind: 'pred-outcome';
      id: string; // outcome key source
      accountId: string;
      burnerLower: string;
      outcomeId: number;
      totalCostUsd: number;
      netProfitUsd: number;
      settledAt: number;
      settlementParts?: string;
    }
  | {
      kind: 'swap';
      id: string;
      accountId: string;
      offeredFaucetId: string;
      requestedFaucetId: string;
      notionalUsd: number;
      settledAt: number;
      verifyTxIds?: readonly string[];
    }
  | {
      kind: 'earn-deposit';
      id: string;
      accountId: string;
      notionalUsd: number;
      settledAt: number;
      verifyTxIds?: readonly string[];
    }
  | {
      kind: 'earn-withdraw';
      id: string;
      accountId: string;
      notionalUsd: number;
      settledAt: number;
    }
  | {
      kind: 'bridge-in';
      id: string;
      accountId: string;
      notionalUsd: number;
      settledAt: number;
      verifyTxIds?: readonly string[];
    }
  | {
      kind: 'bridge-out';
      id: string;
      accountId: string;
      notionalUsd: number;
      settledAt: number;
      verifyTxIds?: readonly string[];
    }
  | {
      kind: 'send';
      id: string;
      accountId: string;
      recipientKey: string;
      notionalUsd: number;
      settledAt: number;
      verifyTxIds?: readonly string[];
    }
  | {
      kind: 'miden-name';
      id: string;
      accountId: string;
      settledAt: number;
      verifyTxIds?: readonly string[];
    }
  | {
      kind: 'arcade-gc';
      id: string;
      accountId: string;
      notionalUsd: number;
      settledAt: number;
      verifyTxIds?: readonly string[];
    }
  | {
      kind: 'legacy-badge';
      id: string; // e.g. legacy-badge:first-swap
      badgeId: string;
      accountId: string;
      settledAt: number;
    };

export interface ComputeRewardsInput {
  events: readonly RewardsCandidateEvent[];
  nowMs: number;
  highWaterNowMs: number;
  claimedQuestKeys: Record<string, number>;
  questPointsInSeason: number;
  claimedQuestPointsByKey?: Record<string, number>;
  prevSeasonArchive?: SeasonArchive | null;
  perpsMaxBuilderFeeBps?: number;
  predictionsMaxBuilderFeeBps?: number;
  obsidianOmitsBuilder?: boolean;
  remoteSeasonOverride?: RewardsRemoteSeasonOverride;
  seasonOverrideHistory?: readonly RewardsRemoteSeasonOverride[];
}

export interface ComputeRewardsResult {
  seasonId: string;
  receipts: IRewardsReceipt[];
  state: RewardsPersistedState;
  allTimeTrustedHighWaterMs: number;
  metrics: {
    qualifyingActionsCount: number;
    activeDaysInSeasonCount: number;
    activePillarsInSeason: RewardsVertical[];
    swapVolumeUsd: number;
    perpsVolumeUsd: number;
    predictionsVolumeUsd: number;
    earnNetHeldUsd: number;
    bridgeInVolumeUsd: number;
    sendCountInSeason: number;
    arcadeGcCountInSeason: number;
    midenNameCountInSeason: number;
    earnHoldWeeksCount: number;
  };
}

const STREAK_BONUS_BPS: Readonly<Record<number, number>> = {
  0: 0,
  1: 0,
  2: 1_000,
  3: 2_000,
  4: 3_000,
  5: 4_000
};

export function streakBonusBpsForWeeks(weeks: number): number {
  if (weeks <= 1) return 0;
  if (weeks >= 6) return 5_000;
  return STREAK_BONUS_BPS[weeks] ?? 0;
}

function piecewiseScore(
  prevDayUsd: number,
  addUsd: number,
  brackets: readonly { upToUsd: number; perTenUsd: number }[]
): number {
  if (addUsd <= 0) return 0;
  let remaining = addUsd;
  let cursor = prevDayUsd;
  let total = 0;
  for (const bracket of brackets) {
    if (remaining <= 0) break;
    if (cursor >= bracket.upToUsd) continue;
    const room = bracket.upToUsd - cursor;
    const slice = Math.min(remaining, room);
    total += (slice / 10) * bracket.perTenUsd;
    cursor += slice;
    remaining -= slice;
  }
  return total;
}

const PERPS_BRACKETS = [
  { upToUsd: 5_000, perTenUsd: 1.0 },
  { upToUsd: 25_000, perTenUsd: 0.5 },
  { upToUsd: Number.POSITIVE_INFINITY, perTenUsd: 0.2 }
] as const;

const PREDICTIONS_BRACKETS = [
  { upToUsd: 1_000, perTenUsd: 2.0 },
  { upToUsd: Number.POSITIVE_INFINITY, perTenUsd: 0.8 }
] as const;

const SWAP_BRACKETS = [
  { upToUsd: 1_000, perTenUsd: 2.5 },
  { upToUsd: 5_000, perTenUsd: 1.0 },
  { upToUsd: Number.POSITIVE_INFINITY, perTenUsd: 0.4 }
] as const;

const BRIDGE_BRACKETS = [
  { upToUsd: 1_000, perTenUsd: 2.0 },
  { upToUsd: Number.POSITIVE_INFINITY, perTenUsd: 0.8 }
] as const;

interface NormalizedWorkItem {
  id: string;
  seasonId: string;
  accountId: string;
  vertical: RewardsVertical;
  settledAt: number;
  utcDay: string;
  utcWeek: string;
  notionalUsd: number;
  baseRawPoints: number;
  multiplied: boolean;
  countsTowardStreak: boolean;
  penaltyFactor: number;
  statusReason?: IRewardsReceipt['statusReason'];
  meta?: Record<string, string | number | boolean>;
  feeEligibleNotionalUsd?: number;
  feeVenue?: 'perps' | 'predictions';
}

/**
 * Pure, deterministic seasonal scoring & anti-Sybil calculator.
 * Evaluates all receipts chronologically, enforces per-order minimums, piecewise volume curves,
 * wash/churn penalties, daily/weekly caps, Season Earn High-Water Mark, 7-day Bridge net-inflow guard,
 * UTC weekly streaks with Streak Shields, and additive 1.70x multiplier ceiling.
 */
export function computeSeasonalRewards(input: ComputeRewardsInput): ComputeRewardsResult {
  const maxEventTs = input.events.reduce((max, ev) => Math.max(max, ev.settledAt), 0);
  // Only trusted receipt timestamps advance highWaterNowMs (guards against rogue OS clock jumps).
  const highWaterNowMs = Math.max(input.highWaterNowMs, maxEventTs);
  const effectiveNowMs = Math.max(input.nowMs, highWaterNowMs);
  const season = resolveActiveSeason(effectiveNowMs, input.remoteSeasonOverride);
  const eventSeasonId = (settledAt: number) => {
    const override = input.seasonOverrideHistory
      ? input.seasonOverrideHistory.find(window => settledAt >= window.startsAt && settledAt < window.endsAt)
      : input.remoteSeasonOverride;
    return seasonIdForTimestamp(settledAt, override);
  };

  const sortedEvents = [...input.events].sort((a, b) => a.settledAt - b.settledAt || a.id.localeCompare(b.id));

  // Pre-aggregate perps fills by (burnerLower, oid) so split partial fills evaluate min notional per order.
  const perpsOidNotional = new Map<string, number>();
  const predOidNotional = new Map<string, number>();
  for (const ev of sortedEvents) {
    if (ev.kind === 'perps-fill') {
      const k = `${ev.burnerLower}:${ev.oid}`;
      perpsOidNotional.set(k, (perpsOidNotional.get(k) ?? 0) + ev.notionalUsd);
    } else if (ev.kind === 'pred-fill') {
      const k = `${ev.burnerLower}:${ev.oid}`;
      predOidNotional.set(k, (predOidNotional.get(k) ?? 0) + ev.notionalUsd);
    }
  }

  // Group pred-outcome across ALL local burners per (seasonId, outcomeId) for wallet-wide single payout.
  const predOutcomesByKey = new Map<
    string,
    {
      seasonId: string;
      outcomeId: number;
      accountId: string;
      totalCostUsd: number;
      netProfitUsd: number;
      settledAt: number;
      parts: Array<Extract<RewardsCandidateEvent, { kind: 'pred-outcome' }>>;
    }
  >();
  for (const ev of sortedEvents) {
    if (ev.kind !== 'pred-outcome') continue;
    const evSeasonId = eventSeasonId(ev.settledAt);
    if (evSeasonId !== season.id) continue;
    const key = `${evSeasonId}:${ev.outcomeId}`;
    const prev = predOutcomesByKey.get(key);
    if (prev) {
      prev.totalCostUsd += ev.totalCostUsd;
      prev.netProfitUsd += ev.netProfitUsd;
      prev.settledAt = Math.max(prev.settledAt, ev.settledAt);
      prev.parts.push(ev);
    } else {
      predOutcomesByKey.set(key, {
        seasonId: evSeasonId,
        outcomeId: ev.outcomeId,
        accountId: ev.accountId,
        totalCostUsd: ev.totalCostUsd,
        netProfitUsd: ev.netProfitUsd,
        settledAt: ev.settledAt,
        parts: [ev]
      });
    }
  }

  // Track churn/wash context chronologically across ALL burners / accounts.
  const lastPerpsCoinOrders = new Map<string, Array<{ at: number; side: 'B' | 'A'; burnerLower: string }>>();
  const lastPredOutcomeActivity = new Map<number, Array<{ at: number; action: 'buy' | 'sell'; outcomeSide: 0 | 1 }>>();
  const recentSwapOffered: Array<{ at: number; faucet: string }> = [];

  const dailyUsd = {
    perps: new Map<string, number>(),
    predictions: new Map<string, number>(),
    swap: new Map<string, number>(),
    bridgeIn: new Map<string, number>()
  };
  const dailyBasePts = {
    perps: new Map<string, number>(),
    predictions: new Map<string, number>(),
    swap: new Map<string, number>(),
    earnDeposit: new Map<string, number>(),
    bridgeIn: new Map<string, number>(),
    predWinCount: new Map<string, number>()
  };
  const weeklyCounts = {
    predWin: new Map<string, number>(),
    sendRecipient: new Set<string>(),
    sendTotal: new Map<string, number>(),
    arcadeGc: new Map<string, number>()
  };
  let midenNameCreditedCount = 0;

  // Earn Net-Deposit High-Water Mark (scoped strictly to active season) & full flow log for weekly FIFO aging.
  let runningEarnNetUsd = 0;
  let seasonEarnNetFlowUsd = 0;
  let seasonEarnPeakUsd = 0;
  const earnFlows: Array<{ at: number; delta: number; id: string }> = [];

  // Bridge 7-day rolling outflow pool.
  const bridgeOutPool: Array<{ at: number; remainingUsd: number }> = [];

  // Intermediate scored items (pre-multiplier).
  const workItems: NormalizedWorkItem[] = [];

  // Also synthesize pred-win items in chronological order alongside other events.
  const syntheticPredWins: RewardsCandidateEvent[] = [];
  for (const outcome of predOutcomesByKey.values()) {
    syntheticPredWins.push({
      kind: 'pred-outcome',
      id: `pred-win:${outcome.outcomeId}`,
      accountId: outcome.accountId,
      burnerLower: 'wallet',
      outcomeId: outcome.outcomeId,
      totalCostUsd: outcome.totalCostUsd,
      netProfitUsd: outcome.netProfitUsd,
      settledAt: outcome.settledAt,
      ...(outcome.parts.some(part => part.burnerLower === 'wallet')
        ? {}
        : { settlementParts: JSON.stringify(outcome.parts) })
    });
  }

  const combinedStream: Array<RewardsCandidateEvent & { _isAggregatedPredWin?: boolean }> = [
    ...sortedEvents.filter(e => e.kind !== 'pred-outcome'),
    ...syntheticPredWins.map(w => ({ ...w, _isAggregatedPredWin: true }))
  ].sort((a, b) => a.settledAt - b.settledAt || a.id.localeCompare(b.id));

  for (const ev of combinedStream) {
    const utcDay = toUtcDayKey(ev.settledAt);
    const utcWeek = getIsoWeekInfo(ev.settledAt).weekKey;

    if (ev.kind === 'legacy-badge') {
      if (season.id !== 'season-1') continue;
      workItems.push({
        id: ev.id,
        seasonId: season.id,
        accountId: ev.accountId,
        vertical: 'legacy-badge',
        settledAt: ev.settledAt,
        utcDay,
        utcWeek,
        notionalUsd: 0,
        baseRawPoints: FLAT_REWARDS.legacyBadge,
        multiplied: false,
        countsTowardStreak: false,
        penaltyFactor: 1,
        statusReason: 'credited',
        meta: { badgeId: ev.badgeId }
      });
      continue;
    }

    const evSeasonId = eventSeasonId(ev.settledAt);
    if (evSeasonId !== season.id) {
      if (ev.kind === 'bridge-out') {
        bridgeOutPool.push({ at: ev.settledAt, remainingUsd: ev.notionalUsd });
      } else if (ev.kind === 'earn-deposit' && ev.notionalUsd > 0) {
        runningEarnNetUsd += ev.notionalUsd;
        earnFlows.push({ at: ev.settledAt, delta: ev.notionalUsd, id: ev.id });
      } else if (ev.kind === 'earn-withdraw' && ev.notionalUsd > 0) {
        runningEarnNetUsd = Math.max(0, runningEarnNetUsd - ev.notionalUsd);
        earnFlows.push({ at: ev.settledAt, delta: -ev.notionalUsd, id: ev.id });
      }
      continue;
    }

    switch (ev.kind) {
      case 'perps-fill': {
        const oidTotal = perpsOidNotional.get(`${ev.burnerLower}:${ev.oid}`) ?? ev.notionalUsd;
        if (oidTotal < MIN_NOTIONAL_USD.perps) {
          workItems.push({
            id: ev.id,
            seasonId: season.id,
            accountId: ev.accountId,
            vertical: 'perps',
            settledAt: ev.settledAt,
            utcDay,
            utcWeek,
            notionalUsd: ev.notionalUsd,
            baseRawPoints: 0,
            multiplied: true,
            countsTowardStreak: false,
            penaltyFactor: 1,
            statusReason: 'below-floor',
            meta: {
              coin: ev.coin,
              oid: ev.oid,
              burnerLower: ev.burnerLower,
              side: ev.side,
              dir: ev.dir,
              feeUsd: ev.feeUsd
            }
          });
          break;
        }
        const history = lastPerpsCoinOrders.get(ev.coin) ?? [];
        const THREE_MIN_MS = 3 * 60 * 1000;
        const isChurn = history.some(prev => ev.settledAt - prev.at <= THREE_MIN_MS && prev.side !== ev.side);
        history.push({ at: ev.settledAt, side: ev.side, burnerLower: ev.burnerLower });
        lastPerpsCoinOrders.set(
          ev.coin,
          history.filter(h => ev.settledAt - h.at <= THREE_MIN_MS)
        );

        let penaltyFactor = 1;
        if (isChurn) penaltyFactor *= 0.25;
        if (ev.feeUsd <= 0) penaltyFactor *= 0.5;

        const prevUsd = dailyUsd.perps.get(utcDay) ?? 0;
        const unpenalized = piecewiseScore(prevUsd, ev.notionalUsd, PERPS_BRACKETS);
        dailyUsd.perps.set(utcDay, prevUsd + ev.notionalUsd);

        const prevPts = dailyBasePts.perps.get(utcDay) ?? 0;
        const roomPts = Math.max(0, DAILY_BASE_CAPS.perps - prevPts);
        const scaled = Math.floor(unpenalized * penaltyFactor);
        const raw = Math.min(roomPts, scaled);
        dailyBasePts.perps.set(utcDay, prevPts + raw);

        const dirLower = ev.dir.toLowerCase();
        const reduceOnlyLike =
          dirLower.includes('close') || dirLower.includes('liquidat') || dirLower.includes('auto-deleverag');
        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'perps',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: ev.notionalUsd,
          baseRawPoints: raw,
          multiplied: true,
          countsTowardStreak: raw > 0,
          penaltyFactor,
          statusReason: raw === 0 && roomPts === 0 ? 'daily-cap' : penaltyFactor < 1 ? 'wash-penalty' : 'credited',
          meta: {
            coin: ev.coin,
            oid: ev.oid,
            burnerLower: ev.burnerLower,
            side: ev.side,
            dir: ev.dir,
            feeUsd: ev.feeUsd
          },
          feeEligibleNotionalUsd: reduceOnlyLike ? 0 : ev.notionalUsd,
          feeVenue: 'perps'
        });
        break;
      }

      case 'pred-fill': {
        const floor = Math.max(MIN_NOTIONAL_USD.predictions, ev.minOrderNotionalUsd ?? MIN_NOTIONAL_USD.predictions);
        const oidTotal = predOidNotional.get(`${ev.burnerLower}:${ev.oid}`) ?? ev.notionalUsd;
        if (oidTotal < floor) {
          workItems.push({
            id: ev.id,
            seasonId: season.id,
            accountId: ev.accountId,
            vertical: 'predictions',
            settledAt: ev.settledAt,
            utcDay,
            utcWeek,
            notionalUsd: ev.notionalUsd,
            baseRawPoints: 0,
            multiplied: true,
            countsTowardStreak: false,
            penaltyFactor: 1,
            statusReason: 'below-floor',
            meta: {
              outcomeId: ev.outcomeId,
              action: ev.action,
              burnerLower: ev.burnerLower,
              oid: ev.oid,
              outcomeSide: ev.outcomeSide,
              ...(typeof ev.minOrderNotionalUsd === 'number' && Number.isFinite(ev.minOrderNotionalUsd)
                ? { minOrderNotionalUsd: ev.minOrderNotionalUsd }
                : {})
            }
          });
          break;
        }

        const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
        const outcomeHistory = lastPredOutcomeActivity.get(ev.outcomeId) ?? [];
        const isHedgeOrFlip = outcomeHistory.some(
          prev =>
            ev.settledAt - prev.at <= SIX_HOURS_MS && (prev.action !== ev.action || prev.outcomeSide !== ev.outcomeSide)
        );
        outcomeHistory.push({ at: ev.settledAt, action: ev.action, outcomeSide: ev.outcomeSide });
        lastPredOutcomeActivity.set(
          ev.outcomeId,
          outcomeHistory.filter(h => ev.settledAt - h.at <= SIX_HOURS_MS)
        );

        const penaltyFactor = isHedgeOrFlip ? 0.25 : 1;
        const prevUsd = dailyUsd.predictions.get(utcDay) ?? 0;
        const unpenalized = piecewiseScore(prevUsd, ev.notionalUsd, PREDICTIONS_BRACKETS);
        dailyUsd.predictions.set(utcDay, prevUsd + ev.notionalUsd);

        const prevPts = dailyBasePts.predictions.get(utcDay) ?? 0;
        const roomPts = Math.max(0, DAILY_BASE_CAPS.predictions - prevPts);
        const raw = Math.min(roomPts, Math.floor(unpenalized * penaltyFactor));
        dailyBasePts.predictions.set(utcDay, prevPts + raw);

        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'predictions',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: ev.notionalUsd,
          baseRawPoints: raw,
          multiplied: true,
          countsTowardStreak: raw > 0,
          penaltyFactor,
          statusReason: raw === 0 && roomPts === 0 ? 'daily-cap' : penaltyFactor < 1 ? 'wash-penalty' : 'credited',
          meta: {
            outcomeId: ev.outcomeId,
            action: ev.action,
            burnerLower: ev.burnerLower,
            oid: ev.oid,
            outcomeSide: ev.outcomeSide,
            ...(typeof ev.minOrderNotionalUsd === 'number' && Number.isFinite(ev.minOrderNotionalUsd)
              ? { minOrderNotionalUsd: ev.minOrderNotionalUsd }
              : {})
          },
          feeEligibleNotionalUsd: ev.action === 'buy' ? ev.notionalUsd : 0,
          feeVenue: 'predictions'
        });
        break;
      }

      case 'pred-outcome': {
        const meta = {
          outcomeId: ev.outcomeId,
          totalCostUsd: ev.totalCostUsd,
          netProfitUsd: ev.netProfitUsd,
          ...(ev.settlementParts === undefined ? {} : { settlementParts: ev.settlementParts })
        };
        const roi = ev.totalCostUsd > 0 ? ev.netProfitUsd / ev.totalCostUsd : 0;
        if (ev.netProfitUsd < MIN_NOTIONAL_USD.predWinProfit || roi < MIN_NOTIONAL_USD.predWinRoi) {
          workItems.push({
            id: `pred-win:${ev.outcomeId}`,
            seasonId: season.id,
            accountId: ev.accountId,
            vertical: 'pred-win',
            settledAt: ev.settledAt,
            utcDay,
            utcWeek,
            notionalUsd: Math.max(0, ev.netProfitUsd),
            baseRawPoints: 0,
            multiplied: false,
            countsTowardStreak: false,
            penaltyFactor: 1,
            statusReason: 'roi-below-threshold',
            meta
          });
          break;
        }
        const dayCount = dailyBasePts.predWinCount.get(utcDay) ?? 0;
        const weekCount = weeklyCounts.predWin.get(utcWeek) ?? 0;
        const eligible = dayCount < DAILY_BASE_CAPS.predWinCount && weekCount < WEEKLY_CAPS.predWinCount;
        const raw = eligible ? FLAT_REWARDS.predWin : 0;
        if (eligible) {
          dailyBasePts.predWinCount.set(utcDay, dayCount + 1);
          weeklyCounts.predWin.set(utcWeek, weekCount + 1);
        }
        workItems.push({
          id: `pred-win:${ev.outcomeId}`,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'pred-win',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: ev.netProfitUsd,
          baseRawPoints: raw,
          multiplied: false,
          countsTowardStreak: raw > 0,
          penaltyFactor: 1,
          statusReason: eligible ? 'credited' : dayCount >= DAILY_BASE_CAPS.predWinCount ? 'daily-cap' : 'weekly-cap',
          meta
        });
        break;
      }

      case 'swap': {
        if (ev.notionalUsd < MIN_NOTIONAL_USD.swap) {
          workItems.push({
            id: ev.id,
            seasonId: season.id,
            accountId: ev.accountId,
            vertical: 'swap',
            settledAt: ev.settledAt,
            utcDay,
            utcWeek,
            notionalUsd: ev.notionalUsd,
            baseRawPoints: 0,
            multiplied: true,
            countsTowardStreak: false,
            penaltyFactor: 1,
            statusReason: ev.notionalUsd <= 0 ? 'unpriced-fail-closed' : 'below-floor'
          });
          break;
        }
        // Rolling 24h swap cycle / multi-hop defense (prevents UTC midnight wrap bypasses)
        const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
        const reqLower = ev.requestedFaucetId.toLowerCase();
        const offLower = ev.offeredFaucetId.toLowerCase();
        while (recentSwapOffered.length > 0 && ev.settledAt - recentSwapOffered[0]!.at > TWENTY_FOUR_HOURS_MS) {
          recentSwapOffered.shift();
        }
        const isCycleReturn = recentSwapOffered.some(entry => entry.faucet === reqLower);
        recentSwapOffered.push({ at: ev.settledAt, faucet: offLower });

        const penaltyFactor = isCycleReturn ? 0.25 : 1;
        const prevUsd = dailyUsd.swap.get(utcDay) ?? 0;
        const unpenalized = piecewiseScore(prevUsd, ev.notionalUsd, SWAP_BRACKETS);
        dailyUsd.swap.set(utcDay, prevUsd + ev.notionalUsd);

        const prevPts = dailyBasePts.swap.get(utcDay) ?? 0;
        const roomPts = Math.max(0, DAILY_BASE_CAPS.swap - prevPts);
        const raw = Math.min(roomPts, Math.floor(unpenalized * penaltyFactor));
        dailyBasePts.swap.set(utcDay, prevPts + raw);

        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'swap',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: ev.notionalUsd,
          baseRawPoints: raw,
          multiplied: true,
          countsTowardStreak: raw > 0,
          penaltyFactor,
          statusReason: raw === 0 && roomPts === 0 ? 'daily-cap' : penaltyFactor < 1 ? 'wash-penalty' : 'credited'
        });
        break;
      }

      case 'earn-deposit': {
        if (ev.notionalUsd > 0) {
          runningEarnNetUsd += ev.notionalUsd;
          seasonEarnNetFlowUsd += ev.notionalUsd;
          earnFlows.push({ at: ev.settledAt, delta: ev.notionalUsd, id: ev.id });
        }
        const netNewUsd = Math.max(0, seasonEarnNetFlowUsd - seasonEarnPeakUsd);
        if (netNewUsd > 0) seasonEarnPeakUsd = seasonEarnNetFlowUsd;

        if (ev.notionalUsd < MIN_NOTIONAL_USD.earnDeposit) {
          workItems.push({
            id: ev.id,
            seasonId: season.id,
            accountId: ev.accountId,
            vertical: 'earn-deposit',
            settledAt: ev.settledAt,
            utcDay,
            utcWeek,
            notionalUsd: ev.notionalUsd,
            baseRawPoints: 0,
            multiplied: true,
            countsTowardStreak: false,
            penaltyFactor: 1,
            statusReason: 'below-floor'
          });
          break;
        }
        const prevPts = dailyBasePts.earnDeposit.get(utcDay) ?? 0;
        const roomPts = Math.max(0, DAILY_BASE_CAPS.earnDeposit - prevPts);
        const raw = Math.min(roomPts, Math.floor((netNewUsd / 10) * 1.0));
        dailyBasePts.earnDeposit.set(utcDay, prevPts + raw);

        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'earn-deposit',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: ev.notionalUsd,
          baseRawPoints: raw,
          multiplied: true,
          countsTowardStreak: raw > 0,
          penaltyFactor: 1,
          statusReason: netNewUsd <= 0 ? 'net-flow-zero' : raw === 0 && roomPts === 0 ? 'daily-cap' : 'credited',
          meta: { netNewUsd }
        });
        break;
      }

      case 'earn-withdraw': {
        if (ev.notionalUsd > 0) {
          runningEarnNetUsd = Math.max(0, runningEarnNetUsd - ev.notionalUsd);
          seasonEarnNetFlowUsd -= ev.notionalUsd;
          earnFlows.push({ at: ev.settledAt, delta: -ev.notionalUsd, id: ev.id });
        }
        break;
      }

      case 'bridge-out': {
        bridgeOutPool.push({ at: ev.settledAt, remainingUsd: ev.notionalUsd });
        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'bridge-out',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: ev.notionalUsd,
          baseRawPoints: 0,
          multiplied: false,
          countsTowardStreak: false,
          penaltyFactor: 1,
          statusReason: 'bridge-out-zero'
        });
        break;
      }

      case 'bridge-in': {
        if (ev.notionalUsd < MIN_NOTIONAL_USD.bridgeIn) {
          workItems.push({
            id: ev.id,
            seasonId: season.id,
            accountId: ev.accountId,
            vertical: 'bridge-in',
            settledAt: ev.settledAt,
            utcDay,
            utcWeek,
            notionalUsd: ev.notionalUsd,
            baseRawPoints: 0,
            multiplied: true,
            countsTowardStreak: false,
            penaltyFactor: 1,
            statusReason: ev.notionalUsd <= 0 ? 'unpriced-fail-closed' : 'below-floor'
          });
          break;
        }
        const sevenDaysAgo = ev.settledAt - 7 * DAY_MS;
        let offsetNeed = ev.notionalUsd;
        for (const out of bridgeOutPool) {
          if (out.at < sevenDaysAgo || out.remainingUsd <= 0) continue;
          const absorb = Math.min(offsetNeed, out.remainingUsd);
          out.remainingUsd -= absorb;
          offsetNeed -= absorb;
          if (offsetNeed <= 0) break;
        }
        const netInflowUsd = offsetNeed;
        const prevUsd = dailyUsd.bridgeIn.get(utcDay) ?? 0;
        const unpenalized = piecewiseScore(prevUsd, netInflowUsd, BRIDGE_BRACKETS);
        dailyUsd.bridgeIn.set(utcDay, prevUsd + netInflowUsd);

        const prevPts = dailyBasePts.bridgeIn.get(utcDay) ?? 0;
        const roomPts = Math.max(0, DAILY_BASE_CAPS.bridgeIn - prevPts);
        const raw = Math.min(roomPts, Math.floor(unpenalized));
        dailyBasePts.bridgeIn.set(utcDay, prevPts + raw);

        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'bridge-in',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: netInflowUsd,
          baseRawPoints: raw,
          multiplied: true,
          countsTowardStreak: raw > 0,
          penaltyFactor: 1,
          statusReason: netInflowUsd <= 0 ? 'net-flow-zero' : raw === 0 && roomPts === 0 ? 'daily-cap' : 'credited',
          meta: { grossUsd: ev.notionalUsd, netInflowUsd }
        });
        break;
      }

      case 'send': {
        if (ev.notionalUsd < MIN_NOTIONAL_USD.send) {
          workItems.push({
            id: ev.id,
            seasonId: season.id,
            accountId: ev.accountId,
            vertical: 'send',
            settledAt: ev.settledAt,
            utcDay,
            utcWeek,
            notionalUsd: ev.notionalUsd,
            baseRawPoints: 0,
            multiplied: false,
            countsTowardStreak: false,
            penaltyFactor: 1,
            statusReason: ev.notionalUsd <= 0 ? 'unpriced-fail-closed' : 'below-floor'
          });
          break;
        }
        const pairKey = `${utcWeek}:${ev.recipientKey.toLowerCase()}`;
        const weekCount = weeklyCounts.sendTotal.get(utcWeek) ?? 0;
        const eligible = !weeklyCounts.sendRecipient.has(pairKey) && weekCount < WEEKLY_CAPS.sendCount;
        const raw = eligible ? FLAT_REWARDS.send : 0;
        if (eligible) {
          weeklyCounts.sendRecipient.add(pairKey);
          weeklyCounts.sendTotal.set(utcWeek, weekCount + 1);
        }
        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'send',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: ev.notionalUsd,
          baseRawPoints: raw,
          multiplied: false,
          countsTowardStreak: raw > 0,
          penaltyFactor: 1,
          statusReason: eligible ? 'credited' : 'weekly-cap'
        });
        break;
      }

      case 'miden-name': {
        const eligible = midenNameCreditedCount === 0;
        const raw = eligible ? FLAT_REWARDS.midenName : 0;
        if (eligible) midenNameCreditedCount += 1;
        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'miden-name',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: 0,
          baseRawPoints: raw,
          multiplied: false,
          countsTowardStreak: raw > 0,
          penaltyFactor: 1,
          statusReason: eligible ? 'credited' : 'weekly-cap'
        });
        break;
      }

      case 'arcade-gc': {
        const weekCount = weeklyCounts.arcadeGc.get(utcWeek) ?? 0;
        const eligible = weekCount < WEEKLY_CAPS.arcadeGcCount;
        const raw = eligible ? FLAT_REWARDS.arcadeGc : 0;
        if (eligible) weeklyCounts.arcadeGc.set(utcWeek, weekCount + 1);
        workItems.push({
          id: ev.id,
          seasonId: season.id,
          accountId: ev.accountId,
          vertical: 'arcade-gc',
          settledAt: ev.settledAt,
          utcDay,
          utcWeek,
          notionalUsd: ev.notionalUsd,
          baseRawPoints: raw,
          multiplied: false,
          countsTowardStreak: raw > 0,
          penaltyFactor: 1,
          statusReason: eligible ? 'credited' : 'weekly-cap'
        });
        break;
      }
    }
  }

  // Evaluate Earn Hold across every completed UTC week inside the active season using FIFO tranche aging.
  if (earnFlows.length > 0) {
    earnFlows.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    const startWeek = getIsoWeekInfo(Math.max(season.startsAt, earnFlows[0]!.at));
    let cursorWeekStart = startWeek.weekStartMs;
    while (cursorWeekStart + 7 * DAY_MS <= effectiveNowMs && cursorWeekStart < season.endsAt) {
      const weekStart = cursorWeekStart;
      const weekEnd = cursorWeekStart + 7 * DAY_MS;
      const weekKey = getIsoWeekInfo(weekStart).weekKey;

      const tranches: Array<{ openedAt: number; remainingUsd: number }> = [];
      let balance = 0;
      let idx = 0;
      while (idx < earnFlows.length && earnFlows[idx]!.at <= weekStart) {
        const f = earnFlows[idx]!;
        if (f.delta > 0) {
          tranches.push({ openedAt: f.at, remainingUsd: f.delta });
          balance += f.delta;
        } else if (f.delta < 0) {
          let toConsume = -f.delta;
          while (toConsume > 0 && tranches.length > 0) {
            const head = tranches[0]!;
            if (head.remainingUsd <= toConsume) {
              toConsume -= head.remainingUsd;
              tranches.shift();
            } else {
              head.remainingUsd -= toConsume;
              toConsume = 0;
            }
          }
          balance = Math.max(0, balance + f.delta);
        }
        idx += 1;
      }

      let minBalanceDuringWeek = balance;
      while (idx < earnFlows.length && earnFlows[idx]!.at < weekEnd) {
        const f = earnFlows[idx]!;
        if (f.delta > 0) {
          tranches.push({ openedAt: f.at, remainingUsd: f.delta });
          balance += f.delta;
        } else if (f.delta < 0) {
          let toConsume = -f.delta;
          while (toConsume > 0 && tranches.length > 0) {
            const head = tranches[0]!;
            if (head.remainingUsd <= toConsume) {
              toConsume -= head.remainingUsd;
              tranches.shift();
            } else {
              head.remainingUsd -= toConsume;
              toConsume = 0;
            }
          }
          balance = Math.max(0, balance + f.delta);
        }
        if (balance < minBalanceDuringWeek) minBalanceDuringWeek = balance;
        idx += 1;
      }

      const eligibleHeldUsd =
        minBalanceDuringWeek >= MIN_NOTIONAL_USD.earnHold
          ? tranches.reduce((sum, t) => (t.openedAt <= weekStart ? sum + t.remainingUsd : sum), 0)
          : 0;

      if (eligibleHeldUsd >= MIN_NOTIONAL_USD.earnHold && eventSeasonId(weekEnd - 1) === season.id) {
        const baseHold = Math.min(
          WEEKLY_CAPS.earnHold,
          Math.floor(
            25 + (1.5 * Math.min(eligibleHeldUsd, 1_000)) / 10 + (0.5 * Math.max(0, eligibleHeldUsd - 1_000)) / 10
          )
        );
        workItems.push({
          id: `earn-hold:${season.id}:${weekKey}`,
          seasonId: season.id,
          accountId: 'wallet',
          vertical: 'earn-hold',
          settledAt: weekEnd - 1,
          utcDay: toUtcDayKey(weekEnd - 1),
          utcWeek: weekKey,
          notionalUsd: eligibleHeldUsd,
          baseRawPoints: baseHold,
          multiplied: true,
          countsTowardStreak: false,
          penaltyFactor: 1,
          statusReason: 'credited',
          meta: { netHeldUsd: eligibleHeldUsd }
        });
      }
      cursorWeekStart += 7 * DAY_MS;
    }
  }

  workItems.sort((a, b) => a.settledAt - b.settledAt || a.id.localeCompare(b.id));

  // Walk chronologically to assign additive multipliers, tier-up Streak Shields, and fee savings.
  // Only consecutive prior season (`seasonNumber === season.number - 1`) grants carryover tier / shield.
  const validPrevArchive =
    input.prevSeasonArchive && input.prevSeasonArchive.seasonNumber === season.number - 1
      ? input.prevSeasonArchive
      : null;
  const carryoverTierId = resolveCarryoverTier(validPrevArchive?.peakTierId ?? null, season.isInCarryoverGrace);
  let shieldsHeld = validPrevArchive
    ? Math.min(MAX_CARRYOVER_SHIELDS, validPrevArchive.peakTierId !== 'starter' ? 1 : 0)
    : 0;
  const shieldGrantedKeys: Record<string, number> = {};
  let currentStreakWeeks = 0;
  // Reconstruct continuous streak across qualifying prior-season user-initiated weeks (never consuming current-season carryover shields, and never leaking pre-season longestStreak into active-season quest milestones).
  const isQualifyingPriorEvent = (e: RewardsCandidateEvent): boolean => {
    switch (e.kind) {
      case 'perps-fill':
        return (perpsOidNotional.get(`${e.burnerLower}:${e.oid}`) ?? e.notionalUsd) >= MIN_NOTIONAL_USD.perps;
      case 'pred-fill': {
        const floor = Math.max(MIN_NOTIONAL_USD.predictions, e.minOrderNotionalUsd ?? MIN_NOTIONAL_USD.predictions);
        return (predOidNotional.get(`${e.burnerLower}:${e.oid}`) ?? e.notionalUsd) >= floor;
      }
      case 'swap':
        return e.notionalUsd >= MIN_NOTIONAL_USD.swap;
      case 'earn-deposit':
        return e.notionalUsd >= MIN_NOTIONAL_USD.earnDeposit;
      case 'bridge-in':
        return e.notionalUsd >= MIN_NOTIONAL_USD.bridgeIn;
      case 'send':
        return e.notionalUsd >= MIN_NOTIONAL_USD.send;
      case 'miden-name':
      case 'arcade-gc':
        return true;
      default:
        return false;
    }
  };
  const priorSeasonUserWeeks = Array.from(
    new Set(
      sortedEvents
        .filter(
          e =>
            e.settledAt >= season.startsAt - 365 * DAY_MS && e.settledAt < season.startsAt && isQualifyingPriorEvent(e)
        )
        .map(e => getIsoWeekInfo(e.settledAt).weekKey)
    )
  ).sort();
  let lastActiveWeek: string | null = null;
  let longestStreakWeeks = 0;

  const grantNewTierShields = (pointsSoFar: number, atMs: number) => {
    const unlocked = tierForPoints(pointsSoFar);
    for (const tier of Object.values(REWARDS_TIER_BY_ID)) {
      if (tier.order === 0 || tier.order > unlocked.order) continue;
      const grantKey = `${season.id}:${tier.id}`;
      if (shieldGrantedKeys[grantKey] !== undefined) continue;
      shieldGrantedKeys[grantKey] = atMs;
      if (tier.shieldGrant > 0) {
        shieldsHeld = Math.min(MAX_STREAK_SHIELDS_HELD, shieldsHeld + tier.shieldGrant);
      }
    }
  };

  for (const pw of priorSeasonUserWeeks) {
    if (!lastActiveWeek) {
      currentStreakWeeks = 1;
    } else {
      const dist = isoWeekDistance(lastActiveWeek, pw);
      if (dist === 1) currentStreakWeeks += 1;
      else if (dist >= 2) currentStreakWeeks = 1;
    }
    lastActiveWeek = pw;
  }

  let receiptPoints = 0;
  let estimatedFeesSavedUsd = 0;
  const receipts: IRewardsReceipt[] = [];
  const activeDaysInSeasonSet = new Set<string>();
  const activeDaysThisWeekSet = new Set<string>();
  const currentWeekKey = getIsoWeekInfo(effectiveNowMs).weekKey;
  const activePillarsSet = new Set<RewardsVertical>();
  const legacyBadgesCredited: string[] = [];

  const canonicalPillar = (vertical: RewardsVertical): RewardsVertical => {
    if (vertical === 'pred-win') return 'predictions';
    if (vertical === 'earn-hold') return 'earn-deposit';
    return vertical;
  };

  const sortedClaims = Object.entries(input.claimedQuestKeys).sort((a, b) => a[1] - b[1]);
  const totalClaimedQuestPoints = input.claimedQuestPointsByKey
    ? sortedClaims.reduce((sum, [key]) => sum + Math.max(0, input.claimedQuestPointsByKey?.[key] ?? 0), 0)
    : input.questPointsInSeason;
  const questPointsAsOf = (tsMs: number): number => {
    if (!input.claimedQuestPointsByKey) {
      if (sortedClaims.length === 0) return 0;
      const lastClaimAt = sortedClaims[sortedClaims.length - 1]![1];
      return tsMs >= lastClaimAt ? input.questPointsInSeason : 0;
    }
    let sum = 0;
    for (const [key, claimedAt] of sortedClaims) {
      if (claimedAt <= tsMs) {
        sum += Math.max(0, input.claimedQuestPointsByKey[key] ?? 0);
      }
    }
    return sum;
  };
  let claimCursor = 0;
  let runningQuestPointsAtClaim = 0;

  let swapVolumeUsd = 0;
  let perpsVolumeUsd = 0;
  let predictionsVolumeUsd = 0;
  let bridgeInVolumeUsd = 0;
  let sendCountInSeason = 0;
  let arcadeGcCountInSeason = 0;
  let midenNameCountInSeason = 0;
  let earnHoldWeeksCount = 0;
  let qualifyingActionsCount = 0;

  for (const item of workItems) {
    while (claimCursor < sortedClaims.length && sortedClaims[claimCursor]![1] <= item.settledAt) {
      const [key, claimedAt] = sortedClaims[claimCursor]!;
      // Decay an already-broken streak BEFORE granting a new shield so late quest claims never resurrect expired streaks.
      if (lastActiveWeek) {
        const claimWeekKey = getIsoWeekInfo(claimedAt).weekKey;
        const gapAtClaim = isoWeekDistance(lastActiveWeek, claimWeekKey);
        if (gapAtClaim >= 3 || (gapAtClaim === 2 && shieldsHeld === 0)) {
          currentStreakWeeks = 0;
          lastActiveWeek = null;
        }
      }
      runningQuestPointsAtClaim = input.claimedQuestPointsByKey
        ? runningQuestPointsAtClaim + Math.max(0, input.claimedQuestPointsByKey[key] ?? 0)
        : claimCursor === sortedClaims.length - 1
          ? input.questPointsInSeason
          : 0;
      grantNewTierShields(receiptPoints + runningQuestPointsAtClaim, claimedAt);
      claimCursor += 1;
    }

    if (item.countsTowardStreak) {
      qualifyingActionsCount += 1;
      activeDaysInSeasonSet.add(item.utcDay);
      if (item.utcWeek === currentWeekKey) activeDaysThisWeekSet.add(item.utcDay);
      activePillarsSet.add(canonicalPillar(item.vertical));

      if (!lastActiveWeek) {
        currentStreakWeeks = 1;
      } else {
        const dist = isoWeekDistance(lastActiveWeek, item.utcWeek);
        if (dist === 1) {
          currentStreakWeeks += 1;
        } else if (dist === 2) {
          if (shieldsHeld > 0) {
            shieldsHeld -= 1;
            // Freeze streak on return week (preserve without incrementing)
          } else {
            currentStreakWeeks = 1;
          }
        } else if (dist >= 3) {
          currentStreakWeeks = 1;
        }
      }
      lastActiveWeek = item.utcWeek;
      longestStreakWeeks = Math.max(longestStreakWeeks, currentStreakWeeks);
    }

    const questPtsNow = questPointsAsOf(item.settledAt);
    const totalBefore = receiptPoints + questPtsNow;
    grantNewTierShields(totalBefore, item.settledAt);
    const currentTier = tierForPoints(totalBefore);
    const itemCarryover = resolveCarryoverTier(
      validPrevArchive?.peakTierId ?? null,
      validPrevArchive !== null && season.number > 1 && item.settledAt < season.carryoverEndsAt
    );
    const feeTierId = resolveEffectiveFeeTier(currentTier.id, itemCarryover);

    // Passive non-streak rewards (e.g. earn-hold) only receive streak bonus if the user was active during that same UTC week.
    const activeInItemWeek = lastActiveWeek === item.utcWeek;
    const rawStreakBonus = streakBonusBpsForWeeks(Math.max(1, currentStreakWeeks));
    const streakBonus = item.countsTowardStreak || activeInItemWeek ? rawStreakBonus : 0;
    const multiplierBps = Math.min(MAX_MULTIPLIER_BPS, 10_000 + streakBonus + currentTier.tierBonusBps);

    const creditedPoints = item.multiplied
      ? Math.floor((item.baseRawPoints * multiplierBps) / 10_000)
      : item.baseRawPoints;

    receiptPoints += creditedPoints;
    grantNewTierShields(receiptPoints + questPtsNow, item.settledAt);

    const clearedAntiWash =
      item.statusReason !== 'below-floor' &&
      item.statusReason !== 'net-flow-zero' &&
      item.statusReason !== 'unpriced-fail-closed';
    if (clearedAntiWash) {
      if (item.vertical === 'swap') swapVolumeUsd += item.notionalUsd;
      if (item.vertical === 'perps') perpsVolumeUsd += item.notionalUsd;
      if (item.vertical === 'predictions') predictionsVolumeUsd += item.notionalUsd;
      if (item.vertical === 'bridge-in') bridgeInVolumeUsd += item.notionalUsd;
    }
    if (item.vertical === 'send' && creditedPoints > 0) sendCountInSeason += 1;
    if (item.vertical === 'arcade-gc' && creditedPoints > 0) arcadeGcCountInSeason += 1;
    if (item.vertical === 'miden-name' && creditedPoints > 0) midenNameCountInSeason += 1;
    if (item.vertical === 'earn-hold' && creditedPoints > 0) earnHoldWeeksCount += 1;
    if (item.vertical === 'legacy-badge' && typeof item.meta?.badgeId === 'string') {
      legacyBadgesCredited.push(item.meta.badgeId);
    }

    if (item.feeEligibleNotionalUsd && item.feeEligibleNotionalUsd > 0 && item.feeVenue) {
      const venueMaxBps =
        item.feeVenue === 'perps' ? (input.perpsMaxBuilderFeeBps ?? 0) : (input.predictionsMaxBuilderFeeBps ?? 0);
      const { savedTenths } = computeEffectiveBuilderFee(item.feeVenue, feeTierId, venueMaxBps, {
        obsidianOmitsBuilder: input.obsidianOmitsBuilder
      });
      if (savedTenths > 0) {
        estimatedFeesSavedUsd += (item.feeEligibleNotionalUsd * savedTenths) / 100_000;
      }
    }

    receipts.push({
      id: item.id,
      seasonId: item.seasonId,
      accountId: item.accountId,
      vertical: item.vertical,
      settledAt: item.settledAt,
      utcDay: item.utcDay,
      utcWeek: item.utcWeek,
      notionalUsd: item.notionalUsd,
      rawPoints: item.baseRawPoints,
      creditedPoints,
      penaltyFactor: item.penaltyFactor,
      statusReason: item.statusReason,
      meta: item.meta
    });
  }

  while (claimCursor < sortedClaims.length) {
    const [key, claimedAt] = sortedClaims[claimCursor]!;
    if (lastActiveWeek) {
      const claimWeekKey = getIsoWeekInfo(claimedAt).weekKey;
      const gapAtClaim = isoWeekDistance(lastActiveWeek, claimWeekKey);
      if (gapAtClaim >= 3 || (gapAtClaim === 2 && shieldsHeld === 0)) {
        currentStreakWeeks = 0;
        lastActiveWeek = null;
      }
    }
    runningQuestPointsAtClaim = input.claimedQuestPointsByKey
      ? runningQuestPointsAtClaim + Math.max(0, input.claimedQuestPointsByKey[key] ?? 0)
      : claimCursor === sortedClaims.length - 1
        ? input.questPointsInSeason
        : 0;
    grantNewTierShields(receiptPoints + runningQuestPointsAtClaim, claimedAt);
    claimCursor += 1;
  }

  const totalPoints = receiptPoints + totalClaimedQuestPoints;
  grantNewTierShields(totalPoints, effectiveNowMs);

  const finalTier = tierForPoints(totalPoints);
  const feeTierId: RewardsTierId = resolveEffectiveFeeTier(finalTier.id, carryoverTierId);

  // Evaluate live streak health at effectiveNowMs.
  const currentWeekInfo = getIsoWeekInfo(effectiveNowMs);
  const weekEndsInMs = Math.max(0, currentWeekInfo.weekEndMs - effectiveNowMs);
  let liveStreakWeeks = currentStreakWeeks;
  let atRisk = false;
  if (lastActiveWeek) {
    const gap = isoWeekDistance(lastActiveWeek, currentWeekKey);
    if (gap === 0) {
      atRisk = false;
    } else if (gap === 1) {
      atRisk = liveStreakWeeks >= 1 && weekEndsInMs <= AT_RISK_WINDOW_MS;
    } else if (gap === 2 && shieldsHeld > 0) {
      atRisk = liveStreakWeeks >= 1 && weekEndsInMs <= AT_RISK_WINDOW_MS;
    } else {
      liveStreakWeeks = 0;
      atRisk = false;
    }
  }

  const effectiveStreakForMult = Math.max(1, liveStreakWeeks);
  const multiplierBps = Math.min(
    MAX_MULTIPLIER_BPS,
    10_000 + streakBonusBpsForWeeks(effectiveStreakForMult) + finalTier.tierBonusBps
  );

  const state: RewardsPersistedState = {
    version: 1,
    seasonId: season.id,
    seasonNumber: season.number,
    seasonStartsAt: season.startsAt,
    seasonEndsAt: season.endsAt,
    highWaterNowMs,
    totalPoints,
    receiptPoints,
    questPoints: totalClaimedQuestPoints,
    tierId: finalTier.id,
    feeTierId,
    carryoverTierId,
    streak: {
      currentWeeks: liveStreakWeeks,
      longestWeeks: longestStreakWeeks,
      lastActiveWeek,
      shieldsHeld,
      shieldsGrantedTiers: Object.keys(shieldGrantedKeys),
      activeDaysThisWeek: [...activeDaysThisWeekSet].sort(),
      multiplierBps,
      atRisk,
      weekEndsInMs
    },
    claimedQuestKeys: input.claimedQuestKeys,
    shieldGrantedKeys,
    notifiedKeys: {},
    seasonEarnPeakUsd,
    estimatedFeesSavedUsd,
    legacyBadgesCredited,
    pendingCount: 0,
    updatedAt: effectiveNowMs
  };

  return {
    seasonId: season.id,
    receipts,
    state,
    allTimeTrustedHighWaterMs: highWaterNowMs,
    metrics: {
      qualifyingActionsCount,
      activeDaysInSeasonCount: activeDaysInSeasonSet.size,
      activePillarsInSeason: [...activePillarsSet],
      swapVolumeUsd,
      perpsVolumeUsd,
      predictionsVolumeUsd,
      earnNetHeldUsd: runningEarnNetUsd,
      bridgeInVolumeUsd,
      sendCountInSeason,
      arcadeGcCountInSeason,
      midenNameCountInSeason,
      earnHoldWeeksCount
    }
  };
}
