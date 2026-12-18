// The charge of one relay in `deduct` mode: what the route estimated, what the user paid (taken), and what the relayer
// paid in gas (used), then the net. A bar under each step compares the three USD values, against the largest one;
// with a USD value not known the sheet shows no bars, never a partial comparison.
import { useRef } from 'react';

import { AddressText } from '@/components/address-text';
import { Separator } from '@/components/ui/separator';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';

import { StateBadge, TimeText } from './row-parts';
import { CHARGE_NOTE, type ChargeStep, type RowView } from './transactions-model';

export interface ChargeSheetProps {
  /** The row to show. Keep the last row while the sheet closes, so the close animation keeps its data. */
  row: RowView | null;
  chainName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the focus goes when the sheet closes: the button that opened it. */
  returnFocus: () => void;
}

function Step({
  index,
  title,
  hint,
  step,
  bar,
  note,
  emptyText
}: {
  index: number;
  title: string;
  hint: string;
  step: ChargeStep | null;
  bar: number | null;
  note?: string | null;
  emptyText?: string;
}) {
  return (
    <li className="grid grid-cols-[auto_1fr_auto] items-start gap-x-3 gap-y-1">
      <span
        aria-hidden="true"
        className="bg-muted text-muted-foreground numeric mt-0.5 flex size-5 items-center justify-center rounded-full text-xs"
      >
        {index}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-muted-foreground text-xs">{hint}</span>
      </span>
      {step === null ? (
        <span className="text-muted-foreground text-right text-sm">{emptyText}</span>
      ) : (
        <span className="flex flex-col items-end text-right">
          <span className="numeric text-sm whitespace-nowrap">
            {step.value}
            {step.unit === '' ? null : (
              <span className="text-muted-foreground ml-1 font-sans text-[0.85em]">{step.unit}</span>
            )}
          </span>
          {step.usd === null ? null : <span className="text-muted-foreground numeric text-xs">{step.usd}</span>}
          {step.second === null ? null : <span className="text-muted-foreground numeric text-xs">{step.second}</span>}
        </span>
      )}
      {bar === null ? null : (
        <div aria-hidden="true" className="bg-muted col-span-2 col-start-2 h-1.5 overflow-hidden rounded-full">
          <div className="bg-foreground/60 h-full rounded-full" style={{ width: `${bar}%` }} />
        </div>
      )}
      {note ? <p className="text-muted-foreground col-span-2 col-start-2 text-xs">{note}</p> : null}
    </li>
  );
}

export function ChargeSheet({ row, chainName, open, onOpenChange, returnFocus }: ChargeSheetProps) {
  const charge = row?.charge ?? null;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="w-full gap-0 sm:max-w-md"
        onOpenAutoFocus={event => {
          // The sheet only reads: the focus goes to its body, not to the first link, so no tooltip opens and the
          // first Escape closes the sheet.
          event.preventDefault();
          bodyRef.current?.focus();
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          returnFocus();
        }}
      >
        <div ref={bodyRef} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
          <SheetHeader className="gap-1 border-b px-6 py-5">
            <SheetTitle>Charge of the relay</SheetTitle>
            <SheetDescription>The fee terms of one relay on {chainName}, in deduct mode.</SheetDescription>
          </SheetHeader>
          {row === null || charge === null ? null : (
            <div className="flex flex-col gap-6 overflow-y-auto px-6 py-5">
              <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2.5 text-sm">
                <dt className="text-muted-foreground text-xs">State</dt>
                <dd className="flex items-center gap-2">
                  <StateBadge row={row} />
                  {row.attemptsText === null ? null : (
                    <span className="text-muted-foreground text-xs">{row.attemptsText}</span>
                  )}
                </dd>
                <dt className="text-muted-foreground text-xs">Transaction</dt>
                <dd className="min-w-0">
                  <AddressText value={row.hash} explorerBase={row.explorerTxUrl} head={10} tail={8} copy />
                </dd>
                <dt className="text-muted-foreground text-xs">Time</dt>
                <dd>
                  <TimeText row={row} />
                </dd>
              </dl>

              <section aria-labelledby="charge-steps-title" className="flex flex-col gap-4">
                <h3 id="charge-steps-title" className="text-sm font-semibold">
                  Estimated, taken and used
                </h3>
                <ol className="flex flex-col gap-4">
                  <Step
                    index={1}
                    title="Estimated"
                    hint="What the route estimated"
                    step={charge.estimated}
                    bar={charge.bars?.estimated ?? null}
                  />
                  <Step
                    index={2}
                    title="Taken"
                    hint="What the user paid"
                    step={charge.taken}
                    bar={charge.bars?.taken ?? null}
                    note={charge.takenNote}
                  />
                  <Step
                    index={3}
                    title="Used"
                    hint="What the relayer paid in gas"
                    step={charge.used}
                    bar={charge.bars?.used ?? null}
                    emptyText="Pending"
                  />
                </ol>
              </section>

              <Separator />

              <div className="flex flex-col gap-2">
                <div className="flex items-baseline justify-between gap-4">
                  <span className="text-sm font-semibold">Net</span>
                  {charge.net === null ? (
                    <span className="text-muted-foreground text-sm">{row.pending ? 'Pending' : 'Not known'}</span>
                  ) : (
                    <span
                      className={cn(
                        'numeric text-2xl font-semibold',
                        charge.netNegative ? 'text-destructive' : 'text-foreground'
                      )}
                    >
                      {charge.net}
                    </span>
                  )}
                </div>
                <p className="text-muted-foreground text-xs">{CHARGE_NOTE}</p>
              </div>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
