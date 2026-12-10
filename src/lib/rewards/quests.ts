import type { ComputeRewardsResult } from './calculator';
import { getIsoWeekInfo } from './seasons';
import type { QuestActionTarget, QuestCategory, RewardsEligibility, RewardsQuestProgress } from './types';

/** Must match `ARCADE_COINS_PATH` in `src/lib/arcade.ts`; inlined here so UI icon/catalog graphs stay out of provider bundles. */
export const REWARDS_ARCADE_COINS_PATH = '/arcade/coins';

export interface EvaluateQuestsInput {
  result: ComputeRewardsResult;
  eligibility: RewardsEligibility;
  nowMs: number;
  claimedQuestKeys: Record<string, number>;
}

export interface EvaluateQuestsOutput {
  quests: RewardsQuestProgress[];
  claimableQuestPointsByKey: Record<string, number>;
  weeklySlots: RewardsQuestProgress[];
  weeklySweep: RewardsQuestProgress | null;
  pioneerCompletedCount: number;
  pioneerTotalCount: number;
}

export function questClaimKey(quest: Pick<RewardsQuestProgress, 'id' | 'periodKey'>): string {
  return `${quest.periodKey}:${quest.id}`;
}

function stableHash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function buildQuest(params: {
  id: string;
  category: QuestCategory;
  periodKey: string;
  titleKey: string;
  descriptionKey: string;
  titleParams?: Record<string, string | number>;
  descriptionParams?: Record<string, string | number>;
  points: number;
  current: number;
  target: number;
  actionTarget: QuestActionTarget;
  actionRoute: string;
  claimedQuestKeys: Record<string, number>;
}): RewardsQuestProgress {
  const safeTarget = Math.max(1, params.target);
  const clampedCurrent = Math.max(0, Math.min(safeTarget, Math.floor(params.current)));
  const completed = clampedCurrent >= safeTarget;
  const cKey = questClaimKey({ id: params.id, periodKey: params.periodKey });
  const claimedAt = params.claimedQuestKeys[cKey];
  const claimed = completed && typeof claimedAt === 'number' && Number.isFinite(claimedAt);

  return {
    id: params.id,
    category: params.category,
    periodKey: params.periodKey,
    titleKey: params.titleKey,
    descriptionKey: params.descriptionKey,
    titleParams: params.titleParams,
    descriptionParams: params.descriptionParams,
    points: params.points,
    current: clampedCurrent,
    target: safeTarget,
    completed,
    claimed,
    claimedAt: claimed ? claimedAt : undefined,
    actionTarget: params.actionTarget,
    actionRoute: params.actionRoute
  };
}

interface CandidateTemplate {
  id: string;
  titleKey: string;
  descriptionKey: string;
  titleParams?: Record<string, string | number>;
  descriptionParams?: Record<string, string | number>;
  points: number;
  current: number;
  target: number;
  actionTarget: QuestActionTarget;
  actionRoute: string;
  eligible: boolean;
}

function canonicalWeekPillar(vertical: string): string {
  if (vertical === 'pred-win') return 'predictions';
  if (vertical === 'earn-hold') return 'earn-deposit';
  return vertical;
}

/**
 * Evaluates all 4 seasonal quest tracks using the wallet's live capability matrix (`RewardsEligibility`)
 * for UI rendering (zero dead-end CTAs, 100% live-completable weekly & pioneer quests), while preserving
 * full receipt-based verification for already-claimed quests even if device/geo capabilities change later.
 */
