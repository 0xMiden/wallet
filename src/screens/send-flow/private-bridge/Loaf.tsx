import React, { useEffect, useRef } from 'react';

import { motion, stagger, useAnimate, useReducedMotion } from 'framer-motion';

import { durations, easings, resolveTransition } from 'lib/animation';
import { cn } from 'lib/ui/util';

import { CRUST_COLOR, LOAF_CRUST, LOAF_FACE, PAPER_COLOR } from './bread';

/** One small loaf. `pale` is a loaf that stands on the rack only on a typical day. */
export const Loaf: React.FC<{ tone?: 'crust' | 'white' | 'pale'; className?: string }> = ({
  tone = 'crust',
  className
}) => (
  <svg viewBox="0 0 48 38" aria-hidden="true" className={cn('shrink-0', tone === 'pale' && 'opacity-50', className)}>
    <path d={LOAF_CRUST} fill={tone === 'white' ? 'white' : CRUST_COLOR} />
    <path
      d={LOAF_FACE}
      fill={tone === 'white' ? undefined : PAPER_COLOR}
      className={tone === 'white' ? 'fill-card-orange' : undefined}
    />
  </svg>
);

/** The white loaf on an orange disc: the note of the user. */
export const LoafDisc: React.FC<{ className?: string; loafClassName?: string }> = ({ className, loafClassName }) => (
  <span
    aria-hidden="true"
    className={cn('flex shrink-0 items-center justify-center rounded-full bg-card-orange', className)}
  >
    <Loaf tone="white" className={loafClassName} />
  </span>
);

const LOAVES = [0, 1, 2, 3, 4];
const MINE = 2;

/**
 * The mark beside "Bridge privately" on its route card: five loaves, and the orange one is the user's. When the card
 * is selected, a small wave goes through the loaves and the orange one takes the colour of the others.
 */
export const PrivateBridgeMark: React.FC<{ selected: boolean }> = ({ selected }) => {
  const reduce = useReducedMotion();
  const [scope, animate] = useAnimate<HTMLSpanElement>();
  const drawn = useRef(selected);

  useEffect(() => {
    if (drawn.current === selected) return;
    drawn.current = selected;
    if (reduce) return;
    animate(
      'svg',
      { y: [0, -5, 0] },
      { duration: durations.slow, ease: easings.easeInOut, delay: stagger(durations.stagger * 2) }
    );
  }, [animate, reduce, selected]);

  return (
    <span ref={scope} aria-hidden="true" data-testid="private-bridge-mark" className="flex shrink-0 gap-[3px]">
      {LOAVES.map(loaf => (
        <svg key={loaf} viewBox="0 0 48 38" className="h-[14.25px] w-[18px]">
          <motion.path
            d={LOAF_CRUST}
            initial={false}
            animate={{ fill: loaf === MINE && !selected ? '#e77537' : CRUST_COLOR }}
            transition={resolveTransition(reduce, { duration: durations.fast, delay: durations.normal })}
          />
          <path d={LOAF_FACE} fill={PAPER_COLOR} />
        </svg>
      ))}
    </span>
  );
};
