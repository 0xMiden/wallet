// An amount in base units with its unit: mono, tabular figures, the formatting of format.ts (rounded down, never a
// float). The unit is quieter than the number.
import { formatAmount, toBigInt, type AmountOptions } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface AmountTextProps {
  /** Base units: a bigint, or the decimal string of the API. An invalid string shows `Unknown`. */
  value: bigint | string;
  decimals: number;
  /** The unit after the number: `ETH`, `USDC`. */
  symbol?: string;
  /** formatAmount options. Default: 4 significant digits, at most 6 fraction digits. */
  options?: AmountOptions;
  className?: string;
  /** Classes of the unit. */
  unitClassName?: string;
}

export function AmountText({ value, decimals, symbol, options, className, unitClassName }: AmountTextProps) {
  const amount = typeof value === 'bigint' ? value : toBigInt(value);
  if (amount === null) {
    return <span className={cn('text-muted-foreground', className)}>Unknown</span>;
  }
  return (
    <span data-slot="amount-text" className={cn('numeric whitespace-nowrap', className)}>
      {formatAmount(amount, decimals, options)}
      {symbol ? (
        <span className={cn('text-muted-foreground ml-1 font-sans text-[0.85em]', unitClassName)}>{symbol}</span>
      ) : null}
    </span>
  );
}
