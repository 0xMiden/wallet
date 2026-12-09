import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Card } from 'components/ui/Card';
import { Pill } from 'components/ui/Pill';
import { SectionHeader } from 'components/ui/SectionHeader';
import { computeEffectiveBuilderFee, formatTenthsAsBps } from 'lib/rewards/fee-tier';
import { REWARDS_TIERS, formatRewardsTierLabel } from 'lib/rewards/tiers';
import type { RewardsTierId } from 'lib/rewards/types';
import { cn } from 'lib/ui/util';

import {
  PRIVACY_MASK,
  TIER_VISUAL_STYLES,
  formatRewardsPoints,
  formatTierBonusAddon,
  type RewardsFeeVisibility
} from './tier-styles';

export interface RewardsTiersTabProps {
  currentTierId: RewardsTierId;
  effectiveFeeTierId: RewardsTierId;
  carryoverTierId: RewardsTierId | null;
  totalPoints: number;
  privacyHidden: boolean;
  isMainnet: boolean;
  feeVisibility: RewardsFeeVisibility;
}

export const RewardsTiersTab: React.FC<RewardsTiersTabProps> = ({
  currentTierId,
  effectiveFeeTierId,
  carryoverTierId,
  totalPoints,
  privacyHidden,
  isMainnet,
  feeVisibility
}) => {
  const { t } = useTranslation();
  const currentStyle = TIER_VISUAL_STYLES[currentTierId];
  const showCarryover = isMainnet && carryoverTierId && carryoverTierId !== currentTierId;
  const tierRows = REWARDS_TIERS.map(tier => ({
    tier,
    style: TIER_VISUAL_STYLES[tier.id],
    isCurrent: tier.id === currentTierId,
    perpsSummary:
      isMainnet && feeVisibility.hasPerpsFeeDiscount
        ? computeEffectiveBuilderFee('perps', tier.id, feeVisibility.perpsMaxBps, {
            obsidianOmitsBuilder: feeVisibility.obsidianOmitsBuilder
          })
        : null,
    predictionsSummary:
      isMainnet && feeVisibility.hasPredictionsFeeDiscount
        ? computeEffectiveBuilderFee('predictions', tier.id, feeVisibility.predictionsMaxBps, {
            obsidianOmitsBuilder: feeVisibility.obsidianOmitsBuilder
          })
        : null
  }));

  return (
    <div className="flex flex-col gap-5" data-testid="rewards-tiers-tab">
      <Card surface="outline" padding="tile" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption-heading text-muted">{t('rewardsCurrentTierLabel')}</span>
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-badge font-bold',
              currentStyle.badgeClass
            )}
            data-testid="rewards-current-tier-pill"
          >
            <Icon name={IconName.ProfileBadge} size="xs" aria-hidden="true" />
            {formatRewardsTierLabel(currentTierId, t)}
          </span>
        </div>
        <p className="text-body-sm text-muted">
          {privacyHidden
            ? t('rewardsTierTotalPtsMasked', { mask: PRIVACY_MASK })
            : t('rewardsTierTotalPts', { pts: formatRewardsPoints(totalPoints) })}
        </p>
        {showCarryover && (
          <Pill size="sm" tone="selected" className="self-start" data-testid="rewards-carryover-pill">
            {t('rewardsCarryoverGraceActive', { tier: formatRewardsTierLabel(effectiveFeeTierId, t) })}
          </Pill>
        )}
      </Card>

      <section>
        <SectionHeader size="md" className="px-1">
          {t('rewardsAllTiersHeading')}
        </SectionHeader>
        <div className="flex flex-col gap-2.5">
          {tierRows.map(({ tier, style, isCurrent, perpsSummary, predictionsSummary }) => (
            <Card
              key={tier.id}
              surface="outline"
              padding="tile"
              className={cn('flex flex-col gap-2.5', isCurrent && 'border-accent-primary')}
              data-testid={`rewards-tier-card-${tier.id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-badge font-bold',
                      style.badgeClass
                    )}
                  >
                    {formatRewardsTierLabel(tier.id, t)}
                  </span>
                  {isCurrent && (
                    <Pill size="xs" tone="selected">
                      {t('rewardsTierCurrentTag')}
                    </Pill>
                  )}
                </div>
                <span className="text-value text-ink tabular-nums">
                  {t('rewardsTierThresholdPts', { pts: formatRewardsPoints(tier.minPoints) })}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Pill size="sm" tone="neutral">
                  {t('rewardsTierPerkMultiplier', { bonus: formatTierBonusAddon(tier.tierBonusBps) })}
                </Pill>
                {tier.shieldGrant > 0 && (
                  <Pill
                    size="sm"
                    tone="neutral"
                    icon={<Icon name={IconName.ShieldCheck} size="xs" fill="currentColor" />}
                  >
                    {t('rewardsTierPerkShield', { count: tier.shieldGrant })}
                  </Pill>
                )}
                {perpsSummary && perpsSummary.maxTenths > 0 && (
                  <Pill size="sm" tone={perpsSummary.discountActive ? 'positive' : 'neutral'}>
                    {perpsSummary.discountActive
                      ? t('rewardsTierPerpsDiscount', {
                          pct: Math.round(perpsSummary.discountBps / 100),
                          bps: formatTenthsAsBps(perpsSummary.effectiveTenths)
                        })
                      : t('rewardsTierPerpsBase', {
                          bps: formatTenthsAsBps(perpsSummary.effectiveTenths)
                        })}
                  </Pill>
                )}
                {predictionsSummary && predictionsSummary.maxTenths > 0 && (
                  <Pill size="sm" tone={predictionsSummary.discountActive ? 'positive' : 'neutral'}>
                    {predictionsSummary.discountActive
                      ? t('rewardsTierPredictionsDiscount', {
                          pct: Math.round(predictionsSummary.discountBps / 100),
                          bps: formatTenthsAsBps(predictionsSummary.effectiveTenths)
                        })
                      : t('rewardsTierPredictionsBase', {
                          bps: formatTenthsAsBps(predictionsSummary.effectiveTenths)
                        })}
                  </Pill>
                )}
              </div>
            </Card>
          ))}
        </div>
      </section>

      <Card surface="fill" padding="tile" className="flex flex-col gap-1.5" data-testid="rewards-carryover-explainer">
        <h3 className="text-row-title text-ink">{t('rewardsCarryoverTitle')}</h3>
        <p className="text-body-sm text-muted">{t('rewardsCarryoverBody')}</p>
      </Card>
    </div>
  );
};
