import React, { FC } from 'react';

import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';

export interface AlertBellButtonProps {
  activeRuleCount: number;
  onClick: () => void;
  testId?: string;
  size?: 'sm' | 'md';
  className?: string;
}

/**
 * Contextual detail-header bell button opening `QuickAlertDrawer` for an asset, perp market,
 * position, or prediction outcome. Highlights active rules with a subtle count badge.
 */
export const AlertBellButton: FC<AlertBellButtonProps> = ({
  activeRuleCount,
  onClick,
  testId = 'alert-bell-button',
  size = 'sm',
  className
}) => {
  const { t } = useTranslation();
  const hasActive = activeRuleCount > 0;
  const label = hasActive ? t('alertsDetailBellActiveAria', { count: activeRuleCount }) : t('alertsDetailBellAria');

  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      onClick={onClick}
      className={classNames(
        'relative inline-flex shrink-0 items-center justify-center rounded-full transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40',
        size === 'sm' ? 'h-9 min-w-9 px-2' : 'h-10 min-w-10 px-2.5',
        hasActive
          ? 'bg-accent-primary/12 text-accent-tint-ink ring-1 ring-inset ring-accent-primary/25 hover:bg-accent-primary/18'
          : 'bg-fill text-ink hover:bg-fill-pressed',
        className
      )}
    >
      <Icon name={hasActive ? IconName.BellRing : IconName.Bell} size="sm" />
      {hasActive && (
        <span data-testid={`${testId}-count`} className="ml-1 text-badge font-bold tabular-nums leading-none">
          {activeRuleCount}
        </span>
      )}
    </button>
  );
};
