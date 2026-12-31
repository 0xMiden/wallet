/** What a swap picker row is sorted by. */
export interface SwapTokenOrderEntry {
  faucetId: string;
  label: string;
  balance: number;
  /** The USD value of the balance; undefined for a token with no price. */
  fiatValue: number | undefined;
}

/**
 * The faucet ids of a swap picker in reading order: the tokens the account holds first, the most valuable on top and
 * those with no price after them, then every other token from A to Z. Equal values fall back to A to Z.
 */
export function swapTokenOrder(entries: readonly SwapTokenOrderEntry[]): string[] {
  const rank = ({ balance, fiatValue }: SwapTokenOrderEntry) => (balance > 0 ? (fiatValue === undefined ? 1 : 0) : 2);
  return [...entries]
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (rank(a) === 0 ? (b.fiatValue ?? 0) - (a.fiatValue ?? 0) : 0) ||
        a.label.localeCompare(b.label)
    )
    .map(entry => entry.faucetId);
}
