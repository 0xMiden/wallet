// The gas meter of a chain card: a square-root scale up to four times the low threshold (meterPosition of format.ts),
// with marks at the critical and the low thresholds. The relays-left number above it says the same in text; the
// meter has its own text alternative for a screen reader.
import { motion, useReducedMotion } from 'framer-motion';

import type { FundsLevel } from '@/lib/api';
import { cn } from '@/lib/utils';

import type { RunwayView } from './chain-model';

function fillClass(level: FundsLevel): string {
  switch (level) {
    case 'critical':
      return 'bg-destructive';
    case 'low':
      return 'bg-warning';
    default:
      return 'bg-success';
  }
}

export function RunwayMeter({ view, className }: { view: RunwayView; className?: string }) {
  // A width change is not a transform, so MotionConfig does not stop it: stop it here for reduced motion.
  const reduced = useReducedMotion();
  const percent = Math.round(view.position * 1000) / 10;
  return (
    <div
      role="meter"
      aria-label="Gas runway"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={view.label}
      data-level={view.level}
      className={cn('bg-muted relative h-1.5 w-full rounded-full', className)}
    >
      <motion.div
        className={cn('absolute inset-y-0 left-0 rounded-full', fillClass(view.level))}
        initial={false}
        animate={{ width: `${percent}%` }}
        transition={reduced === true ? { duration: 0 } : { duration: 0.2, ease: 'easeOut' }}
      />
      {[view.criticalMark, view.lowMark].map(mark => (
        <span
          key={mark}
          aria-hidden="true"
          className="bg-foreground/35 absolute -inset-y-1 w-px"
          style={{ left: `${mark * 100}%` }}
        />
      ))}
    </div>
  );
}
