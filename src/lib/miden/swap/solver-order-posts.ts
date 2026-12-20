import * as Repo from 'lib/miden/repo';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import { getPrivateSwapOrdersEnabled } from 'lib/remote-config/values';

import { cancelSwapOrder } from './cancel-order';
import { isSwapTransaction } from './classification';
import { swapOrderExpired } from './expiry';
import { isPrivateSwapOrder } from './order-note-type';
import { isRecoveredSwapOrder } from './recovered-order';
import { type PostOrderAnswer, postOrderNote } from './solver-orders';
import { type ISwapSolverPost, type ITransaction, ITransactionStatus, type SwapTransaction } from '../db/types';

/**
 * The post state machine of swap orders. Every order with note bytes (`ISwapExtraInputs.orderNoteBytes`) is posted,
 * private and public alike. A private order note is not on chain in a form the solver can read, so the solver gets
 * that order only from the post. A public order is on chain, and the post lets the solver fill it sooner.
 *
 * States (`ISwapExtraInputs.solverPost.state`):
 * - `pending`: the solver did not accept the order yet. The wallet posts again at `nextAttemptAt`, with a backoff
 *   that grows to `SOLVER_POST_BACKOFF_MAX_SECONDS`. The wallet does not stop and does not cancel the order for time.
 * - `live`, `settling`: the solver accepted the order. The wallet posts the same bytes again as a status check every
 *   `SOLVER_POST_STATUS_CHECK_SECONDS`.
 * - `done`: the solver filled the order, or the note is spent on chain. The wallet stops.
 * - `rejected`: the solver refused the bytes for good (400, 413, 415, 422). The wallet stops. For a private order with
 *   Auto accept on it also cancels the order, so the settlement tick takes the offered funds back. Every other order
 *   stays open until it expires or the user cancels it.
 *
 * The tick holds NO WASM lock: each post is plain HTTP. One post is in flight per row in each realm, one tick
 * starts at most `SOLVER_POSTS_PER_TICK` posts, and at most `SOLVER_POSTS_IN_FLIGHT_MAX` posts are in flight in a
 * realm. The next attempt counts from the time of the answer.
 */

/** The interval of the status check while the solver has the order. */
export const SOLVER_POST_STATUS_CHECK_SECONDS = 20;
/** The first wait after a temporary failure. Each failure in sequence doubles it. */
export const SOLVER_POST_BACKOFF_BASE_SECONDS = 2;
/** The longest wait between two posts after temporary failures. */
export const SOLVER_POST_BACKOFF_MAX_SECONDS = 300;
/** The most posts that one tick starts. */
export const SOLVER_POSTS_PER_TICK = 4;
/** The most posts in flight in one realm. A post that outlives its tick counts against the next tick. */
export const SOLVER_POSTS_IN_FLIGHT_MAX = SOLVER_POSTS_PER_TICK;

/** The rows with a post in flight in this realm. */
const postsInFlight = new Set<string>();
/** The rejected rows whose cancel this realm already tried. A refused cancel is not tried again on each tick. */
const cancelTried = new Set<string>();

export function __resetSolverOrderPostsForTests(): void {
  postsInFlight.clear();
  cancelTried.clear();
}

const backoffSeconds = (failures: number): number =>
  Math.min(SOLVER_POST_BACKOFF_BASE_SECONDS * 2 ** Math.max(0, failures - 1), SOLVER_POST_BACKOFF_MAX_SECONDS);

/**
 * True while the order is open by the settlement stamps: no settlement, no reclaim, no cancel or expiry intent, no
 * close of a lineage, no spent order note, and the expiry did not lapse.
 */
function isOpenOrder(row: SwapTransaction, nowSeconds: number): boolean {
  const inputs = row.extraInputs;
  return (
    inputs.orderId != null &&
    inputs.settledAt == null &&
    inputs.reclaimedAt == null &&
    inputs.expiryTriggeredAt == null &&
    inputs.lineageClosedAt == null &&
    inputs.orderNoteSpentAt == null &&
    !swapOrderExpired(inputs.expiresAt, nowSeconds)
  );
}

