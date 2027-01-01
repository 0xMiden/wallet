import { useEffect } from 'react';

import { create } from 'zustand';

import { usePageActive } from 'app/layouts/page-active';
import { useBorrowLoans, useBorrowMarkets } from 'lib/borrow/hooks';
import type { BorrowLoanView } from 'lib/borrow/types';
import { useAccount } from 'lib/miden/front';

import { liveLoans, loanAlertOf, type LoanFacts, loanFacts } from './loan-facts';
import { useOpenMarkets } from './useBorrowMarket';

export type EarnSide = 'earn' | 'borrow';

interface EarnSideStore {
  accountId: string;
  side: EarnSide | undefined;
  choose: (accountId: string, side: EarnSide) => void;
}

/** The side of the Earn tab, by account. Undefined until the tab decides it or a Borrow page opens. */
export const useEarnSideStore = create<EarnSideStore>()(set => ({
  accountId: '',
  side: undefined,
  choose: (accountId, side) => set({ accountId, side })
}));

/** A Borrow page calls it, so each way back from it shows the Borrow side, also after a cold open. */
export function useReturnToBorrow(): void {
  const { publicKey } = useAccount();
  const choose = useEarnSideStore(store => store.choose);
  useEffect(() => choose(publicKey, 'borrow'), [choose, publicKey]);
}

/** What the Earn side knows when the tab opens. */
export interface EarnFacts {
  /** The user has no deposit in Earn. False while that is not known. */
  empty: boolean;
  /** Earn takes no deposit now. */
  paused: boolean;
}

/** The side that opens first: the one that needs the user, else the one that has something. */
export function firstSide(loans: readonly LoanFacts[], canOpen: boolean, { empty, paused }: EarnFacts): EarnSide {
  switch (true) {
    case loans.some(facts => loanAlertOf(facts) !== undefined):
    case loans.length > 0 && empty:
    case canOpen && paused && empty:
      return 'borrow';
    default:
      return 'earn';
  }
}

export interface EarnSides {
  /** False with no open market and no loan: then the Earn tab has no second side. */
  shown: boolean;
  side: EarnSide;
  choose: (side: EarnSide) => void;
  /** The loans that are not closed, the one that needs the user first. */
  loans: BorrowLoanView[];
  /** A market takes a new loan now. */
  canOpen: boolean;
}

export function useEarnSides({ empty, paused }: EarnFacts): EarnSides {
  const { publicKey } = useAccount();
  const active = usePageActive();
  const canOpen = useOpenMarkets().length > 0;
  const { loans: views, isLoading } = useBorrowLoans();
  // The tab reads the markets ahead, so the Borrow side has its values in its first frame.
  useBorrowMarkets();
  const store = useEarnSideStore();
  const loans = liveLoans(views);
  const shown = canOpen || loans.length > 0;
  const chosen = store.accountId === publicKey ? store.side : undefined;
  const first = firstSide(loans.map(loanFacts), canOpen, { empty, paused });
  // The tab decides one time, when it opens. A price that falls later shows a notice and does not move the user.
  const decide = active && shown && !isLoading && chosen === undefined;
  const { choose } = store;
  useEffect(() => {
    if (decide) choose(publicKey, first);
  }, [choose, decide, first, publicKey]);
  return {
    shown,
    side: chosen ?? (decide ? first : 'earn'),
    choose: side => choose(publicKey, side),
    loans,
    canOpen
  };
}
