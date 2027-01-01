/**
 * Which accounts this device scanned for loans, and where. Each account is scanned one time for each market, in whatever
 * way it came into the wallet. It imports no chain code, so a wallet with no scan left pays for one storage read.
 */
import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import type { WalletAccount } from 'lib/shared/types';
import { isRecord } from 'lib/update/guards';

export const BORROW_SCAN_KEY = 'borrow_scan_v1';
/** A wallet counts as new only for this long. After it, another device can have used the same recovery phrase. */
const NEW_WALLET_MS = 10 * 60_000;

interface ScanMarks {
  /** The places (`scanPlaceOf`) whose scan is complete, by account id. */
  done: Record<string, string[]>;
  /** When this device made a new wallet with a new recovery phrase. The next scan uses it and removes it. */
  newWalletAt?: number;
}

/** A market and its chain. A market that the config adds later, on a new chain or not, is a new place. */
export const scanPlaceOf = ({ chainId, id }: BorrowMarketConfig): string => `${chainId}:${id}`;

/**
 * The loan keys come from the EVM key of the account. An account with no EVM key, for example an imported single key,
 * cannot sign for a loan, so it has none.
 */
export const canSignForBorrow = (
  { evmAddress, hdIndex }: Pick<WalletAccount, 'evmAddress' | 'hdIndex'>,
  hasRecoveryPhrase: boolean
): boolean => evmAddress !== undefined || (hdIndex >= 0 && hasRecoveryPhrase);

async function readMarks(): Promise<ScanMarks> {
  const stored = await fetchFromStorage(BORROW_SCAN_KEY);
  if (!isRecord(stored)) return { done: {} };
  const { done, newWalletAt } = stored;
  const entries = Object.entries(isRecord(done) ? done : {}).map(([id, places]): [string, string[]] => [
    id,
    Array.isArray(places) ? places.filter(place => typeof place === 'string') : []
  ]);
  return { done: Object.fromEntries(entries), ...(typeof newWalletAt === 'number' ? { newWalletAt } : {}) };
}

const changeMarks = (change: (marks: ScanMarks) => ScanMarks): Promise<void> =>
  inStorageTurn(BORROW_SCAN_KEY, async () => putToStorage(BORROW_SCAN_KEY, change(await readMarks())));

const withDone = (done: ScanMarks['done'], accountIds: readonly string[], places: readonly string[]) => ({
  ...done,
  ...Object.fromEntries(accountIds.map(id => [id, [...new Set([...(done[id] ?? []), ...places])]]))
});

/** The accounts that have a place with no complete scan. */
export async function accountsToScan(accountIds: readonly string[], places: readonly string[]): Promise<string[]> {
  const { done } = await readMarks();
  return accountIds.filter(id => places.some(place => !done[id]?.includes(place)));
}

export const markScanned = (accountId: string, places: readonly string[]): Promise<void> =>
  changeMarks(marks => ({ ...marks, done: withDone(marks.done, [accountId], places) }));

/** Call it right after this device made a wallet with a new recovery phrase: no loan can exist for it. */
export const noteNewWallet = (): Promise<void> => changeMarks(marks => ({ ...marks, newWalletAt: Date.now() }));

/** Marks the accounts of a wallet that was just made as scanned, with no request. */
export async function settleNewWallet(accountIds: readonly string[], places: readonly string[]): Promise<void> {
  if ((await readMarks()).newWalletAt === undefined) return;
  await changeMarks(({ done, newWalletAt }) => {
    const age = newWalletAt === undefined ? NEW_WALLET_MS : Date.now() - newWalletAt;
    return { done: age >= 0 && age < NEW_WALLET_MS ? withDone(done, accountIds, places) : done };
  });
}
