/**
 * Which open loans need a notice now. This module is pure: `alert-delivery.ts` keeps the record of the notices that
 * the user got, and shows a new one.
 */
import { isRecord } from 'lib/update/guards';

import { roomToFallBps, WATCH_ROOM_BPS } from './math';
import type { BorrowLoanView } from './types';

/** Below this room, a notice is urgent. */
export const URGENT_ROOM_BPS = 800n;
/** A loan is safe again at this room. It is above the line of the notice, so a price near that line tells only once. */
export const SAFE_ROOM_BPS = 2000n;

/** `low`: under 15% of room. `urgent`: under 8%. */
export type BorrowRoomNotice = 'low' | 'urgent';

export interface BorrowNotice {
  kind: BorrowRoomNotice | 'sale';
  loanId: string;
  accountId: string;
  /** The same for two notices about the same event, so a more urgent one can replace the first. */
  key: string;
  /** `sale` only: the time of that sale. */
  saleAt?: number;
}

/** What the user was told about one loan. */
export interface BorrowTold {
  room?: BorrowRoomNotice;
  /** The time of the newest forced sale that the user was told about (`BorrowLoan.sale.at`). */
  saleAt?: number;
}

/** By loan id. */
export type BorrowToldRecord = Readonly<Record<string, BorrowTold>>;

const roomNoticeOf = (roomBps: bigint): BorrowRoomNotice | undefined => {
  if (roomBps >= WATCH_ROOM_BPS) return undefined;
  return roomBps < URGENT_ROOM_BPS ? 'urgent' : 'low';
};

/**
 * The room of a loan, or undefined when the wallet does not know it now. Only the debt and the ETH on the chain count,
 * not the phase or a running operation: a loan stays in danger until the repayment or the added ETH arrives. A loan
 * with no debt has all its room.
 */
export const knownRoomBps = ({ position, state, stale }: BorrowLoanView): bigint | undefined =>
  !stale && position && state ? roomToFallBps(position, state) : undefined;

const isSafe = (view: BorrowLoanView): boolean =>
  view.loan.phase === 'closed' || (knownRoomBps(view) ?? 0n) >= SAFE_ROOM_BPS;

/** The record with the loans that are safe again cleared. It is the same object when nothing changed. */
export function clearSafeLoans(views: readonly BorrowLoanView[], told: BorrowToldRecord): BorrowToldRecord {
  const safe = views.filter(view => told[view.loan.id]?.room !== undefined && isSafe(view));
  if (safe.length === 0) return told;
  return { ...told, ...Object.fromEntries(safe.map(({ loan }) => [loan.id, { saleAt: told[loan.id]?.saleAt }])) };
}

/**
 * The notices to show now: one for each loan and level, and one for each forced sale that the user has not seen. Values
 * that are old or not read yet give no notice and clear nothing. Call it with the result of `clearSafeLoans`. What is a
 * forced sale is the engine's decision (`BorrowLoan.sale`): a lower collateral alone gives no notice here, because a
 * `take` and a return lower it too.
 */
export function borrowNotices(views: readonly BorrowLoanView[], told: BorrowToldRecord): BorrowNotice[] {
  return views.flatMap(view => {
    const { loan } = view;
    const entry = told[loan.id];
    const base = { loanId: loan.id, accountId: loan.accountId };
    const notices: BorrowNotice[] = [];
    if (loan.sale && !loan.sale.seen && loan.sale.at !== entry?.saleAt) {
      const saleAt = loan.sale.at;
      notices.push({ ...base, kind: 'sale', key: `borrow:sale:${loan.id}:${saleAt}`, saleAt });
    }
    const room = knownRoomBps(view);
    const notice = room === undefined ? undefined : roomNoticeOf(room);
    if (notice && notice !== entry?.room && entry?.room !== 'urgent') {
      notices.push({ ...base, kind: notice, key: `borrow:room:${loan.id}` });
    }
    return notices;
  });
}

/** The record after the user got `notice`. */
export function withTold(told: BorrowToldRecord, { kind, loanId, saleAt }: BorrowNotice): BorrowToldRecord {
  const change: BorrowTold = kind === 'sale' ? { saleAt } : { room: kind };
  return { ...told, [loanId]: { ...told[loanId], ...change } };
}

const roomOf = (value: unknown): BorrowRoomNotice | undefined =>
  value === 'low' || value === 'urgent' ? value : undefined;

/** Reads a stored record. An entry of another shape is dropped. */
export function toldRecordOf(stored: unknown): BorrowToldRecord {
  if (!isRecord(stored)) return {};
  return Object.fromEntries(
    Object.entries(stored).flatMap(([loanId, entry]): [string, BorrowTold][] =>
      isRecord(entry)
        ? [[loanId, { room: roomOf(entry.room), saleAt: typeof entry.saleAt === 'number' ? entry.saleAt : undefined }]]
        : []
    )
  );
}
