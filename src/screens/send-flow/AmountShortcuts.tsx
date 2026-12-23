import React from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';

import { Pill } from 'components/ui/Pill';
import { balanceLowerBound } from 'lib/i18n/numbers';

interface AmountShortcutsProps {
  balance: number | null;
  decimals: number;
  scaleIsKnown: boolean;
  onAmountChange: (amount: string) => void;
  disabled?: boolean;
  includeMax?: boolean;
  compact?: boolean;
  /** Keeps the row, disabled, when there is nothing to spend: for a row on top of the keyboard. */
  keepWhenEmpty?: boolean;
  className?: string;
  /** Classes for Max alone, after `className` (Send draws Max in the text-action orange). */
  maxClassName?: string;
  testIdPrefix?: string;
}

const PERCENTAGES = [25, 50, 75] as const;

function trimDecimalZeros(value: string): string {
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}

// An amount a shortcut puts into the field is the amount sent, so it keeps every
// decimal of the token. Rounded DOWN, so it never passes the spendable balance.
// The value given here must be exact: `dividedBy` rounds to 20 decimal places
// first, which can round a percentage UP past the balance for a token with
// more than 20 decimals. Use `shiftedBy` to scale by a power of ten.
// A display figure (such as "Available") must never be used here: it keeps only
// about 4 decimals, and Max then leaves the rest of the balance behind (#2157).
function formatAmount(value: BigNumber, decimals: number): string {
  return trimDecimalZeros(value.toFixed(decimals, BigNumber.ROUND_DOWN));
}

export interface AmountShortcutItem {
  id: '25' | '50' | '75' | 'max';
  label: string;
  /** The amount the shortcut fills in: exact, at the token's decimals, rounded down. */
  value: string;
  /** The balance has nothing to spend, or is not known yet: drawn, but fills nothing. */
  disabled?: boolean;
}

function percentLabel(percent: number, locale: () => string): string {
  try {
    return new Intl.NumberFormat(locale().replace(/_/g, '-'), {
      style: 'percent',
      maximumFractionDigits: 0
    }).format(percent / 100);
  } catch {
    return `${percent}%`;
  }
}

/**
 * The shortcuts a balance offers (25%, 50%, 75% and Max), or null when it offers none: an unknown
 * scale, no balance or nothing spendable. Shared by the chips below and Send's native keyboard row.
 */
export function amountShortcutItems(
  balance: number | null,
  decimals: number,
  scaleIsKnown: boolean,
  /** Read only when a label is formatted, inside its fallback, as the component did before. */
  locale: () => string,
  maxLabel: string,
  includeMax = true
): AmountShortcutItem[] | null {
  if (
    !scaleIsKnown ||
    balance === null ||
    !Number.isFinite(balance) ||
    balance <= 0 ||
    !Number.isInteger(decimals) ||
    decimals < 0
  ) {
    return null;
  }

  const available = new BigNumber(balanceLowerBound(balance, decimals));
  if (available.isNaN() || available.lte(0)) return null;

  const items: AmountShortcutItem[] = PERCENTAGES.map(percent => ({
    id: `${percent}`,
    label: percentLabel(percent, locale),
    value: formatAmount(available.multipliedBy(percent).shiftedBy(-2), decimals)
  }));
  if (includeMax) items.push({ id: 'max', label: maxLabel, value: formatAmount(available, decimals) });
  return items;
}

/**
 * The same shortcuts for a row that belongs to the keyboard: with nothing to spend they stay in place,
 * disabled, since a row that leaves would bring the keyboard's own arrows back.
 */
export function keyboardShortcutItems(
  balance: number | null,
  decimals: number,
  scaleIsKnown: boolean,
  locale: () => string,
  maxLabel: string
): AmountShortcutItem[] | null {
  const items = amountShortcutItems(balance, decimals, scaleIsKnown, locale, maxLabel);
  if (items || !scaleIsKnown) return items;
  return [
    ...PERCENTAGES.map(percent => ({
      id: `${percent}` as const,
      label: percentLabel(percent, locale),
      value: '',
      disabled: true
    })),
    { id: 'max', label: maxLabel, value: '', disabled: true }
  ];
}

export const AmountShortcuts: React.FC<AmountShortcutsProps> = ({
  balance,
  decimals,
  scaleIsKnown,
  onAmountChange,
  disabled = false,
  includeMax = true,
  compact = false,
  keepWhenEmpty = false,
  className,
  maxClassName,
  testIdPrefix = 'amount-shortcut'
}) => {
  const { t, i18n } = useTranslation();
  const locale = () => i18n.resolvedLanguage ?? i18n.language;
  const items = keepWhenEmpty
    ? keyboardShortcutItems(balance, decimals, scaleIsKnown, locale, t('max'))
    : amountShortcutItems(balance, decimals, scaleIsKnown, locale, t('max'), includeMax);
  if (!items) return null;

  return (
    <div className={`${compact ? '' : 'mt-3'} flex gap-2`} data-testid="amount-shortcuts">
      {items.map(item => (
        <Pill
          key={item.id}
          onClick={() => onAmountChange(item.value)}
          disabled={disabled || item.disabled}
          className={`flex-1 justify-center ${className ?? ''} ${item.id === 'max' ? (maxClassName ?? '') : ''}`}
          aria-label={item.id === 'max' ? undefined : item.label}
          data-testid={`${testIdPrefix}-${item.id}`}
        >
          {item.label}
        </Pill>
      ))}
    </div>
  );
};
