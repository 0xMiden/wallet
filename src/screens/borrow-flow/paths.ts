import { borrowLoanPath } from 'lib/borrow/link';
import type { LoanActionKind } from 'lib/borrow/math';

export const EARN_PATH = '/earn';
export const BORROW_NEW_PATH = '/earn/borrow/new';
export const BORROW_REVIEW_PATH = '/earn/borrow/review';

export { borrowLoanPath };
export const borrowActionPath = (loanId: string, kind: LoanActionKind): string => `${borrowLoanPath(loanId)}/${kind}`;
/** The Earn tab opens an action page with it: the page of the loan is then not beneath, so the action goes to it. */
export const FROM_CARD = '?from=card';

export function loanActionKindOf(text: string | null | undefined): LoanActionKind | undefined {
  switch (text) {
    case 'more':
    case 'take':
    case 'sell':
    case 'repay':
    case 'add':
      return text;
    default:
      return undefined;
  }
}
