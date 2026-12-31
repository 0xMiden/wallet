import React, { FC, useState } from 'react';

import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useTabBarMotion, useTabIconPop } from 'lib/animation';
import type { MarketKind, WatchlistSnapshot } from 'lib/markets/types';
import { useHydrateMarketsWatchlist } from 'lib/markets/use-hydrate-watchlist';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';
import { WatchlistStarIcon } from 'screens/predictions/WatchlistStarIcon';

export interface WatchlistStarButtonProps {
  kind: MarketKind;
  id: string;
  ids?: readonly string[];
  label: string;
  snapshot?: WatchlistSnapshot;
  className?: string;
  'data-testid'?: string;
}

const ACCENT_BY_KIND: Record<MarketKind, string> = {
  spot: 'text-accent-primary',
  perps: 'text-accent-perps',
  predictions: 'text-accent-predictions'
};

export const WatchlistStarButton: FC<WatchlistStarButtonProps> = ({
  kind,
  id,
  ids,
  label,
  snapshot,
  className,
  'data-testid': dataTestId
}) => {
  const { t } = useTranslation();
  const groupIds = ids && ids.length > 0 ? ids : [id];
  useHydrateMarketsWatchlist();
  const starred = useMarketsWatchlistStore(s => groupIds.some(entry => s.isWatchlisted(kind, entry)));
  const toggleWatchlist = useMarketsWatchlistStore(s => s.toggleWatchlist);
  const removeMany = useMarketsWatchlistStore(s => s.removeMany);

  // The state the last tap here asked for, so only that change moves: a change made on another screen, or one a
  // row scrolls in with, is drawn at once.
  const [tappedTo, setTappedTo] = useState<boolean | null>(null);
  const tapped = tappedTo === starred;
  const pop = useTabIconPop(starred, !tapped);
  const { press } = useTabBarMotion();

  const ariaLabel = starred ? t('marketsUnwatchAria', { name: label }) : t('marketsWatchAria', { name: label });

  return (
    <motion.button
      type="button"
      aria-label={ariaLabel}
      aria-pressed={starred}
      data-testid={dataTestId ?? `watchlist-star-${kind}-${id}`}
      onClick={e => {
        e.stopPropagation();
        hapticLight();
        setTappedTo(!starred);
        if (starred && groupIds.length > 1) {
          void removeMany(kind, groupIds);
        } else {
          void toggleWatchlist(kind, id, snapshot);
        }
      }}
      className={cn(
        'flex size-11 shrink-0 items-center justify-center rounded-full',
        'motion-safe:transition-colors [@media(hover:hover)]:hover:bg-fill-pressed/70',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40',
        className
      )}
      {...press}
    >
      <motion.span
        className="flex"
        initial={false}
        animate={pop.animate}
        transition={pop.transition}
        onAnimationComplete={pop.onAnimationComplete}
      >
        <WatchlistStarIcon filled={starred} tapped={tapped} className={ACCENT_BY_KIND[kind]} />
      </motion.span>
    </motion.button>
  );
};
