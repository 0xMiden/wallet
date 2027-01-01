import type { LoanActionKind } from 'lib/borrow/math';

import { actionLimits, actionUnit } from './action-form';
import type { LoanFacts } from './loan-facts';
import { useBorrowFunds } from './useBorrowFunds';

/** Less than this is not worth an action: 1 USDC, or 0.0001 ETH. */
export const SMALL_UNITS = 1_000_000n;
export const SMALL_WEI = 10n ** 14n;

/** The money of the action comes from Miden, so the account also pays a Miden fee. */
export const fromMiden = (kind: LoanActionKind): boolean => kind === 'repay' || kind === 'add';

export interface LoanActions {
  /** The largest amount that the page of the action takes, in its own unit. */
  most: (kind: LoanActionKind) => bigint;
  /** There is too little for the action. */
  none: (kind: LoanActionKind) => boolean;
  /** The action cannot start now. */
  off: (kind: LoanActionKind) => boolean;
  feeMissing: boolean;
}

/** Which changes of a loan can start now, from the last position and the balances. It needs no network. */
export function useLoanActions({ loan, position, state, blocked }: LoanFacts): LoanActions {
  const { ethWei, usdcUnits, feeMissing } = useBorrowFunds(loan.chainId);
  const funds = { ethWei: ethWei ?? 0n, usdcUnits: usdcUnits ?? 0n };
  const most = (kind: LoanActionKind) => (position && state ? actionLimits(kind, position, state, funds).most : 0n);
  const none = (kind: LoanActionKind) => most(kind) < (actionUnit(kind).symbol === 'USDC' ? SMALL_UNITS : SMALL_WEI);
  const off = (kind: LoanActionKind) => blocked || !state || !position || none(kind) || (fromMiden(kind) && feeMissing);
  return { most, none, off, feeMissing };
}
