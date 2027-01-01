import type { ITransaction } from 'lib/miden/db/types';
import { isRecord } from 'lib/update/guards';

import type { BorrowOperationKind, IBorrowLink } from './types';

const borrowKindOf = (value: unknown): BorrowOperationKind | undefined => {
  switch (value) {
    case 'open':
    case 'more':
    case 'take':
    case 'sell':
    case 'repay':
    case 'add':
    case 'return':
      return value;
    default:
      return undefined;
  }
};

/**
 * The loan that a bridge row belongs to, or undefined for any other row. The stored value can come from a backup or a
 * wallet file, so its shape is checked. Each call gives a new object.
 */
export function borrowLinkOf(
  row: (Pick<ITransaction, 'type'> & { extraInputs?: unknown }) | undefined
): IBorrowLink | undefined {
  if (row?.type !== 'bridged-send' && row?.type !== 'bridged-receive') return undefined;
  const link = isRecord(row.extraInputs) ? row.extraInputs.borrow : undefined;
  if (!isRecord(link)) return undefined;
  const { loanId, operationId } = link;
  const kind = borrowKindOf(link.kind);
  if (typeof loanId !== 'string' || typeof operationId !== 'string' || kind === undefined) return undefined;
  return loanId && operationId ? { loanId, operationId, kind } : undefined;
}

/** The page of one loan. */
export const borrowLoanPath = (loanId: string): string => `/earn/borrow/${encodeURIComponent(loanId)}`;

/** Which way a trip goes, and by which route. Only the Circle route (`usdcx`) brings USDC back to Miden. */
export interface BorrowTrip {
  incoming: boolean;
  provider: string | undefined;
}

/** The name of a trip. It is true while the trip runs, after it ends and after it fails. */
export function borrowTripTitleKey(kind: BorrowOperationKind, { incoming, provider }: BorrowTrip): string {
  if (incoming) {
    if (provider !== 'usdcx') return 'borrowTripEthBack';
    return kind === 'open' || kind === 'more' ? 'borrowTripBorrowed' : 'borrowTripUsdcBack';
  }
  switch (kind) {
    case 'repay':
      return 'borrowTripRepayment';
    case 'add':
      return 'borrowTripMoreEth';
    default:
      return 'borrowTripEthLocked';
  }
}
