// Numbers. StatCard: one KPI in its own card (the summary row). Stat and StatList: label and value pairs inside a
// card (a chain card). Values are mono with tabular figures, so the numbers of cards side by side line up.
import type { ReactNode } from 'react';

import { StatusBadge, type StatusTone } from '@/components/status-badge';
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

export interface StatCardProps {
  label: ReactNode;
  /** The number as text (format it with format.ts). Ignored while `loading`. */
  value?: ReactNode;
  /** The unit after the value, quieter: `ETH`, `relays`. */
  unit?: ReactNode;
  /** A line under the value: what the number means or where it comes from. */
  hint?: ReactNode;
  /**
   * A status badge on the line of the label: the tone and its words. It goes to the next line when the card is too
   * narrow for both, so a long value never pushes it out of the card.
   */
  status?: { tone: StatusTone; text: string };
  loading?: boolean;
  className?: string;
}

export function StatCard({ label, value, unit, hint, status, loading = false, className }: StatCardProps) {
  return (
    <Card data-slot="stat-card" className={cn('gap-4', className)} aria-busy={loading || undefined}>
      <CardHeader className="gap-2">
        <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <CardDescription>{label}</CardDescription>
          {status && !loading ? (
            // -my-0.5: the badge is a little taller than the label; the value stays level with the other cards.
            <StatusBadge tone={status.tone} className="-my-0.5">
              {status.text}
            </StatusBadge>
          ) : null}
        </div>
        <CardTitle className="min-w-0 text-2xl font-semibold">
          {loading ? (
            <Skeleton className="h-7 w-28" />
          ) : (
            <span className="numeric break-words">
              {value}
              {unit ? <span className="text-muted-foreground ml-1.5 font-sans text-sm font-normal">{unit}</span> : null}
            </span>
          )}
        </CardTitle>
      </CardHeader>
      {hint ? (
        <CardFooter className="text-muted-foreground text-sm">
          {loading ? <Skeleton className="h-4 w-40" /> : hint}
        </CardFooter>
      ) : null}
    </Card>
  );
}

/** A list of Stat items: a grid of label and value pairs. */
export function StatList({ className, children }: { className?: string; children: ReactNode }) {
  return <dl className={cn('grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3', className)}>{children}</dl>;
}

export interface StatProps {
  label: ReactNode;
  value: ReactNode;
  unit?: ReactNode;
  /** A small line under the value. */
  hint?: ReactNode;
  /** Colour the value for `warning` or `critical` only. Use a StatusBadge for the words. */
  tone?: StatusTone;
  loading?: boolean;
  className?: string;
}

function toneText(tone: StatusTone): string {
  switch (tone) {
    case 'warning':
      return 'text-warning';
    case 'critical':
      return 'text-destructive';
    default:
      return '';
  }
}

/** One label and value pair. Put it in a StatList. */
export function Stat({ label, value, unit, hint, tone = 'neutral', loading = false, className }: StatProps) {
  return (
    <div data-slot="stat" className={cn('flex min-w-0 flex-col gap-1', className)}>
      <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
      <dd className={cn('numeric truncate text-sm font-medium', toneText(tone))}>
        {loading ? (
          <Skeleton className="h-5 w-20" />
        ) : (
          <>
            {value}
            {unit ? <span className="text-muted-foreground ml-1 font-sans text-xs font-normal">{unit}</span> : null}
          </>
        )}
      </dd>
      {hint && !loading ? <dd className="text-muted-foreground truncate text-xs">{hint}</dd> : null}
    </div>
  );
}
