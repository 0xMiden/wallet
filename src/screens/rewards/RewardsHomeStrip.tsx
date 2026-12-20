import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { hasSidebarCachedHome, isBridgeConfigReady } from 'lib/extension/sidebar-home-strips';
import { isRewardsUiEnabled } from 'lib/feature-flags';
import { useNetwork } from 'lib/miden/front';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { getActiveOverride, hasCustomEndpointOverride } from 'lib/miden-chain/effective-endpoints';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { useRewardsStore } from 'lib/rewards/store';
import { formatRewardsTierLabel } from 'lib/rewards/tiers';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { TIER_VISUAL_STYLES, formatRewardsPoints } from './tier-styles';

export interface RewardsHomeStripProps {
  reveal?: boolean;
}

/**
 * Compact Seasonal Rewards entry strip placed beside Home banners.
 * Returns null until hydrated, or when the session is off Mainnet, on a custom endpoint, or Rewards is disabled.
 */
export const RewardsHomeStrip: React.FC<RewardsHomeStripProps> = ({ reveal }) => {
  const { t } = useTranslation();
  const network = useNetwork();
  const isHydrated = useRewardsStore(s => s.isHydrated);
  const state = useRewardsStore(s => s.state);
  const quests = useRewardsStore(s => s.quests);
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const rewardsConfig = selectRewardsConfig(bridgeSnapshot);
  const rewardsNetworkEligible =
    isRewardsUiEnabled() &&
    network.id === MIDEN_NETWORK_NAME.MAINNET &&
    !hasCustomEndpointOverride(getActiveOverride());
  const rewardsEnabled = rewardsConfig?.enabled !== false;
  const rewardsEligible = rewardsNetworkEligible && rewardsEnabled;
  const configReady = isBridgeConfigReady(bridgeSnapshot);
  const sidebarPending =
    hasSidebarCachedHome() && rewardsNetworkEligible && (!configReady || (rewardsEnabled && !isHydrated));

  if (!isHydrated || !rewardsEligible) {
    return sidebarPending ? <span hidden data-sidebar-home-card-pending="rewards" /> : null;
  }

  const tierId = state?.tierId ?? 'starter';
  const tierStyle = TIER_VISUAL_STYLES[tierId];
  const points = state?.totalPoints ?? 0;
  const claimableCount = quests.filter(q => q.completed && !q.claimed).length;
  const streakWeeks = state?.streak.currentWeeks ?? 0;

  return (
    <div data-home-reveal={reveal ? '' : undefined}>
      {sidebarPending && <span hidden data-sidebar-home-card-pending="rewards" />}
      <button
        type="button"
        data-testid="rewards-home-strip"
        onClick={() => navigate('/rewards')}
        className="flex w-full items-center justify-between gap-3 rounded-2xl border border-hairline bg-fill px-4 py-3 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-full',
              tierStyle.tintClass,
              tierStyle.inkClass
            )}
          >
            <Icon name={IconName.ProfileBadge} size="sm" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-row-title text-ink">{t('rewardsTitle')}</span>
              <span className={cn('rounded-full px-2 py-0.5 text-tag font-bold', tierStyle.badgeClass)}>
                {formatRewardsTierLabel(tierId, t)}
              </span>
            </div>
            <div className="text-caption text-muted">
              {claimableCount === 1
                ? t('rewardsHomeStripClaimableOne')
                : claimableCount > 1
                  ? t('rewardsHomeStripClaimablePlural', { count: claimableCount })
                  : streakWeeks > 0
                    ? t('rewardsHomeStripStreak', { weeks: streakWeeks })
                    : t('rewardsHomeStripDefault')}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2 tabular-nums">
          <span className="text-value text-ink">
            {t('rewardsReceiptPtsCount', { pts: formatRewardsPoints(points) })}
          </span>
          <Icon name={IconName.ChevronRightLucide} size="sm" aria-hidden="true" className="stroke-muted" />
        </div>
      </button>
    </div>
  );
};
