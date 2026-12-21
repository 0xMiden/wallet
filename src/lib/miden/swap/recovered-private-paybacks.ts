import { compareAccountIds } from 'lib/miden/activity/utils';
import { readTransactionIndexChunks, statusTypeIndexSpecs } from 'lib/miden/db/index-query';
import { type ISwapRecoveredPaybacks, type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { isSwapTransaction } from './classification';
import { midenClientProxy } from '../back/miden-client-proxy';
import { isSyncFused, noteProbeFailure, noteSyncSuccess, type SyncFuseKey } from '../front/sync-fuse';
import { assertWasmHoldCurrent, withWasmClientLock } from '../sdk/miden-client';
import { readPrivateOrderPaybacks, type RebuiltPrivatePayback } from '../sdk/pswap-order-note';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from '../sdk/wasm-client-poison';

/**
 * The paybacks of private orders restored from the encrypted backup (rows with `restoredFromBackup`).
 *
 * A private order has private paybacks, and the node holds no body of them. On the device that placed the order the
 * SDK rebuilds each payback from its stored order note. An install restored from the backup has no SDK lineage for
 * the order, so nothing rebuilds them there, and the payout cannot be claimed. The backup keeps the order note bytes
 * (`ISwapExtraInputs.orderNoteBytes`), and the node keeps each payback's metadata, attachment and inclusion proof:
 * `readPrivateOrderPaybacks` rebuilds the paybacks from the two and accepts only those whose id is the id on chain.
 *
 * Each pass searches at most {@link RECOVERED_PAYBACK_ORDERS_PER_PASS} restored orders and imports the paybacks it
 * finds into the store as Committed notes. The order is not this install's (`localSwapOrders` leaves restored rows
 * out), so a payback is a peer's (`isPeerSwapPayback`): it is listed for a manual Accept, never claimed unattended.
 * The search stops when the paybacks pay the requested amount; it is repeated with a backoff while the order can still
 * be filled, up to {@link RECOVERED_PAYBACK_MAX_ATTEMPTS} times, and the receipt's Retry starts it again.
 */

const FUSE_KEY: SyncFuseKey = 'swap-payback-recover';
const LOCK_OPTIONS = { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'swap-payback-recover' };

/** The most searches of one order before the automatic search stops. */
export const RECOVERED_PAYBACK_MAX_ATTEMPTS = 20;
/** The first wait after a search that did not finish. Each search in sequence doubles it. */
export const RECOVERED_PAYBACK_BACKOFF_BASE_MS = 2 * 60_000;
/** The longest wait between two searches of one order. */
export const RECOVERED_PAYBACK_BACKOFF_MAX_MS = 6 * 60 * 60_000;
/** The most orders searched in one pass: each search makes several node reads. */
export const RECOVERED_PAYBACK_ORDERS_PER_PASS = 2;
/** The shortest time between two passes in one realm. */
export const RECOVERED_PAYBACK_PASS_INTERVAL_MS = 60_000;

let lastPassAtMs: number | null = null;
let passInFlight = false;

export function __resetRecoveredPaybacksForTests(): void {
  lastPassAtMs = null;
  passInFlight = false;
}

const backoffMs = (searches: number): number =>
  Math.min(RECOVERED_PAYBACK_BACKOFF_BASE_MS * 2 ** Math.max(0, searches - 1), RECOVERED_PAYBACK_BACKOFF_MAX_MS);

/** A completed private swap row from the encrypted backup that keeps its order note bytes. */
export interface RecoverablePrivateOrder {
  id: string;
  orderNoteBytes: Uint8Array;
  state: ISwapRecoveredPaybacks | undefined;
}

/**
 * The row as a {@link RecoverablePrivateOrder} of `accountId`, or undefined when it is not one. Only a row from the
 * encrypted backup: `localSwapOrders` leaves exactly those out, so their paybacks are a peer's and wait for a manual
 * Accept. A Guardian-recovered row is in `localSwapOrders`, and its payback would go to unattended settlement.
 */
export function recoverablePrivateOrderOf(tx: ITransaction, accountId: string): RecoverablePrivateOrder | undefined {
  if (tx.status !== ITransactionStatus.Completed || tx.restoredFromBackup !== true) return undefined;
  if (!compareAccountIds(tx.accountId, accountId) || !isSwapTransaction(tx)) return undefined;
  const bytes = tx.extraInputs?.orderNoteBytes;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return undefined;
  return { id: tx.id, orderNoteBytes: bytes, state: tx.extraInputs.recoveredPaybacks };
}

/** True when the automatic search may search the order at `nowMs`. */
export const maySearch = (state: ISwapRecoveredPaybacks | undefined, nowMs: number): boolean =>
  state === undefined ||
  (state.finishedAtMs === undefined && state.exhaustedAtMs === undefined && state.nextAttemptAtMs <= nowMs);

/** The outcome of one search, as {@link nextRecoveredPaybacks} records it. */
export type RecoveredPaybackSearch =
  | { kind: 'absent' }
  | { kind: 'open' }
  | { kind: 'paybacks'; importedNoteIds: string[]; paid: bigint; requestedAmount: bigint; listingComplete: boolean }
  | { kind: 'failed'; error: string };

/** The state after one search of the order. */
export function nextRecoveredPaybacks(
  previous: ISwapRecoveredPaybacks | undefined,
  search: RecoveredPaybackSearch,
  nowMs: number
): ISwapRecoveredPaybacks {
  const importedNoteIds = new Set(previous?.importedNoteIds ?? []);
  if (search.kind === 'paybacks') for (const noteId of search.importedNoteIds) importedNoteIds.add(noteId);
  const base = { importedNoteIds: [...importedNoteIds] };
  // Not a private order note of this account, or no such note on the node: there is nothing to search for.
  const finished =
    search.kind === 'absent' ||
    (search.kind === 'paybacks' && search.listingComplete && search.paid >= search.requestedAmount);
  if (finished) return { ...base, attempts: previous?.attempts ?? 0, nextAttemptAtMs: nowMs, finishedAtMs: nowMs };
  const attempts = (previous?.attempts ?? 0) + 1;
  return {
    ...base,
    attempts,
    nextAttemptAtMs: nowMs + backoffMs(attempts),
    ...(attempts >= RECOVERED_PAYBACK_MAX_ATTEMPTS ? { exhaustedAtMs: nowMs } : {}),
    ...(search.kind === 'failed' ? { lastError: search.error } : {})
  };
}

async function writeRecoveredPaybacks(txId: string, next: ISwapRecoveredPaybacks): Promise<void> {
  await Repo.transactions.where({ id: txId }).modify(tx => {
    // `false`, not a bare return: Dexie writes the clone again for any other value.
    if (!isSwapTransaction(tx)) return false;
    tx.extraInputs = { ...tx.extraInputs, recoveredPaybacks: next };
    return undefined;
  });
}

/** Imports `paybacks` into the store in one bounded hold, and returns the ids it imported. */
async function importPaybacks(paybacks: readonly RebuiltPrivatePayback[]): Promise<string[]> {
  if (paybacks.length === 0) return [];
  if (isSyncFused(FUSE_KEY)) throw new Error('the payback import is fused');
  try {
    const imported = await withWasmClientLock(async hold => {
      const ids: string[] = [];
      for (const payback of paybacks) {
        assertWasmHoldCurrent(hold, 'before a recovered payback import');
        await midenClientProxy.importNoteBytes(payback.noteFileBytes, hold);
        ids.push(payback.noteId);
      }
      return ids;
    }, LOCK_OPTIONS);
    noteSyncSuccess(FUSE_KEY);
    return imported;
  } catch (error) {
    noteProbeFailure(FUSE_KEY, error);
    throw error;
  }
}

/** One search of `order`: the node read (no lock), then the import of the paybacks not imported yet. */
async function searchOrder(order: RecoverablePrivateOrder, accountId: string): Promise<RecoveredPaybackSearch> {
  try {
    const read = await readPrivateOrderPaybacks(order.orderNoteBytes, accountId);
    if (read.kind !== 'paybacks') return read;
    const known = new Set(order.state?.importedNoteIds ?? []);
    const imported = await importPaybacks(read.paybacks.filter(payback => !known.has(payback.noteId)));
    return {
      kind: 'paybacks',
      importedNoteIds: imported,
      paid: read.paybacks.reduce((sum, payback) => sum + payback.fill, 0n),
      requestedAmount: read.requestedAmount,
      listingComplete: read.listingComplete
    };
  } catch (error) {
    return { kind: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Run one pass for `accountId`. It does nothing while a pass is in flight or sooner than
 * {@link RECOVERED_PAYBACK_PASS_INTERVAL_MS} after the last pass. It never rejects: a failed search is recorded on the
 * row and waits for its backoff.
 */
export async function recoverPrivateSwapPaybacks(accountId: string, nowMs: number = Date.now()): Promise<void> {
  if (passInFlight) return;
  if (lastPassAtMs !== null && nowMs - lastPassAtMs < RECOVERED_PAYBACK_PASS_INTERVAL_MS) return;
  passInFlight = true;
  lastPassAtMs = nowMs;
  try {
    const rows = await readTransactionIndexChunks(
      Repo.transactions,
      statusTypeIndexSpecs([[ITransactionStatus.Completed, 'swap']]),
      tx => recoverablePrivateOrderOf(tx, accountId) !== undefined
    );
    const due = rows
      .flatMap(tx => recoverablePrivateOrderOf(tx, accountId) ?? [])
      .filter(order => maySearch(order.state, nowMs))
      .slice(0, RECOVERED_PAYBACK_ORDERS_PER_PASS);
    for (const order of due) {
      const search = await searchOrder(order, accountId);
      const next = nextRecoveredPaybacks(order.state, search, nowMs);
      await writeRecoveredPaybacks(order.id, next);
      if (search.kind === 'paybacks' && search.importedNoteIds.length > 0) {
        console.info('[Swap] Imported the rebuilt paybacks of a restored private order', {
          txId: order.id,
          noteIds: search.importedNoteIds
        });
      } else if (search.kind === 'failed') {
        const log = next.exhaustedAtMs !== undefined ? console.error : console.warn;
        log('[Swap] Could not search the paybacks of a restored private order', {
          txId: order.id,
          attempt: next.attempts,
          automaticSearchStopped: next.exhaustedAtMs !== undefined,
          error: search.error
        });
      }
    }
  } catch (error) {
    console.warn('[Swap] The restored private payback pass failed:', error);
  } finally {
    passInFlight = false;
  }
}
