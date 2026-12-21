import * as Repo from 'lib/miden/repo';

import { isSwapTransaction, orderIdString, type SwapOrder } from './classification';
import { midenClientProxy } from '../back/miden-client-proxy';
import type { ISwapPaybackVerification } from '../db/types';
import { isSyncFused, noteProbeFailure, noteSyncSuccess, type SyncFuseKey } from '../front/sync-fuse';
import { withWasmClientLock } from '../sdk/miden-client';
import type { SwapNoteVerification } from '../sdk/miden-client-interface';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from '../sdk/wasm-client-poison';

/**
 * Verification of the swap notes that the SDK stored as Unverified.
 *
 * A private PSWAP order has a private payback and private remainders. No party delivers their bodies: in the sync
 * that sees the fill, the SDK rebuilds each note from the stored order note and the PSWAP attachment on chain, checks
 * that the rebuilt id is the id on chain, and stores the note (`discover_pswap_rounds`, `apply_round`). When that
 * sync window holds no header of the note's block, the note is stored as Unverified, and the lineage advances all the
 * same. Nothing promotes an Unverified note later, and the consumable-note read takes only Committed notes, so the
 * order reads as filled while its payback is never claimed.
 *
 * Each pass imports such notes again with their inclusion proofs, which authenticates the block header and stores
 * them as Committed (or as consumed). Settlement then claims them like every other payback. The state of the retry is
 * kept on the order row (`extraInputs.paybackVerification`), so the receipt can show it and every realm reads the same
 * attempts. After {@link SWAP_NOTE_VERIFY_MAX_ATTEMPTS} failed imports the automatic retry stops, and only the
 * receipt's Retry (`retrySwapPaybackVerification` in `payback-claim.ts`) starts it again.
 */

const FUSE_KEY: SyncFuseKey = 'swap-note-verify';
const LOCK_OPTIONS = { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'swap-note-verify' };

/** The most failed imports of one order's notes before the automatic retry stops. */
export const SWAP_NOTE_VERIFY_MAX_ATTEMPTS = 10;
/** The first wait after an import that did not verify the notes. Each failure in sequence doubles it. */
export const SWAP_NOTE_VERIFY_BACKOFF_BASE_MS = 60_000;
/** The longest wait between two imports of one order's notes. */
export const SWAP_NOTE_VERIFY_BACKOFF_MAX_MS = 30 * 60_000;
/** The most notes imported in one pass, so that one hold stays short. */
export const SWAP_NOTE_VERIFY_NOTES_PER_PASS = 4;
/** The shortest time between two passes in one realm. Settlement runs every 3 s; the listing does not need to. */
export const SWAP_NOTE_VERIFY_PASS_INTERVAL_MS = 30_000;

let lastPassAtMs: number | null = null;
let passInFlight = false;

export function __resetSwapNoteVerificationForTests(): void {
  lastPassAtMs = null;
  passInFlight = false;
}

const backoffMs = (failures: number): number =>
  Math.min(SWAP_NOTE_VERIFY_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), SWAP_NOTE_VERIFY_BACKOFF_MAX_MS);

/** True when the automatic retry may import the order's notes at `nowMs`. */
const mayVerify = (state: ISwapPaybackVerification | undefined, nowMs: number): boolean =>
  state === undefined || (state.exhaustedAtMs === undefined && state.nextAttemptAtMs <= nowMs);

/** The state after one pass that imported `results` for the order, or undefined when nothing of it waits. */
export function nextPaybackVerification(
  previous: ISwapPaybackVerification | undefined,
  results: readonly SwapNoteVerification[],
  nowMs: number
): ISwapPaybackVerification | undefined {
  const failed = results.filter(result => !result.verified);
  if (failed.length === 0) return undefined;
  const attempts = (previous?.attempts ?? 0) + 1;
  const lastError = failed.find(result => result.error !== undefined)?.error;
  return {
    attempts,
    nextAttemptAtMs: nowMs + backoffMs(attempts),
    ...(attempts >= SWAP_NOTE_VERIFY_MAX_ATTEMPTS ? { exhaustedAtMs: nowMs } : {}),
    noteIds: failed.map(result => result.noteId),
    ...(lastError !== undefined ? { lastError } : {})
  };
}

