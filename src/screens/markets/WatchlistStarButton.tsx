import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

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

  const ariaLabel = starred ? t('marketsUnwatchAria', { name: label }) : t('marketsWatchAria', { name: label });

  return (
    <button
      type="button"
      aria-label={ariaLabel}
      aria-pressed={starred}
      data-testid={dataTestId ?? `watchlist-star-${kind}-${id}`}
      onClick={e => {
        e.stopPropagation();
        hapticLight();
        if (starred && groupIds.length > 1) {
          void removeMany(kind, groupIds);
        } else {
          void toggleWatchlist(kind, id, snapshot);
        }
      }}
      className={cn(
        'flex size-11 shrink-0 items-center justify-center rounded-full',
        'motion-safe:transition-colors [@media(hover:hover)]:hover:bg-fill-pressed/70 motion-safe:active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40',
        className
      )}
    >
      <WatchlistStarIcon filled={starred} className={starred ? ACCENT_BY_KIND[kind] : undefined} />
    </button>
  );
};
