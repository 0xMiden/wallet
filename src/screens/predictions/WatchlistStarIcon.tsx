import React, { FC } from 'react';

import { cn } from 'lib/ui/util';

export interface WatchlistStarIconProps {
  filled: boolean;
  className?: string;
}

/** Crisp 5-point watchlist star (filled accent when starred, outlined muted when not). */
export const WatchlistStarIcon: FC<WatchlistStarIconProps> = ({ filled, className }) => (
  <svg
    viewBox="0 0 24 24"
    width={18}
    height={18}
    fill={filled ? 'currentColor' : 'none'}
    stroke="currentColor"
    strokeWidth={1.75}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className={cn(filled ? 'text-accent-predictions' : 'text-muted', className)}
  >
    <polygon points="12 2.75 14.95 8.72 21.55 9.68 16.78 14.33 17.9 20.9 12 17.8 6.1 20.9 7.22 14.33 2.45 9.68 9.05 8.72 12 2.75" />
  </svg>
);
