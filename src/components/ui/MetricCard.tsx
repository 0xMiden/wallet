import React, { FC, ReactNode } from 'react';

import { cn } from 'lib/ui/util';

import { Card } from './Card';

export interface MetricCardProps {
  label: ReactNode;
  value: ReactNode;
  /** A line under the value. */
  sub?: ReactNode;
  valueClassName?: string;
  className?: string;
  'data-testid'?: string;
}

/**
 * A compact `fill` summary card showing a muted label above a prominent tabular value.
 */
export const MetricCard: FC<MetricCardProps> = ({
  label,
  value,
  sub,
  valueClassName,
  className,
  'data-testid': dataTestId
}) => (
  <Card
    padding="none"
    className={cn('flex min-w-0 flex-col items-center justify-center overflow-hidden px-3 py-3', className)}
    data-testid={dataTestId}
  >
    <div className="text-center text-label leading-tight text-muted">{label}</div>
    <div className={cn('mt-1 text-center text-value leading-tight text-ink tabular-nums', valueClassName)}>{value}</div>
    {sub}
  </Card>
);
