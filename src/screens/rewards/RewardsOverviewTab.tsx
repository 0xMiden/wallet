import React, { useEffect, useMemo, useRef, useState } from 'react';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { AnimatedNumber } from 'components/ui/AnimatedNumber';
import { Card } from 'components/ui/Card';
import { EmptyState } from 'components/ui/EmptyState';
import { ListRow } from 'components/ui/ListRow';
import { Pill } from 'components/ui/Pill';
import { ProgressMeter } from 'components/ui/ProgressMeter';
import { SectionHeader } from 'components/ui/SectionHeader';
import { TextAction } from 'components/ui/TextAction';
import { durations, easings, springs, usePreset } from 'lib/animation';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { getNumberSymbols } from 'lib/i18n/core';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { questClaimKey } from 'lib/rewards/quests';
import { DAY_MS, formatCountdownParts, resolveActiveSeason } from 'lib/rewards/seasons';
import { REWARDS_TIER_BY_ID, formatRewardsTierLabel, nextTierFor } from 'lib/rewards/tiers';
import type {
  IRewardsReceipt,
  PendingRewardsActivity,
  RewardsPersistedState,
  RewardsQuestProgress,
  RewardsTierId
} from 'lib/rewards/types';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { QuestCardSheen, QuestClaimAction, type TierUpCelebration } from './QuestCelebration';
import {
  PRIVACY_MASK,
  TIER_VISUAL_STYLES,
  formatPointsMultiplier,
  formatRewardsPoints,
  questActionCtaKey,
  verticalIconName,
  verticalTitleKey,
  type RewardsFeeVisibility
} from './tier-styles';

export interface RewardsOverviewTabProps {
  state: RewardsPersistedState | null;
  effectiveFeeTierId: RewardsTierId;
  receipts: readonly IRewardsReceipt[];
  quests: readonly RewardsQuestProgress[];
  pending: readonly PendingRewardsActivity[];
  privacyHidden: boolean;
  isMainnet: boolean;
  claimingKeys: ReadonlySet<string>;
  recentlyClaimedKeys: ReadonlySet<string>;
  heroCelebrating: boolean;
  sessionDeltaPoints: number;
  activeTierUp: TierUpCelebration | null;
  feeVisibility: RewardsFeeVisibility;
  onClaimQuest: (claimKey: string, triggerEl?: HTMLElement | null) => void;
  onOpenQuestsTab: () => void;
  onSelectReceipt: (receipt: IRewardsReceipt) => void;
}

const INITIAL_RECEIPT_LIMIT = 6;
const formatHeroPoints = (v: number) => formatRewardsPoints(v, false);

