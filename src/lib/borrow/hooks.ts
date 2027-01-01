/** What the Borrow screens read. Each hook gives the values of memory and storage first, and refreshes them behind. */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import type { Address } from 'viem';

import { usePageActive } from 'app/layouts/page-active';
import { useAccount } from 'lib/miden/front';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectBorrowMarkets } from 'lib/remote-config/values';

import { getBorrowLive, refreshBorrowLoans, refreshBorrowMarkets, subscribeBorrowLive, viewOf } from './live';
import { type LoanKeyAddress, loanAddressOf, nextLoanAddress } from './loan-address';
import type { BorrowLoanView, BorrowMarketState } from './types';

const MARKETS_MS = 60_000;
const LOANS_MS = 30_000;

/** Runs `read` now and then every `ms`, only while the page is on screen and the document is visible. */
function usePoll(read: (() => Promise<void>) | undefined, ms: number): void {
  const active = usePageActive();
  useEffect(() => {
    if (!active || read === undefined) return undefined;
    const run = () => {
      if (document.hidden) return;
      read().catch(error => console.warn('[borrow] A read failed', error));
    };
    run();
    const timer = setInterval(run, ms);
    document.addEventListener('visibilitychange', run);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', run);
    };
  }, [active, read, ms]);
}

interface Loading {
  /** True only while nothing is known yet. */
  isLoading: boolean;
  /** The newest read failed. */
  error: boolean;
  refetch: () => void;
}

/** The live values of the listed markets, in the order of the document. */
export function useBorrowMarkets(): { states: BorrowMarketState[] } & Loading {
  const config = useBridgeConfigSnapshot();
  const { states: known, failedMarkets } = useSyncExternalStore(subscribeBorrowLive, getBorrowLive);
  const markets = useMemo(() => selectBorrowMarkets(config), [config]);
  const has = markets.length > 0;
  usePoll(has ? refreshBorrowMarkets : undefined, MARKETS_MS);
  const states = useMemo(
    () =>
      markets.flatMap(market => {
        const state = known.get(market.id);
        // The market of the document is the newest one, also when the values are old.
        return state === undefined ? [] : [{ ...state, market }];
      }),
    [markets, known]
  );
  const error = markets.some(({ id }) => failedMarkets.has(id));
  const refetch = useCallback(() => {
    refreshBorrowMarkets().catch(cause => console.warn('[borrow] A read failed', cause));
  }, []);
  return { states, isLoading: has && states.length === 0 && !error, error, refetch };
}

/** The loans of the current account, the newest first. */
export function useBorrowLoans(): { loans: BorrowLoanView[] } & Loading {
  const { publicKey } = useAccount();
  const config = useBridgeConfigSnapshot({ load: false });
  const live = useSyncExternalStore(subscribeBorrowLive, getBorrowLive);
  const loans = useMemo(
    () => (live.loans ?? []).filter(({ accountId }) => accountId === publicKey).map(loan => viewOf(loan, live, config)),
    [live, publicKey, config]
  );
  // The key changes only when a loan starts or ends, so a write to a record does not start a new read.
  const ids = loans
    .filter(({ loan }) => loan.phase !== 'closed')
    .map(({ loan }) => loan.id)
    .join();
  const read = useCallback(() => {
    const wanted = ids.split(',');
    return refreshBorrowLoans((getBorrowLive().loans ?? []).filter(({ id }) => wanted.includes(id)));
  }, [ids]);
  usePoll(ids === '' ? undefined : read, LOANS_MS);
  const refetch = useCallback(() => {
    read().catch(cause => console.warn('[borrow] A read failed', cause));
  }, [read]);
  return { loans, isLoading: live.loans === undefined, error: loans.some(({ stale }) => stale), refetch };
}

export function useBorrowLoan(loanId: string): BorrowLoanView | undefined {
  const { loans } = useBorrowLoans();
  return loans.find(({ loan }) => loan.id === loanId);
}

const NEXT_RETRY_MS = 20_000;
/** The address that the chains confirmed, by account. */
const confirmed = new Map<string, LoanKeyAddress>();

/**
 * The address of the next new loan. It first gives the address after the stored loans, which needs no network, and then
 * the one that the chains confirm. `openLoan` checks it again before any money moves.
 */
export function useNextBorrowAddress(accountId: string): Address | undefined {
  const active = usePageActive();
  const { loans } = useSyncExternalStore(subscribeBorrowLive, getBorrowLive);
  const first = loans
    ?.filter(loan => loan.accountId === accountId)
    .reduce((next, { loanIndex }) => Math.max(next, loanIndex + 1), 0);
  const [found, setFound] = useState<LoanKeyAddress & { accountId: string }>();

  useEffect(() => {
    if (first === undefined || !active) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (key: LoanKeyAddress) => {
      if (!stopped) setFound({ accountId, ...key });
    };
    const check = async () => {
      try {
        const known = confirmed.get(accountId);
        if (known !== undefined && known.loanIndex >= first) show(known);
        else show(await loanAddressOf(accountId, first));
        const next = await nextLoanAddress(accountId);
        confirmed.set(accountId, next);
        show(next);
      } catch (error) {
        console.warn('[borrow] The next loan address cannot be checked now', error);
        if (!stopped) timer = setTimeout(check, NEXT_RETRY_MS);
      }
    };
    check().catch(console.error);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [accountId, active, first]);

  const fits = found?.accountId === accountId && first !== undefined && found.loanIndex >= first;
  return fits ? found.address : undefined;
}
