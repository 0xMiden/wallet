import React, { FC, useCallback, useEffect, useRef, useState } from 'react';

import { useBorrowLoans } from 'lib/borrow/hooks';
import type { BorrowLoanView } from 'lib/borrow/types';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { useSwipeDownToClose } from 'lib/mobile/useSwipeDownToClose';
import { HistoryAction, navigate } from 'lib/woozie';

import { useReturnToBorrow } from './earn-side';
import { isBehind, loanFacts } from './loan-facts';
import { Arrived, Closed, Closing, Ended, Opening, Refused } from './LoanMoving';
import { LoanOpen } from './LoanOpen';
import { EARN_PATH } from './paths';

/** A new record can land a moment after its page opens, so the page waits this long before it gives up. */
const MISSING_MS = 1_500;

/** The loan of the route. `missing` is true once the wallet is sure that there is no such loan. */
export function useLoanOfRoute(loanId: string): { view: BorrowLoanView | undefined; missing: boolean } {
  useReturnToBorrow();
  const { loans, isLoading, refetch } = useBorrowLoans();
  const view = loans.find(({ loan }) => loan.id === loanId);
  const behind = view !== undefined && isBehind(view);
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  });
  useEffect(() => {
    if (behind) refetchRef.current();
  }, [behind]);
  const [missing, setMissing] = useState(false);
  const absent = !view && !isLoading;
  useEffect(() => {
    setMissing(false);
    if (!absent) return undefined;
    const timer = setTimeout(() => setMissing(true), MISSING_MS);
    return () => clearTimeout(timer);
  }, [absent]);
  return { view, missing };
}

/** One address for the whole life of a loan. The page shows the state that the loan is in. */
export const LoanPage: FC<{ loanId: string }> = ({ loanId }) => {
  const { view, missing } = useLoanOfRoute(loanId);
  useEffect(() => {
    if (missing) navigate(EARN_PATH, HistoryAction.Replace);
  }, [missing]);
  return view ? <Phase view={view} /> : null;
};

const Phase: FC<{ view: BorrowLoanView }> = ({ view }) => {
  const facts = loanFacts(view);
  const { loan, phase, running } = facts;
  // The user who waits for the loan to open sees it arrive. Another visit goes to the loan itself.
  const [watched, setWatched] = useState(loan.phase === 'opening');
  useEffect(() => {
    if (loan.phase === 'opening') setWatched(true);
  }, [loan.phase]);
  // The pages before this one can be the amount and the review, so each way out goes to the Earn tab.
  const leave = useCallback(() => navigate(EARN_PATH), []);
  useMobileBackHandler(() => {
    leave();
    return true;
  }, [leave]);
  useSwipeDownToClose({ onClose: leave });
  const page = { facts, onLeave: leave };
  const seeLoan = () => setWatched(false);

  switch (phase) {
    case 'opening':
      return <Opening {...page} onSeeLoan={seeLoan} />;
    case 'open':
      switch (true) {
        case watched && running?.kind === 'open':
          return <Opening {...page} onSeeLoan={seeLoan} />;
        case watched && loan.operation?.kind === 'open' && loan.operation.status === 'done':
          return <Arrived {...page} onSeeLoan={seeLoan} />;
        default:
          return <LoanOpen {...page} />;
      }
    case 'ended':
      return <Ended {...page} />;
    case 'refused':
      return <Refused {...page} />;
    case 'closing':
      return <Closing {...page} />;
    case 'closed':
      return <Closed {...page} />;
  }
};