export const RewardsOverviewTab: React.FC<RewardsOverviewTabProps> = ({
  state,
  effectiveFeeTierId,
  receipts,
  quests,
  pending,
  privacyHidden,
  isMainnet,
  claimingKeys,
  recentlyClaimedKeys,
  heroCelebrating,
  sessionDeltaPoints,
  activeTierUp,
  feeVisibility,
  onClaimQuest,
  onOpenQuestsTab,
  onSelectReceipt
}) => {
  const { t } = useTranslation();
  const reduceMotion = useReducedMotion();
  const pop = usePreset('pop');
  const [showAllReceipts, setShowAllReceipts] = useState(false);
  const [tierCrossoverStage, setTierCrossoverStage] = useState<'idle' | 'ceiling' | 'reset'>('idle');
  const numberSymbols = getNumberSymbols();

  const canAnimateBrowser = typeof window !== 'undefined' && typeof window.matchMedia === 'function';
  useEffect(() => {
    if (!activeTierUp || reduceMotion || !canAnimateBrowser) {
      setTierCrossoverStage('idle');
      return;
    }
    setTierCrossoverStage('ceiling');
    const resetTimer = setTimeout(() => setTierCrossoverStage('reset'), 280);
    const settleTimer = setTimeout(() => setTierCrossoverStage('idle'), 330);
    return () => {
      clearTimeout(resetTimer);
      clearTimeout(settleTimer);
    };
  }, [activeTierUp, canAnimateBrowser, reduceMotion]);

  const tierId: RewardsTierId = state?.tierId ?? 'starter';
  const tierDef = REWARDS_TIER_BY_ID[tierId];
  const tierStyle = TIER_VISUAL_STYLES[tierId];
  const prevTierRef = useRef(tierId);
  const [tierPopSeq, setTierPopSeq] = useState(0);
  useEffect(() => {
    if (prevTierRef.current !== tierId) {
      prevTierRef.current = tierId;
      if (!reduceMotion && activeTierUp) {
        setTierPopSeq(seq => seq + 1);
      }
    }
  }, [tierId, reduceMotion, activeTierUp]);
  const nextTier = nextTierFor(tierId);
  const totalPoints = state?.totalPoints ?? 0;
  const streak = state?.streak;
  const streakWeeks = streak?.currentWeeks ?? 0;
  const shieldsHeld = streak?.shieldsHeld ?? 0;
  const multiplierText = formatPointsMultiplier(tierDef.tierBonusBps, streak?.multiplierBps ?? 10_000);

  const nowMs = state?.highWaterNowMs && state.highWaterNowMs > 0 ? state.highWaterNowMs : Date.now();
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const remoteSeason = selectRewardsConfig(bridgeSnapshot)?.season;
  const season = useMemo(() => resolveActiveSeason(nowMs, remoteSeason), [nowMs, remoteSeason]);
  const seasonCountdown = useMemo(
    () => formatCountdownParts(Math.max(0, season.endsAt - nowMs)),
    [season.endsAt, nowMs]
  );
  const weekCountdown = useMemo(() => formatCountdownParts(streak?.weekEndsInMs ?? 0), [streak?.weekEndsInMs]);

  const tierProgressSpan = nextTier ? Math.max(1, nextTier.minPoints - tierDef.minPoints) : 1;
  const tierProgressVal = nextTier ? Math.max(0, Math.min(tierProgressSpan, totalPoints - tierDef.minPoints)) : 1;
  const meterVal = tierCrossoverStage === 'ceiling' ? 1 : tierCrossoverStage === 'reset' ? 0 : tierProgressVal;
  const meterMax = tierCrossoverStage === 'ceiling' ? 1 : tierProgressSpan;
  const pointsToNext = nextTier ? Math.max(0, nextTier.minPoints - totalPoints) : 0;

  const previewQuests = useMemo(() => {
    const claimableOrHolding = quests.filter(
      q => (q.completed && !q.claimed) || recentlyClaimedKeys.has(questClaimKey(q))
    );
    const active = quests.filter(q => !q.completed && !recentlyClaimedKeys.has(questClaimKey(q)));
    return [...claimableOrHolding, ...active].slice(0, Math.max(3, claimableOrHolding.length));
  }, [quests, recentlyClaimedKeys]);

  const visibleReceipts = showAllReceipts ? receipts : receipts.slice(0, INITIAL_RECEIPT_LIMIT);
  const activeWeekdays = Math.min(7, streak?.activeDaysThisWeek.length ?? 0);

  const showSavedFees = isMainnet && feeVisibility.hasAnyFeeDiscount && (state?.estimatedFeesSavedUsd ?? 0) > 0;

  const seasonRemainingLabel =
    seasonCountdown.days > 0
      ? t('rewardsCountdownDaysHours', { days: seasonCountdown.days, hours: seasonCountdown.hours })
      : t('rewardsCountdownHoursMins', { hours: seasonCountdown.hours, minutes: seasonCountdown.minutes });

  const weekRemainingLabel =
    weekCountdown.days > 0
      ? t('rewardsCountdownDaysHours', { days: weekCountdown.days, hours: weekCountdown.hours })
      : t('rewardsCountdownHoursMins', { hours: weekCountdown.hours, minutes: weekCountdown.minutes });

  return (
    <div className="flex flex-col gap-5 overflow-x-clip" data-testid="rewards-overview-tab">
      <Card surface="outline" padding="tile" className="relative flex flex-col gap-4" data-testid="rewards-season-hero">
        <QuestCardSheen
          active={heroCelebrating}
          tierAccentVar={activeTierUp ? TIER_VISUAL_STYLES[activeTierUp.nextTierId].accentVar : undefined}
        />
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <motion.span
              key={tierPopSeq}
              initial={tierPopSeq > 0 ? { scale: reduceMotion ? 1 : 0.78 } : false}
              animate={{ scale: 1 }}
              transition={reduceMotion ? { duration: 0.001 } : springs.tabSwitch}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-badge font-bold transition-colors',
                tierStyle.badgeClass
              )}
              data-testid="rewards-hero-tier-pill"
            >
              <Icon name={IconName.ProfileBadge} size="xs" aria-hidden="true" />
              {formatRewardsTierLabel(tierId, t)}
            </motion.span>
            <Pill
              size="sm"
              tone={seasonCountdown.urgent ? 'warning' : 'neutral'}
              data-testid="rewards-season-countdown"
            >
              {t('rewardsSeasonNumber', { number: season.number })}
              {' · '}
              {seasonRemainingLabel}
            </Pill>
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-caption-heading text-muted">{t('rewardsSeasonPointsLabel')}</span>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <AnimatedNumber
                value={privacyHidden || !state ? null : totalPoints}
                format={formatHeroPoints}
                placeholder={privacyHidden ? PRIVACY_MASK : formatRewardsPoints(0)}
                animateFromZero
                className="text-hero-value text-ink"
                data-testid="rewards-total-points"
              />
              {!privacyHidden && (
                <AnimatePresence>
                  {sessionDeltaPoints > 0 && (
                    <motion.span
                      key={sessionDeltaPoints}
                      initial={pop.initial}
                      animate={pop.animate}
                      exit={pop.exit}
                      transition={pop.transition}
                      className="inline-flex items-center rounded-full bg-positive-tint px-2 py-0.5 text-badge font-extrabold tabular-nums text-positive-tint-ink"
                      data-testid="rewards-points-delta"
                    >
                      {t('rewardsReceiptPlusPts', { pts: formatRewardsPoints(sessionDeltaPoints) })}
                    </motion.span>
                  )}
                </AnimatePresence>
              )}
            </div>
            <span className="text-right text-caption text-muted tabular-nums">
              {nextTier
                ? t('rewardsNextTierHint', {
                    points: privacyHidden ? PRIVACY_MASK : formatRewardsPoints(pointsToNext),
                    tier: formatRewardsTierLabel(nextTier.id, t)
                  })
                : t('rewardsMaxTierReached')}
            </span>
          </div>
        </div>

        {privacyHidden ? (
          <div data-testid="rewards-tier-progress" className="h-2 w-full overflow-hidden rounded-full bg-fill" />
        ) : (
          <ProgressMeter
            value={meterVal}
            max={meterMax}
            instant={tierCrossoverStage === 'reset'}
            barClassName={tierCrossoverStage === 'ceiling' ? 'bg-status-positive' : undefined}
            aria-label={t('rewardsTierProgressAria')}
            data-testid="rewards-tier-progress"
          />
        )}

        <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-3">
          <Card surface="fill" padding="row" className="min-w-0 px-3" data-testid="rewards-multiplier-stat">
            <span className="block text-caption text-muted">{t('rewardsMultiplierLabel')}</span>
            <span className={cn('mt-0.5 block text-row-title font-bold tabular-nums', tierStyle.accentClass)}>
              {multiplierText}
            </span>
          </Card>

          <Card surface="fill" padding="row" className="min-w-0 px-3" data-testid="rewards-streak-stat">
            <span className="block text-caption text-muted">{t('rewardsStreakLabel')}</span>
            <span className="mt-0.5 block text-row-title font-bold tabular-nums text-ink">
              {t('rewardsWeeksShort', { count: streakWeeks })}
            </span>
          </Card>

          <Card
            surface="fill"
            padding="row"
            className="col-span-2 min-w-0 px-3 sm:col-span-1"
            data-testid="rewards-shields-stat"
          >
            <span className="block text-caption text-muted">{t('rewardsShieldsLabel')}</span>
            <span className="mt-0.5 block text-row-title font-bold tabular-nums text-ink">{shieldsHeld}</span>
          </Card>
        </div>

        {showSavedFees && state && (
          <Card
            surface="fill"
            padding="row"
            className="flex items-center justify-between gap-2"
            data-testid="rewards-fees-saved-card"
          >
            <div className="min-w-0">
              <span className="block text-caption text-muted">{t('rewardsEstFeesSavedLabel')}</span>
              <span className="block text-caption-heading text-ink">
                {t('rewardsActiveFeeTierSummary', { tier: formatRewardsTierLabel(effectiveFeeTierId, t) })}
              </span>
            </div>
            <span className="text-row-title font-bold tabular-nums text-positive-ink">
              {privacyHidden
                ? PRIVACY_MASK
                : formatUsdDisplay(state.estimatedFeesSavedUsd, {
                    separators: { group: numberSymbols.group, decimal: numberSymbols.decimal }
                  })}
            </span>
          </Card>
        )}
      </Card>

      <section data-testid="rewards-streak-card">
        <SectionHeader
          size="md"
          className="px-1"
          action={
            streak?.atRisk ? (
              <Pill size="sm" tone="warning" data-testid="rewards-streak-at-risk">
                {t('rewardsStreakAtRiskPill')}
              </Pill>
            ) : (
              <Pill size="sm" tone="neutral">
                {t('rewardsWeekResetIn', { time: weekRemainingLabel })}
              </Pill>
            )
          }
        >
          {t('rewardsWeeklyStreakHeading')}
        </SectionHeader>
        <Card surface="outline" padding="tile" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-rewards-streak-tint text-rewards-streak-ink">
                <Icon name={IconName.Bolt} size="sm" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-row-title text-ink">
                  {t('rewardsStreakWeeksSummary', { current: streakWeeks, longest: streak?.longestWeeks ?? 0 })}
                </p>
                <p className="text-caption text-muted">
                  {shieldsHeld === 1
                    ? t('rewardsShieldProtectionActiveOne')
                    : shieldsHeld > 1
                      ? t('rewardsShieldProtectionActivePlural', { count: shieldsHeld })
                      : t('rewardsStreakEarnShieldHint')}
                </p>
              </div>
            </div>
            <span className="shrink-0 text-badge font-bold text-rewards-streak-ink tabular-nums">
              {t('rewardsActiveDaysFraction', { count: activeWeekdays })}
            </span>
          </div>
          <ProgressMeter value={activeWeekdays} max={7} aria-label={t('rewardsWeeklyStreakHeading')} />
        </Card>
      </section>

      {previewQuests.length > 0 && (
        <section data-testid="rewards-overview-quests">
          <SectionHeader
            size="md"
            className="px-1"
            action={
              <TextAction onClick={onOpenQuestsTab} data-testid="rewards-view-all-quests">
                {t('rewardsViewAllQuests')}
              </TextAction>
            }
          >
            {t('rewardsFeaturedQuestsHeading')}
          </SectionHeader>
          <div className="flex flex-col gap-2.5">
            <AnimatePresence initial={false}>
              {previewQuests.map(quest => {
                const cKey = questClaimKey(quest);
                const isClaiming = claimingKeys.has(cKey);
                const isCelebrating = recentlyClaimedKeys.has(cKey);
                return (
                  <motion.div
                    key={cKey}
                    layout={reduceMotion ? false : 'position'}
                    initial={false}
                    exit={
                      reduceMotion
                        ? { opacity: 0, transition: { duration: 0.001 } }
                        : {
                            opacity: 0,
                            height: 0,
                            transition: { duration: durations.normal, ease: easings.easeOutCubic }
                          }
                    }
                    className={cn(!reduceMotion && 'overflow-hidden')}
                  >
                    <Card
                      surface="outline"
                      padding="row"
                      className={cn(
                        'relative flex flex-col gap-2.5 transition-colors',
                        isCelebrating && 'border-positive-ink/45'
                      )}
                      data-testid={`rewards-preview-quest-${quest.id}`}
                    >
                      <QuestCardSheen active={isCelebrating} />
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-row-title text-ink">{t(quest.titleKey, quest.titleParams)}</p>
                          <p className="text-caption text-muted">{t(quest.descriptionKey, quest.descriptionParams)}</p>
                        </div>
                        <Pill
                          size="sm"
                          tone={quest.claimed ? 'positive' : 'selected'}
                          className="shrink-0 tabular-nums transition-colors"
                        >
                          {t('rewardsQuestRewardPts', { pts: quest.points })}
                        </Pill>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <ProgressMeter
                            value={quest.current}
                            max={Math.max(1, quest.target)}
                            aria-label={t(quest.titleKey, quest.titleParams)}
                          />
                        </div>
                        <QuestClaimAction
                          questId={quest.id}
                          claimKey={cKey}
                          claimed={quest.claimed}
                          completed={quest.completed}
                          isClaiming={isClaiming}
                          justClaimed={isCelebrating}
                          actionTarget={quest.actionTarget}
                          actionRoute={quest.actionRoute}
                          actionCtaLabel={t(questActionCtaKey(quest.actionTarget))}
                          pillSize="sm"
                          onClaim={onClaimQuest}
                          onNavigateAction={route => navigate(route)}
                        />
                      </div>
                    </Card>
                  </motion.div>
                );
              })}
            </AnimatePresence>
          </div>
        </section>
      )}

      {pending.length > 0 && (
        <section data-testid="rewards-pending-section">
          <SectionHeader size="md" className="px-1">
            {t('rewardsPendingHeading')}
          </SectionHeader>
          <Card surface="outline" padding="none" className="divide-y divide-hairline">
            {pending.map(item => (
              <ListRow
                key={item.id}
                icon={
                  <Icon
                    name={verticalIconName(item.vertical)}
                    size="sm"
                    fill="currentColor"
                    className="text-muted [&_path]:fill-current"
                  />
                }
                title={t(item.titleKey)}
                subtitle={t('rewardsPendingVerifying')}
                trailing={
                  <Pill size="xs" tone="warning">
                    {t('rewardsPendingBadge')}
                  </Pill>
                }
              />
            ))}
          </Card>
        </section>
      )}

      <section data-testid="rewards-receipts-section">
        <SectionHeader
          size="md"
          className="px-1"
          action={
            receipts.length > INITIAL_RECEIPT_LIMIT ? (
              <TextAction onClick={() => setShowAllReceipts(v => !v)} data-testid="rewards-toggle-receipts">
                {showAllReceipts ? t('rewardsShowLess') : t('rewardsShowAll')}
              </TextAction>
            ) : undefined
          }
        >
          {t('rewardsVerifiedActivityHeading')}
        </SectionHeader>
        {visibleReceipts.length === 0 ? (
          <Card surface="outline" padding="tile">
            <EmptyState
              icon={IconName.ProfileBadge}
              title={t('rewardsEmptyReceiptsTitle')}
              description={t('rewardsEmptyReceiptsDesc')}
            />
          </Card>
        ) : (
          <Card surface="outline" padding="none" className="divide-y divide-hairline">
            {visibleReceipts.map(receipt => {
              const dateText =
                nowMs - receipt.settledAt < DAY_MS ? t('rewardsReceiptToday', { day: receipt.utcDay }) : receipt.utcDay;
              return (
                <ListRow
                  key={receipt.id}
                  icon={
                    <Icon
                      name={verticalIconName(receipt.vertical)}
                      size="sm"
                      fill="currentColor"
                      className="text-accent-tint-ink [&_path]:fill-current"
                    />
                  }
                  title={t(verticalTitleKey(receipt.vertical))}
                  subtitle={dateText}
                  value={
                    privacyHidden
                      ? PRIVACY_MASK
                      : receipt.creditedPoints > 0
                        ? t('rewardsReceiptPlusPts', { pts: formatRewardsPoints(receipt.creditedPoints) })
                        : t('rewardsReceiptZeroPts')
                  }
                  onClick={() => onSelectReceipt(receipt)}
                  aria-haspopup="dialog"
                  data-testid={`rewards-receipt-row-${receipt.id}`}
                />
              );
            })}
          </Card>
        )}
      </section>
    </div>
  );
};
