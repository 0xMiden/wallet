/**
 * Finds a forced sale: the ETH and the debt of a loan fell with no batch of ours. It also finds money that comes to the
 * address of a closed loan. The engine, the open wallet and the background alarm of the extension use the same rules.
 * This module has no React, no WASM client and no network.
 */
import type { BorrowLoanRecord } from './record';
import { allLoans, changeLoan, getLoan, tryWithLoanLock } from './repo';
import { restPhaseOf } from './rest';
import type { BorrowLoan, LoanPosition } from './types';

type Amounts = Pick<LoanPosition, 'collateralWei' | 'debtUnits'>;
type SaleAmounts = { ethWei: bigint; paidUnits: bigint };

/** A node can answer with an older block for some time after a batch. A read so near the last one proves no sale. */
const SETTLE_MS = 30_000;

/** True when `now` is less than `before` by more than the rounding of Aave (0.1%). */
const fell = (before: bigint, now: bigint) => now * 1_000n < before * 999n;
const moved = (a: bigint, b: bigint) => fell(a, b) || fell(b, a);

/** What a sale took between two positions, or undefined. Only a sale makes the ETH and the debt fall together. */
export function saleBetween(before: Amounts, now: Amounts): SaleAmounts | undefined {
  if (!fell(before.collateralWei, now.collateralWei) || !fell(before.debtUnits, now.debtUnits)) return undefined;
  return { ethWei: before.collateralWei - now.collateralWei, paidUnits: before.debtUnits - now.debtUnits };
}

/** Adds a sale to the earlier ones. A new time and `seen: false` start a new notice. */
export const withSale = (
  { sale }: BorrowLoan,
  { ethWei, paidUnits }: SaleAmounts,
  at: number
): NonNullable<BorrowLoan['sale']> => ({
  ethWei: (BigInt(sale?.ethWei ?? 0) + ethWei).toString(),
  paidUnits: (BigInt(sale?.paidUnits ?? 0) + paidUnits).toString(),
  at,
  seen: false
});

/**
 * True when no batch of ours can change the position now: none is signed with an open outcome, and the result of the
 * last one is stored. Money that travels changes nothing at Aave, so a sale is also found during `send` and `arrive`.
 */
const isSettled = ({ operation }: BorrowLoanRecord): boolean =>
  operation?.job === undefined && operation?.executedAt === undefined;

/**
 * A closed loan is in sight again when money worth a trip comes to its address, for example from a slow solver. A read
 * from right after the end can still show the money that just left.
 */
function afterLateMoney(loan: BorrowLoanRecord, position: LoanPosition): BorrowLoanRecord {
  const { operation, closedAt, updatedAt } = loan;
  if (operation?.status === 'running' || !isSettled(loan)) return loan;
  if (position.readAt < (closedAt ?? updatedAt) + SETTLE_MS) return loan;
  const phase = restPhaseOf(loan, position);
  return phase === 'closed' ? loan : { ...loan, phase, closedAt: undefined };
}

/** The record after a fresh position. It is the same object when nothing changed in a way that matters. */
export function loanAfterRead(loan: BorrowLoanRecord, position: LoanPosition): BorrowLoanRecord {
  const { lastKnown, phase } = loan;
  if (phase === 'closed') return afterLateMoney(loan, position);
  if (lastKnown === undefined || phase !== 'open' || !isSettled(loan)) return loan;
  if (position.readAt < lastKnown.at + SETTLE_MS) return loan;
  const before: Amounts = { collateralWei: BigInt(lastKnown.collateralWei), debtUnits: BigInt(lastKnown.debtUnits) };
  const { collateralWei, debtUnits, readAt } = position;
  if (!moved(before.collateralWei, collateralWei) && !moved(before.debtUnits, debtUnits)) return loan;
  const sale = saleBetween(before, position);
  return {
    ...loan,
    lastKnown: { collateralWei: collateralWei.toString(), debtUnits: debtUnits.toString(), at: readAt },
    sale: sale === undefined ? loan.sale : withSale(loan, sale, readAt),
    phase: debtUnits === 0n ? 'ended' : phase
  };
}

/**
 * Compares a fresh position with the stored loan, records a forced sale, and gives the loan of now. It takes the lock
 * of the loan, and compares nothing while the engine works on the loan. Two realms can call it with the same read: the
 * second one finds nothing new.
 */
export async function recordLoanPosition(loan: BorrowLoan, position: LoanPosition): Promise<BorrowLoan> {
  await tryWithLoanLock(loan.id, async () => {
    await changeLoan(loan.id, stored => loanAfterRead(stored, position));
  });
  return (await getLoan(loan.id)) ?? loan;
}

/** A loan that the background must look at: it owes USDC or can start to, or its sale has no notice yet. */
function needsWatch({ phase, sale }: BorrowLoan): boolean {
  switch (phase) {
    case 'opening':
    case 'open':
      return true;
    case 'ended':
      return sale?.seen === false;
    default:
      return false;
  }
}

/** The loans of all accounts that the background must look at. It is one database read. */
export const storedLoansToWatch = async (): Promise<BorrowLoan[]> => (await allLoans()).filter(needsWatch);
