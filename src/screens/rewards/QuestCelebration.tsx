import React from 'react';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { AnimatedNumber } from 'components/ui/AnimatedNumber';
import { Button, ButtonVariant } from 'components/ui/Button';
import { IconButton } from 'components/ui/IconButton';
import { Pill, type PillSize } from 'components/ui/Pill';
import { durations, easings, springs, usePreset } from 'lib/animation';
import { formatRewardsTierLabel, REWARDS_TIER_BY_ID } from 'lib/rewards/tiers';
import type { RewardsTierId } from 'lib/rewards/types';
import { cn } from 'lib/ui/util';

import {
  formatRewardsPoints,
  formatTierBonusAddon,
  PRIVACY_MASK,
  TIER_VISUAL_STYLES,
  type RewardsFeeVisibility
} from './tier-styles';

export interface QuestCelebrationBurst {
  id: number;
  claimKey: string;
  questId: string;
  points: number;
  origin: { x: number; y: number };
  tierId: RewardsTierId;
  upgradedTier: boolean;
}

export interface TierUpCelebration {
  id: number;
  prevTierId: RewardsTierId;
  nextTierId: RewardsTierId;
  pointsAwarded: number;
  shieldsGained: number;
  effectiveFeeTierUpgraded: boolean;
}

interface BurstParticleSpec {
  dx: number;
  dy: number;
  size: number;
  kind: 'star' | 'gem' | 'dot';
  rot: number;
  delayMs: number;
  durMs: number;
  colorSlot: 0 | 1 | 2 | 3;
}

const QUEST_BURST_PARTICLES: readonly BurstParticleSpec[] = [
  { dx: -16, dy: -56, size: 10, kind: 'star', rot: 45, delayMs: 0, durMs: 660, colorSlot: 0 },
  { dx: 12, dy: -62, size: 9, kind: 'star', rot: -32, delayMs: 15, durMs: 690, colorSlot: 2 },
  { dx: -48, dy: -46, size: 10, kind: 'star', rot: 60, delayMs: 20, durMs: 720, colorSlot: 1 },
  { dx: 34, dy: -38, size: 8, kind: 'star', rot: -45, delayMs: 30, durMs: 630, colorSlot: 0 },
  { dx: -66, dy: -22, size: 7, kind: 'gem', rot: 120, delayMs: 10, durMs: 650, colorSlot: 3 },
  { dx: -34, dy: -54, size: 7, kind: 'gem', rot: -95, delayMs: 25, durMs: 700, colorSlot: 0 },
  { dx: 52, dy: -26, size: 6, kind: 'gem', rot: 110, delayMs: 15, durMs: 620, colorSlot: 1 },
  { dx: 24, dy: -16, size: 6, kind: 'gem', rot: -85, delayMs: 35, durMs: 600, colorSlot: 2 },
  { dx: -74, dy: 6, size: 4.5, kind: 'dot', rot: 0, delayMs: 20, durMs: 560, colorSlot: 2 },
  { dx: 64, dy: 10, size: 4.5, kind: 'dot', rot: 0, delayMs: 15, durMs: 580, colorSlot: 0 },
  { dx: -24, dy: -68, size: 4, kind: 'dot', rot: 0, delayMs: 30, durMs: 590, colorSlot: 1 },
  { dx: 18, dy: 18, size: 4, kind: 'dot', rot: 0, delayMs: 40, durMs: 540, colorSlot: 3 }
];

const TIER_CROWN_EXTRAS: readonly BurstParticleSpec[] = [
  { dx: -82, dy: -44, size: 11, kind: 'star', rot: 55, delayMs: 45, durMs: 760, colorSlot: 2 },
  { dx: 78, dy: -48, size: 11, kind: 'star', rot: -55, delayMs: 50, durMs: 760, colorSlot: 2 },
  { dx: 0, dy: -78, size: 11, kind: 'star', rot: 25, delayMs: 35, durMs: 780, colorSlot: 0 },
  { dx: -56, dy: -70, size: 8, kind: 'gem', rot: 135, delayMs: 60, durMs: 740, colorSlot: 2 },
  { dx: 56, dy: -70, size: 8, kind: 'gem', rot: -135, delayMs: 65, durMs: 740, colorSlot: 1 },
  { dx: -86, dy: 16, size: 5, kind: 'dot', rot: 0, delayMs: 55, durMs: 660, colorSlot: 2 },
  { dx: 86, dy: 18, size: 5, kind: 'dot', rot: 0, delayMs: 60, durMs: 660, colorSlot: 2 },
  { dx: 0, dy: 24, size: 5, kind: 'dot', rot: 0, delayMs: 70, durMs: 620, colorSlot: 0 }
];

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function computeSafeBurstOrigin(el: HTMLElement | null): { x: number; y: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 390;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 844;
  if (el) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2
      };
    }
  }
  return { x: vw * 0.5, y: vh * 0.35 };
}

