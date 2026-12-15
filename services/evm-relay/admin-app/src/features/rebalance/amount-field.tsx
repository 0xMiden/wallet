// The amount to sell: the token choice (when the chain has more than one stablecoin), the field with its unit and the
// Max action, the note with the balance and the minimum, and the check sentence. The check line keeps its height, so
// the sheet does not jump when a sentence shows.
import { forwardRef } from 'react';
import type { KeyboardEvent } from 'react';

import { InlineError } from '@/components/inline-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import type { TokenBalance } from '@/lib/api';

import type { TokenOption } from './rebalance-model';

export interface AmountFieldProps {
  token: TokenBalance;
  options: TokenOption[];
  value: string;
  note: string;
  /** The check sentence, or an empty string. */
  error: string;
  /** False while a flow runs or after it ended. */
  editable: boolean;
  onChange: (text: string) => void;
  onToken: (token: string) => void;
  onMax: () => void;
  /** Enter in the field: the same as the confirm action. */
  onEnter: () => void;
}

export const AmountField = forwardRef<HTMLInputElement, AmountFieldProps>(function AmountField(props, ref) {
  const { token, options, value, note, error, editable, onChange, onToken, onMax, onEnter } = props;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) onEnter();
    }
  };
  return (
    <div className="flex flex-col gap-3">
      {options.length > 1 ? (
        <div className="flex flex-col gap-2">
          <Label htmlFor="rb-token">Token to sell</Label>
          <NativeSelect
            id="rb-token"
            value={token.token.toLowerCase()}
            disabled={!editable}
            onChange={event => onToken(event.currentTarget.value)}
            className="w-full"
          >
            {options.map(option => (
              <NativeSelectOption key={option.token} value={option.token} disabled={option.disabled}>
                {option.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      ) : null}
      <div className="flex flex-col gap-2">
        <Label htmlFor="rb-amount">Amount to sell</Label>
        <div className="relative">
          <Input
            ref={ref}
            id="rb-amount"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={value}
            disabled={!editable}
            aria-invalid={error !== '' || undefined}
            aria-describedby={error === '' ? 'rb-note' : 'rb-error'}
            onChange={event => onChange(event.currentTarget.value)}
            onKeyDown={onKeyDown}
            className="numeric h-11 pr-28 text-base md:text-base"
          />
          <div className="absolute inset-y-0 right-1.5 flex items-center gap-1">
            <span className="text-muted-foreground px-1 text-sm">{token.symbol}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!editable}
              onClick={onMax}
              aria-label={`Max, the whole balance of ${token.symbol}`}
              className="h-8 px-2"
            >
              Max
            </Button>
          </div>
        </div>
        {/* One line for the note or the check sentence: the sheet does not jump when a sentence shows. The check
            sentences name the balance or the minimum themselves. */}
        <div className="min-h-5">
          {error === '' ? (
            <p id="rb-note" className="text-muted-foreground text-xs leading-5">
              {note}
            </p>
          ) : (
            <InlineError id="rb-error" className="text-xs leading-5">
              {error}
            </InlineError>
          )}
        </div>
      </div>
    </div>
  );
});
