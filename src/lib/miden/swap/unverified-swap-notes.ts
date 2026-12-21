import * as Repo from 'lib/miden/repo';
import { monotonicNowMs } from 'lib/miden/sync-backoff';
import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { cacheScope } from 'lib/miden-chain/native-asset';

import { isSwapTransaction, orderIdString, type SwapOrder } from './classification';
import { normalizedFaucetId } from './faucet-ids';
import { midenClientProxy } from '../back/miden-client-proxy';
import type { ISwapPaybackNoteVerification, ISwapPaybackVerification, ITransaction } from '../db/types';
import { isSyncFused, noteProbeFailure, noteSyncSuccess, type SyncFuseKey } from '../front/sync-fuse';
import { withWasmClientLock, type WasmClientLockOptions } from '../sdk/miden-client';
import type { SwapNoteVerification } from '../sdk/miden-client-interface';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from '../sdk/wasm-client-poison';

/**
 * Verification of the swap payback notes that the SDK stored as Unverified.
 *
 * A private PSWAP order has a private payback. No party delivers its body: in the sync that sees the fill, the SDK
 * rebuilds it from the stored order note and the PSWAP attachment on chain, checks that the rebuilt id is the id on
 * chain, and stores the note (`discover_pswap_rounds`, `apply_round`). When that sync window holds no header of the
 * note's block, the note is stored as Unverified, and the lineage advances all the same. Nothing promotes an
 * Unverified note later, and the consumable-note read takes only Committed notes, so the order reads as filled while
 * its payback is never claimed.
 *
 * Each pass imports such notes again with their inclusion proofs, which authenticates the block header and stores
 * them as Committed (or as consumed). Settlement then claims them like every other payback. The state of the retry is
 * kept on the order row (`extraInputs.paybackVerification`), including per-note backoff and exhaustion so failing notes
 * never starve newer fills or orders with more than four waiting notes. After {@link SWAP_NOTE_VERIFY_MAX_ATTEMPTS}
 * failed imports of a note the automatic retry stops for that note, and only the receipt's Retry
 * (`retrySwapPaybackVerification` in `payback-claim.ts`) starts it again.
 */

const FUSE_KEY: SyncFuseKey = 'swap-note-verify';
const LOCK_OPTIONS: WasmClientLockOptions = {
  watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
  label: 'swap-note-verify',
  queueKind: 'note-refresh'
};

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
let lastPassScope: string | null = null;
let passInFlight = false;

export function __resetSwapNoteVerificationForTests(): void {
  lastPassAtMs = null;
  lastPassScope = null;
  passInFlight = false;
}

const backoffMs = (failures: number): number =>
  Math.min(SWAP_NOTE_VERIFY_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), SWAP_NOTE_VERIFY_BACKOFF_MAX_MS);

function skipNoteIdsOf(orders: readonly Pick<SwapOrder, 'extraInputs'>[], nowWallMs: number): string[] {
  const skip = new Set<string>();
  for (const order of orders) {
    const state = order.extraInputs.paybackVerification;
    if (!state) continue;
    if (state.failedNotes) {
      for (const [noteId, noteState] of Object.entries(state.failedNotes)) {
        if (noteState.exhaustedAtMs !== undefined || noteState.nextAttemptAtMs > nowWallMs) {
          skip.add(noteId);
        }
      }
      continue;
    }
    if (state.exhaustedAtMs !== undefined || state.nextAttemptAtMs > nowWallMs) {
      for (const noteId of state.noteIds) skip.add(noteId);
    }
  }
  return [...skip];
}

function sameSnapshot(a: ISwapPaybackVerification | undefined, b: ISwapPaybackVerification | undefined): boolean {
  return (
    a?.attempts === b?.attempts && a?.nextAttemptAtMs === b?.nextAttemptAtMs && a?.exhaustedAtMs === b?.exhaustedAtMs
  );
}

/**
 * The state after one pass that imported `results` for the order, or undefined when nothing of it waits.
 * When `listingComplete` is false, notes not seen in this pass stay tracked so a truncated batch never clears an order.
 */
