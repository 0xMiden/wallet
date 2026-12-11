import React, { FC } from 'react';

import classNames from 'clsx';
import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { IconButton } from 'components/ui';
import { UnreadDot } from 'components/ui/UnreadDot';
import { buildAlertScopeKey, selectUnreadAlertCount, selectUrgentUnreadCount, useAlertsStore } from 'lib/alerts/store';
import { useTabBarMotion } from 'lib/animation';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { isMobile } from 'lib/platform';
import { useWalletStore } from 'lib/store';
import { HistoryAction, navigate } from 'lib/woozie';

export interface HomeAlertsBellProps {
  variant?: 'topbar' | 'command' | 'card';
  className?: string;
}

/**
 * Persistent home bell button opening the Alerts Hub (`/alerts`) with live unread/urgent state.
 * Matches `topbar-activity-button` (`TabLayout`) and `command-activity-button` (`CommandHeader`).
 */
export const HomeAlertsBell: FC<HomeAlertsBellProps> = ({ variant = 'topbar', className }) => {
  const { t } = useTranslation();
  const tabBarMotionTokens = useTabBarMotion();
  const accountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const scope = buildAlertScopeKey(accountPublicKey, getEffectiveNetworkName());

  const unreadCount = useAlertsStore(s => selectUnreadAlertCount(s, scope));
  const urgentCount = useAlertsStore(s => selectUrgentUnreadCount(s, scope));
  const enabled = useAlertsStore(s => s.preferences.enabled);
  const focusMuteUntilMs = useAlertsStore(s => s.preferences.focusMuteUntilMs);

  const isMuted = !enabled || (typeof focusMuteUntilMs === 'number' && focusMuteUntilMs > Date.now());
  const iconName = isMuted ? IconName.BellOff : unreadCount > 0 ? IconName.BellRing : IconName.Bell;
  const ariaLabel = isMuted
    ? t('alertsBellMutedAria')
    : unreadCount > 0
      ? t('alertsBellUnreadAria', { count: unreadCount })
      : t('alertsTitle');

  const handleOpen = () => {
    navigate(
      '/alerts',
      variant === 'topbar' ? HistoryAction.Push : undefined,
      variant === 'topbar' ? 'home_actions' : undefined
    );
  };

  if (variant === 'command') {
    return (
      <div className={classNames('relative shrink-0', className)}>
        <IconButton
          icon={iconName}
          appearance="filled"
          label={ariaLabel}
          data-testid="home-alerts-bell"
          className={classNames(
            'ring-1 ring-inset ring-ink/[0.06] focus-visible:ring-2 focus-visible:ring-accent-tint-ink dark:ring-pure-white/[0.08] dark:focus-visible:ring-accent-primary',
            urgentCount > 0 && 'text-negative-ink'
          )}
          onClick={handleOpen}
        />
        <UnreadDot
          unread={unreadCount > 0}
          placement="badge"
          label={t('alertsUnreadLabel', { count: unreadCount })}
          data-testid="home-alerts-bell-unread"
          className="top-0.5 right-0.5 ring-0"
        />
      </div>
    );
  }

  if (variant === 'card') {
    return (
      <button
        type="button"
        data-testid="home-alerts-bell"
        aria-label={ariaLabel}
        onClick={e => {
          e.stopPropagation();
          handleOpen();
        }}
        className={classNames(
          'relative flex size-11 shrink-0 items-center justify-center rounded-full',
          'bg-pure-white/15 text-card-ink ring-1 ring-inset ring-pure-white/20',
          'transition-colors hover:bg-pure-white/25',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pure-white/60',
          urgentCount > 0 && 'text-negative-ink',
          className
        )}
      >
        <Icon name={iconName} size="sm" />
        <UnreadDot
          unread={unreadCount > 0}
          placement="badge"
          label={t('alertsUnreadLabel', { count: unreadCount })}
          data-testid="home-alerts-bell-unread"
          className="top-0 right-0 ring-0"
        />
      </button>
    );
  }

  return (
    <motion.button
      type="button"
      data-testid="home-alerts-bell"
      aria-label={ariaLabel}
      onClick={handleOpen}
      {...tabBarMotionTokens.press}
      className={classNames(
        'relative flex size-11 shrink-0 items-center justify-center rounded-full',
        'bg-fill text-ink ring-1 ring-inset ring-ink/[0.06] dark:ring-pure-white/[0.08]',
        'transition-colors hover:bg-fill-pressed',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/30',
        urgentCount > 0 && 'text-negative-ink',
        className
      )}
    >
      <Icon name={iconName} size="md" />
      <UnreadDot
        unread={unreadCount > 0}
        placement="badge"
        label={t('alertsUnreadLabel', { count: unreadCount })}
        data-testid="home-alerts-bell-unread"
        className={classNames('top-0.5 right-0.5', isMobile() ? 'ring-action-bar' : 'ring-app-bg')}
      />
    </motion.button>
  );
};
