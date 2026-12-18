// The source and the amount of a gas bridge: a fixed line for the source chain (ETH on Ethereum, with the balance of
// the relayer there), the field with its unit, and the note with the balance and the limit. The check line keeps its
// height, so the sheet does not jump when a sentence shows.
import { forwardRef } from 'react';
import type { KeyboardEvent } from 'react';

import { InlineError } from '@/components/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { ChainOk } from '@/lib/api';

export interface AmountFieldProps {
  from: ChainOk;
  to: ChainOk;
  /** The balance of the relayer on the source chain, as text. */
  balance: string;
  value: string;
  note: string;
  /** The check sentence, or an empty string. */
  error: string;
  /** False while a flow runs or after it ended. */
  editable: boolean;
  onChange: (text: string) => void;
  /** Enter in the field: the same as the confirm action. */
  onEnter: () => void;
}

export const AmountField = forwardRef<HTMLInputElement, AmountFieldProps>(function AmountField(props, ref) {
  const { from, to, balance, value, note, error, editable, onChange, onEnter } = props;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) onEnter();
    }
  };
  return (
    <div className="flex flex-col gap-3">
      <dl className="bg-muted/50 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 rounded-lg border p-3 text-sm">
        <dt className="text-muted-foreground">From</dt>
        <dd className="flex flex-wrap items-baseline justify-between gap-x-3">
          <span className="font-medium">
            {from.native.symbol} on {from.name}
          </span>
          <span className="text-muted-foreground numeric text-xs">
            {balance}
            <span className="ml-1 font-sans">{from.native.symbol}</span>
          </span>
        </dd>
        <dt className="text-muted-foreground">To</dt>
        <dd className="font-medium">
          {to.native.symbol} on {to.name}
        </dd>
      </dl>
      <div className="flex flex-col gap-2">
        <Label htmlFor="br-amount">Amount to send</Label>
        <div className="relative">
          <Input
            ref={ref}
            id="br-amount"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            placeholder="0.00"
            value={value}
            disabled={!editable}
            aria-invalid={error !== '' || undefined}
            aria-describedby={error === '' ? 'br-note' : 'br-error'}
            onChange={event => onChange(event.currentTarget.value)}
            onKeyDown={onKeyDown}
            className="numeric h-11 pr-16 text-base md:text-base"
          />
          <span className="text-muted-foreground absolute inset-y-0 right-3 flex items-center text-sm">
            {from.native.symbol}
          </span>
        </div>
        {/* One line for the note or the check sentence: the sheet does not jump when a sentence shows. */}
        <div className="min-h-5">
          {error === '' ? (
            <p id="br-note" className="text-muted-foreground text-xs leading-5">
              {note}
            </p>
          ) : (
            <InlineError id="br-error" className="text-xs leading-5">
              {error}
            </InlineError>
          )}
        </div>
      </div>
    </div>
  );
});