export function nextPaybackVerification(
  previous: ISwapPaybackVerification | undefined,
  results: readonly SwapNoteVerification[],
  nowMs: number,
  listingComplete = true
): ISwapPaybackVerification | undefined {
  const failedNotes: Record<string, ISwapPaybackNoteVerification> = { ...(previous?.failedNotes ?? {}) };
  if (!previous?.failedNotes && previous && previous.noteIds.length > 0) {
    for (const noteId of previous.noteIds) {
      failedNotes[noteId] = {
        attempts: previous.attempts,
        nextAttemptAtMs: previous.nextAttemptAtMs,
        ...(previous.exhaustedAtMs !== undefined ? { exhaustedAtMs: previous.exhaustedAtMs } : {}),
        ...(previous.lastError !== undefined ? { lastError: previous.lastError } : {})
      };
    }
  }

  for (const result of results) {
    if (result.verified) {
      delete failedNotes[result.noteId];
      continue;
    }
    const prevNote = failedNotes[result.noteId];
    const attempts = (prevNote?.attempts ?? 0) + 1;
    const error = result.error ?? prevNote?.lastError;
    failedNotes[result.noteId] = {
      attempts,
      nextAttemptAtMs: nowMs + backoffMs(attempts),
      ...(attempts >= SWAP_NOTE_VERIFY_MAX_ATTEMPTS ? { exhaustedAtMs: nowMs } : {}),
      ...(error !== undefined ? { lastError: error } : {})
    };
  }

  if (listingComplete && results.length > 0) {
    // Drop notes previously tracked only if the complete listing didn't report them as still failing.
    const failedNow = new Set(results.filter(result => !result.verified).map(result => result.noteId));
    for (const noteId of Object.keys(failedNotes)) {
      const noteState = failedNotes[noteId];
      if (
        noteState &&
        noteState.exhaustedAtMs === undefined &&
        noteState.nextAttemptAtMs <= nowMs &&
        !failedNow.has(noteId)
      ) {
        delete failedNotes[noteId];
      }
    }
  } else if (listingComplete && results.length === 0) {
    // Empty complete listing: any due non-exhausted tracked notes are gone/verified.
    for (const noteId of Object.keys(failedNotes)) {
      const noteState = failedNotes[noteId];
      if (noteState && noteState.exhaustedAtMs === undefined && noteState.nextAttemptAtMs <= nowMs) {
        delete failedNotes[noteId];
      }
    }
  }

  const remainingIds = Object.keys(failedNotes);
  if (remainingIds.length === 0) return undefined;

  const states = remainingIds.map(id => failedNotes[id]!);
  const attempts = Math.max(...states.map(state => state.attempts));
  const nextAttemptAtMs = Math.min(...states.map(state => state.nextAttemptAtMs));
  const exhaustedTimes = states.flatMap(state => (state.exhaustedAtMs !== undefined ? [state.exhaustedAtMs] : []));
  const lastError = states.find(state => state.lastError !== undefined)?.lastError;

  return {
    attempts,
    nextAttemptAtMs,
    ...(exhaustedTimes.length > 0 ? { exhaustedAtMs: Math.min(...exhaustedTimes) } : {}),
    noteIds: remainingIds,
    failedNotes,
    ...(lastError !== undefined ? { lastError } : {})
  };
}

/** Writes `next` on the swap row only if scope, endpoint, and pre-read snapshot still match. */
async function writePaybackVerification(
  txId: string,
  expectedPrevious: ISwapPaybackVerification | undefined,
  own: readonly SwapNoteVerification[],
  listingComplete: boolean,
  completedAtMs: number,
  scope: string,
  readOn: string
): Promise<{ wrote: boolean; next: ISwapPaybackVerification | undefined }> {
  let wrote = false;
  let computed: ISwapPaybackVerification | undefined;
  await Repo.transactions.where({ id: txId }).modify(tx => {
    // `false`, not a bare return: Dexie writes the clone again for any other value.
    if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return false;
    if (!isSwapTransaction(tx) || (tx as ITransaction).restoredFromBackup === true) return false;
    const current = tx.extraInputs?.paybackVerification;
    if (!sameSnapshot(current, expectedPrevious)) return false;
    const next = nextPaybackVerification(current, own, completedAtMs, listingComplete);
    computed = next;
    if (current === undefined && next === undefined) return false;
    const { paybackVerification: _previous, ...rest } = tx.extraInputs;
    tx.extraInputs = next === undefined ? rest : { ...rest, paybackVerification: next };
    wrote = true;
    return undefined;
  });
  return { wrote, next: computed };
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

function orderRequestedFaucetsOf(orders: readonly Pick<SwapOrder, 'extraInputs'>[]): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const order of orders) {
    const faucet = order.extraInputs.requestedFaucetId;
    if (typeof faucet !== 'string' || faucet.length === 0) continue;
    const orderId = orderIdString(order.extraInputs.orderId);
    const normalized = normalizedFaucetId(faucet);
    const existing = map[orderId];
    if (!existing) map[orderId] = [normalized];
    else if (!existing.includes(normalized)) existing.push(normalized);
  }
  return map;
}

