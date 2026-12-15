// The transactions of the rebalance as a vertical list: reset, approve and swap, each with its state and its hash.
import { CheckIcon, MinusIcon, TriangleAlertIcon, XIcon } from 'lucide-react';

import { AddressText } from '@/components/address-text';
import { StatusBadge } from '@/components/status-badge';
import { Spinner } from '@/components/ui/spinner';
import type { ChainOk } from '@/lib/api';
import { cn } from '@/lib/utils';

import type { StepRow } from './rebalance-model';

function Marker({ row, index }: { row: StepRow; index: number }) {
  const base = 'relative z-10 flex size-6 shrink-0 items-center justify-center rounded-full border text-xs';
  switch (row.status) {
    case 'sending':
    case 'pending':
      if (!row.live) {
        return (
          <span className={cn(base, 'bg-muted text-muted-foreground')}>
            <MinusIcon aria-hidden="true" className="size-3.5" />
          </span>
        );
      }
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
    case 'skipped':
      return (
        <span className={cn(base, 'bg-muted text-muted-foreground')}>
          <MinusIcon aria-hidden="true" className="size-3.5" />
        </span>
      );
    case 'failed':
      return (
        <span className={cn(base, 'border-destructive/40 bg-background text-destructive')}>
          <XIcon aria-hidden="true" className="size-3.5" />
        </span>
      );
    default:
      return <span className={cn(base, 'bg-background text-muted-foreground numeric')}>{index + 1}</span>;
  }
}

export interface StepListProps {
  chain: ChainOk;
  rows: StepRow[];
  /** The live sentence of the progress, or an empty string. */
  progress: string;
  /** The last status read failed. */
  trouble: boolean;
}

export function StepList({ chain, rows, progress, trouble }: StepListProps) {
  return (
    <section aria-labelledby="rb-steps-title" className="flex flex-col gap-3">
      <h3 id="rb-steps-title" className="text-sm font-semibold">
        Transactions
      </h3>
      <ol className="flex flex-col">
        {rows.map((row, index) => {
          const last = index === rows.length - 1;
          return (
            <li key={row.step} className={cn('relative flex gap-3', last ? '' : 'pb-4')}>
              {last ? null : <span aria-hidden="true" className="bg-border absolute top-6 bottom-0 left-3 w-px" />}
              <Marker row={row} index={index} />
              <div className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className={cn('text-sm', row.status === 'skipped' ? 'text-muted-foreground' : '')}>
                    {row.label}
                  </span>
                  {row.tone !== null && row.statusText !== '' ? (
                    <StatusBadge tone={row.tone}>{row.statusText}</StatusBadge>
                  ) : null}
                </div>
                {row.txHash !== null ? (
                  <AddressText
                    value={row.txHash}
                    explorerBase={chain.explorerTxUrl}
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
