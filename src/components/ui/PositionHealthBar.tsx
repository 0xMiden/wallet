import React, { FC } from 'react';

import type { PerpsHealthState } from 'lib/perps/types';
import { cn } from 'lib/ui/util';

export interface PositionHealthBarProps {
  health: PerpsHealthState;
  distanceToLiqPct: number | null;
  label: string;
  'aria-label': string;
  compact?: boolean;
  className?: string;
  'data-testid'?: string;
}

const HEALTH_STYLE: Record<PerpsHealthState, { bar: string; pill: string }> = {
  safe: { bar: 'bg-positive-ink', pill: 'bg-positive-tint text-positive-tint-ink' },
  moderate: { bar: 'bg-accent-perps', pill: 'bg-accent-perps-tint text-accent-perps-ink' },
  caution: { bar: 'bg-pending-ink', pill: 'bg-pending-tint text-pending-tint-ink' },
  danger: { bar: 'bg-negative-ink', pill: 'bg-negative-tint text-negative-tint-ink' }
};

/**
 * 4-state position margin health indicator and distance-to-liquidation progress meter.
 */
export const PositionHealthBar: FC<PositionHealthBarProps> = ({
  health,
  distanceToLiqPct,
  label,
  'aria-label': ariaLabel,
  compact = false,
  className,
  'data-testid': dataTestId
}) => {
  const numericPct = distanceToLiqPct === null || !Number.isFinite(distanceToLiqPct) ? 100 : distanceToLiqPct;
  const clampedPct = Math.round(Math.min(Math.max(numericPct, 0), 100));
  const style = HEALTH_STYLE[health];

  return (
    <div className={cn('flex items-center gap-2', className)} data-testid={dataTestId}>
      <div
        role="progressbar"
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clampedPct}
        className={cn(
          'relative min-w-0 flex-1 overflow-hidden rounded-full bg-fill-pressed',
          compact ? 'h-1.5' : 'h-2'
        )}
      >
        <div
          className={cn('h-full rounded-full transition-[width] duration-200', style.bar)}
          style={{ width: `${clampedPct}%` }}
        />
      </div>
      <span
        className={cn(
          'shrink-0 rounded-full px-2 py-0.5 tabular-nums',
          compact ? 'text-badge' : 'text-caption font-semibold',
          style.pill
        )}
      >
        {label}
      </span>
    </div>
  );
};
