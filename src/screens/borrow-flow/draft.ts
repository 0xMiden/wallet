import { create } from 'zustand';

import { START_LTV_BPS } from 'lib/borrow/math';

/**
 * What the user chose for a new loan. The amount page writes it and the review reads it. It lives in memory only, and
 * it stays after a refusal, so the user never types an amount twice.
 */
interface BorrowDraft {
  /** The account that typed it. Another account starts with an empty draft. */
  accountId: string;
  marketId: string | undefined;
  /** The text of the amount field. */
  usdc: string;
  ltvBps: bigint;
}

interface BorrowDraftStore extends BorrowDraft {
  write: (accountId: string, patch: Partial<Omit<BorrowDraft, 'accountId'>>) => void;
  clear: () => void;
}

const EMPTY: BorrowDraft = { accountId: '', marketId: undefined, usdc: '', ltvBps: START_LTV_BPS };

export const useBorrowDraftStore = create<BorrowDraftStore>()(set => ({
  ...EMPTY,
  write: (accountId, patch) =>
    set(current => ({ ...(current.accountId === accountId ? current : EMPTY), accountId, ...patch })),
  clear: () => set(EMPTY)
}));

export function useBorrowDraft(accountId: string): BorrowDraft {
  const store = useBorrowDraftStore();
  return store.accountId === accountId ? store : EMPTY;
}