export function evaluateQuests(input: EvaluateQuestsInput): EvaluateQuestsOutput {
  const { result, eligibility, nowMs, claimedQuestKeys } = input;
  const seasonId = result.seasonId;
  const effectiveNowMs = Math.max(nowMs, result.allTimeTrustedHighWaterMs);
  const weekKey = getIsoWeekInfo(effectiveNowMs).weekKey;
  const { metrics, receipts, state } = result;

  // ---------------------------------------------------------------------------
  // 1. Pioneer ("First 3 Moves": 3 x 100 = 300 pts)
  // ---------------------------------------------------------------------------
  const allPioneerTemplates: CandidateTemplate[] = [
    {
      id: 'pioneer-first-swap',
      titleKey: 'rewardsQuestPioneerSwapTitle',
      descriptionKey: 'rewardsQuestPioneerSwapDesc',
      points: 100,
      current: metrics.swapVolumeUsd >= 5 ? 1 : 0,
      target: 1,
      actionTarget: 'swap',
      actionRoute: '/swap',
      eligible: eligibility.swapAvailable
    },
    {
      id: 'pioneer-first-prediction',
      titleKey: 'rewardsQuestPioneerPredTitle',
      descriptionKey: 'rewardsQuestPioneerPredDesc',
      points: 100,
      current: metrics.predictionsVolumeUsd >= 5 ? 1 : 0,
      target: 1,
      actionTarget: 'predictions',
      actionRoute: '/predictions',
      eligible: eligibility.predictionsTradeAvailable
    },
    {
      id: 'pioneer-first-perps',
      titleKey: 'rewardsQuestPioneerPerpsTitle',
      descriptionKey: 'rewardsQuestPioneerPerpsDesc',
      points: 100,
      current: metrics.perpsVolumeUsd >= 10 ? 1 : 0,
      target: 1,
      actionTarget: 'perps',
      actionRoute: '/perps',
      eligible: eligibility.perpsTradeAvailable
    },
    {
      id: 'pioneer-first-earn',
      titleKey: 'rewardsQuestPioneerEarnTitle',
      descriptionKey: 'rewardsQuestPioneerEarnDesc',
      points: 100,
      current: receipts.some(r => r.vertical === 'earn-deposit' && r.creditedPoints > 0) ? 1 : 0,
      target: 1,
      actionTarget: 'earn',
      actionRoute: '/earn',
      eligible: eligibility.earnAvailable
    },
    {
      id: 'pioneer-first-bridge',
      titleKey: 'rewardsQuestPioneerBridgeTitle',
      descriptionKey: 'rewardsQuestPioneerBridgeDesc',
      points: 100,
      current: metrics.bridgeInVolumeUsd >= 10 ? 1 : 0,
      target: 1,
      actionTarget: 'bridge',
      actionRoute: '/receive',
      eligible: eligibility.canBridgeIn
    },
    {
      id: 'pioneer-first-send',
      titleKey: 'rewardsQuestPioneerSendTitle',
      descriptionKey: 'rewardsQuestPioneerSendDesc',
      points: 100,
      current: metrics.sendCountInSeason >= 1 ? 1 : 0,
      target: 1,
      actionTarget: 'send',
      actionRoute: '/send',
      eligible: eligibility.canSendExternal
    },
    {
      id: 'pioneer-two-moves',
      titleKey: 'rewardsQuestPioneerTwoMovesTitle',
      descriptionKey: 'rewardsQuestPioneerTwoMovesDesc',
      points: 100,
      current: metrics.qualifyingActionsCount,
      target: 2,
      actionTarget: 'send',
      actionRoute: eligibility.canBridgeIn ? '/receive' : '/send',
      eligible: true
    },
    {
      id: 'pioneer-two-days',
      titleKey: 'rewardsQuestPioneerTwoDaysTitle',
      descriptionKey: 'rewardsQuestPioneerTwoDaysDesc',
      points: 100,
      current: metrics.activeDaysInSeasonCount,
      target: 2,
      actionTarget: 'send',
      actionRoute: '/send',
      eligible: true
    },
    {
      id: 'pioneer-send-two',
      titleKey: 'rewardsQuestPioneerSendTwoTitle',
      descriptionKey: 'rewardsQuestPioneerSendTwoDesc',
      points: 100,
      current: metrics.sendCountInSeason,
      target: 2,
      actionTarget: 'send',
      actionRoute: '/send',
      eligible: true
    }
  ];

  const allPioneerCatalog = allPioneerTemplates.map(tpl =>
    buildQuest({ ...tpl, category: 'pioneer', periodKey: seasonId, claimedQuestKeys })
  );
  const pioneerQuests = allPioneerTemplates
    .filter(t => t.eligible)
    .slice(0, 3)
    .map(tpl => buildQuest({ ...tpl, category: 'pioneer', periodKey: seasonId, claimedQuestKeys }));

  // ---------------------------------------------------------------------------
  // 2. Weekly 3-Slot Live Allocator (+50 / +75 / +75 + +50 Sweep = 250 pts/wk)
  // ---------------------------------------------------------------------------
  const availableWeeklyPillars = [
    eligibility.swapAvailable,
    eligibility.perpsTradeAvailable,
    eligibility.predictionsTradeAvailable,
    eligibility.earnAvailable,
    eligibility.canBridgeIn,
    eligibility.canSendExternal
  ].filter(Boolean).length;

  const buildWeeklyForWeek = (
    targetWeekKey: string
  ): { slots: RewardsQuestProgress[]; sweep: RewardsQuestProgress; allTemplates: RewardsQuestProgress[] } => {
    const wPeriodKey = `${seasonId}:${targetWeekKey}`;
    const weekReceipts = receipts.filter(r => r.utcWeek === targetWeekKey);
    let weekSwapUsd = 0;
    let weekPerpsUsd = 0;
    let weekPredUsd = 0;
    let weekBridgeInUsd = 0;
    let weekEarnDepositUsd = 0;
    let weekSendCount = 0;
    const weekActiveDays = new Set<string>();
    const weekVerticals = new Set<string>();

    for (const r of weekReceipts) {
      if (r.creditedPoints <= 0) continue;
      if (r.vertical === 'legacy-badge' || r.vertical === 'bridge-out' || r.vertical === 'earn-hold') continue;
      weekActiveDays.add(r.utcDay);
      weekVerticals.add(canonicalWeekPillar(r.vertical));

      switch (r.vertical) {
        case 'swap':
          weekSwapUsd += r.notionalUsd;
          break;
        case 'perps':
          weekPerpsUsd += r.notionalUsd;
          break;
        case 'predictions':
          weekPredUsd += r.notionalUsd;
          break;
        case 'bridge-in':
          weekBridgeInUsd += r.notionalUsd;
          break;
        case 'earn-deposit':
          weekEarnDepositUsd += r.notionalUsd;
          break;
        case 'send':
          weekSendCount += 1;
          break;
        default:
          break;
      }
    }

    const requiredMultiPillars = Math.max(1, Math.min(2, availableWeeklyPillars));

    const slot1Pool: CandidateTemplate[] = [
      {
        id: 'wk-swap-25',
        titleKey: 'rewardsQuestWkSwap25Title',
        descriptionKey: 'rewardsQuestWkSwap25Desc',
        points: 50,
        current: weekSwapUsd,
        target: 25,
        actionTarget: 'swap',
        actionRoute: '/swap',
        eligible: eligibility.swapAvailable
      },
      {
        id: 'wk-bridge-25',
        titleKey: 'rewardsQuestWkBridge25Title',
        descriptionKey: 'rewardsQuestWkBridge25Desc',
        points: 50,
        current: weekBridgeInUsd,
        target: 25,
        actionTarget: 'bridge',
        actionRoute: '/receive',
        eligible: eligibility.canBridgeIn
      },
      {
        id: 'wk-send-1',
        titleKey: 'rewardsQuestWkSend1Title',
        descriptionKey: 'rewardsQuestWkSend1Desc',
        points: 50,
        current: weekSendCount,
        target: 1,
        actionTarget: 'send',
        actionRoute: '/send',
        eligible: eligibility.canSendExternal
      },
      {
        id: 'wk-active-2d',
        titleKey: 'rewardsQuestWkActive2dTitle',
        descriptionKey: 'rewardsQuestWkActive2dDesc',
        points: 50,
        current: weekActiveDays.size,
        target: 2,
        actionTarget: 'send',
        actionRoute: eligibility.canBridgeIn ? '/receive' : '/send',
        eligible: true
      }
    ];

    const slot2Pool: CandidateTemplate[] = [
      {
        id: 'wk-perps-50',
        titleKey: 'rewardsQuestWkPerps50Title',
        descriptionKey: 'rewardsQuestWkPerps50Desc',
        points: 75,
        current: weekPerpsUsd,
        target: 50,
        actionTarget: 'perps',
        actionRoute: '/perps',
        eligible: eligibility.perpsTradeAvailable
      },
      {
        id: 'wk-earn-50',
        titleKey: 'rewardsQuestWkEarn50Title',
        descriptionKey: 'rewardsQuestWkEarn50Desc',
        points: 75,
        current: weekEarnDepositUsd,
        target: 50,
        actionTarget: 'earn',
        actionRoute: '/earn',
        eligible: eligibility.earnAvailable
      },
      {
        id: 'wk-bridge-50',
        titleKey: 'rewardsQuestWkBridge50Title',
        descriptionKey: 'rewardsQuestWkBridge50Desc',
        points: 75,
        current: weekBridgeInUsd,
        target: 50,
        actionTarget: 'bridge',
        actionRoute: '/receive',
        eligible: eligibility.canBridgeIn
      },
      {
        id: 'wk-send-2',
        titleKey: 'rewardsQuestWkSend2Title',
        descriptionKey: 'rewardsQuestWkSend2Desc',
        points: 75,
        current: weekSendCount,
        target: 2,
        actionTarget: 'send',
        actionRoute: '/send',
        eligible: true
      }
    ];

    const slot3Pool: CandidateTemplate[] = [
      {
        id: 'wk-pred-25',
        titleKey: 'rewardsQuestWkPred25Title',
        descriptionKey: 'rewardsQuestWkPred25Desc',
        points: 75,
        current: weekPredUsd,
        target: 25,
        actionTarget: 'predictions',
        actionRoute: '/predictions',
        eligible: eligibility.predictionsTradeAvailable
      },
      {
        id: 'wk-earn-25',
        titleKey: 'rewardsQuestWkEarn25Title',
        descriptionKey: 'rewardsQuestWkEarn25Desc',
        points: 75,
        current: weekEarnDepositUsd,
        target: 25,
        actionTarget: 'earn',
        actionRoute: '/earn',
        eligible: eligibility.earnAvailable
      },
      {
        id: 'wk-multi-pillar',
        titleKey: 'rewardsQuestWkMultiPillarTitle',
        descriptionKey: 'rewardsQuestWkMultiPillarDesc',
        titleParams: { count: requiredMultiPillars },
        descriptionParams: { count: requiredMultiPillars },
        points: 75,
        current: weekVerticals.size,
        target: requiredMultiPillars,
        actionTarget: eligibility.canBridgeIn ? 'bridge' : 'send',
        actionRoute: eligibility.canBridgeIn ? '/receive' : '/send',
        eligible: requiredMultiPillars >= 2
      },
      {
        id: 'wk-active-3d',
        titleKey: 'rewardsQuestWkActive3dTitle',
        descriptionKey: 'rewardsQuestWkActive3dDesc',
        points: 75,
        current: weekActiveDays.size,
        target: 3,
        actionTarget: 'send',
        actionRoute: '/send',
        eligible: true
      }
    ];

    const pickDistinct = (pool: CandidateTemplate[], seedSuffix: string, usedIds: Set<string>): CandidateTemplate => {
      const eligiblePool = pool.filter(p => p.eligible);
      const source = eligiblePool.length > 0 ? eligiblePool : pool;
      const startIdx = stableHash(`${wPeriodKey}:${seedSuffix}`) % source.length;
      for (let i = 0; i < source.length; i++) {
        const candidate = source[(startIdx + i) % source.length]!;
        if (!usedIds.has(candidate.id)) {
          usedIds.add(candidate.id);
          return candidate;
        }
      }
      const fallback = source[0]!;
      usedIds.add(fallback.id);
      return fallback;
    };

    const usedWeeklyIds = new Set<string>();
    const slots = [
      pickDistinct(slot1Pool, 's1', usedWeeklyIds),
      pickDistinct(slot2Pool, 's2', usedWeeklyIds),
      pickDistinct(slot3Pool, 's3', usedWeeklyIds)
    ].map(tpl => buildQuest({ ...tpl, category: 'weekly', periodKey: wPeriodKey, claimedQuestKeys }));

    const allBuiltTemplates = [...slot1Pool, ...slot2Pool, ...slot3Pool].map(tpl =>
      buildQuest({ ...tpl, category: 'weekly', periodKey: wPeriodKey, claimedQuestKeys })
    );
    const anyCompletedCount = Math.min(
      3,
      Math.max(slots.filter(q => q.completed).length, allBuiltTemplates.filter(q => q.completed).length)
    );

    const sweep = buildQuest({
      id: 'wk-sweep',
      category: 'weekly',
      periodKey: wPeriodKey,
      titleKey: 'rewardsQuestWkSweepTitle',
      descriptionKey: 'rewardsQuestWkSweepDesc',
      points: 50,
      current: slots.filter(q => q.completed).length,
      target: 3,
      actionTarget: 'rewards',
      actionRoute: '/rewards',
      claimedQuestKeys
    });

    const historicalSweep = buildQuest({
      id: 'wk-sweep',
      category: 'weekly',
      periodKey: wPeriodKey,
      titleKey: 'rewardsQuestWkSweepTitle',
      descriptionKey: 'rewardsQuestWkSweepDesc',
      points: 50,
      current: anyCompletedCount,
      target: 3,
      actionTarget: 'rewards',
      actionRoute: '/rewards',
      claimedQuestKeys
    });

    return { slots, sweep, allTemplates: [...allBuiltTemplates, historicalSweep] };
  };

  const { slots: weeklySlots, sweep: weeklySweep, allTemplates: currentWeekCatalog } = buildWeeklyForWeek(weekKey);

  // ---------------------------------------------------------------------------
  // 3. Seasonal Milestones (1,250 pts total = 300 + 300 + 350 + 300)
  // ---------------------------------------------------------------------------
  const requiredSeasonalPillars = Math.max(1, Math.min(3, availableWeeklyPillars));
  const seasonalQuests: RewardsQuestProgress[] = [
    buildQuest({
      id: 'seasonal-pillars',
      category: 'seasonal',
      periodKey: seasonId,
      titleKey: 'rewardsQuestSeasonalPillarsTitle',
      descriptionKey: 'rewardsQuestSeasonalPillarsDesc',
      titleParams: { count: requiredSeasonalPillars },
      descriptionParams: { count: requiredSeasonalPillars },
      points: 300,
      current: metrics.activePillarsInSeason.length,
      target: requiredSeasonalPillars,
      actionTarget: eligibility.canBridgeIn ? 'bridge' : 'send',
      actionRoute: eligibility.canBridgeIn ? '/receive' : '/send',
      claimedQuestKeys
    }),
    buildQuest({
      id: 'seasonal-streak',
      category: 'seasonal',
      periodKey: seasonId,
      titleKey: 'rewardsQuestSeasonalStreakTitle',
      descriptionKey: 'rewardsQuestSeasonalStreakDesc',
      points: 300,
      current: state.streak.longestWeeks,
      target: 4,
      actionTarget: 'rewards',
      actionRoute: '/rewards',
      claimedQuestKeys
    }),
    buildQuest({
      id: 'seasonal-active-days',
      category: 'seasonal',
      periodKey: seasonId,
      titleKey: 'rewardsQuestSeasonalDaysTitle',
      descriptionKey: 'rewardsQuestSeasonalDaysDesc',
      points: 350,
      current: metrics.activeDaysInSeasonCount,
      target: 14,
      actionTarget: 'send',
      actionRoute: eligibility.swapAvailable ? '/swap' : '/send',
      claimedQuestKeys
    }),
    buildQuest({
      id: 'seasonal-actions',
      category: 'seasonal',
      periodKey: seasonId,
      titleKey: 'rewardsQuestSeasonalActionsTitle',
      descriptionKey: 'rewardsQuestSeasonalActionsDesc',
      points: 300,
      current: metrics.qualifyingActionsCount,
      target: 10,
      actionTarget: 'send',
      actionRoute: eligibility.swapAvailable ? '/swap' : '/send',
      claimedQuestKeys
    })
  ];

  // ---------------------------------------------------------------------------
  // 4. Ecosystem Quests (+150 Miden Name / +250 Arcade GC — only rendered when enabled)
  // ---------------------------------------------------------------------------
  const allEcosystemTemplates: CandidateTemplate[] = [
    {
      id: 'ecosystem-miden-name',
      titleKey: 'rewardsQuestEcosystemNameTitle',
      descriptionKey: 'rewardsQuestEcosystemNameDesc',
      points: 150,
      current: metrics.midenNameCountInSeason,
      target: 1,
      actionTarget: 'miden-name',
      actionRoute: '/miden-name',
      eligible: eligibility.midenNameAvailable
    },
    {
      id: 'ecosystem-arcade-gc',
      titleKey: 'rewardsQuestEcosystemArcadeTitle',
      descriptionKey: 'rewardsQuestEcosystemArcadeDesc',
      points: 250,
      current: metrics.arcadeGcCountInSeason,
      target: 1,
      actionTarget: 'arcade',
      actionRoute: REWARDS_ARCADE_COINS_PATH,
      eligible: eligibility.arcadeGcAvailable
    }
  ];

  const allEcosystemCatalog = allEcosystemTemplates.map(tpl =>
    buildQuest({ ...tpl, category: 'ecosystem', periodKey: seasonId, claimedQuestKeys })
  );
  const ecosystemQuests = allEcosystemTemplates
    .filter(t => t.eligible)
    .map(tpl => buildQuest({ ...tpl, category: 'ecosystem', periodKey: seasonId, claimedQuestKeys }));

  const displayQuests = [...pioneerQuests, ...weeklySlots, weeklySweep, ...seasonalQuests, ...ecosystemQuests];

  // Full verification catalog across ALL templates & historical weeks preserves validly earned
  // claims if user switches platform (Desktop -> iOS), enters geo restriction, or rotates week.
  const priorWeekCatalog: RewardsQuestProgress[] = [];
  const seenHistoricalWeeks = new Set<string>([weekKey]);
  const prefix = `${seasonId}:`;
  for (const key of Object.keys(claimedQuestKeys)) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const colonIdx = rest.indexOf(':');
    if (colonIdx <= 0) continue;
    const histWeek = rest.slice(0, colonIdx);
    if (!/^\d{4}-W\d{2}$/.test(histWeek) || seenHistoricalWeeks.has(histWeek)) continue;
    seenHistoricalWeeks.add(histWeek);
    priorWeekCatalog.push(...buildWeeklyForWeek(histWeek).allTemplates);
  }

  const verificationCatalog = [
    ...allPioneerCatalog,
    ...currentWeekCatalog,
    ...priorWeekCatalog,
    ...seasonalQuests,
    ...allEcosystemCatalog
  ];

  const claimableQuestPointsByKey = claimableQuestPointsMap(verificationCatalog, claimedQuestKeys);

  return {
    quests: displayQuests,
    claimableQuestPointsByKey,
    weeklySlots,
    weeklySweep,
    pioneerCompletedCount: pioneerQuests.filter(q => q.completed).length,
    pioneerTotalCount: pioneerQuests.length
  };
}

/**
 * Maps canonical `questClaimKey` entries in `claimedQuestKeys` to points ONLY for completed quests in `quests`.
 * Guarantees claims cannot fabricate points for incomplete or out-of-season quests.
 */
export function claimableQuestPointsMap(
  quests: readonly RewardsQuestProgress[],
  claimedQuestKeys: Record<string, number>
): Record<string, number> {
  const byKey = new Map<string, RewardsQuestProgress>();
  for (const q of quests) {
    byKey.set(questClaimKey(q), q);
  }
  const out: Record<string, number> = {};
  for (const key of Object.keys(claimedQuestKeys)) {
    const q = byKey.get(key);
    if (q && q.completed) {
      out[key] = q.points;
    }
  }
  return out;
}