/** The open order of this wallet that has its note bytes, private or public, or undefined for every other row. */
function ownOpenOrderWithBytes(row: ITransaction, nowSeconds: number): SwapTransaction | undefined {
  if (row.restoredFromBackup === true || row.status !== ITransactionStatus.Completed) return undefined;
  if (!isSwapTransaction(row) || isRecoveredSwapOrder(row)) return undefined;
  if (row.extraInputs?.orderNoteBytes === undefined || row.extraInputs.orderNoteBytes.byteLength === 0) {
    return undefined;
  }
  return isOpenOrder(row, nowSeconds) ? row : undefined;
}

/** True when the row's order is one the tick posts now or later: open, with bytes, and not `done` or `rejected`. */
export function isSolverPostCandidate(row: ITransaction, nowSeconds: number): boolean {
  const order = ownOpenOrderWithBytes(row, nowSeconds);
  if (order === undefined) return false;
  const state = order.extraInputs.solverPost?.state;
  return state === undefined || state === 'pending' || state === 'live' || state === 'settling';
}

const isDue = (row: SwapTransaction, nowSeconds: number): boolean =>
  (row.extraInputs.solverPost?.nextAttemptAt ?? 0) <= nowSeconds;

/** The post state after `answer`. `current` absent means the first post of the order. */
export function nextSolverPost(
  current: ISwapSolverPost | undefined,
  answer: PostOrderAnswer,
  nowSeconds: number
): ISwapSolverPost {
  const firstAttemptAt = current?.firstAttemptAt ?? nowSeconds;
  switch (answer.kind) {
    case 'accepted':
      return {
        state: answer.state,
        firstAttemptAt,
        failures: 0,
        ...(answer.state === 'done' ? {} : { nextAttemptAt: nowSeconds + SOLVER_POST_STATUS_CHECK_SECONDS })
      };
    case 'retry': {
      const failures = (current?.failures ?? 0) + 1;
      // A failed status check does not mean that the solver lost the order, so an accepted order keeps its state.
      const state = current?.state === 'live' || current?.state === 'settling' ? current.state : 'pending';
      return {
        state,
        firstAttemptAt,
        failures,
        reason: answer.reason,
        nextAttemptAt: nowSeconds + Math.max(answer.retryAfterSeconds, backoffSeconds(failures))
      };
    }
    case 'rejected':
      return { state: 'rejected', firstAttemptAt, failures: current?.failures ?? 0, reason: answer.reason };
  }
}

/**
 * Writes `next` on the row unless another write made the post `done` or `rejected` first. Returns true when the
 * write applied.
 */
async function writeSolverPost(txId: string, next: ISwapSolverPost): Promise<boolean> {
  // Dexie counts a row in the `modify` result even when the callback skips it, so the count cannot tell a skipped
  // write. This flag is set only by the write that applied.
  let applied = false;
  await Repo.transactions.where({ id: txId }).modify(tx => {
    // `false`, not a bare return: Dexie writes the clone again for any other value.
    if (!isSwapTransaction(tx)) return false;
    const state = tx.extraInputs?.solverPost?.state;
    if (state === 'done' || state === 'rejected') return false;
    tx.extraInputs = { ...tx.extraInputs, solverPost: next };
    applied = true;
    return undefined;
  });
  return applied;
}

/**
 * Whether a refusal cancels the order before its expiry. Only a private order: nobody can fill it without the post. A
 * public order stays on chain, where the solver and other fillers can still read it. With Auto accept off, only the
 * user's own expiry or Cancel returns the funds (`swapSolverRefusalReturnsFunds` is the receipt's copy of this rule).
 */
const refusalCancels = (order: SwapTransaction): boolean =>
  isPrivateSwapOrder(order) && order.extraInputs.autoConsume !== false;

/** Cancels a rejected order once per realm, so the settlement tick takes its funds back. Never throws. */
async function cancelRejectedOrder(txId: string): Promise<void> {
  if (cancelTried.has(txId)) return;
  cancelTried.add(txId);
  try {
    await cancelSwapOrder(txId);
  } catch (error) {
    // The order stays open on chain, and its expiry still returns the funds.
    console.warn('[solver-orders] could not cancel the order that the solver refused', txId, error);
  }
}

function logRefusal(txId: string, answer: Extract<PostOrderAnswer, { kind: 'rejected' }>): void {
  switch (answer.error) {
    case 'too_large':
    case 'content_type':
      // The wallet made the request, so this refusal is a wallet bug.
      console.error('[solver-orders] wallet bug: the solver refused the order post', txId, answer);
      return;
    case 'invalid':
    case 'pair_not_traded':
      console.warn('[solver-orders] the solver refused the order', txId, answer);
  }
}

