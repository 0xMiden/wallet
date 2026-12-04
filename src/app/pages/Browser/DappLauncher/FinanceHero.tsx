/**
 * The Finance chip's hero: a cloud of tiles over a headline and one line, in the open page with no
 * card behind it. The middle row holds the category's apps and an open "+" slot for the next one;
 * the rows above and below are the wallet's own money actions in their card colours, between
 * dashed slots for apps still to launch, drifting slowly in opposite directions. The apps come from
 * the catalog, so the hero follows what is published under Finance. With no Finance apps it draws
 * nothing, and the chip's "Coming soon" state stands alone.
 */

import React, { type FC, useEffect, useRef } from 'react';

import { useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { durations } from 'lib/animation/durations';
import { type ExploreItem } from 'lib/dapp-browser';
import { cn } from 'lib/ui/util';

import { AppIcon } from './AppIcon';

export interface FinanceHeroProps {
  /** The Finance apps in the order the sections show them; the middle row shows the first four. */
  items: ExploreItem[];
}

/** How many apps the middle row shows before the "+" slot. */
const MAX_APPS = 4;

type CloudTile = { icon: IconName; surface: string } | null;

/** A drifting row: an action tile, then an open slot, and so on. `null` is an open slot. */
const TOP_ROW: CloudTile[] = [
  { icon: IconName.Receive, surface: 'bg-action-receive' },
  null,
  { icon: IconName.Convert, surface: 'bg-action-swap' },
  null,
  { icon: IconName.Send, surface: 'bg-action-send' },
  null,
  { icon: IconName.Earn, surface: 'bg-action-earn' },
  null
];

const BOTTOM_ROW: CloudTile[] = [
  null,
  { icon: IconName.Earn, surface: 'bg-action-earn' },
  null,
  { icon: IconName.Coins, surface: 'bg-card-green' },
  null,
  { icon: IconName.Rocket, surface: 'bg-card-purple' },
  null,
  { icon: IconName.LockFilled, surface: 'bg-action-send' }
];

const TILE = 'flex size-13 shrink-0 items-center justify-center rounded-[15px]';

const CloudTileView: FC<{ tile: CloudTile }> = ({ tile }) =>
  tile ? (
    <span className={cn(TILE, tile.surface, 'text-pure-white shadow-raised')}>
      <Icon name={tile.icon} fill="currentColor" className="h-6! w-6!" />
    </span>
  ) : (
    <span className={cn(TILE, 'border-2 border-dashed border-hairline')} />
  );

const DRIFT_FRAMES: Keyframe[] = [{ transform: 'translateX(0)' }, { transform: 'translateX(-50%)' }];

/**
 * One drifting row. It holds its tiles twice, so sliding by half its width loops without a seam.
 * The loop runs on the Web Animations API: a Framer `repeat: Infinity` tween on these rows jumped
 * to its end and stopped in the iOS WebView. It does not run under reduced motion.
 */
const DriftRow: FC<{ tiles: CloudTile[]; reverse?: boolean }> = ({ tiles, reverse }) => {
  const ref = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  useEffect(() => {
    const row = ref.current;
    if (!row || reduceMotion || typeof row.animate !== 'function') return;
    const loop = row.animate(reverse ? [...DRIFT_FRAMES].reverse() : DRIFT_FRAMES, {
      duration: durations.drift * 1000,
      easing: 'linear',
      iterations: Infinity
    });
    return () => loop.cancel();
  }, [reduceMotion, reverse]);
  return (
    <div ref={ref} className="flex w-max gap-2.5">
      {[...tiles, ...tiles].map((tile, i) => (
        <CloudTileView key={i} tile={tile} />
      ))}
    </div>
  );
};

export const FinanceHero: FC<FinanceHeroProps> = ({ items }) => {
  const { t } = useTranslation();
  if (items.length === 0) return null;

  return (
    <div className="flex flex-col items-center face-heading text-center" data-testid="explore-finance-hero">
      <div
        aria-hidden="true"
        className="flex w-full flex-col items-center gap-2.5 overflow-hidden py-1 mask-x-from-90%"
      >
        <DriftRow tiles={TOP_ROW} />
        <div className="flex gap-2.5">
          {items.slice(0, MAX_APPS).map(item => (
            <AppIcon
              key={item.id}
              url={item.url}
              name={item.name}
              icon={item.icon}
              surface="fill"
              className="size-14 rounded-2xl shadow-raised [&>img]:size-9.5"
            />
          ))}
          <span className="relative flex size-14 items-center justify-center rounded-2xl bg-page text-accent-primary shadow-raised">
            <span className="absolute inset-1.5 rounded-[11px] border-2 border-dashed border-hairline" />
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" className="relative">
              <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
            </svg>
          </span>
        </div>
        <DriftRow tiles={BOTTOM_ROW} reverse />
      </div>
      <h2 className="mt-4 max-w-70 px-4 text-hero-name text-ink">{t('exploreFinanceHeroTitle')}</h2>
      <p className="mt-1.5 max-w-68 px-4 text-body-sm font-extrabold text-muted">
        {t('exploreFinanceHeroDescription')}
      </p>
    </div>
  );
};
