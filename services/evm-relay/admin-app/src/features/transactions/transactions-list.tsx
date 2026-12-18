// The transaction list on a narrow screen. A table of seven or eight columns does not fit at 390 px, and a table that
// scrolls on x hides the facts that the operator compares. So each transaction is a compact item of three lines:
//   1. the state, the kind and the time: what happened, and when;
//   2. the transaction hash (the link to the explorer and the copy button) and the gas cost;
//   3. the address it went to and the gas units, then the charge in `deduct` mode.
// The words of the columns move into the lines ("To", "gas"), so no fact needs its column header.
import type { MouseEvent } from 'react';

import { AddressText } from '@/components/address-text';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

import { ChargeButton, CostText, KindText, StateBadge, TimeText } from './row-parts';
import type { RowView } from './transactions-model';
import type { OpenCharge } from './transactions-table';

export interface TransactionsListProps {
  rows: RowView[];
  caption: string;
  onOpenCharge: OpenCharge;
}

function Item({ row, onOpenCharge }: { row: RowView; onOpenCharge: OpenCharge }) {
  const charge = row.charge;
  return (
    <li
      className={cn(
        'flex flex-col gap-1.5 px-4 py-3 transition-colors sm:px-6',
        row.pending ? 'bg-info/5 focus-within:bg-info/10' : 'focus-within:bg-muted/50'
      )}
    >
      <div className="flex items-start gap-2">
        <StateBadge row={row} />
        <div className="min-w-0 flex-1 text-sm">
          <KindText row={row} wrap />
        </div>
        <TimeText row={row} className="text-muted-foreground shrink-0 text-xs" />
      </div>
      <div className="flex items-start justify-between gap-3 text-sm">
        <AddressText value={row.hash} explorerBase={row.explorerTxUrl} head={6} tail={4} copy className="-my-1" />
        <CostText row={row} />
      </div>
      {/* On a phone the charge wraps to a line of its own; from 640 px it stays on the right of this line. */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-xs">
        <span className="text-muted-foreground inline-flex min-w-0 items-center gap-1.5">
          To
          <AddressText value={row.to} explorerBase={row.explorerAddressUrl} head={4} tail={4} />
          {row.gasText === null ? null : <span className="numeric ml-2">{row.gasText} gas</span>}
        </span>
        {charge === null ? null : (
          <span className="flex items-center gap-2">
            <span className="text-muted-foreground">Charge</span>
            <ChargeButton
              charge={charge}
              layout="inline"
              onOpen={(event: MouseEvent<HTMLButtonElement>) => onOpenCharge(row.id, event)}
            />
          </span>
        )}
      </div>
    </li>
  );
}

export function TransactionsList({ rows, caption, onOpenCharge }: TransactionsListProps) {
  return (
    <ul aria-label={caption} className="divide-border divide-y">
      {rows.map(row => (
        <Item key={row.id} row={row} onOpenCharge={onOpenCharge} />
      ))}
    </ul>
  );
}

/** The narrow list while the first page loads: the shape of three items. */
export function TransactionsListSkeleton({ count = 5 }: { count?: number }) {
  return (
    <ul aria-hidden="true" className="divide-border divide-y">
      {Array.from({ length: count }, (_, index) => (
        <li key={index} className="flex flex-col gap-2.5 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2">
            <Skeleton className="h-5 w-24 rounded-full" />
            <Skeleton className="h-4 w-12" />
            <Skeleton className="ml-auto h-3 w-14" />
          </div>
          <div className="flex items-center justify-between">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-4 w-24" />
          </div>
          <div className="flex items-center justify-between">
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-3 w-16" />
          </div>
        </li>
      ))}
    </ul>
  );
}
