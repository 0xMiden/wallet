import React, { useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { EmptyState } from 'components/ui/EmptyState';
import { ListRow } from 'components/ui/ListRow';
import { Pill } from 'components/ui/Pill';
import { ProgressMeter } from 'components/ui/ProgressMeter';
import { SectionHeader } from 'components/ui/SectionHeader';
import { TextAction } from 'components/ui/TextAction';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { getNumberSymbols } from 'lib/i18n/core';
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
  claimingKey: string | null;
  feeVisibility: RewardsFeeVisibility;
  onClaimQuest: (claimKey: string) => void;
  onOpenQuestsTab: () => void;
  onSelectReceipt: (receipt: IRewardsReceipt) => void;
}

const INITIAL_RECEIPT_LIMIT = 6;

export const RewardsOverviewTab: React.FC<RewardsOverviewTabProps> = ({
  state,
  effectiveFeeTierId,
  receipts,
  quests,
  pending,
  privacyHidden,
  isMainnet,
  claimingKey,
  feeVisibility,
  onClaimQuest,
  onOpenQuestsTab,
  onSelectReceipt
}) => {
  const { t } = useTranslation();
  const [showAllReceipts, setShowAllReceipts] = useState(false);
  const numberSymbols = getNumberSymbols();

  const tierId: RewardsTierId = state?.tierId ?? 'starter';
  const tierDef = REWARDS_TIER_BY_ID[tierId];
  const tierStyle = TIER_VISUAL_STYLES[tierId];
  const nextTier = nextTierFor(tierId);
  const totalPoints = state?.totalPoints ?? 0;
  const streak = state?.streak;
  const streakWeeks = streak?.currentWeeks ?? 0;
  const shieldsHeld = streak?.shieldsHeld ?? 0;
  const multiplierText = formatPointsMultiplier(tierDef.tierBonusBps, streak?.multiplierBps ?? 10_000);

  const nowMs = state?.highWaterNowMs && state.highWaterNowMs > 0 ? state.highWaterNowMs : Date.now();
  const season = useMemo(() => resolveActiveSeason(nowMs), [nowMs]);
  const seasonCountdown = useMemo(
    () => formatCountdownParts(Math.max(0, season.endsAt - nowMs)),
    [season.endsAt, nowMs]
  );
  const weekCountdown = useMemo(() => formatCountdownParts(streak?.weekEndsInMs ?? 0), [streak?.weekEndsInMs]);

  const tierProgressSpan = nextTier ? Math.max(1, nextTier.minPoints - tierDef.minPoints) : 1;
  const tierProgressVal = nextTier ? Math.max(0, Math.min(tierProgressSpan, totalPoints - tierDef.minPoints)) : 1;
  const pointsToNext = nextTier ? Math.max(0, nextTier.minPoints - totalPoints) : 0;

  const previewQuests = useMemo(() => {
    const claimable = quests.filter(q => q.completed && !q.claimed);
    const active = quests.filter(q => !q.completed);
    return [...claimable, ...active].slice(0, 3);
  }, [quests]);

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
    <div className="flex flex-col gap-5" data-testid="rewards-overview-tab">
      <Card surface="outline" padding="tile" className="flex flex-col gap-4" data-testid="rewards-season-hero">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-badge font-bold',
                tierStyle.badgeClass
              )}
              data-testid="rewards-hero-tier-pill"
            >
              <Icon name={IconName.ProfileBadge} size="xs" aria-hidden="true" />
              {formatRewardsTierLabel(tierId, t)}
            </span>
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
            <span className="text-hero-value tabular-nums text-ink" data-testid="rewards-total-points">
              {formatRewardsPoints(totalPoints, privacyHidden)}
            </span>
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

        <ProgressMeter
          value={tierProgressVal}
          max={tierProgressSpan}
          aria-label={t('rewardsTierProgressAria')}
          data-testid="rewards-tier-progress"
        />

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
            {previewQuests.map(quest => {
              const cKey = questClaimKey(quest);
              const isClaiming = claimingKey === cKey;
              return (
                <Card
                  key={cKey}
                  surface="outline"
                  padding="row"
                  className="flex flex-col gap-2.5"
                  data-testid={`rewards-preview-quest-${quest.id}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-row-title text-ink">{t(quest.titleKey, quest.titleParams)}</p>
                      <p className="text-caption text-muted">{t(quest.descriptionKey, quest.descriptionParams)}</p>
                    </div>
                    <Pill size="sm" tone="selected" className="shrink-0 tabular-nums">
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
                    {quest.completed && !quest.claimed ? (
                      <Button
                        size="sm"
                        isLoading={isClaiming}
                        onClick={() => onClaimQuest(cKey)}
                        data-testid={`rewards-claim-quest-${quest.id}`}
                      >
                        {t('rewardsClaim')}
                      </Button>
                    ) : quest.actionTarget !== 'rewards' ? (
                      <Button
                        size="sm"
                        variant={ButtonVariant.Secondary}
                        onClick={() => navigate(quest.actionRoute)}
                        data-testid={`rewards-go-quest-${quest.id}`}
                      >
                        {t(questActionCtaKey(quest.actionTarget))}
                      </Button>
                    ) : null}
                  </div>
                </Card>
              );
            })}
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
