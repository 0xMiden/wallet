import React from 'react';

import { cva } from 'class-variance-authority';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { cn } from 'lib/ui/util';

import type { BadgeDefinition } from './catalog';

const medallionVariants = cva(
  'relative flex shrink-0 items-center justify-center rounded-full bg-accent-tint text-accent-tint-ink',
  {
    variants: {
      size: {
        preview: 'h-14 w-14',
        card: 'h-32 w-32'
      },
      earned: {
        true: '',
        false: ''
      }
    },
    defaultVariants: { size: 'card', earned: false }
  }
);

export interface BadgeMedallionProps {
  badge: BadgeDefinition;
  earned?: boolean;
  size?: 'preview' | 'card';
  /** False for a badge the wallet cannot award yet: a clock seal and a dashed outline in place of the lock. */
  available?: boolean;
}

/** Bread's themed medallion, with explicit ownership status rather than color alone. */
export const BadgeMedallion: React.FC<BadgeMedallionProps> = ({
  badge,
  earned = false,
  size = 'card',
  available = true
}) => {
  const { t } = useTranslation();
  const title = t(badge.titleI18nKey);

  return (
    <span
      role="img"
      aria-label={earned ? t('badgeEarnedLabel', { badge: title }) : t('badgeLockedLabel', { badge: title })}
      data-testid={`badge-medallion-${badge.id}`}
      data-earned={String(earned)}
      className={medallionVariants({ size, earned })}
    >
      {badge.art ? (
        <img
          src={badge.art}
          alt=""
          aria-hidden="true"
          draggable={false}
          className={cn(
            'absolute inset-0 h-full w-full rounded-full object-cover',
            // A locked badge keeps its colour, faded; one not available yet is greyed out.
            !earned && (available ? 'opacity-45' : 'opacity-55 [filter:grayscale(1)]')
          )}
        />
      ) : (
        <Icon name={badge.icon} aria-hidden="true" className={size === 'preview' ? 'h-7 w-7' : 'h-8 w-8'} fill="none" />
      )}
      {!earned && !available && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-1.5 rounded-full border-2 border-dashed border-hairline"
        />
      )}
      {/* The seal on the circle's edge names the status: a check, a lock, or a clock for not yet available. */}
      <span
        aria-hidden="true"
        data-testid="badge-seal"
        data-status={earned ? 'earned' : available ? 'locked' : 'coming-soon'}
        className={cn(
          'absolute flex items-center justify-center rounded-full ring-[3px] ring-page',
          size === 'preview' ? '-bottom-1 -right-1 h-5 w-5' : 'bottom-1 right-1 h-8 w-8',
          earned
            ? 'bg-positive-tint text-positive-tint-ink'
            : available
              ? 'bg-ink text-page'
              : 'border border-hairline bg-page text-muted'
        )}
      >
        <Icon
          name={earned ? IconName.Checkmark : available ? IconName.Lock : IconName.Time}
          fill="currentColor"
          className={size === 'preview' ? 'h-3 w-3' : 'h-4 w-4'}
        />
      </span>
    </span>
  );
};
