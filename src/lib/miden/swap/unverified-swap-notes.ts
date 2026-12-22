import * as Repo from 'lib/miden/repo';
import { monotonicNowMs } from 'lib/miden/sync-backoff';
import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { cacheScope } from 'lib/miden-chain/native-asset';

import { isSwapTransaction, orderIdString, type SwapOrder } from './classification';
import { normalizedFaucetId } from './faucet-ids';
import { midenClientProxy } from '../back/miden-client-proxy';
import type { ISwapPaybackNoteVerification, ISwapPaybackVerification, ITransaction } from '../db/types';
import {
  isSyncFused,
  noteLocalProbeFailure,
  noteProbeFailure,
  noteSyncSuccess,
  type SyncFuseKey
} from '../front/sync-fuse';
import { withWasmClientLock, type WasmClientLockOptions } from '../sdk/miden-client';
import type { SwapNoteVerification } from '../sdk/miden-client-interface';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from '../sdk/wasm-client-poison';
import { WalletStorageUnavailableError } from '../storage-health';

/**
 * Verification of the swap payback notes that the SDK stored as Unverified.
 *
 * Each pass imports up to {@link SWAP_NOTE_VERIFY_NOTES_PER_PASS} notes one note per lock hold within
 * {@link SWAP_NOTE_VERIFY_PASS_BUDGET_MS}, persisting each result before starting the next import so a slow or
 * hanging note never discards earlier notes' backoff state.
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
/** The most notes imported in one pass, so that one pass stays bounded. */
export const SWAP_NOTE_VERIFY_NOTES_PER_PASS = 4;
/** Elapsed-time budget for starting additional single-note imports inside one pass. */
export const SWAP_NOTE_VERIFY_PASS_BUDGET_MS = 30_000;
/** The shortest time between two passes in one realm. Settlement runs every 3 s; the listing does not need to. */
export const SWAP_NOTE_VERIFY_PASS_INTERVAL_MS = 30_000;

let lastPassAtMs: number | null = null;
let lastPassScope: string | null = null;
let manualRetryPending = false;
const priorityTxIds = new Set<string>();
let passInFlight = false;

export function allowImmediateSwapNoteVerify(txId?: string): void {
  manualRetryPending = true;
  if (txId) priorityTxIds.add(txId);
}

export function __resetSwapNoteVerificationForTests(): void {
  lastPassAtMs = null;
  lastPassScope = null;
  manualRetryPending = false;
  priorityTxIds.clear();
  passInFlight = false;
}

const backoffMs = (failures: number): number =>
  Math.min(SWAP_NOTE_VERIFY_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), SWAP_NOTE_VERIFY_BACKOFF_MAX_MS);

function skipNoteIdsOf(orders: readonly Pick<SwapOrder, 'extraInputs'>[], nowWallMs: number): Set<string> {
  const skip = new Set<string>();
  for (const order of orders) {
    const state = order.extraInputs.paybackVerification;
    if (!state) continue;
    for (const [noteId, noteState] of Object.entries(state.failedNotes)) {
      if (noteState.exhaustedAtMs !== undefined || noteState.nextAttemptAtMs > nowWallMs) {
        skip.add(noteId);
      }
    }
  }
  return skip;
}

function sameNoteState(
  a: ISwapPaybackNoteVerification | undefined,
  b: ISwapPaybackNoteVerification | undefined
): boolean {
  return (
    a?.attempts === b?.attempts &&
    a?.nextAttemptAtMs === b?.nextAttemptAtMs &&
    a?.exhaustedAtMs === b?.exhaustedAtMs &&
    a?.lastError === b?.lastError
  );
}

function sameSnapshot(a: ISwapPaybackVerification | undefined, b: ISwapPaybackVerification | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a.failedNotes);
  const bKeys = Object.keys(b.failedNotes);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    key =>
      Object.prototype.hasOwnProperty.call(b.failedNotes, key) && sameNoteState(a.failedNotes[key], b.failedNotes[key])
  );
}

/**
 * The state after one pass that imported `results` for the order, or undefined when nothing of it waits.
 * When `listingComplete` is false, notes not seen in this pass stay tracked so a truncated batch never clears an order.
 * Notes in `skippedNoteIds` are never pruned even if wall time crossed their backoff deadline mid-pass.
 */
