// The two steps of a gas bridge as a vertical list: the transfer of the relayer on the source chain, then the delivery
// of NEAR Intents on the destination chain. Each step has its state and its transaction hash. The same shape as the
// step list of the rebalance.
import { CheckIcon, MinusIcon, TriangleAlertIcon, XIcon } from 'lucide-react';

import { AddressText } from '@/components/address-text';
import { StatusBadge } from '@/components/status-badge';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import type { StepRow } from './bridge-model';

function Marker({ row, index }: { row: StepRow; index: number }) {
  const base = 'relative z-10 flex size-6 shrink-0 items-center justify-center rounded-full border text-xs';
  switch (row.marker) {
    case 'live':
      return (
        <span className={cn(base, 'border-info/40 bg-background text-info')}>
          <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
        </span>
      );
    case 'done':
      return (
        <span className={cn(base, 'border-success/40 bg-background text-success')}>
          <CheckIcon aria-hidden="true" className="size-3.5" />
        </span>
      );
    case 'failed':
      return (
        <span className={cn(base, 'border-destructive/40 bg-background text-destructive')}>
          <XIcon aria-hidden="true" className="size-3.5" />
        </span>
      );
    case 'stopped':
      return (
        <span className={cn(base, 'bg-muted text-muted-foreground')}>
          <MinusIcon aria-hidden="true" className="size-3.5" />
        </span>
      );
    default:
      return <span className={cn(base, 'bg-background text-muted-foreground numeric')}>{index + 1}</span>;
  }
}

export interface StepListProps {
  rows: StepRow[];
  /** The live sentence of the progress, or an empty string. */
  progress: string;
  /** The last status read failed. */
  trouble: boolean;
}

export function StepList({ rows, progress, trouble }: StepListProps) {
  return (
    <section aria-labelledby="br-steps-title" className="flex flex-col gap-3">
      <h3 id="br-steps-title" className="text-sm font-semibold">
        Steps
      </h3>
      <ol className="flex flex-col">
        {rows.map((row, index) => {
          const last = index === rows.length - 1;
          return (
            <li key={row.key} className={cn('relative flex gap-3', last ? '' : 'pb-4')}>
              {last ? null : <span aria-hidden="true" className="bg-border absolute top-6 bottom-0 left-3 w-px" />}
              <Marker row={row} index={index} />
              <div className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="text-sm">{row.label}</span>
                  {row.tone !== null && row.statusText !== '' ? (
                    <StatusBadge tone={row.tone}>{row.statusText}</StatusBadge>
                  ) : null}
                </div>
                {row.note === '' ? null : <p className="text-muted-foreground text-xs">{row.note}</p>}
                {row.txHash !== null ? (
                  <AddressText
                    value={row.txHash}
                    explorerBase={row.explorerTxUrl}
                    copy
                    copyLabel={`Copy the hash of: ${row.label}`}
                    className="text-muted-foreground"
                  />
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {/* The live region stays in the page, so a screen reader reads each new sentence. */}
      <p
        aria-live="polite"
        className={cn(
          'flex items-start gap-1.5 text-sm empty:hidden',
          trouble ? 'text-foreground' : 'text-muted-foreground'
        )}
      >
        {trouble && progress !== '' ? (
          <TriangleAlertIcon aria-hidden="true" className="text-warning mt-0.5 size-3.5 shrink-0" />
        ) : null}
        {progress === '' ? null : <span>{progress}</span>}
      </p>
    </section>
  );
}
