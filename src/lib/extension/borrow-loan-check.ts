/**
 * Looks at the open loans while the wallet is closed, on the alarm of `alerts-poller.ts`. It reads the public chain
 * only: it needs no unlock, no key, no WASM client and no server. It runs in the service worker, so it imports no React.
 */
import { tellBorrowNotices } from 'lib/borrow/alert-delivery';
import { knownRoomBps, SAFE_ROOM_BPS } from 'lib/borrow/alerts';
import { readBorrowMarkets, readLoanPositions } from 'lib/borrow/reads';
import type { BorrowLoan, BorrowLoanView, LoanPosition } from 'lib/borrow/types';
import { recordLoanPosition, storedLoansToWatch } from 'lib/borrow/watch';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import { selectBorrowMarket } from 'lib/remote-config/values';
import { isRecord } from 'lib/update/guards';

/**
 * The next read of each loan, by loan id. It is stored, because the browser stops the service worker between alarms. A
 * loan with no entry is read at each alarm.
 */
export const BORROW_NEXT_READ_KEY = 'borrow_alerts_next_read_v1';
/** A safe loan is read every 5 minutes. The alarm can come a little early, so the wait is a little shorter. */
export const SAFE_LOAN_READ_MS = 5 * 60_000 - 10_000;

/**
 * Compares a fresh position with the stored loan, records a forced sale, and gives the loan as it is stored after that.
 * What is a forced sale is the decision of `lib/borrow/watch.ts`.
 */
export type ForcedSaleRecorder = (loan: BorrowLoan, position: LoanPosition) => Promise<BorrowLoan>;

/** A time that is too far away comes from a clock that was changed, so the loan is read now. */
function isDue(nextRead: unknown, now: number): boolean {
  if (typeof nextRead !== 'number') return true;
  return nextRead <= now || nextRead > now + SAFE_LOAN_READ_MS;
}

/** A loan that is not safe, or whose read failed, gets no entry, so the next alarm reads it. */
const isSafe = (view: BorrowLoanView): boolean => (knownRoomBps(view) ?? 0n) >= SAFE_ROOM_BPS;

async function withSale(view: BorrowLoanView, recordSale: ForcedSaleRecorder): Promise<BorrowLoanView> {
  if (view.position === null) return view;
  try {
    return { ...view, loan: await recordSale(view.loan, view.position) };
  } catch (error) {
    console.warn('[AlertsPoller] The sale check of a loan failed:', error);
    return view;
  }
}

/** A value whose read failed is null, which gives no notice and forgets nothing. */
async function readViews(loans: readonly { loan: BorrowLoan; market: BorrowMarketConfig }[]) {
  const markets = new Map(loans.map(({ market }) => [market.id, market]));
  const [states, positions] = await Promise.all([
    readBorrowMarkets([...markets.values()]),
    readLoanPositions(loans.map(({ loan, market }) => ({ key: loan.id, market, address: loan.address })))
  ]);
  return loans.map(
    ({ loan, market }): BorrowLoanView => ({
      loan,
      market,
      position: positions.get(loan.id) ?? null,
      state: states.get(market.id) ?? null,
      stale: false
    })
  );
}

async function check(recordSale: ForcedSaleRecorder): Promise<void> {
  const open = await storedLoansToWatch();
  if (open.length === 0) return;

  const now = Date.now();
  const storage = getStorageProvider();
  const { [BORROW_NEXT_READ_KEY]: stored } = await storage.get([BORROW_NEXT_READ_KEY]);
  const nextReads = isRecord(stored) ? stored : {};
  const due = open.filter(({ id }) => isDue(nextReads[id], now));
  if (due.length === 0) return;

  const config = await initBridgeConfig();
  const listed = due.flatMap(loan => {
    const market = selectBorrowMarket(config, loan.marketId);
    return market === null ? [] : [{ loan, market }];
  });
  if (listed.length === 0) return;

  const views = await readViews(listed);
  const safe = new Set(views.filter(isSafe).map(({ loan }) => loan.id));
  const dueIds = new Set(due.map(({ id }) => id));
  const next = open.flatMap(({ id }): [string, unknown][] => {
    if (safe.has(id)) return [[id, now + SAFE_LOAN_READ_MS]];
    return dueIds.has(id) ? [] : [[id, nextReads[id]]];
  });
  await storage.set({ [BORROW_NEXT_READ_KEY]: Object.fromEntries(next) });

  await tellBorrowNotices(await Promise.all(views.map(view => withSale(view, recordSale))));
}

let running: Promise<void> | null = null;

/** One check at a time. It never rejects, so it cannot stop the other work of the alarm. */
export function checkBorrowLoans(recordSale: ForcedSaleRecorder = recordLoanPosition): Promise<void> {
  running ??= check(recordSale)
    .catch(error => console.warn('[AlertsPoller] The loan check failed:', error))
    .finally(() => {
      running = null;
    });
  return running;
}