/** One post of one row: read the row again, post its bytes, and write the answer. Never throws. */
async function postOne(txId: string, nowSeconds: number, readSeconds: () => number): Promise<void> {
  if (postsInFlight.has(txId)) return;
  postsInFlight.add(txId);
  try {
    // The tick's list can be old: another realm can have written the post state since.
    const fresh = await Repo.transactions.where({ id: txId }).first();
    if (fresh === undefined || !isSolverPostCandidate(fresh, nowSeconds)) return;
    const order = ownOpenOrderWithBytes(fresh, nowSeconds);
    const bytes = order?.extraInputs.orderNoteBytes;
    if (order === undefined || bytes === undefined || !isDue(order, nowSeconds)) return;
    const current = order.extraInputs.solverPost;
    if (current === undefined) {
      await writeSolverPost(txId, { state: 'pending', firstAttemptAt: nowSeconds });
    }
    const answer = await postOrderNote(bytes);
    // A post can take up to the request time limit. The next attempt counts from the answer, so a slow solver gets
    // the full backoff and the full status check interval.
    const answeredAt = readSeconds();
    const next = nextSolverPost(current ?? { state: 'pending', firstAttemptAt: nowSeconds }, answer, answeredAt);
    const written = await writeSolverPost(txId, next);
    if (answer.kind !== 'rejected') return;
    logRefusal(txId, answer);
    if (written && refusalCancels(order)) await cancelRejectedOrder(txId);
  } catch (error) {
    console.warn('[solver-orders] order post failed', txId, error);
  } finally {
    postsInFlight.delete(txId);
  }
}

/**
 * One tick of the post state machine over `rows` (the settlement tick's swap orders). Posts the due orders,
 * at most `SOLVER_POSTS_PER_TICK` and never more than `SOLVER_POSTS_IN_FLIGHT_MAX` in flight, the most overdue first.
 * `readSeconds` reads the clock when an answer arrives. Cancels a rejected order that this realm did not cancel
 * yet, for a refusal whose cancel did not run (the realm stopped between the two writes). Posts nothing while the
 * document names no solver, but still cancels a rejected private order then, so its funds come back.
 */
export async function postSolverOrders(
  rows: readonly ITransaction[],
  nowSeconds: number = Math.floor(Date.now() / 1000),
  readSeconds: () => number = () => Math.floor(Date.now() / 1000)
): Promise<void> {
  const candidates = rows.flatMap(row => {
    const order = isSolverPostCandidate(row, nowSeconds) ? ownOpenOrderWithBytes(row, nowSeconds) : undefined;
    return order === undefined ? [] : [order];
  });
  const uncancelled = rows.flatMap(row => {
    const order = ownOpenOrderWithBytes(row, nowSeconds);
    return order !== undefined &&
      refusalCancels(order) &&
      order.extraInputs.solverPost?.state === 'rejected' &&
      !cancelTried.has(order.id)
      ? [order.id]
      : [];
  });
  if (candidates.length === 0 && uncancelled.length === 0) return;
  // The tick runs without a user action, so this realm can be before its first read of the document.
  await initBridgeConfig();
  for (const txId of uncancelled) await cancelRejectedOrder(txId);
  if (!getPrivateSwapOrdersEnabled()) return;
  const due = candidates
    .filter(order => isDue(order, nowSeconds) && !postsInFlight.has(order.id))
    .sort((a, b) => (a.extraInputs.solverPost?.nextAttemptAt ?? 0) - (b.extraInputs.solverPost?.nextAttemptAt ?? 0))
    .slice(0, Math.min(SOLVER_POSTS_PER_TICK, Math.max(0, SOLVER_POSTS_IN_FLIGHT_MAX - postsInFlight.size)));
  await Promise.all(due.map(order => postOne(order.id, nowSeconds, readSeconds)));
}

/**
 * Starts one tick and does not wait for it, so a slow solver never holds the settlement tick. Logs a failure.
 */
export function startSolverOrderPosts(rows: readonly ITransaction[]): void {
  postSolverOrders(rows).catch(error => console.warn('[solver-orders] post tick failed', error));
}
