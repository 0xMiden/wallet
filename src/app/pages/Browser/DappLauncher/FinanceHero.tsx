/**
 * The Finance chip's hero: a band of tiles tilted across the full width of the page, over a headline
 * and one line, with no card behind it. The middle row holds the category's apps and an open "+"
 * slot for the next one; the rows above and below are the wallet's own money actions in their card
 * colours between dashed slots for apps still to launch. The rows drift slowly, the middle one against
 * the other two, and the band crops the tiles at its edges, with no fade. The apps come from the catalog, so the hero follows what is published under Finance. With
 * no Finance apps it draws nothing, and the chip's "Coming soon" state stands alone.
 */

import React, { type FC, type ReactNode, useEffect, useRef } from 'react';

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

type BandTile = { icon: IconName; surface: string } | null;

/** The rows above and below the apps: an action tile, or `null` for an open slot. */
const TOP_ROW: BandTile[] = [
  { icon: IconName.Earn, surface: 'bg-card-slate' },
  null,
  { icon: IconName.Receive, surface: 'bg-card-green' },
  { icon: IconName.Convert, surface: 'bg-card-purple' },
  null,
  { icon: IconName.Send, surface: 'bg-card-blue' },
  null,
  { icon: IconName.Coins, surface: 'bg-card-green' }
];

const BOTTOM_ROW: BandTile[] = [
  { icon: IconName.Rocket, surface: 'bg-card-purple' },
  null,
  { icon: IconName.LockFilled, surface: 'bg-card-blue' },
  { icon: IconName.Earn, surface: 'bg-card-slate' },
  null,
  { icon: IconName.Receive, surface: 'bg-card-green' },
  null,
  { icon: IconName.Convert, surface: 'bg-card-purple' }
];

const TILE = 'flex size-12.5 shrink-0 items-center justify-center overflow-hidden rounded-[14px]';

const BandTileView: FC<{ tile: BandTile }> = ({ tile }) =>
  tile ? (
    <span className={cn(TILE, tile.surface, 'text-pure-white shadow-raised')}>
      <Icon name={tile.icon} fill="currentColor" className="h-5.5! w-5.5!" />
    </span>
  ) : (
    <span className={cn(TILE, 'border-2 border-dashed border-hairline')} />
  );

/** Enough tiles in one copy of a row to run past both edges of the widest phone, tilt included. */
const MIN_ROW_TILES = 10;

/**
 * One drifting row of the band. It repeats its tiles to `MIN_ROW_TILES`, holds that copy twice and
 * slides by one copy (from +25% to -25% of its width, so both edges stay covered while it moves),
 * which loops without a seam; the trailing `pr-2.25` is the gap after the last tile, so half the
 * width is exactly one copy. The loop runs on the Web Animations API: a Framer `repeat: Infinity`
 * tween jumped to its end and stopped in the iOS WebView. It stands still under reduced motion.
 * The rows above and below the apps sit half a tile to the left, like bricks.
 */
const BandRow: FC<{ tiles: ReactNode[]; offset?: boolean; reverse?: boolean }> = ({ tiles, offset, reverse }) => {
  const ref = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  const copy: ReactNode[] = [];
  for (let round = 0; tiles.length > 0 && copy.length < MIN_ROW_TILES; round++) {
    tiles.forEach((tile, i) => copy.push(<React.Fragment key={`${round}-${i}`}>{tile}</React.Fragment>));
  }
  const copyLength = copy.length;
  useEffect(() => {
    const row = ref.current;
    if (!row || reduceMotion || typeof row.animate !== 'function') return;
    const frames: Keyframe[] = [{ transform: 'translateX(25%)' }, { transform: 'translateX(-25%)' }];
    const loop = row.animate(reverse ? frames.reverse() : frames, {
      duration: copyLength * durations.driftPerTile * 1000,
      easing: 'linear',
      iterations: Infinity
    });
    return () => loop.cancel();
  }, [reduceMotion, reverse, copyLength]);
  return (
    <div className={cn('flex justify-center', offset && '-ml-14.75')}>
      <div ref={ref} className="flex w-max shrink-0 gap-2.25 pr-2.25">
        {[0, 1].map(half => (
          <React.Fragment key={half}>{copy}</React.Fragment>
        ))}
      </div>
    </div>
  );
};

export const FinanceHero: FC<FinanceHeroProps> = ({ items }) => {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  const apps = items.slice(0, MAX_APPS);

  return (
    <div className="flex flex-col face-heading text-left" data-testid="explore-finance-hero">
      <div aria-hidden="true" className="relative h-33 w-full overflow-hidden">
        <div className="absolute top-1/2 left-1/2 flex -translate-x-1/2 -translate-y-1/2 -rotate-10 flex-col gap-2.25">
          <BandRow
            offset
            tiles={TOP_ROW.map((tile, i) => (
              <BandTileView key={i} tile={tile} />
            ))}
          />
          <BandRow
            reverse
            tiles={[
              <span key="open-start" className={cn(TILE, 'border-2 border-dashed border-hairline')} />,
              ...apps.map(item => (
                <AppIcon
                  key={item.id}
                  url={item.url}
                  name={item.name}
                  icon={item.icon}
                  surface="fill"
                  className={cn(TILE, 'shadow-raised [&>img]:size-full [&>img]:object-cover')}
                />
              )),
              <span key="plus" className={cn(TILE, 'relative bg-page text-accent-primary shadow-raised')}>
                <span className="absolute inset-1.25 rounded-[10px] border-2 border-dashed border-hairline" />
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" className="relative">
                  <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                </svg>
              </span>,
              <span key="open-end" className={cn(TILE, 'border-2 border-dashed border-hairline')} />
            ]}
          />
          <BandRow
            offset
            tiles={BOTTOM_ROW.map((tile, i) => (
              <BandTileView key={i} tile={tile} />
            ))}
          />
        </div>
      </div>
      {/* The headline breaks where its string has a line break (English: after "Your money,"). Both
          lines are sized from the screen width so that, in English, the line runs the full width
          between the page margins on any phone: measured at 14.8px of width per px of size for the
          headline (less 1px of tracking a letter) and 23.5px per px for the line. A longer
          translation wraps instead of overflowing. */}
      <h2 className="mt-3 px-4 text-hero-name text-[length:calc(6.75vw-0.5px)] leading-[1.2] tracking-[-1px] whitespace-pre-line text-ink">
        {t('exploreFinanceHeroTitle')}
      </h2>
      <p className="mt-1 px-4 text-body-sm text-[length:calc(4.26vw-1.6px)] leading-[1.35] font-extrabold text-muted">
        {t('exploreFinanceHeroDescription')}
      </p>
    </div>
  );
};
