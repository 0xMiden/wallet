/**
 * The stored loans. A record is written before the money that it describes moves. This module has no React and no
 * network, so the service worker of the extension can use it. The wallet rows of the trips are in `rows.ts`.
 */
import { tryWithEarnSubmissionLock, withEarnSubmissionLock } from 'lib/epoch/earn-submission-lock';
import * as Repo from 'lib/miden/repo';

import type { BorrowLoanRecord, BorrowOperationRecord } from './record';

/** The index or the address of a new loan is in use, for example by a loan that another tab opened first. */
export class BorrowAddressTakenError extends Error {
  constructor() {
    super('borrow: the address of the quote belongs to another loan');
    this.name = 'BorrowAddressTakenError';
  }
}

// ── Locks ────────────────────────────────────────────────────────────────────────────────────────────────────────────

const loanLock = (loanId: string) => `borrow-loan:${loanId}`;

/** One operation of a loan at a time, in all tabs, popups and windows of the wallet. */
export const withLoanLock = <T>(loanId: string, run: () => Promise<T>): Promise<T> =>
  withEarnSubmissionLock(loanLock(loanId), run);

/** As `withLoanLock`, but it does nothing when the lock is busy. */
export async function tryWithLoanLock(loanId: string, run: () => Promise<void>): Promise<void> {
  await tryWithEarnSubmissionLock(loanLock(loanId), run);
}

/** One new loan of an account at a time, so two tabs never take one index. */
export const withNewLoanLock = <T>(accountId: string, run: () => Promise<T>): Promise<T> =>
  withEarnSubmissionLock(`borrow-new:${accountId}`, run);

// ── Loans ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export const getLoan = (loanId: string): Promise<BorrowLoanRecord | undefined> => Repo.borrowLoans.get(loanId);

/** The loans of an account, the newest first. */
export async function loansOf(accountId: string): Promise<BorrowLoanRecord[]> {
  const loans = await Repo.borrowLoans.where('accountId').equals(accountId).toArray();
  return loans.sort((a, b) => b.loanIndex - a.loanIndex);
}

export const allLoans = (): Promise<BorrowLoanRecord[]> => Repo.borrowLoans.toArray();

/** Stores a new loan. An index that has a record is never used again. */
export async function addLoan(loan: BorrowLoanRecord): Promise<void> {
  await Repo.db.transaction('rw', Repo.borrowLoans, async () => {
    if (await Repo.borrowLoans.get(loan.id)) throw new BorrowAddressTakenError();
    await Repo.borrowLoans.add(loan);
  });
}

/** Changes a loan in one database transaction, and gives the new record. */
export function changeLoan(
  loanId: string,
  change: (loan: BorrowLoanRecord) => BorrowLoanRecord
): Promise<BorrowLoanRecord> {
  return Repo.db.transaction('rw', Repo.borrowLoans, async () => {
    const loan = await Repo.borrowLoans.get(loanId);
    if (loan === undefined) throw new Error('borrow: the loan has no record');
    const next = change(loan);
    if (next === loan) return loan;
    const stored = { ...next, updatedAt: Date.now() };
    await Repo.borrowLoans.put(stored);
    return stored;
  });
}

/** Changes the operation `operationId` of a loan. It throws when another operation is there now. */
export const changeOperation = (
  loanId: string,
  operationId: string,
  change: Partial<BorrowOperationRecord>,
  changeOfLoan: (loan: BorrowLoanRecord) => Partial<BorrowLoanRecord> = () => ({})
): Promise<BorrowLoanRecord> =>
  changeLoan(loanId, loan => {
    if (loan.operation?.id !== operationId) throw new Error('borrow: another operation runs for this loan');
    const operation = { ...loan.operation, ...change, updatedAt: Date.now() };
    return { ...loan, ...changeOfLoan(loan), operation };
  });