/** Writes `next` on the swap row. A row that is not a swap is left alone. */
async function writePaybackVerification(txId: string, next: ISwapPaybackVerification | undefined): Promise<void> {
  await Repo.transactions.where({ id: txId }).modify(tx => {
    // `false`, not a bare return: Dexie writes the clone again for any other value.
    if (!isSwapTransaction(tx)) return false;
    const { paybackVerification: _previous, ...rest } = tx.extraInputs;
    tx.extraInputs = next === undefined ? rest : { ...rest, paybackVerification: next };
    return undefined;
  });
}

const logState = (order: Pick<SwapOrder, 'id'>, next: ISwapPaybackVerification | undefined): void => {
  if (next === undefined) {
    console.info('[Swap] Verified the stored payout notes of an order, settlement can claim them now', {
      txId: order.id
    });
    return;
  }
  const log = next.exhaustedAtMs !== undefined ? console.error : console.warn;
  log('[Swap] Could not verify the stored payout notes of an order', {
    txId: order.id,
    attempt: next.attempts,
    automaticRetryStopped: next.exhaustedAtMs !== undefined,
    noteIds: next.noteIds,
    error: next.lastError
  });
};

/**
 * Run one verification pass for `orders`, the orders this device placed (`localSwapOrders`). It does nothing while a
 * pass is in flight, sooner than {@link SWAP_NOTE_VERIFY_PASS_INTERVAL_MS} after the last pass, or while the fuse is
 * lit. It never rejects: a failure is booked on the fuse and the notes wait for the next pass.
 */
export async function verifyStuckSwapNotes(
  orders: readonly Pick<SwapOrder, 'id' | 'extraInputs'>[],
  nowMs: number = Date.now()
): Promise<void> {
  const eligible = orders.filter(order => mayVerify(order.extraInputs.paybackVerification, nowMs));
  if (eligible.length === 0 || passInFlight) return;
  if (lastPassAtMs !== null && nowMs - lastPassAtMs < SWAP_NOTE_VERIFY_PASS_INTERVAL_MS) return;
  if (isSyncFused(FUSE_KEY)) return;
  passInFlight = true;
  lastPassAtMs = nowMs;
  try {
    const orderIds = eligible.map(order => orderIdString(order.extraInputs.orderId));
    const results = await withWasmClientLock(async hold => {
      // Asked again with the mutex held: a sibling probe can have lit the fuse while this pass waited in the queue.
      if (isSyncFused(FUSE_KEY)) return null;
      return midenClientProxy.verifyUnverifiedSwapNotes(orderIds, SWAP_NOTE_VERIFY_NOTES_PER_PASS, hold);
    }, LOCK_OPTIONS);
    if (results === null) return;
    noteSyncSuccess(FUSE_KEY);
    // A listing cut at the per-pass limit says nothing about the orders it did not reach.
    const listingComplete = results.length < SWAP_NOTE_VERIFY_NOTES_PER_PASS;
    for (const order of eligible) {
      const orderId = orderIdString(order.extraInputs.orderId);
      const own = results.filter(result => result.orderId === orderId);
      const previous = order.extraInputs.paybackVerification;
      if (own.length === 0 && (previous === undefined || !listingComplete)) continue;
      const next = nextPaybackVerification(previous, own, nowMs);
      await writePaybackVerification(order.id, next);
      logState(order, next);
    }
  } catch (error) {
    noteProbeFailure(FUSE_KEY, error);
    console.warn('[Swap] The swap note verification pass failed:', error);
  } finally {
    passInFlight = false;
  }
}
