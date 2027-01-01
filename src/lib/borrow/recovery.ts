/**
 * Finds the loans of an account that this device does not know. The loan addresses come from the account key and an index,
 * so the wallet derives them in order and asks the chains what they hold. `scan-marks.ts` tells which accounts need it.
 */
import { initBridgeConfig } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import { selectBorrowMarkets } from 'lib/remote-config/values';

import { BorrowReadError } from './failures';
import { type LoanAddressRead, loanAddressOf, type LoanPlaceRead, MOST_LOANS, readLoanAddresses } from './loan-address';
import { type BorrowLoanRecord, borrowLoanIdOf } from './record';
import { addLoan, BorrowAddressTakenError, withNewLoanLock } from './repo';
import { MIN_RETURN_UNITS, restPhaseOf } from './rest';
import { accountsToScan, markScanned, scanPlaceOf, settleNewWallet } from './scan-marks';
import type { BorrowLoanPhase } from './types';

/** The scan reads this many addresses at a time, and stops when none of them was ever used. */
const SCAN_BATCH = 5;

/**
 * The phase of a loan that only the chain knows, or undefined when nothing worth a trip is there. ETH alone arrived and
 * never opened a loan, as far as the chain can tell. USDC or ETH in The Compact came from a loan.
 */
function phaseOf({ position, lock }: LoanPlaceRead): BorrowLoanPhase | undefined {
  const phase = restPhaseOf({}, position);
  switch (phase) {
    case 'closed':
      return lock.balance > 0n ? 'ended' : undefined;
    case 'refused':
      return lock.balance > 0n || position.idleUsdcUnits >= MIN_RETURN_UNITS ? 'ended' : 'refused';
    default:
      return phase;
  }
}

const RANK: readonly (BorrowLoanPhase | undefined)[] = ['open', 'ended', 'refused'];

function foundLoan(accountId: string, { loanIndex, address, places }: LoanAddressRead): BorrowLoanRecord | undefined {
  // A loan has one market. Its debt tells which one, and else the money that is left.
  const best = places
    .map(place => ({ place, phase: phaseOf(place) }))
    .filter(({ phase }) => phase !== undefined)
    .sort((a, b) => RANK.indexOf(a.phase) - RANK.indexOf(b.phase))[0];
  if (best?.phase === undefined) return undefined;
  const { market, position } = best.place;
  const now = Date.now();
  return {
    id: borrowLoanIdOf(accountId, loanIndex),
    accountId,
    loanIndex,
    address,
    marketId: market.id,
    chainId: market.chainId,
    phase: best.phase,
    createdAt: now,
    updatedAt: now,
    borrowedUnits: '0',
    repaidUnits: '0',
    lastKnown: {
      collateralWei: position.collateralWei.toString(),
      debtUnits: position.debtUnits.toString(),
      at: position.readAt
    },
    recovered: true
  };
}

/** Stores the loans that the chains know and the wallet does not. It throws when a part cannot be read. */
export async function recoverBorrowLoans(
  accountId: string,
  markets: readonly BorrowMarketConfig[],
  isLive: () => boolean = () => true
): Promise<number> {
  let found = 0;
  for (let first = 0; first < MOST_LOANS; first += SCAN_BATCH) {
    const indexes = Array.from({ length: SCAN_BATCH }, (_, offset) => first + offset);
    const keys = await Promise.all(indexes.map(index => loanAddressOf(accountId, index)));
    const reads = await readLoanAddresses(keys, markets);
    if (!isLive()) return found;
    const loans = reads.flatMap(read => foundLoan(accountId, read) ?? []);
    for (const loan of loans) {
      try {
        await withNewLoanLock(accountId, () => addLoan(loan));
        found += 1;
      } catch (error) {
        // The wallet has a record of this loan, which knows more than the chain.
        if (!(error instanceof BorrowAddressTakenError)) throw error;
      }
    }
    if (reads.every(({ used }) => !used)) return found;
  }
  throw new BorrowReadError('the end of the loan addresses');
}

/**
 * Scans each account that has a market with no complete scan, and marks it. Gives false when a scan failed, so the
 * caller tries again later. `isLive` turns false when the wallet locks: nothing is marked after that.
 */
export async function runBorrowScans(accountIds: readonly string[], isLive: () => boolean): Promise<boolean> {
  const markets = selectBorrowMarkets(await initBridgeConfig());
  const places = markets.map(scanPlaceOf);
  if (places.length === 0) return true;
  await settleNewWallet(accountIds, places);
  let complete = true;
  for (const id of await accountsToScan(accountIds, places)) {
    try {
      await recoverBorrowLoans(id, markets, isLive);
      if (!isLive()) return true;
      await markScanned(id, places);
    } catch (error) {
      console.warn('[borrow] The loan scan did not finish', error);
      complete = false;
    }
  }
  return complete;
}
