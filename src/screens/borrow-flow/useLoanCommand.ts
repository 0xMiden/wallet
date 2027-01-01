import { useEffect, useRef, useState } from 'react';

import { markBorrowSaleSeen, retryRefusedLoan } from 'lib/borrow/engine';

/**
 * A command that the engine stores before it does its work. The page waits only for that write: the loan then changes
 * its state, and the page with it.
 */
export function useCommand() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = (command: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailed(false);
    command()
      .catch(error => {
        console.error(error);
        if (mounted.current) setFailed(true);
      })
      .finally(() => {
        running.current = false;
        if (mounted.current) setBusy(false);
      });
  };
  return { busy, failed, run };
}

export function useLoanCommand(loanId: string) {
  const { busy, failed, run } = useCommand();
  return {
    busy,
    failed,
    retry: (usdcUnits: bigint) => run(() => retryRefusedLoan(loanId, usdcUnits)),
    /** The user saw the forced sale. The engine closes an ended loan that holds nothing more. */
    markSeen: () => run(() => markBorrowSaleSeen(loanId))
  };
}