function particleColorClass(slot: 0 | 1 | 2 | 3, tierId: RewardsTierId, kind: 'star' | 'gem' | 'dot'): string {
  const tierStyle = TIER_VISUAL_STYLES[tierId];
  const isSvg = kind === 'star';
  switch (slot) {
    case 0:
      return isSvg ? 'text-accent-primary' : 'bg-accent-primary';
    case 1:
      return isSvg ? 'text-positive-ink' : 'bg-status-positive';
    case 2:
      return isSvg ? tierStyle.accentClass : tierStyle.tintClass;
    case 3:
    default:
      return isSvg ? 'text-rewards-streak-ink' : 'bg-rewards-streak-ink';
  }
}

export interface QuestCelebrationPortalProps {
  bursts: readonly QuestCelebrationBurst[];
  privacyHidden: boolean;
}

export const QuestCelebrationPortal: React.FC<QuestCelebrationPortalProps> = ({ bursts, privacyHidden }) => {
  const { t } = useTranslation();
  const reduceMotion = useReducedMotion();

  if (reduceMotion || bursts.length === 0 || typeof document === 'undefined') {
    return null;
  }

  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 390;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 844;
  const horizontalSpread = vw <= 400 ? 0.65 : 1;

  return createPortal(
    <div
      data-testid="rewards-celebration-portal"
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[70] overflow-hidden select-none"
    >
      {bursts.map(burst => {
        const cx = clampNumber(burst.origin.x, 56, vw - 56);
        const cy = clampNumber(burst.origin.y, 64, vh - 56);
        const floatX = clampNumber(burst.origin.x, 80, vw - 80);
        const floatY = clampNumber(burst.origin.y - 10, 64, vh - 48);
        const particles = burst.upgradedTier ? [...QUEST_BURST_PARTICLES, ...TIER_CROWN_EXTRAS] : QUEST_BURST_PARTICLES;
        const floatLabel = privacyHidden
          ? t('rewardsQuestClaimed')
          : t('rewardsReceiptPlusPts', { pts: formatRewardsPoints(burst.points) });

        return (
          <div
            key={burst.id}
            data-testid={`rewards-quest-burst-${burst.questId}`}
            data-celebration-id={String(burst.id)}
            data-origin-x={burst.origin.x}
            data-origin-y={burst.origin.y}
            data-tier-up={burst.upgradedTier ? 'true' : 'false'}
          >
            <div className="fixed left-0 top-0" style={{ transform: `translate3d(${cx}px, ${cy}px, 0)` }}>
              <motion.span
                initial={{ opacity: 0.72, scale: 0.35, x: '-50%', y: '-50%' }}
                animate={{ opacity: 0, scale: 2.4, x: '-50%', y: '-50%' }}
                transition={{ duration: durations.extraSlow, ease: easings.easeOutCubic }}
                className="fixed left-0 top-0 size-8 rounded-full border-2 border-positive-ink/70"
              />
              {burst.upgradedTier && (
                <motion.span
                  initial={{ opacity: 0.72, scale: 0.35, x: '-50%', y: '-50%' }}
                  animate={{ opacity: 0, scale: 2.4, x: '-50%', y: '-50%' }}
                  transition={{ duration: durations.extraSlow, ease: easings.easeOutCubic, delay: 0.095 }}
                  className="fixed left-0 top-0 size-10 rounded-full border-2 border-positive-ink/70"
                />
              )}
              {particles.map((p, idx) => {
                const dx = Math.round(p.dx * horizontalSpread);
                const dy = p.dy;
                const colorClass = particleColorClass(p.colorSlot, burst.tierId, p.kind);
                const motionProps = {
                  initial: { opacity: 0, x: 0, y: 0, rotate: 0, scale: 0.35 },
                  animate: {
                    opacity: [0, 1, 1, 0],
                    x: [0, dx * 0.42, dx],
                    y: [0, dy * 0.42, dy],
                    rotate: [0, p.rot * 0.4, p.rot],
                    scale: [0.35, 1.08, 0.2]
                  },
                  transition: {
                    duration: p.durMs / 1000,
                    times: [0, 0.2, 0.7, 1],
                    ease: easings.easeOutCubic,
                    delay: p.delayMs / 1000
                  }
                };

                if (p.kind === 'star') {
                  return (
                    <motion.svg
                      key={idx}
                      viewBox="0 0 12 12"
                      width={p.size}
                      height={p.size}
                      fill="currentColor"
                      className={cn('fixed left-0 top-0', colorClass)}
                      style={{ marginLeft: -p.size / 2, marginTop: -p.size / 2 }}
                      {...motionProps}
                    >
                      <path d="M6 0L7.55 4.45L12 6L7.55 7.55L6 12L4.45 7.55L0 6L4.45 4.45Z" />
                    </motion.svg>
                  );
                }

                return (
                  <motion.span
                    key={idx}
                    className={cn('fixed left-0 top-0', p.kind === 'gem' ? 'rounded-sm' : 'rounded-full', colorClass)}
                    style={{
                      marginLeft: -p.size / 2,
                      marginTop: -p.size / 2,
                      width: `${p.size}px`,
                      height: `${p.kind === 'gem' ? Math.max(4, Math.round(p.size * 0.65)) : p.size}px`
                    }}
                    {...motionProps}
                  />
                );
              })}
            </div>

            <div className="fixed left-0 top-0" style={{ transform: `translate3d(${floatX}px, ${floatY}px, 0)` }}>
              <motion.span
                initial={{ opacity: 0, x: '-50%', y: 6, scale: 0.82 }}
                animate={{
                  opacity: [0, 1, 1, 0],
                  x: '-50%',
                  y: [6, -14, -32, -46],
                  scale: [0.82, 1.04, 1, 0.96]
                }}
                transition={{
                  duration: durations.shimmer,
                  times: [0, 0.18, 0.72, 1],
                  ease: easings.easeOutCubic,
                  delay: durations.stagger
                }}
                className="inline-flex items-center whitespace-nowrap rounded-full border border-positive-ink/25 bg-positive-tint px-2.5 py-0.5 text-badge font-extrabold tabular-nums text-positive-tint-ink shadow-raised"
                data-testid={`rewards-float-pts-${burst.questId}`}
              >
                {floatLabel}
              </motion.span>
            </div>
          </div>
        );
      })}
    </div>,
    document.body
  );
};

