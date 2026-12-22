import { compareAccountIds } from 'lib/miden/activity/utils';
import { readTransactionIndexChunks, statusTypeIndexSpecs } from 'lib/miden/db/index-query';
import {
  type ISwapRecoveredPaybacks,
  type ITransaction,
  ITransactionStatus,
  type RecoveredPaybackOutcome
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { monotonicNowMs } from 'lib/miden/sync-backoff';
import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { cacheScope } from 'lib/miden-chain/native-asset';

import { isSwapTransaction } from './classification';
import { midenClientProxy } from '../back/miden-client-proxy';
import { isSyncFused, noteProbeFailure, noteSyncSuccess, type SyncFuseKey } from '../front/sync-fuse';
import { assertWasmHoldCurrent, withWasmClientLock, type WasmClientLockOptions } from '../sdk/miden-client';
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
const LOCK_OPTIONS: WasmClientLockOptions = {
  watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
  label: 'swap-payback-recover',
  queueKind: 'note-refresh'
};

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
let lastPassScope: string | null = null;
let manualRetryPending = false;
let passInFlight = false;

export function allowImmediateRecoveredPaybackPass(): void {
  manualRetryPending = true;
}

export function __resetRecoveredPaybacksForTests(): void {
  lastPassAtMs = null;
  lastPassScope = null;
  manualRetryPending = false;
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
 * encrypted backup (never a Guardian-recovered row, which carries both `restoredFromBackup: true` and
 * `recovered: true`): `localSwapOrders` leaves non-Guardian backup rows out, so their paybacks wait for a manual Accept.
 */
export function recoverablePrivateOrderOf(tx: ITransaction, accountId: string): RecoverablePrivateOrder | undefined {
  if (tx.status !== ITransactionStatus.Completed || tx.restoredFromBackup !== true || tx.recovered === true) {
    return undefined;
  }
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
  | { kind: 'skipped' }
  | { kind: 'absent' }
  | { kind: 'not-found' }
  | { kind: 'open' }
  | {
      kind: 'paybacks';
      importedNoteIds: string[];
      importedAmounts?: Record<string, string>;
      paid: bigint;
      requestedAmount: bigint;
      listingComplete: boolean;
      scannedThroughBlock?: number;
      scannedCursorNoteId?: string;
      listingError?: string;
    }
  | {
      kind: 'failed';
      error: string;
      importedNoteIds?: string[];
      importedAmounts?: Record<string, string>;
    };

function mergeImported(
  previous: ISwapRecoveredPaybacks | undefined,
  ids: readonly string[] | undefined,
  amounts: Readonly<Record<string, string>> | undefined
): { importedNoteIds: string[]; importedAmounts?: Record<string, string> } {
  const importedNoteIds = new Set(previous?.importedNoteIds ?? []);
  if (ids) for (const noteId of ids) importedNoteIds.add(noteId);
  const hasAmounts = previous?.importedAmounts !== undefined || amounts !== undefined;
  const importedAmounts = hasAmounts ? { ...(previous?.importedAmounts ?? {}), ...(amounts ?? {}) } : undefined;
  return {
    importedNoteIds: [...importedNoteIds],
    ...(importedAmounts !== undefined ? { importedAmounts } : {})
  };
}

/** The state after one search of the order. */
export function nextRecoveredPaybacks(
  previous: ISwapRecoveredPaybacks | undefined,
  search: Exclude<RecoveredPaybackSearch, { kind: 'skipped' }>,
  nowMs: number
): ISwapRecoveredPaybacks {
  const imported =
    search.kind === 'paybacks' || search.kind === 'failed'
      ? mergeImported(previous, search.importedNoteIds, search.importedAmounts)
      : mergeImported(previous, undefined, undefined);
  let scannedThroughBlock = previous?.scannedThroughBlock;
  let scannedCursorNoteId = previous?.scannedCursorNoteId;
  if (search.kind === 'paybacks' && search.scannedThroughBlock !== undefined) {
    if (scannedThroughBlock === undefined || search.scannedThroughBlock > scannedThroughBlock) {
      scannedThroughBlock = search.scannedThroughBlock;
      scannedCursorNoteId = search.scannedCursorNoteId;
    } else if (search.scannedThroughBlock === scannedThroughBlock) {
      if (search.scannedCursorNoteId === undefined) {
        scannedCursorNoteId = undefined;
      } else if (scannedCursorNoteId === undefined || search.scannedCursorNoteId > scannedCursorNoteId) {
        scannedCursorNoteId = search.scannedCursorNoteId;
      }
    }
  }
  const base = {
    importedNoteIds: imported.importedNoteIds,
    ...(imported.importedAmounts !== undefined ? { importedAmounts: imported.importedAmounts } : {}),
    ...(scannedThroughBlock !== undefined ? { scannedThroughBlock } : {}),
    ...(scannedCursorNoteId !== undefined ? { scannedCursorNoteId } : {})
  };
  // Invalid local order bytes are permanently absent; node lookup misses stay retryable.
  const finished =
    search.kind === 'absent' ||
    (search.kind === 'paybacks' && search.listingComplete && search.paid >= search.requestedAmount);
  if (finished) return { ...base, attempts: previous?.attempts ?? 0, nextAttemptAtMs: nowMs, finishedAtMs: nowMs };
  const attempts = (previous?.attempts ?? 0) + 1;
  const lastOutcome: RecoveredPaybackOutcome =
    search.kind === 'open'
      ? 'open'
      : search.kind === 'failed' || search.kind === 'not-found'
        ? 'failed'
        : search.paid > 0n
          ? 'partial'
          : search.listingComplete
            ? 'no-paybacks'
            : 'failed';
  const lastError =
    search.kind === 'failed'
      ? search.error
      : search.kind === 'not-found'
        ? 'Order note was not found on the node yet'
        : search.kind === 'paybacks'
          ? search.listingError
          : undefined;
  // Keep polling open and clean no-paybacks orders at max backoff so a fill arriving later is still recovered.
  const canExhaust = lastOutcome === 'partial' || lastOutcome === 'failed';
  return {
    ...base,
    lastOutcome,
    attempts: canExhaust ? attempts : Math.min(attempts, RECOVERED_PAYBACK_MAX_ATTEMPTS),
    nextAttemptAtMs: nowMs + backoffMs(attempts),
    ...(canExhaust && attempts >= RECOVERED_PAYBACK_MAX_ATTEMPTS ? { exhaustedAtMs: nowMs } : {}),
    ...(lastError !== undefined ? { lastError } : {})
  };
}

function sameSnapshot(a: ISwapRecoveredPaybacks | undefined, b: ISwapRecoveredPaybacks | undefined): boolean {
  return (
    a?.attempts === b?.attempts &&
    a?.nextAttemptAtMs === b?.nextAttemptAtMs &&
    a?.finishedAtMs === b?.finishedAtMs &&
    a?.exhaustedAtMs === b?.exhaustedAtMs &&
    a?.scannedThroughBlock === b?.scannedThroughBlock &&
    a?.scannedCursorNoteId === b?.scannedCursorNoteId
  );
}

async function writeRecoveredPaybacks(
  txId: string,
  expectedPrevious: ISwapRecoveredPaybacks | undefined,
  next: ISwapRecoveredPaybacks,
  scope: string,
  readOn: string
): Promise<boolean> {
  let wrote = false;
  await Repo.transactions.where({ id: txId }).modify(tx => {
    // `false`, not a bare return: Dexie writes the clone again for any other value.
    if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return false;
    if (
      !isSwapTransaction(tx) ||
      (tx as ITransaction).restoredFromBackup !== true ||
      (tx as ITransaction).recovered === true
    ) {
      return false;
    }
    const current = tx.extraInputs?.recoveredPaybacks;
    if (!sameSnapshot(current, expectedPrevious)) return false;
    const merged = mergeImported(current, next.importedNoteIds, next.importedAmounts);
    tx.extraInputs = {
      ...tx.extraInputs,
      recoveredPaybacks: {
        ...next,
        importedNoteIds: merged.importedNoteIds,
        ...(merged.importedAmounts !== undefined ? { importedAmounts: merged.importedAmounts } : {})
      }
    };
    wrote = true;
    return undefined;
  });
  return wrote;
}

/** Imports `paybacks` into the store in one bounded hold, preserving partial successes if a later import fails. */
async function importPaybacks(
  paybacks: readonly RebuiltPrivatePayback[],
  scope: string,
  readOn: string
): Promise<{ skipped: boolean; ids: string[]; amounts: Record<string, string>; error?: string }> {
  if (paybacks.length === 0) return { skipped: false, ids: [], amounts: {} };
  if (isSyncFused(FUSE_KEY) || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) {
    return { skipped: true, ids: [], amounts: {} };
  }
  const ids: string[] = [];
  const amounts: Record<string, string> = {};
  try {
    const ran = await withWasmClientLock(async hold => {
      if (isSyncFused(FUSE_KEY) || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return false;
      for (const payback of paybacks) {
        assertWasmHoldCurrent(hold, 'before a recovered payback import');
        if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return false;
        await midenClientProxy.importNoteBytes(payback.noteFileBytes, hold);
        ids.push(payback.noteId);
        amounts[payback.noteId] = payback.fill.toString();
      }
      return true;
    }, LOCK_OPTIONS);
    if (!ran) return { skipped: true, ids, amounts };
    if (ids.length > 0 && cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
      noteSyncSuccess(FUSE_KEY);
    }
    return { skipped: false, ids, amounts };
  } catch (error) {
    if (cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
      noteProbeFailure(FUSE_KEY, error);
    }
    return {
      skipped: false,
      ids,
      amounts,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function sumRecordedAmounts(amounts: Readonly<Record<string, string>> | undefined): bigint {
  if (!amounts) return 0n;
  let sum = 0n;
  for (const value of Object.values(amounts)) {
    try {
      sum += BigInt(value);
    } catch {
      /* ignore malformed entry */
    }
  }
  return sum;
}

/** One search of `order`: the node read (no lock), then the import of the paybacks not imported yet. */
async function searchOrder(
  order: RecoverablePrivateOrder,
  accountId: string,
  scope: string,
  readOn: string
): Promise<RecoveredPaybackSearch> {
  try {
    const readOptions =
      order.state?.scannedThroughBlock !== undefined
        ? {
            fromBlock: order.state.scannedThroughBlock,
            ...(order.state.scannedCursorNoteId !== undefined ? { afterNoteId: order.state.scannedCursorNoteId } : {})
          }
        : undefined;
    const read = readOptions
      ? await readPrivateOrderPaybacks(order.orderNoteBytes, accountId, readOptions)
      : await readPrivateOrderPaybacks(order.orderNoteBytes, accountId);
    if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return { kind: 'skipped' };
    if (read.kind !== 'paybacks') return read;
    const known = new Set(order.state?.importedNoteIds ?? []);
    const toImport = read.paybacks.filter(payback => !known.has(payback.noteId));
    const imported = await importPaybacks(toImport, scope, readOn);
    if (imported.skipped || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) {
      return { kind: 'skipped' };
    }
    if (imported.error !== undefined) {
      return {
        kind: 'failed',
        error: imported.error,
        importedNoteIds: imported.ids,
        importedAmounts: imported.amounts
      };
    }
    const allAmounts: Record<string, string> = { ...(order.state?.importedAmounts ?? {}) };
    for (const payback of read.paybacks) {
      if (known.has(payback.noteId) || imported.ids.includes(payback.noteId)) {
        allAmounts[payback.noteId] = payback.fill.toString();
      }
    }
    return {
      kind: 'paybacks',
      importedNoteIds: imported.ids,
      importedAmounts: allAmounts,
      paid: sumRecordedAmounts(allAmounts),
      requestedAmount: read.requestedAmount,
      listingComplete: read.listingComplete,
      ...(read.scannedThroughBlock !== undefined ? { scannedThroughBlock: read.scannedThroughBlock } : {}),
      ...(read.scannedCursorNoteId !== undefined ? { scannedCursorNoteId: read.scannedCursorNoteId } : {}),
      ...(read.listingError !== undefined ? { listingError: read.listingError } : {})
    };
  } catch (error) {
    if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return { kind: 'skipped' };
    return { kind: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Run one pass for `accountId`. It does nothing while a pass is in flight, sooner than
 * {@link RECOVERED_PAYBACK_PASS_INTERVAL_MS} after the last pass, or while the fuse is lit. It never rejects: a
 * failed search is recorded on the row and waits for its backoff.
 */
export async function recoverPrivateSwapPaybacks(accountId: string, nowMs?: number): Promise<void> {
  if (passInFlight || isSyncFused(FUSE_KEY)) return;
  const scope = cacheScope();
  const readOn = getEffectiveRpcUrl();
  const throttleNow = nowMs ?? monotonicNowMs();
  if (
    !manualRetryPending &&
    lastPassScope === scope &&
    lastPassAtMs !== null &&
    throttleNow - lastPassAtMs < RECOVERED_PAYBACK_PASS_INTERVAL_MS
  ) {
    return;
  }
  manualRetryPending = false;
  passInFlight = true;
  lastPassScope = scope;
  lastPassAtMs = throttleNow;
  const selectionNow = nowMs ?? Date.now();
  try {
    const due: RecoverablePrivateOrder[] = [];
    await readTransactionIndexChunks(
      Repo.transactions,
      statusTypeIndexSpecs([[ITransactionStatus.Completed, 'swap']]),
      tx => {
        const order = recoverablePrivateOrderOf(tx, accountId);
        if (!order || !maySearch(order.state, selectionNow)) return false;
        due.push(order);
        return true;
      },
      { limit: RECOVERED_PAYBACK_ORDERS_PER_PASS }
    );
    for (const order of due.slice(0, RECOVERED_PAYBACK_ORDERS_PER_PASS)) {
      if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) break;
      const search = await searchOrder(order, accountId, scope, readOn);
      if (search.kind === 'skipped') continue;
      const next = nextRecoveredPaybacks(order.state, search, nowMs ?? Date.now());
      const wrote = await writeRecoveredPaybacks(order.id, order.state, next, scope, readOn);
      if (!wrote) continue;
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