/**
 * Run one verification pass for `orders`, the non-restored orders this device placed. It does nothing while a
 * pass is in flight, sooner than {@link SWAP_NOTE_VERIFY_PASS_INTERVAL_MS} after the last pass, or while the fuse is
 * lit. It never rejects: node/WASM failures are booked on the fuse and local Dexie failures are logged separately.
 */
export async function verifyStuckSwapNotes(
  orders: readonly (Pick<SwapOrder, 'id' | 'extraInputs'> & Partial<Pick<ITransaction, 'restoredFromBackup'>>)[],
  nowMs?: number
): Promise<void> {
  const eligible = orders.filter(order => order.restoredFromBackup !== true);
  if (eligible.length === 0 || passInFlight) return;
  const scope = cacheScope();
  const readOn = getEffectiveRpcUrl();
  const throttleNow = nowMs ?? monotonicNowMs();
  if (
    lastPassScope === scope &&
    lastPassAtMs !== null &&
    throttleNow - lastPassAtMs < SWAP_NOTE_VERIFY_PASS_INTERVAL_MS
  ) {
    return;
  }
  if (isSyncFused(FUSE_KEY)) return;
  passInFlight = true;
  lastPassScope = scope;
  lastPassAtMs = throttleNow;
  const skipNoteIds = skipNoteIdsOf(eligible, nowMs ?? Date.now());
  const orderIds = [...new Set(eligible.map(order => orderIdString(order.extraInputs.orderId)))];
  const orderRequestedFaucets = orderRequestedFaucetsOf(eligible);

  let results: SwapNoteVerification[] | null;
  try {
    results = await withWasmClientLock(async hold => {
      // Asked again with the mutex held: a sibling probe can have lit the fuse while this pass waited in the queue.
      if (isSyncFused(FUSE_KEY) || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return null;
      return midenClientProxy.verifyUnverifiedSwapNotes(
        orderIds,
        SWAP_NOTE_VERIFY_NOTES_PER_PASS,
        hold,
        skipNoteIds,
        orderRequestedFaucets
      );
    }, LOCK_OPTIONS);
  } catch (error) {
    if (cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
      noteProbeFailure(FUSE_KEY, error);
    }
    console.warn('[Swap] The swap note verification pass failed:', error);
    passInFlight = false;
    return;
  }

  try {
    if (results === null || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return;
    if (results.some(result => result.verified)) {
      noteSyncSuccess(FUSE_KEY);
    }
    // A listing cut at the per-pass limit says nothing about notes the batch did not reach.
    const listingComplete = results.length < SWAP_NOTE_VERIFY_NOTES_PER_PASS;
    const completedAtMs = nowMs ?? Date.now();
    for (const order of eligible) {
      const orderId = orderIdString(order.extraInputs.orderId);
      const own = results.filter(result => result.orderId === orderId);
      const previous = order.extraInputs.paybackVerification;
      if (own.length === 0 && (previous === undefined || !listingComplete)) continue;
      if (own.length === 0 && previous?.exhaustedAtMs !== undefined) continue;
      const { wrote, next } = await writePaybackVerification(
        order.id,
        previous,
        own,
        listingComplete,
        completedAtMs,
        scope,
        readOn
      );
      if (wrote) logState(order, next);
    }
  } catch (error) {
    console.warn('[Swap] Could not persist swap note verification state:', error);
  } finally {
    passInFlight = false;
  }
}