export function nextPaybackVerification(
  previous: ISwapPaybackVerification | undefined,
  results: readonly SwapNoteVerification[],
  nowMs: number,
  listingComplete = true,
  skippedNoteIds: ReadonlySet<string> = new Set()
): ISwapPaybackVerification | undefined {
  const failedNotes: Record<string, ISwapPaybackNoteVerification> = {};
  if (previous) {
    for (const [noteId, noteState] of Object.entries(previous.failedNotes)) {
      failedNotes[noteId] = { ...noteState };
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

  if (listingComplete) {
    // Drop non-exhausted tracked notes only if this pass actually inspected them (not skipped) and they did not fail.
    const failedNow = new Set(results.filter(result => !result.verified).map(result => result.noteId));
    for (const noteId of Object.keys(failedNotes)) {
      const noteState = failedNotes[noteId];
      if (noteState && noteState.exhaustedAtMs === undefined && !skippedNoteIds.has(noteId) && !failedNow.has(noteId)) {
        delete failedNotes[noteId];
      }
    }
  }

  if (Object.keys(failedNotes).length === 0) return undefined;
  return { failedNotes };
}

/** Writes `next` on the swap row only if scope, endpoint, and pre-read snapshot still match. */
async function writePaybackVerification(
  txId: string,
  expectedPrevious: ISwapPaybackVerification | undefined,
  next: ISwapPaybackVerification | undefined,
  scope: string,
  readOn: string
): Promise<boolean> {
  let wrote = false;
  await Repo.transactions.where({ id: txId }).modify(tx => {
    // `false`, not a bare return: Dexie writes the clone again for any other value.
    if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return false;
    if (!isSwapTransaction(tx) || (tx as ITransaction).restoredFromBackup === true) return false;
    const current = tx.extraInputs?.paybackVerification;
    if (!sameSnapshot(current, expectedPrevious)) return false;
    const { paybackVerification: _previous, ...rest } = tx.extraInputs;
    tx.extraInputs = next === undefined ? rest : { ...rest, paybackVerification: next };
    wrote = true;
    return undefined;
  });
  return wrote;
}

const logState = (order: Pick<SwapOrder, 'id'>, next: ISwapPaybackVerification | undefined): void => {
  if (next === undefined) {
    console.info('[Swap] Verified the stored payout notes of an order, settlement can claim them now', {
      txId: order.id
    });
    return;
  }
  const noteIds = Object.keys(next.failedNotes);
  const states = noteIds.map(id => next.failedNotes[id]!);
  const attempt = Math.max(...states.map(state => state.attempts));
  const automaticRetryStopped = states.some(state => state.exhaustedAtMs !== undefined);
  const error = states.find(state => state.lastError !== undefined)?.lastError;
  const log = automaticRetryStopped ? console.error : console.warn;
  log('[Swap] Could not verify the stored payout notes of an order', {
    txId: order.id,
    attempt,
    automaticRetryStopped,
    noteIds,
    error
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
    !manualRetryPending &&
    lastPassScope === scope &&
    lastPassAtMs !== null &&
    throttleNow - lastPassAtMs < SWAP_NOTE_VERIFY_PASS_INTERVAL_MS
  ) {
    return;
  }
  if (isSyncFused(FUSE_KEY)) return;
  manualRetryPending = false;
  const pendingPriority = new Set(priorityTxIds);
  passInFlight = true;
  lastPassScope = scope;
  lastPassAtMs = throttleNow;

  try {
    const passStartedAt = nowMs ?? monotonicNowMs();
    const latestByTx = new Map<string, ISwapPaybackVerification | undefined>(
      eligible.map(order => [order.id, order.extraInputs.paybackVerification])
    );
    // Re-read pending manual retries from Dexie so a Retry triggered during an earlier lock never uses stale snapshots.
    const matchedPriorityIds = eligible.filter(order => pendingPriority.has(order.id)).map(order => order.id);
    if (matchedPriorityIds.length > 0 && typeof Repo.transactions.bulkGet === 'function') {
      const freshRows = await Repo.transactions.bulkGet(matchedPriorityIds);
      for (const fresh of freshRows) {
        if (!fresh || !isSwapTransaction(fresh) || (fresh as ITransaction).restoredFromBackup === true) continue;
        latestByTx.set(fresh.id, fresh.extraInputs?.paybackVerification);
      }
    }
    for (const id of matchedPriorityIds) priorityTxIds.delete(id);
    const refreshedEligible = eligible.map(order => ({
      id: order.id,
      extraInputs: {
        ...order.extraInputs,
        paybackVerification: latestByTx.get(order.id)
      }
    }));
    const skippedNoteSet = skipNoteIdsOf(refreshedEligible, nowMs ?? Date.now());
    const allOrderIds = [...new Set(refreshedEligible.map(order => orderIdString(order.extraInputs.orderId)))];
    const priorityOrderIds = [
      ...new Set(
        refreshedEligible
          .filter(order => pendingPriority.has(order.id))
          .map(order => orderIdString(order.extraInputs.orderId))
      )
    ];
    const orderRequestedFaucets = orderRequestedFaucetsOf(refreshedEligible);

    const persistForOrders = async (
      targets: readonly Pick<SwapOrder, 'id' | 'extraInputs'>[],
      results: readonly SwapNoteVerification[],
      listingComplete: boolean,
      completedAtMs: number
    ): Promise<void> => {
      for (const order of targets) {
        const orderId = orderIdString(order.extraInputs.orderId);
        const own = results.filter(result => result.orderId === orderId);
        const previous = latestByTx.get(order.id);
        const preview = nextPaybackVerification(previous, own, completedAtMs, listingComplete, skippedNoteSet);
        if (sameSnapshot(previous, preview)) continue;
        const wrote = await writePaybackVerification(order.id, previous, preview, scope, readOn);
        if (wrote) {
          latestByTx.set(order.id, preview);
          logState(order, preview);
        }
      }
    };

    const runOne = async (targetOrderIds: string[]): Promise<SwapNoteVerification[] | null> => {
      try {
        return await withWasmClientLock(async hold => {
          if (isSyncFused(FUSE_KEY) || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return null;
          return midenClientProxy.verifyUnverifiedSwapNotes(
            targetOrderIds,
            1,
            hold,
            [...skippedNoteSet],
            orderRequestedFaucets
          );
        }, LOCK_OPTIONS);
      } catch (error) {
        if (!(error instanceof WalletStorageUnavailableError)) {
          if (cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
            noteProbeFailure(FUSE_KEY, error);
          }
        }
        console.warn('[Swap] The swap note verification pass failed:', error);
        return null;
      }
    };

    let processed = 0;
    let listingComplete = false;
    let checkingPriority = priorityOrderIds.length > 0;
    let aborted = false;

    while (processed < SWAP_NOTE_VERIFY_NOTES_PER_PASS) {
      if (processed > 0 && (nowMs ?? monotonicNowMs()) - passStartedAt >= SWAP_NOTE_VERIFY_PASS_BUDGET_MS) break;
      if (isSyncFused(FUSE_KEY) || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) {
        aborted = true;
        break;
      }
      const targetOrderIds = checkingPriority ? priorityOrderIds : allOrderIds;
      const batch = await runOne(targetOrderIds);
      if (batch === null || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) {
        aborted = true;
        break;
      }
      if (batch.length === 0) {
        if (checkingPriority) {
          checkingPriority = false;
          continue;
        }
        listingComplete = true;
        break;
      }
      const completedAtMs = nowMs ?? Date.now();
      for (const item of batch) {
        skippedNoteSet.add(item.noteId);
        if (item.verified) noteSyncSuccess(FUSE_KEY);
        else noteLocalProbeFailure(FUSE_KEY);
      }
      await persistForOrders(eligible, batch, false, completedAtMs);
      processed += batch.length;
    }

    if (!aborted && listingComplete && cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
      await persistForOrders(eligible, [], true, nowMs ?? Date.now());
    }
  } catch (error) {
    console.warn('[Swap] Could not persist swap note verification state:', error);
  } finally {
    passInFlight = false;
  }
}
