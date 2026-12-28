import React, { HTMLAttributes, useMemo, useRef } from 'react';

import classNames from 'clsx';
import CurrencyInput, { CurrencyInputOnChangeValues } from 'react-currency-input-field';

import { Icon, IconName } from 'app/icons/v2';
import { UsdAmount } from 'components/ui/TokenAmount';

export interface InputAmountProps extends HTMLAttributes<HTMLDivElement> {
  className?: string;
  value?: string;
  label?: string;
  error?: boolean;
  displayFiat?: boolean;
  fiatValue?: string;
  autoFocus?: boolean;
  displayToggleCurrency?: boolean;
  onValueChange?: (value: string | undefined, name?: string, values?: CurrencyInputOnChangeValues) => void;
  onToggleCurrency?: () => void;
}

export const InputAmount: React.FC<InputAmountProps> = ({
  className,
  value,
  label,
  error,
  displayFiat,
  fiatValue,
  autoFocus,
  displayToggleCurrency,
  onToggleCurrency,
  onValueChange,
  ...props
}) => {
  const inputRef = useRef<HTMLInputElement>(null);

  // Scale text size based on total display length (value + label)
  // to prevent overflow on narrower mobile screens
  const textSize = useMemo(() => {
    const valueLen = value?.length || 1;
    const labelLen = label?.length || 4;
    const totalLen = valueLen + labelLen + 1; // +1 for the space between

    if (totalLen >= 20) {
      return 'text-lg';
    }
    if (totalLen >= 16) {
      return 'text-2xl';
    }
    if (totalLen >= 12) {
      return 'text-4xl';
    }
    return 'text-5xl';
  }, [value, label]);

  const textColor = useMemo(() => (error ? 'text-negative-ink' : 'text-ink'), [error]);

  const currencyLabel = label || 'USDCX';

  return (
    <div {...props} className={classNames('flex flex-col items-center gap-y-1', className)}>
      <div className="flex cursor-pointer items-baseline" onClick={() => inputRef.current?.focus()}>
        {displayFiat ? (
          <label className={classNames('font-heading text-left leading-none text-ink', textSize)}>$</label>
        ) : null}
        <CurrencyInput
          className={classNames(
            'font-heading p-0 placeholder-ink outline-none leading-0 font-medium w-full text-center',
            textSize,
            textColor
          )}
          value={displayFiat ? fiatValue || value : value}
          onValueChange={onValueChange}
          placeholder="0"
          disableGroupSeparators
          decimalSeparator="."
          step={1}
          decimalsLimit={6}
          allowNegativeValue={false}
          maxLength={16}
          size={value?.length || 1}
          autoFocus={autoFocus}
        />
      </div>
      {!displayFiat && <label className="font-heading text-ink/60 text-sm font-medium">{currencyLabel}</label>}
      {displayToggleCurrency && (
        <button className="flex items-center gap-x-1 cursor-pointer" type="button" onClick={onToggleCurrency}>
          {!displayFiat ? (
            <p className="font-heading text-sm">
              <UsdAmount amount={fiatValue || value || 0} grouping={false} />
            </p>
          ) : (
            <p className="font-heading text-sm">
              {fiatValue || value || 0} {currencyLabel}
            </p>
          )}
          <Icon name={IconName.ArrowUpDown} size="xs" fill="currentColor" />
        </button>
      )}
    </div>
  );
};
