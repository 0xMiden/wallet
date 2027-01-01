import { levelOf, roomToFallBps, salePrice } from 'lib/borrow/math';
import type {
  BorrowLevel,
  BorrowLoan,
  BorrowLoanPhase,
  BorrowLoanView,
  BorrowMarketState,
  BorrowOperation,
  LoanPosition
} from 'lib/borrow/types';

/** Less than half a cent is not a debt that a page shows. */
const DUST_UNITS = 5_000n;

/** The values of a loan that more than one page shows. */
export interface LoanFacts {
  loan: BorrowLoan;
  /** The phase to show. An ended loan whose money already comes back shows as closing, so nobody asks for it twice. */
  phase: BorrowLoanPhase;
  /** The newer of the live position and the one after the last batch of this wallet. Undefined when neither is known. */
  position: LoanPosition | undefined;
  /** Undefined while the wallet has no price: then no page shows a limit, a room or a sale price. */
  state: BorrowMarketState | undefined;
  /** The user owes nothing. */
  free: boolean;
  /** Undefined without a price or a position. */
  risk: { roomBps: bigint; salePrice: bigint; level: BorrowLevel } | undefined;
  /** The operation that runs now. */
  running: BorrowOperation | undefined;
  /** No new operation can start now. */
  blocked: boolean;
  /** ETH that waits on its way back to Miden. It is not in `position`. */
  lockedWei: bigint;
  stale: boolean;
  /** The first read still runs: a value that is not here can come in a moment, so its absence is no problem yet. */
  unread: boolean;
}

export const unitsOf = (text: string | undefined): bigint => BigInt(text ?? '0');

/** A node can answer with an older block for some time after a batch. `lib/borrow/watch` waits as long. */
const SETTLE_MS = 30_000;

/** The live position is from before the last batch of this wallet, so a new read is due. */
export const isBehind = ({ loan, position }: BorrowLoanView): boolean =>
  position !== null && loan.lastKnown !== undefined && position.readAt < loan.lastKnown.at;

function positionOf(view: BorrowLoanView): LoanPosition | undefined {
  const { loan, position } = view;
  const { lastKnown } = loan;
  if (!lastKnown || (position && position.readAt >= lastKnown.at + SETTLE_MS)) return position ?? undefined;
  // The result of the last batch is newer than the live read, or the read can still be of an older block.
  const free = position && !isBehind(view) ? position : undefined;
  return {
    collateralWei: unitsOf(lastKnown.collateralWei),
    debtUnits: unitsOf(lastKnown.debtUnits),
    idleEthWei: free?.idleEthWei ?? 0n,
    idleWethWei: free?.idleWethWei ?? 0n,
    idleUsdcUnits: free?.idleUsdcUnits ?? 0n,
    readAt: lastKnown.at
  };
}

/** Only the borrowed USDC still travels to Miden. The loan itself is ready for a new operation. */
function onlyDelivers({ kind, step }: BorrowOperation): boolean {
  switch (kind) {
    case 'open':
    case 'more':
      return step === 'deliver';
    default:
      return false;
  }
}

export function loanFacts(view: BorrowLoanView): LoanFacts {
  const { loan, stale } = view;
  const running = loan.operation?.status === 'running' ? loan.operation : undefined;
  const position = positionOf(view);
  const state = view.state ?? undefined;
  const free = position !== undefined && position.debtUnits < DUST_UNITS;
  const roomBps = position && state ? roomToFallBps(position, state) : undefined;
  return {
    loan,
    phase: loan.phase === 'ended' && running ? 'closing' : loan.phase,
    position,
    state,
    free,
    risk:
      position && state && roomBps !== undefined
        ? { roomBps, salePrice: salePrice(position, state), level: levelOf(roomBps) }
        : undefined,
    running,
    blocked: running !== undefined && !onlyDelivers(running),
    lockedWei: view.lockedWei ?? 0n,
    stale,
    unread: !stale && (position === undefined || state === undefined)
  };
}

/** What the wallet must tell the user about a loan when they are not on its page. */
export function loanAlertOf({ loan, phase, free, risk }: LoanFacts): 'near' | 'ended' | undefined {
  switch (phase) {
    // Without a sale, the user paid the whole debt and knows it.
    case 'ended':
      return loan.sale ? 'ended' : undefined;
    case 'open':
      return !free && risk?.level === 'act' ? 'near' : undefined;
    default:
      return undefined;
  }
}

/** All the ETH of a loan that is not on Miden: in Aave, at the loan address, and on its way back. */
export const ethOfLoan = ({ position, lockedWei }: Pick<LoanFacts, 'position' | 'lockedWei'>): bigint =>
  (position ? position.collateralWei + position.idleEthWei + position.idleWethWei : 0n) + lockedWei;

const ALERT_ORDER = { near: 0, ended: 1, none: 2 };

/** The loans that are not closed: the one that needs the user comes first, then the newest. */
export const liveLoans = (views: readonly BorrowLoanView[]): BorrowLoanView[] =>
  views
    .filter(view => view.loan.phase !== 'closed')
    .sort(
      (a, b) =>
        ALERT_ORDER[loanAlertOf(loanFacts(a)) ?? 'none'] - ALERT_ORDER[loanAlertOf(loanFacts(b)) ?? 'none'] ||
        b.loan.createdAt - a.loan.createdAt
    );
