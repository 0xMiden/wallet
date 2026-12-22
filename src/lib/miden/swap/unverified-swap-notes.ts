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
import type { SwapNoteVerificationStep } from '../sdk/miden-client-interface';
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
let nextPriorityToken = 1;
const priorityTxIds = new Map<string, number>();
let passInFlight = false;

export function allowImmediateSwapNoteVerify(txId: string): void {
  if (!txId) return;
  priorityTxIds.set(txId, nextPriorityToken++);
}

export function clearSwapNoteVerifyPriorityQueue(): void {
  priorityTxIds.clear();
}

export function __resetSwapNoteVerificationForTests(): void {
  lastPassAtMs = null;
  lastPassScope = null;
  nextPriorityToken = 1;
  clearSwapNoteVerifyPriorityQueue();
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
  results: readonly NonNullable<SwapNoteVerificationStep['result']>[],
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
  const matchedPriority = new Map<string, number>();
  for (const order of eligible) {
    const token = priorityTxIds.get(order.id);
    if (token !== undefined) matchedPriority.set(order.id, token);
  }
  const bypassThrottle = matchedPriority.size > 0;
  if (
    !bypassThrottle &&
    lastPassScope === scope &&
    lastPassAtMs !== null &&
    throttleNow - lastPassAtMs < SWAP_NOTE_VERIFY_PASS_INTERVAL_MS
  ) {
    return;
  }
  if (isSyncFused(FUSE_KEY)) return;
  passInFlight = true;

  try {
    const passStartedAt = nowMs ?? monotonicNowMs();
    const latestByTx = new Map<string, ISwapPaybackVerification | undefined>(
      eligible.map(order => [order.id, order.extraInputs.paybackVerification])
    );
    // Re-read pending manual retries from Dexie so a Retry triggered during an earlier lock never uses stale snapshots.
    const matchedPriorityIds = [...matchedPriority.keys()];
    if (matchedPriorityIds.length > 0) {
      const freshRows = await Repo.transactions.bulkGet(matchedPriorityIds);
      const validFreshIds = new Set<string>();
      for (const fresh of freshRows) {
        if (!fresh || !isSwapTransaction(fresh) || (fresh as ITransaction).restoredFromBackup === true) continue;
        validFreshIds.add(fresh.id);
        latestByTx.set(fresh.id, fresh.extraInputs?.paybackVerification);
      }
      for (const [id, token] of matchedPriority) {
        if (!validFreshIds.has(id) && priorityTxIds.get(id) === token) {
          priorityTxIds.delete(id);
          matchedPriority.delete(id);
        }
      }
    }
    lastPassScope = scope;
    lastPassAtMs = throttleNow;
    const skippedNoteSet = skipNoteIdsOf(
      eligible.map(order => ({ extraInputs: { ...order.extraInputs, paybackVerification: latestByTx.get(order.id) } })),
      nowMs ?? Date.now()
    );
    const allOrderIds = [...new Set(eligible.map(order => orderIdString(order.extraInputs.orderId)))];
    const priorityOrderIds = [
      ...new Set(
        eligible.filter(order => matchedPriority.has(order.id)).map(order => orderIdString(order.extraInputs.orderId))
      )
    ];
    const orderRequestedFaucets = orderRequestedFaucetsOf(eligible);

    const persistForOrders = async (
      targets: readonly Pick<SwapOrder, 'id' | 'extraInputs'>[],
      results: readonly NonNullable<SwapNoteVerificationStep['result']>[],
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

    const runOne = async (): Promise<SwapNoteVerificationStep | null> => {
      try {
        return await withWasmClientLock(async hold => {
          if (isSyncFused(FUSE_KEY) || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return null;
          return midenClientProxy.verifyUnverifiedSwapNotes(
            allOrderIds,
            hold,
            [...skippedNoteSet],
            orderRequestedFaucets,
            priorityOrderIds.length > 0 ? priorityOrderIds : undefined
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
    let aborted = false;
    let sawVerified = false;
    let sawFailed = false;
    const verifiedOrProcessedOrderIds = new Set<string>();

    while (processed < SWAP_NOTE_VERIFY_NOTES_PER_PASS) {
      if (processed > 0 && (nowMs ?? monotonicNowMs()) - passStartedAt >= SWAP_NOTE_VERIFY_PASS_BUDGET_MS) break;
      if (isSyncFused(FUSE_KEY) || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) {
        aborted = true;
        break;
      }
      const step = await runOne();
      if (step === null || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) {
        aborted = true;
        break;
      }
      if (step.result === null) {
        listingComplete = true;
        break;
      }
      const item = step.result;
      const completedAtMs = nowMs ?? Date.now();
      skippedNoteSet.add(item.noteId);
      verifiedOrProcessedOrderIds.add(item.orderId);
      if (item.verified) sawVerified = true;
      else sawFailed = true;
      await persistForOrders(eligible, [item], false, completedAtMs);
      processed += 1;
      if (!step.hasMore) {
        listingComplete = true;
        break;
      }
    }

    if (!aborted && cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
      for (const order of eligible) {
        const token = matchedPriority.get(order.id);
        if (token === undefined) continue;
        const orderId = orderIdString(order.extraInputs.orderId);
        if ((verifiedOrProcessedOrderIds.has(orderId) || listingComplete) && priorityTxIds.get(order.id) === token) {
          priorityTxIds.delete(order.id);
        }
      }
      if (sawVerified) noteSyncSuccess(FUSE_KEY);
      else if (sawFailed) noteLocalProbeFailure(FUSE_KEY);
      if (listingComplete) {
        await persistForOrders(eligible, [], true, nowMs ?? Date.now());
      }
    }
  } catch (error) {
    console.warn('[Swap] Could not persist swap note verification state:', error);
  } finally {
    passInFlight = false;
  }
}
