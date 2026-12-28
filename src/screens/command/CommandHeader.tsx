import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useHasUnreadActivity } from 'app/hooks/useHasUnreadActivity';
import { ReactComponent as BreadLogo } from 'app/icons/brand/new-bread.svg';
import { Icon, IconName } from 'app/icons/v2';
import { NetworkChip } from 'components/NetworkChip';
import { IconButton } from 'components/ui/IconButton';
import { UnreadDot } from 'components/ui/UnreadDot';
import { springs } from 'lib/animation';
import { isRewardsUiEnabled } from 'lib/feature-flags';
import type { AccountScope } from 'lib/miden-chain/account-scope';
import {
  getActiveOverride,
  getEffectiveNetworkName,
  getEffectiveRpcUrl,
  hasCustomEndpointOverride
} from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { useRewardsStore } from 'lib/rewards/store';
import { formatRewardsTierLabel, tierForPoints } from 'lib/rewards/tiers';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { HomeAlertsBell } from 'screens/alerts/HomeAlertsBell';
import { TIER_VISUAL_STYLES } from 'screens/rewards/tier-styles';

export function CommandHeader({ scope }: { scope: AccountScope }): React.ReactElement {
  const { t } = useTranslation();
  const reduceMotion = useReducedMotion();
  const hasUnreadActivity = useHasUnreadActivity();
  const account = useWalletStore(state => state.currentAccount);
  const ready = useWalletStore(state => state.status === WalletStatus.Ready);
  const networks = useWalletStore(state => state.networks);
  const scopeCurrent = useSyncExternalStore(
    subscribeBridgeConfig,
    () => scope.network === getEffectiveNetworkName() && scope.rpcUrl === getEffectiveRpcUrl()
  );
  const identityCurrent = ready && account?.publicKey === scope.accountId && scopeCurrent;
  const network = identityCurrent ? networks?.find(item => item.id === scope.network) : undefined;
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const rewardsConfig = selectRewardsConfig(bridgeSnapshot);
  const hasOverride = hasCustomEndpointOverride(getActiveOverride());
  const rewardsHydrated = useRewardsStore(state => state.isHydrated);
  const rewardsState = useRewardsStore(state => state.state);
  const rewardsQuests = useRewardsStore(state => state.quests);
  const showRewardsPill =
    isRewardsUiEnabled() &&
    rewardsHydrated &&
    identityCurrent &&
    scope.network === MIDEN_NETWORK_NAME.MAINNET &&
    !hasOverride &&
    rewardsConfig?.enabled !== false;
  const rewardsPoints = rewardsState?.totalPoints ?? 0;
  const rewardsTierId = rewardsState?.tierId ?? tierForPoints(rewardsPoints).id;
  const rewardsTierStyle = TIER_VISUAL_STYLES[rewardsTierId];
  const prevRewardsTierRef = useRef(rewardsTierId);
  const [tierPopSeq, setTierPopSeq] = useState(0);
  useEffect(() => {
    if (prevRewardsTierRef.current !== rewardsTierId) {
      prevRewardsTierRef.current = rewardsTierId;
      if (!reduceMotion && rewardsState) {
        setTierPopSeq(seq => seq + 1);
      }
    }
  }, [rewardsTierId, reduceMotion, rewardsState]);
  const hasClaimableRewards = rewardsQuests.some(q => q.completed && !q.claimed);
  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-hairline bg-fill/40 px-4 py-3 sm:px-8 lg:px-12 lg:py-5">
      <button
        type="button"
        className="-my-1.5 flex min-h-11 shrink-0 items-center gap-2 rounded-lg py-1.5 text-title-tab text-ink focus-visible:outline-2 focus-visible:outline-accent-tint-ink dark:focus-visible:outline-accent-primary"
        onClick={() => navigate('/')}
      >
        <BreadLogo className="h-8 w-8" aria-hidden="true" />
        {t('appName')}
      </button>
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 sm:gap-3">
        {identityCurrent && account && network && (
          <div className="flex min-w-0 flex-wrap items-center gap-1 text-body-sm text-muted">
            <span className="max-w-full truncate">{account.name}</span>
            <NetworkChip kind="miden" label={network.name} />
          </div>
        )}
        {showRewardsPill && (
          <button
            type="button"
            data-testid="command-rewards-pill"
            aria-label={t('rewardsCommandAria')}
            onClick={() => navigate('/rewards')}
            className="relative hidden h-11 shrink-0 items-center gap-1.5 rounded-full border border-hairline bg-page px-3 text-pill text-ink transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-tint-ink sm:inline-flex dark:focus-visible:ring-accent-primary"
          >
            <Icon name={IconName.ProfileBadge} size="sm" className={rewardsTierStyle.inkClass} aria-hidden="true" />
            <span>{t('rewardsTitle')}</span>
            <motion.span
              key={tierPopSeq}
              initial={tierPopSeq > 0 ? { scale: reduceMotion ? 1 : 0.78 } : false}
              animate={{ scale: 1 }}
              transition={reduceMotion ? { duration: 0.001 } : springs.tabIconPop}
              className={cn(
                'rounded-full px-1.5 py-0.5 text-tag font-bold transition-colors',
                rewardsTierStyle.badgeClass
              )}
            >
              {formatRewardsTierLabel(rewardsTierId, t)}
            </motion.span>
            <UnreadDot
              unread={hasClaimableRewards}
              placement="badge"
              label={t('rewardsClaimableNotice')}
              data-testid="command-rewards-unread"
              className="top-0.5 right-0.5 ring-0"
            />
          </button>
        )}
        <HomeAlertsBell variant="command" />
        <div className="relative shrink-0">
          <IconButton
            icon={IconName.Activity}
            appearance="filled"
            label={hasUnreadActivity ? `${t('activity')}, ${t('activityUnread')}` : t('activity')}
            data-testid="command-activity-button"
            className="ring-1 ring-inset ring-ink/[0.06] focus-visible:ring-2 focus-visible:ring-accent-tint-ink dark:ring-pure-white/[0.08] dark:focus-visible:ring-accent-primary"
            onClick={() => navigate('/history')}
          />
          <UnreadDot
            unread={hasUnreadActivity}
            placement="badge"
            label={t('activityUnread')}
            data-testid="command-activity-unread"
            className="top-0.5 right-0.5 ring-0"
          />
        </div>
        <Dialog.Trigger asChild>
          <IconButton
            icon={IconName.Search}
            appearance="filled"
            label={t('commandSearch')}
            className="ring-1 ring-inset ring-ink/[0.06] focus-visible:ring-2 focus-visible:ring-accent-tint-ink dark:ring-pure-white/[0.08] dark:focus-visible:ring-accent-primary"
          />
        </Dialog.Trigger>
      </div>
    </header>
  );
}
