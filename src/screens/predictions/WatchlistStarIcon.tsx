import React, { FC } from 'react';

import { motion } from 'framer-motion';

import { durations, easings, springs, useMotion } from 'lib/animation';
import { cn } from 'lib/ui/util';

export interface WatchlistStarIconProps {
  filled: boolean;
  /** Whether the change to `filled` came from a tap on this star. Any other change is drawn at once. */
  tapped?: boolean;
  className?: string;
}

const STAR_POINTS =
  '12 2.75 14.95 8.72 21.55 9.68 16.78 14.33 17.9 20.9 12 17.8 6.1 20.9 7.22 14.33 2.45 9.68 9.05 8.72 12 2.75';

const starProps = {
  viewBox: '0 0 24 24',
  width: 18,
  height: 18,
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true
} as const;

/**
 * Crisp 5-point watchlist star: an outlined muted star, with the filled accent star over it when starred.
 * A tap that saves grows the fill from the middle; one that removes only fades it.
 */
export const WatchlistStarIcon: FC<WatchlistStarIconProps> = ({ filled, tapped = false, className }) => {
  const grow = useMotion(springs.tabSwitch);
  const appear = useMotion({ duration: 0.12, ease: easings.easeOutCubic });
  const fade = useMotion({ duration: durations.fast, ease: easings.easeOutCubic });
  const instant = { duration: 0 };
  return (
    <span className="relative flex size-4.5">
      <svg {...starProps} fill="none" className="text-muted">
        <polygon points={STAR_POINTS} />
      </svg>
      <motion.svg
        {...starProps}
        fill="currentColor"
        data-slot="star-fill"
        data-filled={filled}
        className={cn('absolute inset-0 text-accent-predictions', className)}
        initial={false}
        animate={filled ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.4 }}
        transition={
          !tapped
            ? instant
            : filled
              ? { opacity: appear, scale: grow }
              : // The fill keeps its size until it has faded, then waits small for the next save.
                { opacity: fade, scale: { duration: 0, delay: durations.fast } }
        }
      >
        <polygon points={STAR_POINTS} />
      </motion.svg>
    </span>
  );
};