export interface QuestCardSheenProps {
  active: boolean;
  tierAccentVar?: string;
}

export const QuestCardSheen: React.FC<QuestCardSheenProps> = ({ active, tierAccentVar }) => {
  const reduceMotion = useReducedMotion();
  if (!active || reduceMotion) return null;

  const accent = tierAccentVar ?? 'var(--ds-positive-ink)';
  return (
    <span
      aria-hidden="true"
      data-celebrating="true"
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      <motion.span
        initial={{ x: '-130%', skewX: -18 }}
        animate={{ x: '230%', skewX: -18 }}
        transition={{ duration: durations.extraSlow, ease: easings.easeOutCubic, delay: durations.stagger }}
        className="absolute -inset-x-[20%] -inset-y-[10%]"
        style={{
          background: `linear-gradient(115deg, transparent 24%, color-mix(in srgb, ${accent} 22%, transparent) 46%, color-mix(in srgb, var(--ds-page) 32%, transparent) 54%, transparent 76%)`
        }}
      />
    </span>
  );
};

export interface QuestClaimActionProps {
  questId: string;
  claimKey: string;
  claimed: boolean;
  completed: boolean;
  isClaiming: boolean;
  justClaimed: boolean;
  actionTarget: string;
  actionRoute: string;
  actionCtaLabel: string;
  pillSize?: PillSize;
  onClaim: (claimKey: string, triggerEl: HTMLElement | null) => void;
  onNavigateAction: (route: string) => void;
}

