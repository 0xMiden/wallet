import { IconName } from 'app/icons/v2';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPerpsConfig, selectPredictionsConfig, selectRewardsConfig } from 'lib/remote-config/values';
import type { QuestActionTarget, RewardsReceiptStatusReason, RewardsTierId, RewardsVertical } from 'lib/rewards/types';

export interface TierVisualStyle {
  badgeClass: string;
  inkClass: string;
  accentClass: string;
  tintClass: string;
  accentVar: string;
  inkVar: string;
  tintVar: string;
  canvasGradient: readonly [string, string];
  canvasAccent: string;
  canvasPillBg: string;
  canvasPillInk: string;
}

export const TIER_VISUAL_STYLES: Readonly<Record<RewardsTierId, TierVisualStyle>> = {
  starter: {
    badgeClass: 'bg-tier-starter-tint text-tier-starter-ink border-transparent',
    inkClass: 'text-tier-starter-ink',
    accentClass: 'text-tier-starter-accent',
    tintClass: 'bg-tier-starter-tint',
    accentVar: 'var(--tier-starter-accent)',
    inkVar: 'var(--tier-starter-ink)',
    tintVar: 'var(--tier-starter-tint)',
    canvasGradient: ['#232830', '#38414f'],
    canvasAccent: '#c8d2e0',
    canvasPillBg: 'rgba(200, 210, 224, 0.16)',
    canvasPillInk: '#ffffff'
  },
  bronze: {
    badgeClass: 'bg-tier-bronze-tint text-tier-bronze-ink border-transparent',
    inkClass: 'text-tier-bronze-ink',
    accentClass: 'text-tier-bronze-accent',
    tintClass: 'bg-tier-bronze-tint',
    accentVar: 'var(--tier-bronze-accent)',
    inkVar: 'var(--tier-bronze-ink)',
    tintVar: 'var(--tier-bronze-tint)',
    canvasGradient: ['#3a2115', '#6e371b'],
    canvasAccent: '#f4ad84',
    canvasPillBg: 'rgba(244, 173, 132, 0.2)',
    canvasPillInk: '#ffffff'
  },
  silver: {
    badgeClass: 'bg-tier-silver-tint text-tier-silver-ink border-transparent',
    inkClass: 'text-tier-silver-ink',
    accentClass: 'text-tier-silver-accent',
    tintClass: 'bg-tier-silver-tint',
    accentVar: 'var(--tier-silver-accent)',
    inkVar: 'var(--tier-silver-ink)',
    tintVar: 'var(--tier-silver-tint)',
    canvasGradient: ['#1d2838', '#334d6e'],
    canvasAccent: '#b2ccf0',
    canvasPillBg: 'rgba(178, 204, 240, 0.2)',
    canvasPillInk: '#ffffff'
  },
  gold: {
    badgeClass: 'bg-tier-gold-tint text-tier-gold-ink border-transparent',
    inkClass: 'text-tier-gold-ink',
    accentClass: 'text-tier-gold-accent',
    tintClass: 'bg-tier-gold-tint',
    accentVar: 'var(--tier-gold-accent)',
    inkVar: 'var(--tier-gold-ink)',
    tintVar: 'var(--tier-gold-tint)',
    canvasGradient: ['#33270f', '#6b4d12'],
    canvasAccent: '#f3c864',
    canvasPillBg: 'rgba(243, 200, 100, 0.22)',
    canvasPillInk: '#ffffff'
  },
  obsidian: {
    badgeClass: 'bg-tier-obsidian-tint text-tier-obsidian-ink border-transparent',
    inkClass: 'text-tier-obsidian-ink',
    accentClass: 'text-tier-obsidian-accent',
    tintClass: 'bg-tier-obsidian-tint',
    accentVar: 'var(--tier-obsidian-accent)',
    inkVar: 'var(--tier-obsidian-ink)',
    tintVar: 'var(--tier-obsidian-tint)',
    canvasGradient: ['#201a33', '#423275'],
    canvasAccent: '#cec4f9',
    canvasPillBg: 'rgba(206, 196, 249, 0.2)',
    canvasPillInk: '#ffffff'
  }
};

export interface RewardsFeeVisibility {
  perpsMaxBps: number;
  predictionsMaxBps: number;
  hasPerpsFeeDiscount: boolean;
  hasPredictionsFeeDiscount: boolean;
  hasAnyFeeDiscount: boolean;
  obsidianOmitsBuilder: boolean;
}

/**
 * Resolves remote builder-fee caps so UI screens stay completely silent about trading fee discounts
 * or basis points whenever a venue's `maxBuilderFeeBps === 0`.
 */
