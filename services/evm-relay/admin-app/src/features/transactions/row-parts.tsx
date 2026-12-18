// The parts of a transaction row that the table (wide screens) and the list (narrow screens) both show.
import type { MouseEvent } from 'react';

import { ChevronRightIcon, CircleCheckIcon, CircleXIcon, ClockIcon, TimerOffIcon, type LucideIcon } from 'lucide-react';

import { AddressText } from '@/components/address-text';
import { TimeTooltip } from '@/components/relative-time';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import type { JobState } from '@/lib/api';
import { cn } from '@/lib/utils';

import type { ChargeView, RowView } from './transactions-model';

function stateIcon(state: JobState): LucideIcon {
  switch (state) {
    case 'succeeded':
      return CircleCheckIcon;
    case 'reverted':
      return CircleXIcon;
    case 'expired':
      return TimerOffIcon;
    default:
      return ClockIcon;
  }
}

export function StateBadge({ row }: { row: RowView }) {
  return (
    <StatusBadge tone={row.tone} icon={stateIcon(row.state)}>
      {row.stateText}
    </StatusBadge>
  );
}

/**
 * The time of a row, `4 min ago`, with the send time and the final time in a tooltip. The text comes from the row
 * view, which the list makes with one clock for all its rows.
 */
export function TimeText({ row, className }: { row: RowView; className?: string }) {
  return (
    <TimeTooltip
      at={row.at}
      text={row.timeText}
      title={row.timeTitle}
      className={cn('whitespace-nowrap tabular-nums', className)}
    />
  );
}

/** A value that the row does not have: a quiet dash, and words for a screen reader. */
export function NoValue({ pending }: { pending: boolean }) {
  return (
    <span className="text-muted-foreground">
      <span aria-hidden="true">–</span>
      <span className="sr-only">{pending ? 'Not known yet' : 'Not known'}</span>
    </span>
  );
}

/** The gas units of a row. */
export function GasText({ row }: { row: RowView }) {
  if (row.gasText === null) return <NoValue pending={row.pending} />;
  return <span className="numeric">{row.gasText}</span>;
}

/** The gas cost of a row in the native coin, and its USD value under it. */
export function CostText({ row, align = 'end' }: { row: RowView; align?: 'start' | 'end' }) {
  if (row.cost === null) return <NoValue pending={row.pending} />;
  return (
    <span className={cn('inline-flex flex-col leading-tight', align === 'end' ? 'items-end' : 'items-start')}>
      <span className="numeric whitespace-nowrap">
        {row.cost.value}
        <span className="text-muted-foreground ml-1 font-sans text-[0.85em]">{row.cost.unit}</span>
      </span>
      {row.cost.usd === null ? null : (
        <span className="text-muted-foreground numeric text-xs whitespace-nowrap">{row.cost.usd}</span>
      )}
    </span>
  );
}

/** The accessible name of the charge button. */
function chargeLabel(charge: ChargeView): string {
  const taken = charge.wasTaken ? `taken ${charge.taken.value} ${charge.taken.unit}` : 'no fee taken';
  const net = charge.net === null ? '' : `, net ${charge.net}`;
  return `Show the charge: ${taken}${net}`;
}

/**
 * The fee that a relay took, with its net under it. A button: it opens the charge detail of the relay.
 * `layout`: `cell` in the table (right-aligned), `inline` in the narrow list.
 */
export function ChargeButton({
  charge,
  onOpen,
  layout = 'cell'
}: {
  charge: ChargeView;
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
  layout?: 'cell' | 'inline';
}) {
  const taken = charge.wasTaken ? (
    <span className="numeric whitespace-nowrap">
      {charge.taken.value}
      <span className="text-muted-foreground ml-1 font-sans text-[0.85em]">{charge.taken.unit}</span>
    </span>
  ) : (
    <span className="text-muted-foreground">None</span>
  );
  const net =
    charge.net === null ? null : (
      <span className={cn('numeric text-xs', charge.netNegative ? 'text-destructive' : 'text-muted-foreground')}>
        {charge.net} net
      </span>
    );
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={chargeLabel(charge)}
      aria-haspopup="dialog"
      onClick={onOpen}
      className={cn('group/charge h-auto gap-1.5 py-0.5 font-normal', layout === 'cell' ? '-mr-2 px-2' : '-ml-2 px-2')}
    >
      <span
        className={cn('flex leading-tight', layout === 'cell' ? 'flex-col items-end' : 'flex-row items-baseline gap-2')}
      >
        {taken}
        {net}
      </span>
      <ChevronRightIcon
        aria-hidden="true"
        className="text-muted-foreground group-hover/charge:text-foreground size-3.5 transition-colors"
      />
    </Button>
  );
}

/**
 * The kind of a row: `Relay`, a rebalance step with what it sold, or a gas bridge with what it sent, where, the least
 * that NEAR Intents delivers, and the deposit address. Then the operator who started it.
 */
export function KindText({ row, wrap = false }: { row: RowView; wrap?: boolean }) {
  const sub = cn('text-muted-foreground text-xs', wrap ? 'break-words' : 'truncate');
  const { bridge } = row;
  return (
    <span className="flex min-w-0 flex-col leading-tight">
      <span>
        {row.kindText}
        {wrap && row.attemptsText !== null ? (
          <span className="text-muted-foreground ml-2 text-xs">{row.attemptsText}</span>
        ) : null}
      </span>
      {row.detailText === null ? null : <span className={sub}>{row.detailText}</span>}
      {bridge === null ? null : (
        <>
          <span className={sub}>{bridge.text}</span>
          {bridge.minimum === null ? null : <span className={sub}>{bridge.minimum}</span>}
          <span className={cn(sub, 'inline-flex items-center gap-1')}>
            Deposit
            <AddressText
              value={bridge.depositAddress}
              explorerBase={row.explorerAddressUrl}
              copy
              copyLabel="Copy the deposit address"
            />
          </span>
        </>
      )}
      {row.operator === null ? null : <span className={sub}>{row.operator}</span>}
    </span>
  );
}
