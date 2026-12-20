import React, { FC, ReactNode } from 'react';

import { cn } from 'lib/ui/util';

import { Card } from './Card';

export interface MetricCardProps {
  label: string;
  value: ReactNode;
  valueClassName?: string;
  className?: string;
}

/**
 * A compact `fill` summary card showing a muted label above a prominent tabular value.
 */
export const MetricCard: FC<MetricCardProps> = ({ label, value, valueClassName, className }) => (
  <Card
    padding="none"
    className={cn('flex min-w-0 flex-col items-center justify-center overflow-hidden px-3 py-3', className)}
  >
    <div className="text-center text-label leading-tight text-muted">{label}</div>
    <div className={cn('mt-1 text-center text-value leading-tight text-ink tabular-nums', valueClassName)}>{value}</div>
  </Card>
);
