import type { RewardsTierId } from './types';

export interface RewardsTierDefinition {
  id: RewardsTierId;
  order: number;
  minPoints: number;
  /** Percentage discount in basis points (2000 = 20%, 8000 = 80%). Exact integer multiples of 20% avoid truncation drift across all maxBuilderFeeBps in [0..100]. */
  discountBps: number;
  /** Additive point multiplier bonus in basis points (500 = +0.05x). */
  tierBonusBps: number;
  /** Number of Streak Shields granted once when unlocked in a season. */
  shieldGrant: number;
  titleKey: string;
}

export const REWARDS_TIERS: readonly RewardsTierDefinition[] = [
  {
    id: 'starter',
    order: 0,
    minPoints: 0,
    discountBps: 0,
    tierBonusBps: 0,
    shieldGrant: 0,
    titleKey: 'rewardsTierStarter'
  },
  {
    id: 'bronze',
    order: 1,
    minPoints: 500,
    discountBps: 2000,
    tierBonusBps: 500,
    shieldGrant: 1,
    titleKey: 'rewardsTierBronze'
  },
  {
    id: 'silver',
    order: 2,
    minPoints: 2_500,
    discountBps: 4000,
    tierBonusBps: 1000,
    shieldGrant: 1,
    titleKey: 'rewardsTierSilver'
  },
  {
    id: 'gold',
    order: 3,
    minPoints: 10_000,
    discountBps: 6000,
    tierBonusBps: 1500,
    shieldGrant: 1,
    titleKey: 'rewardsTierGold'
  },
  {
    id: 'obsidian',
    order: 4,
    minPoints: 35_000,
    discountBps: 8000,
    tierBonusBps: 2000,
    shieldGrant: 1,
    titleKey: 'rewardsTierObsidian'
  }
];

export const REWARDS_TIER_BY_ID: Readonly<Record<RewardsTierId, RewardsTierDefinition>> = {
  starter: REWARDS_TIERS[0]!,
  bronze: REWARDS_TIERS[1]!,
  silver: REWARDS_TIERS[2]!,
  gold: REWARDS_TIERS[3]!,
  obsidian: REWARDS_TIERS[4]!
};

export function tierForPoints(points: number): RewardsTierDefinition {
  const safePoints = Number.isFinite(points) ? Math.max(0, points) : 0;
  let matched = REWARDS_TIERS[0]!;
  for (const tier of REWARDS_TIERS) {
    if (safePoints >= tier.minPoints) matched = tier;
  }
  return matched;
}

export function nextTierFor(tierId: RewardsTierId): RewardsTierDefinition | null {
  const current = REWARDS_TIER_BY_ID[tierId];
  return REWARDS_TIERS[current.order + 1] ?? null;
}

export function higherTier(a: RewardsTierId, b: RewardsTierId): RewardsTierId {
  return REWARDS_TIER_BY_ID[a].order >= REWARDS_TIER_BY_ID[b].order ? a : b;
}

/**
 * During the 14-day season carryover grace window, previous season participants keep a step-down
 * fee tier (`max(0, prevPeakOrder - 1)`) strictly for HyperCore fee discounts.
 */
export function resolveCarryoverTier(
  prevPeakTierId: RewardsTierId | null | undefined,
  isInCarryoverGrace: boolean
): RewardsTierId | null {
  if (!isInCarryoverGrace || !prevPeakTierId) return null;
  const prevOrder = REWARDS_TIER_BY_ID[prevPeakTierId].order;
  if (prevOrder <= 0) return null;
  return REWARDS_TIERS[Math.max(0, prevOrder - 1)]!.id;
}

export function resolveEffectiveFeeTier(
  seasonTierId: RewardsTierId,
  carryoverTierId: RewardsTierId | null
): RewardsTierId {
  return carryoverTierId ? higherTier(seasonTierId, carryoverTierId) : seasonTierId;
}

const FALLBACK_TIER_LABELS: Readonly<Record<RewardsTierId, string>> = {
  starter: 'Starter',
  bronze: 'Bronze',
  silver: 'Silver',
  gold: 'Gold',
  obsidian: 'Obsidian'
};

export function formatRewardsTierLabel(tierId: RewardsTierId, t?: (key: string) => string): string {
  const key = REWARDS_TIER_BY_ID[tierId].titleKey;
  if (t) {
    const translated = t(key);
    if (translated && translated !== key) return translated;
  }
  return FALLBACK_TIER_LABELS[tierId];
}