export function useRewardsFeeVisibility(): RewardsFeeVisibility {
  const snapshot = useBridgeConfigSnapshot({ load: false });
  const perpsCfg = selectPerpsConfig(snapshot);
  const predictionsCfg = selectPredictionsConfig(snapshot);
  const rewardsCfg = selectRewardsConfig(snapshot);

  const perpsMaxBps =
    typeof perpsCfg?.maxBuilderFeeBps === 'number' && Number.isFinite(perpsCfg.maxBuilderFeeBps)
      ? Math.max(0, perpsCfg.maxBuilderFeeBps)
      : 0;
  const predictionsMaxBps =
    typeof predictionsCfg?.maxBuilderFeeBps === 'number' && Number.isFinite(predictionsCfg.maxBuilderFeeBps)
      ? Math.max(0, predictionsCfg.maxBuilderFeeBps)
      : 0;
  const perpsMaxTenths = Math.floor(perpsMaxBps * 10);
  const predictionsMaxTenths = Math.floor(predictionsMaxBps * 10);

  return {
    perpsMaxBps,
    predictionsMaxBps,
    hasPerpsFeeDiscount: perpsMaxTenths > 0,
    hasPredictionsFeeDiscount: predictionsMaxTenths > 0,
    hasAnyFeeDiscount: perpsMaxTenths > 0 || predictionsMaxTenths > 0,
    obsidianOmitsBuilder: rewardsCfg?.obsidianOmitsBuilder === true
  };
}

export const PRIVACY_MASK = '••••';

export function formatRewardsPoints(points: number, masked = false): string {
  if (masked) return PRIVACY_MASK;
  const safe = Number.isFinite(points) ? Math.max(0, Math.round(points)) : 0;
  return safe.toLocaleString();
}

export function formatPointsMultiplier(tierBonusBps: number, streakMultiplierBps = 10_000): string {
  const tierAddon = Number.isFinite(tierBonusBps) ? Math.max(0, tierBonusBps) : 0;
  const streakAddon = Number.isFinite(streakMultiplierBps) ? Math.max(0, streakMultiplierBps - 10_000) : 0;
  const multiplier = 1 + (tierAddon + streakAddon) / 10_000;
  return `${multiplier.toFixed(2)}x`;
}

export function formatTierBonusAddon(tierBonusBps: number): string {
  const safe = Number.isFinite(tierBonusBps) ? Math.max(0, tierBonusBps) : 0;
  return `+${(safe / 10_000).toFixed(2)}x`;
}

export function verticalTitleKey(vertical: RewardsVertical): string {
  switch (vertical) {
    case 'perps':
      return 'rewardsVerticalPerps';
    case 'predictions':
      return 'rewardsVerticalPredictions';
    case 'pred-win':
      return 'rewardsVerticalPredWin';
    case 'swap':
      return 'rewardsVerticalSwap';
    case 'earn-deposit':
      return 'rewardsVerticalEarnDeposit';
    case 'earn-hold':
      return 'rewardsVerticalEarnHold';
    case 'bridge-in':
      return 'rewardsVerticalBridgeIn';
    case 'bridge-out':
      return 'rewardsVerticalBridgeOut';
    case 'send':
      return 'rewardsVerticalSend';
    case 'miden-name':
      return 'rewardsVerticalMidenName';
    case 'arcade-gc':
      return 'rewardsVerticalArcadeGc';
    case 'legacy-badge':
      return 'rewardsVerticalLegacyBadge';
  }
}

export function verticalIconName(vertical: RewardsVertical): IconName {
  switch (vertical) {
    case 'perps':
      return IconName.Perps;
    case 'predictions':
    case 'pred-win':
      return IconName.Predictions;
    case 'swap':
      return IconName.Convert;
    case 'earn-deposit':
    case 'earn-hold':
      return IconName.Earn;
    case 'bridge-in':
      return IconName.BridgeIn;
    case 'bridge-out':
      return IconName.BridgeOut;
    case 'send':
      return IconName.Send;
    case 'miden-name':
      return IconName.ProfileBadge;
    case 'arcade-gc':
      return IconName.Arcade;
    case 'legacy-badge':
      return IconName.ProfileBadge;
  }
}

export function receiptReasonKey(reason: RewardsReceiptStatusReason | undefined): string {
  switch (reason) {
    case 'daily-cap':
      return 'rewardsReasonDailyCap';
    case 'weekly-cap':
      return 'rewardsReasonWeeklyCap';
    case 'wash-penalty':
      return 'rewardsReasonWashPenalty';
    case 'below-floor':
      return 'rewardsReasonBelowFloor';
    case 'net-flow-zero':
      return 'rewardsReasonNetFlowZero';
    case 'bridge-out-zero':
      return 'rewardsReasonBridgeOutZero';
    case 'duplicate-outcome':
      return 'rewardsReasonDuplicateOutcome';
    case 'roi-below-threshold':
      return 'rewardsReasonRoiBelow';
    case 'unpriced-fail-closed':
      return 'rewardsReasonUnpriced';
    case 'credited':
    default:
      return 'rewardsReasonCredited';
  }
}

export function questActionCtaKey(target: QuestActionTarget): string {
  switch (target) {
    case 'swap':
      return 'rewardsQuestCtaSwap';
    case 'perps':
      return 'rewardsQuestCtaPerps';
    case 'predictions':
      return 'rewardsQuestCtaPredictions';
    case 'earn':
      return 'rewardsQuestCtaEarn';
    case 'bridge':
      return 'rewardsQuestCtaBridge';
    case 'send':
      return 'rewardsQuestCtaSend';
    case 'arcade':
      return 'rewardsQuestCtaArcade';
    case 'miden-name':
      return 'rewardsQuestCtaName';
    case 'rewards':
    default:
      return 'rewardsQuestCtaExplore';
  }
}
