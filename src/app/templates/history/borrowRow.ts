import { borrowTripTitleKey } from 'lib/borrow/link';

import type { IHistoryEntry } from './IHistoryEntry';
import { type BridgeRowDisplay, formatMoneyAmount } from './transactionUtils';

/** The title key of a Borrow trip, or undefined for a row that belongs to no loan. */
export function borrowEntryTitleKey(
  entry: Pick<IHistoryEntry, 'borrow' | 'txType' | 'bridgeInProvider'>
): string | undefined {
  if (!entry.borrow) return undefined;
  return borrowTripTitleKey(entry.borrow.kind, {
    incoming: entry.txType !== 'bridged-send',
    provider: entry.bridgeInProvider
  });
}

interface BorrowRowAmount {
  value: string;
  direction: 'positive' | 'negative' | 'neutral';
}

/**
 * What a Borrow trip moved on Miden, ready to show: the amount that left, or the amount that comes back. A trip that
 * brought nothing has no sign.
 */
export function borrowRowAmount(
  entry: Pick<IHistoryEntry, 'txType' | 'amount'>,
  display: Pick<BridgeRowDisplay, 'inLabel' | 'outLabel' | 'outAmount' | 'status'>
): BorrowRowAmount | undefined {
  const outgoing = entry.txType === 'bridged-send';
  const amount = outgoing ? formatMoneyAmount(entry.amount?.toString(), 'typed') : display.outAmount;
  if (amount === undefined) return undefined;
  const text = `${amount} ${outgoing ? display.inLabel : display.outLabel}`;
  if (display.status === 'failed' || display.status === 'expired') return { value: text, direction: 'neutral' };
  return outgoing ? { value: `-${text}`, direction: 'negative' } : { value: `+${text}`, direction: 'positive' };
}
