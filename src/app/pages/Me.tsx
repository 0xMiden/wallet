import React, { useEffect, useSyncExternalStore } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import myBadgesArt from 'app/misc/badges/my-badges.png';
import { NetworkChip } from 'components/NetworkChip';
import { Avatar } from 'components/ui/Avatar';
import { CardButton } from 'components/ui/Card';
import { CopyChip } from 'components/ui/CopyChip';
import { Hero } from 'components/ui/Hero';
import { ProgressMeter } from 'components/ui/ProgressMeter';
import { TabRootHeader } from 'components/ui/TabRootHeader';
import { UnreadDot } from 'components/ui/UnreadDot';
import { useHasUnreadBadges, useWalletBadges } from 'lib/badges/useWalletBadges';
import { useAccount, useNetwork } from 'lib/miden/front';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { getActiveOverride, hasCustomEndpointOverride } from 'lib/miden-chain/effective-endpoints';
import { isMobile } from 'lib/platform';
import { getBridgeConfigSnapshot, subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { useRewardsStore } from 'lib/rewards/store';
import { REWARDS_TIER_BY_ID, formatRewardsTierLabel, nextTierFor, tierForPoints } from 'lib/rewards/tiers';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { BADGE_CATALOG } from 'screens/badges/catalog';
import { PRIVACY_MASK, TIER_VISUAL_STYLES, formatRewardsPoints } from 'screens/rewards/tier-styles';
import { useRewardsPrivacyHidden } from 'screens/rewards/useRewardsPrivacyHidden';
import { truncateAddress } from 'utils/string';

import Settings from './Settings';

const Me: React.FC = () => {
  const { t } = useTranslation();
  const account = useAccount();
  const network = useNetwork();
  const earned = useWalletBadges();
  const hasUnreadBadges = useHasUnreadBadges();
  const privacyHidden = useRewardsPrivacyHidden();
  const rewardsHydrated = useRewardsStore(s => s.isHydrated);
  const rewardsState = useRewardsStore(s => s.state);
  const rewardsQuests = useRewardsStore(s => s.quests);
  const bridgeSnapshot = useSyncExternalStore(subscribeBridgeConfig, getBridgeConfigSnapshot);
  const rewardsConfig = selectRewardsConfig(bridgeSnapshot);
  const rewardsEligible =
    network.id === MIDEN_NETWORK_NAME.MAINNET &&
    !hasCustomEndpointOverride(getActiveOverride()) &&
    rewardsConfig?.enabled !== false;
  const showRewardsPreview = rewardsHydrated && rewardsEligible;
  const rewardsPoints = rewardsState?.totalPoints ?? 0;
  const rewardsTierId = rewardsState?.tierId ?? tierForPoints(rewardsPoints).id;
  const rewardsCurrentTierDef = REWARDS_TIER_BY_ID[rewardsTierId];
  const rewardsNextTier = nextTierFor(rewardsTierId);
  const rewardsClaimableCount = rewardsQuests.filter(q => q.completed && !q.claimed).length;
  const rewardsTierStyle = TIER_VISUAL_STYLES[rewardsTierId];
  const rewardsMeterMax = rewardsNextTier
    ? Math.max(1, rewardsNextTier.minPoints - rewardsCurrentTierDef.minPoints)
    : 1;
  const rewardsMeterValue = privacyHidden
    ? 0
    : rewardsNextTier
      ? Math.max(0, Math.min(rewardsMeterMax, rewardsPoints - rewardsCurrentTierDef.minPoints))
      : 1;

  useEffect(() => {
    if (!isMobile()) return;
    document.body.setAttribute('data-edge-to-edge', '');
    return () => document.body.removeAttribute('data-edge-to-edge');
  }, []);

  return (
    <>
      <TabRootHeader title={t('profile')} />
      <div
        data-testid="profile-scroll"
        className="flex min-h-0 flex-1 flex-col gap-5 scroll-pb-24 overflow-y-auto bg-app-bg px-4 pb-[calc(5.5rem+var(--wallet-control-safe-bottom,0px))] [&>*]:shrink-0"
      >
        <div data-testid="profile-identity" className="flex flex-col items-center gap-2 pb-1 pt-1">
          <Hero
            visual={
              <Avatar size={88} tone="neutral" initials={Array.from(account.name.trim())[0]?.toUpperCase() ?? 'B'} />
            }
            name={account.name}
          />
          {/* The address copies whole from one short chip; the network is its own tag, not a second grey line. */}
          <CopyChip text={account.publicKey} size="md" data-testid="profile-address">
            {truncateAddress(account.publicKey, false, 8)}
          </CopyChip>
          <NetworkChip kind="miden" label={network.name} data-testid="profile-network" />
        </div>
        {/* Seasonal Rewards summary card, directly above My badges. */}
        {showRewardsPreview && (
          <CardButton
            surface="outline"
            padding="row"
            onClick={() => navigate('/rewards')}
            className="flex w-full items-center gap-3"
            data-testid="me-rewards-preview"
          >
            <span
              className={cn(
                'relative flex size-10 shrink-0 items-center justify-center rounded-full',
                rewardsTierStyle.tintClass,
                rewardsTierStyle.inkClass
              )}
            >
              <Icon name={IconName.ProfileBadge} size="md" aria-hidden="true" />
              <UnreadDot
                unread={rewardsClaimableCount > 0}
                placement="badge"
                label={t('rewardsClaimableNotice')}
                data-testid="me-rewards-unread"
              />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-2">
              <span className="flex items-baseline justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-row-title text-ink">{t('rewardsTitle')}</span>
                  <span className={cn('rounded-full px-2 py-0.5 text-tag font-bold', rewardsTierStyle.badgeClass)}>
                    {formatRewardsTierLabel(rewardsTierId, t)}
                  </span>
                </span>
                <span className="shrink-0 text-value text-muted tabular-nums" data-testid="me-rewards-points">
                  {privacyHidden
                    ? PRIVACY_MASK
                    : t('rewardsReceiptPtsCount', { pts: formatRewardsPoints(rewardsPoints) })}
                </span>
              </span>
              <ProgressMeter value={rewardsMeterValue} max={rewardsMeterMax} aria-label={t('rewardsTitle')} />
            </span>
            <Icon name={IconName.ChevronRightLucide} size="sm" aria-hidden="true" className="shrink-0 stroke-muted" />
          </CardButton>
        )}
        {/* One tap target: the collection's title, count and progress, opening My badges. */}
        <CardButton
          surface="outline"
          padding="row"
          onClick={() => navigate('/me/badges')}
          className="flex w-full items-center gap-3"
          data-testid="my-badges-preview"
        >
          <span className="relative shrink-0">
            <Avatar size={40} image={myBadgesArt} />
            <UnreadDot
              unread={hasUnreadBadges}
              placement="badge"
              label={t('activityUnread')}
              data-testid="my-badges-unread"
            />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="flex items-baseline justify-between gap-2">
              <span className="text-row-title text-ink">{t('myBadges')}</span>
              <span className="text-value text-muted">
                {t('badgesEarnedCount', { earned: earned.length, total: BADGE_CATALOG.length })}
              </span>
            </span>
            <ProgressMeter value={earned.length} max={BADGE_CATALOG.length} aria-label={t('myBadges')} />
          </span>
          <Icon name={IconName.ChevronRightLucide} size="sm" aria-hidden="true" className="shrink-0 stroke-muted" />
        </CardButton>
        <Settings />
      </div>
    </>
  );
};

export default Me;
