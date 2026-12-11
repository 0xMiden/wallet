import type { ISwapSolverPost } from 'lib/miden/db/types';
import { isPrivateSwapOrder } from 'lib/miden/swap/order-note-type';
import type { NoteType } from 'lib/miden/types';

/**
 * The time after the first post attempt, in seconds, after which an order that the solver did not accept yet reads
 * as "Not yet with the solver" in place of "Sending to solver".
 */
export const SOLVER_POST_SLOW_AFTER_SECONDS = 5 * 60;

/**
 * True when the wallet cancels an order that the solver refused for good, and so returns its funds. This holds only
 * for a private order that settles by itself and that this device placed. These are the same refusals as
 * `cancelSwapOrder` and the post tick: a public order, a manual-settle order and a restored order stay open.
 */
export function swapSolverRefusalReturnsFunds(row: {
  noteType?: NoteType | string;
  restoredFromBackup?: boolean;
  extraInputs?: { autoConsume?: boolean };
}): boolean {
  return isPrivateSwapOrder(row) && row.extraInputs?.autoConsume !== false && row.restoredFromBackup !== true;
}

/**
 * The i18n key of the receipt's solver line for an order's post to the solver, or undefined when the receipt shows
 * no line: no post on the row, or the solver is done with the order (the fill state above already tells the end).
 * `nowSeconds` is the current time in unix seconds, the unit of `firstAttemptAt`. `returnsFunds` is the answer of
 * `swapSolverRefusalReturnsFunds`: a refused order reads as "Returning funds" only when the wallet cancels it.
 */
export function swapSolverPostLabelKey(
  post: ISwapSolverPost | undefined,
  nowSeconds: number,
  returnsFunds: boolean
): string | undefined {
  if (post === undefined) return undefined;
  switch (post.state) {
    case 'pending':
      return post.firstAttemptAt !== undefined && nowSeconds - post.firstAttemptAt >= SOLVER_POST_SLOW_AFTER_SECONDS
        ? 'swapSolverPostSlow'
        : 'swapSolverPostPending';
    case 'live':
      return 'swapSolverPostLive';
    case 'settling':
      return 'swapSolverPostSettling';
    case 'rejected':
      return returnsFunds ? 'swapSolverPostRejected' : 'swapSolverPostRejectedOpen';
    case 'done':
      return undefined;
  }
}
