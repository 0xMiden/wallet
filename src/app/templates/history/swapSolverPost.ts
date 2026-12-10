import type { ISwapSolverPost } from 'lib/miden/db/types';

/**
 * The time after the first post attempt, in seconds, after which an order that the solver did not accept yet reads
 * as "Not yet with the solver" in place of "Sending to solver".
 */
export const SOLVER_POST_SLOW_AFTER_SECONDS = 5 * 60;

/**
 * The i18n key of the receipt's solver line for an order's post to the solver, or undefined when the receipt shows
 * no line: no post on the row, or the solver is done with the order (the fill state above already tells the end).
 * `nowSeconds` is the current time in unix seconds, the unit of `firstAttemptAt`.
 */
export function swapSolverPostLabelKey(post: ISwapSolverPost | undefined, nowSeconds: number): string | undefined {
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
      return 'swapSolverPostRejected';
    case 'done':
      return undefined;
  }
}