export const QuestClaimAction: React.FC<QuestClaimActionProps> = ({
  questId,
  claimKey,
  claimed,
  completed,
  isClaiming,
  justClaimed,
  actionTarget,
  actionRoute,
  actionCtaLabel,
  pillSize = 'md',
  onClaim,
  onNavigateAction
}) => {
  const { t } = useTranslation();
  const reduceMotion = useReducedMotion();

  const swapTransition = reduceMotion ? { duration: 0.001 } : springs.snappy;
  const mode: 'claimed' | 'claim' | 'go' | 'none' = claimed
    ? 'claimed'
    : completed
      ? 'claim'
      : actionTarget !== 'rewards'
        ? 'go'
        : 'none';

  return (
    <div className="relative flex min-h-9 shrink-0 items-center justify-end">
      <AnimatePresence mode="popLayout" initial={false}>
        {mode === 'claimed' && (
          <motion.div
            key="claimed"
            initial={justClaimed ? { opacity: 0, scale: reduceMotion ? 1 : 0.78 } : false}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: reduceMotion ? 1 : 0.9 }}
            transition={swapTransition}
          >
            <Pill
              size={pillSize}
              tone="positive"
              icon={
                justClaimed && !reduceMotion ? (
                  <svg
                    viewBox="0 0 14 14"
                    className="size-3.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2.2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <motion.path
                      d="M2.5 7.5L5.5 10.5L11.5 3.5"
                      initial={{ pathLength: 0 }}
                      animate={{ pathLength: 1 }}
                      transition={{ duration: durations.fast, delay: 0.04, ease: easings.easeOutCubic }}
                    />
                  </svg>
                ) : (
                  <Icon name={IconName.Checkmark} size="xs" fill="currentColor" className="[&_path]:fill-current" />
                )
              }
              data-testid={`rewards-quest-claimed-${questId}`}
            >
              {t('rewardsQuestClaimed')}
            </Pill>
          </motion.div>
        )}

        {mode === 'claim' && (
          <motion.div
            key="claim"
            initial={false}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: reduceMotion ? 1 : 0.86 }}
            transition={{ duration: reduceMotion ? 0.001 : durations.fast, ease: easings.easeOutCubic }}
          >
            <Button
              size="sm"
              isLoading={isClaiming}
              disabled={isClaiming}
              onClick={e => onClaim(claimKey, e.currentTarget)}
              data-testid={`rewards-claim-quest-${questId}`}
            >
              {t('rewardsClaim')}
            </Button>
          </motion.div>
        )}

        {mode === 'go' && (
          <motion.div
            key="go"
            initial={false}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={swapTransition}
          >
            <Button
              size="sm"
              variant={ButtonVariant.Secondary}
              onClick={() => onNavigateAction(actionRoute)}
              data-testid={`rewards-go-quest-${questId}`}
            >
              {actionCtaLabel}
            </Button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export interface TierUpBannerProps {
  tierUp: TierUpCelebration | null;
  isMainnet: boolean;
  feeVisibility: RewardsFeeVisibility;
  onShare: () => void;
  onDismiss: () => void;
  onHoverChange?: (hovered: boolean) => void;
}

export const TierUpBanner: React.FC<TierUpBannerProps> = ({
  tierUp,
  isMainnet,
  feeVisibility,
  onShare,
  onDismiss,
  onHoverChange
}) => {
  const { t } = useTranslation();
  const pop = usePreset('pop');

  const tierDef = tierUp ? REWARDS_TIER_BY_ID[tierUp.nextTierId] : null;
  const tierStyle = tierUp ? TIER_VISUAL_STYLES[tierUp.nextTierId] : null;
  const effectiveDiscountBps =
    tierUp?.nextTierId === 'obsidian' && feeVisibility.obsidianOmitsBuilder ? 10_000 : (tierDef?.discountBps ?? 0);
  const feeDiscountPct = Math.round(effectiveDiscountBps / 100);
  const showFeePerk = Boolean(
    tierUp && isMainnet && feeVisibility.hasAnyFeeDiscount && tierUp.effectiveFeeTierUpgraded && feeDiscountPct > 0
  );

  return (
    <AnimatePresence initial={false}>
      {tierUp && tierDef && tierStyle && (
        <motion.div
          key={tierUp.id}
          initial={pop.initial}
          animate={pop.animate}
          exit={pop.exit}
          transition={pop.transition}
          role="status"
          data-testid="rewards-tier-up-banner"
          data-tier={tierUp.nextTierId}
          onMouseEnter={() => onHoverChange?.(true)}
          onMouseLeave={() => onHoverChange?.(false)}
          className="relative flex flex-col gap-2.5 rounded-2xl border border-hairline bg-page p-3.5 shadow-raised sm:flex-row sm:items-center sm:justify-between"
          style={{ borderColor: tierStyle.accentVar }}
        >
          <QuestCardSheen active tierAccentVar={tierStyle.accentVar} />

          <div className="relative flex min-w-0 flex-1 items-start gap-3">
            <span
              className={cn(
                'flex size-9 shrink-0 items-center justify-center rounded-full',
                tierStyle.tintClass,
                tierStyle.inkClass
              )}
              aria-hidden="true"
            >
              <Icon name={IconName.ProfileBadge} size="sm" />
            </span>

            <div className="min-w-0 flex-1">
              <p className="truncate text-row-title font-extrabold text-ink">
                {t('rewardsTierUpTitle', { tier: formatRewardsTierLabel(tierUp.nextTierId, t) })}
              </p>

              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Pill size="xs" tone="selected">
                  {t('rewardsTierUpMultiplier', { addon: formatTierBonusAddon(tierDef.tierBonusBps) })}
                </Pill>
                {tierUp.shieldsGained > 0 && (
                  <Pill size="xs" tone="positive">
                    {tierUp.shieldsGained === 1
                      ? t('rewardsTierUpShieldOne')
                      : t('rewardsTierUpShieldPlural', { count: tierUp.shieldsGained })}
                  </Pill>
                )}
                {showFeePerk && (
                  <Pill size="xs" tone="positive" data-testid="rewards-tier-up-fee-perk">
                    {t('rewardsTierUpFeeDiscount', { pct: feeDiscountPct })}
                  </Pill>
                )}
              </div>
            </div>
          </div>

          <div className="relative flex shrink-0 items-center justify-end gap-1.5">
            <Button size="sm" variant={ButtonVariant.Secondary} onClick={onShare} data-testid="rewards-tier-up-share">
              {t('rewardsTierUpShareCta')}
            </Button>
            <IconButton
              appearance="circle"
              circleSize="32"
              icon={IconName.Close}
              label={t('rewardsTierUpDismissAria')}
              onClick={onDismiss}
              data-testid="rewards-tier-up-dismiss"
            />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

const formatLedgerPoints = (v: number) => formatRewardsPoints(v, false);

export interface ClaimFeedbackHudProps {
  visible: boolean;
  showLedgerCounter: boolean;
  totalPoints: number | null;
  sessionDeltaPoints: number;
  privacyHidden: boolean;
}

export const ClaimFeedbackHud: React.FC<ClaimFeedbackHudProps> = ({
  visible,
  showLedgerCounter,
  totalPoints,
  sessionDeltaPoints,
  privacyHidden
}) => {
  const { t } = useTranslation();
  const pop = usePreset('pop');

  return (
    <div className="pointer-events-none sticky bottom-[calc(0.75rem+var(--wallet-control-safe-bottom,0px))] z-30 flex h-0 items-end justify-center overflow-visible">
      <AnimatePresence>
        {visible && (
          <motion.div
            key="rewards-claim-feedback"
            initial={pop.initial}
            animate={pop.animate}
            exit={pop.exit}
            transition={pop.transition}
            data-testid="rewards-claim-feedback"
            className="pointer-events-auto flex max-w-[min(23rem,calc(100vw-2rem))] items-center gap-2 rounded-full border border-hairline bg-page px-3.5 py-2 shadow-raised"
          >
            <span
              className="flex size-5 shrink-0 items-center justify-center rounded-full bg-positive-tint text-positive-tint-ink"
              aria-hidden="true"
            >
              <Icon name={IconName.Checkmark} size="xs" fill="currentColor" className="[&_path]:fill-current" />
            </span>

            <span className="truncate text-badge font-semibold text-ink">{t('rewardsQuestClaimSuccess')}</span>

            {showLedgerCounter && (
              <span className="flex shrink-0 items-center gap-1 border-l border-hairline pl-2 tabular-nums">
                <AnimatedNumber
                  value={privacyHidden || totalPoints === null ? null : totalPoints}
                  format={formatLedgerPoints}
                  placeholder={PRIVACY_MASK}
                  animateFromZero
                  className="text-badge font-extrabold text-ink"
                  data-testid="rewards-hud-total-points"
                />
                {!privacyHidden && sessionDeltaPoints > 0 && (
                  <span className="text-badge font-extrabold text-positive-ink">
                    {t('rewardsReceiptPlusPts', { pts: formatRewardsPoints(sessionDeltaPoints) })}
                  </span>
                )}
              </span>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
