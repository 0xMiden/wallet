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
import { hasRecoverableOrderNote, hasUntrackedOrderNote } from './order-note-type';
import { midenClientProxy } from '../back/miden-client-proxy';
import { isSyncFused, noteProbeFailure, noteSyncSuccess, type SyncFuseKey } from '../front/sync-fuse';
import { assertWasmHoldCurrent, withWasmClientLock, type WasmClientLockOptions } from '../sdk/miden-client';
import { readPrivateOrderPaybacks, type RebuiltPrivatePayback } from '../sdk/pswap-order-note';
import { isAlreadyConsumedError, isRealmIntactAbort } from '../sdk/sdk-error-code';
import { WASM_LOCK_SYNC_WATCHDOG_MS } from '../sdk/wasm-client-poison';
import { WalletStorageUnavailableError } from '../storage-health';

/**
 * The paybacks of private orders that the SDK of this install does not track.
 *
 * On the device that placed a private order the SDK rebuilds each payback from its stored order note and its lineage
 * record, which its transaction observer writes when the order's transaction is applied. Without that record nothing
 * rebuilds the paybacks, and the payout cannot be claimed. That happens in two cases:
 *
 * - `restored`: an install restored from the encrypted backup (`restoredFromBackup`) has no lineage for the order.
 * - `untracked`: an order of this install whose local apply failed after its submit. The row completes through the
 *   landed path, the account catches up through sync, and the observer never runs. Such a row is told apart by what
 *   settlement did not do: {@link UNTRACKED_ORDER_GRACE_MS} after its expiry it has no `settledAt`, no `reclaimedAt`
 *   and no `expiryTriggeredAt`. A tracked order is stamped settled within seconds of a fill, and expired otherwise.
 *
 * Each pass searches at most {@link RECOVERED_PAYBACK_ORDERS_PER_PASS} orders and imports the paybacks it finds into
 * the store as Committed notes; importing a payback the store already holds changes nothing. A restored order is not
 * this install's (`localSwapOrders` leaves restored rows out), so its payback is a peer's (`isPeerSwapPayback`): it
 * is listed for a manual Accept, never claimed unattended. An untracked order is in `localSwapOrders` but has no
 * lineage, so classification leaves its payback unmarked: it is an ordinary incoming payment, listed, and taken by
 * the native auto-consume when it pays the native asset. Importing requires an unlocked vault because incoming note
 * bytes are retained in the wallet recovery journal.
 */

const FUSE_KEY: SyncFuseKey = 'swap-payback-recover';
const LOCK_OPTIONS: WasmClientLockOptions = {
  watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
  label: 'swap-payback-recover',
  queueKind: 'note-refresh'
};

/** The most searches of one order with partial fills or failures before the automatic search stops. */
export const RECOVERED_PAYBACK_MAX_ATTEMPTS = 20;
/** The first wait after a search that did not finish. Each search in sequence doubles it. */
export const RECOVERED_PAYBACK_BACKOFF_BASE_MS = 2 * 60_000;
/** The longest wait between two searches of one order. */
export const RECOVERED_PAYBACK_BACKOFF_MAX_MS = 6 * 60 * 60_000;
/** The most orders searched in one pass: each search makes several node reads. */
export const RECOVERED_PAYBACK_ORDERS_PER_PASS = 2;
/** The shortest time between two passes in one realm. */
export const RECOVERED_PAYBACK_PASS_INTERVAL_MS = 60_000;
/** The time after its expiry before an order of this install that settlement never stamped counts as untracked. */
export const UNTRACKED_ORDER_GRACE_MS = 10 * 60_000;

let lastPassAtMs: number | null = null;
let lastPassScope: string | null = null;
let nextPriorityToken = 1;
const priorityByTxId = new Map<string, { accountId: string; token: number }>();
let passInFlight = false;

export function allowImmediateRecoveredPaybackPass(txId: string, accountId: string): void {
  if (!txId || !accountId) return;
  priorityByTxId.set(txId, { accountId, token: nextPriorityToken++ });
}

export function clearRecoveredPaybackPriorityQueue(): void {
  priorityByTxId.clear();
}

export function __resetRecoveredPaybacksForTests(): void {
  lastPassAtMs = null;
  lastPassScope = null;
  nextPriorityToken = 1;
  clearRecoveredPaybackPriorityQueue();
  passInFlight = false;
}

const backoffMs = (searches: number): number =>
  Math.min(RECOVERED_PAYBACK_BACKOFF_BASE_MS * 2 ** Math.max(0, searches - 1), RECOVERED_PAYBACK_BACKOFF_MAX_MS);

/** A completed private swap row whose order the SDK does not track and that keeps its order note bytes. */
export interface RecoverablePrivateOrder {
  id: string;
  source: 'restored' | 'untracked';
  orderNoteBytes: Uint8Array;
  state: ISwapRecoveredPaybacks | undefined;
}

/**
 * The row as a {@link RecoverablePrivateOrder} of `accountId` at `nowMs`, or undefined when it is not one. A row from
 * the encrypted backup is `restored` (`hasRecoverableOrderNote`; never a Guardian-recovered row, which is in
 * `localSwapOrders`). A row of this install is `untracked` (`hasUntrackedOrderNote`) only once its expiry and
 * {@link UNTRACKED_ORDER_GRACE_MS} passed: a tracked order is stamped by settlement before that.
 */
export function recoverablePrivateOrderOf(
  tx: ITransaction,
  accountId: string,
  nowMs: number
): RecoverablePrivateOrder | undefined {
  if (tx.status !== ITransactionStatus.Completed) return undefined;
  const restored = hasRecoverableOrderNote(tx);
  if (!restored && !hasUntrackedOrderNote(tx)) return undefined;
  if (!compareAccountIds(tx.accountId, accountId) || !isSwapTransaction(tx)) return undefined;
  const extra = tx.extraInputs;
  const bytes = extra?.orderNoteBytes;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return undefined;
  const state = extra.recoveredPaybacks;
  if (restored) return { id: tx.id, source: 'restored', orderNoteBytes: bytes, state };
  const expiresAt = extra.expiresAt;
  if (typeof expiresAt !== 'number' || expiresAt * 1000 + UNTRACKED_ORDER_GRACE_MS > nowMs) return undefined;
  return { id: tx.id, source: 'untracked', orderNoteBytes: bytes, state };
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
      importedAmounts: Record<string, string>;
      paid: bigint;
      requestedAmount: bigint;
      listingComplete: boolean;
      truncated?: boolean;
      scannedThroughBlock?: number;
      scannedCursorNoteId?: string;
      listingError?: string;
    }
  | {
      kind: 'failed';
      error: string;
      importedAmounts?: Record<string, string>;
    };

function mergeImportedAmounts(
  previous: ISwapRecoveredPaybacks | undefined,
  amounts: Readonly<Record<string, string>> | undefined
): Record<string, string> {
  return { ...(previous?.importedAmounts ?? {}), ...(amounts ?? {}) };
}

/** The state after one search of the order. */
export function nextRecoveredPaybacks(
  previous: ISwapRecoveredPaybacks | undefined,
  search: Exclude<RecoveredPaybackSearch, { kind: 'skipped' }>,
  nowMs: number
): ISwapRecoveredPaybacks {
  const importedAmounts =
    search.kind === 'paybacks' || search.kind === 'failed'
      ? mergeImportedAmounts(previous, search.importedAmounts)
      : mergeImportedAmounts(previous, undefined);
  const prevBlock = previous?.scannedThroughBlock;
  const prevCursor = previous?.scannedCursorNoteId;
  let scannedThroughBlock = prevBlock;
  let scannedCursorNoteId = prevCursor;
  if (search.kind === 'paybacks' && search.scannedThroughBlock !== undefined) {
    if (scannedThroughBlock === undefined || search.scannedThroughBlock > scannedThroughBlock) {
      scannedThroughBlock = search.scannedThroughBlock;
      scannedCursorNoteId = search.scannedCursorNoteId;
    } else if (search.scannedThroughBlock === scannedThroughBlock && prevCursor !== undefined) {
      if (search.scannedCursorNoteId === undefined) {
        scannedCursorNoteId = undefined;
      } else if (scannedCursorNoteId === undefined || search.scannedCursorNoteId > scannedCursorNoteId) {
        scannedCursorNoteId = search.scannedCursorNoteId;
      }
    }
  }
  const cursorAdvanced =
    scannedThroughBlock !== undefined &&
    (prevBlock === undefined ||
      scannedThroughBlock > prevBlock ||
      (scannedThroughBlock === prevBlock &&
        (prevCursor !== undefined
          ? scannedCursorNoteId === undefined || scannedCursorNoteId > prevCursor
          : scannedCursorNoteId !== undefined)));
  // A spent order note stays spent, so once a search saw it the order stays known as filled.
  const filled = previous?.filled === true || search.kind === 'paybacks';
  const base: Pick<
    ISwapRecoveredPaybacks,
    'importedAmounts' | 'scannedThroughBlock' | 'scannedCursorNoteId' | 'filled'
  > = {
    importedAmounts,
    ...(scannedThroughBlock !== undefined ? { scannedThroughBlock } : {}),
    ...(scannedCursorNoteId !== undefined ? { scannedCursorNoteId } : {}),
    ...(filled ? { filled: true } : {})
  };
  // Invalid local order bytes are permanently absent; node lookup misses stay retryable.
  const finished =
    search.kind === 'absent' ||
    (search.kind === 'paybacks' && search.listingComplete && search.paid >= search.requestedAmount);
  if (finished) return { ...base, attempts: previous?.attempts ?? 0, nextAttemptAtMs: nowMs, finishedAtMs: nowMs };
  const prevWasIdle = previous?.lastOutcome === 'open' || previous?.lastOutcome === 'no-paybacks';
  // Healthy cursor-pagination caps continue on a steady short cadence without burning failure retries or exhausting.
  if (
    search.kind === 'paybacks' &&
    !search.listingComplete &&
    search.truncated === true &&
    search.listingError === undefined &&
    cursorAdvanced
  ) {
    const idleOutcome: RecoveredPaybackOutcome =
      search.paid > 0n || previous?.lastOutcome === 'partial'
        ? 'partial'
        : previous?.lastOutcome === 'failed'
          ? 'failed'
          : 'no-paybacks';
    return {
      ...base,
      lastOutcome: idleOutcome,
      attempts: prevWasIdle && idleOutcome === 'partial' ? 0 : (previous?.attempts ?? 0),
      nextAttemptAtMs: nowMs + RECOVERED_PAYBACK_PASS_INTERVAL_MS
    };
  }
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
  // Decouple idle open/no-paybacks polling from the partial/failed exhaustion budget so a fill arriving after days
  // of waiting still receives the full retry allowance.
  const canExhaust = lastOutcome === 'partial' || lastOutcome === 'failed';
  const attempts = canExhaust && prevWasIdle ? 1 : (previous?.attempts ?? 0) + 1;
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
    // The row must still be one the search may write: from the backup, or of this install and still unstamped by
    // settlement (a settlement that stamped it since the read owns it again). Read before the narrowing below.
    const searchable = hasRecoverableOrderNote(tx) || hasUntrackedOrderNote(tx);
    if (!searchable || !isSwapTransaction(tx)) return false;
    const current = tx.extraInputs?.recoveredPaybacks;
    if (!sameSnapshot(current, expectedPrevious)) return false;
    tx.extraInputs = {
      ...tx.extraInputs,
      recoveredPaybacks: {
        ...next,
        importedAmounts: mergeImportedAmounts(current, next.importedAmounts)
      }
    };
    wrote = true;
    return undefined;
  });
  return wrote;
}

/** Imports `paybacks` into the store in one bounded hold, preserving partial successes and skipping locked/storage refusals. */
async function importPaybacks(
  paybacks: readonly RebuiltPrivatePayback[],
  scope: string,
  readOn: string,
  canImport?: () => boolean
): Promise<{ skipped: boolean; amounts: Record<string, string>; importedIds: string[]; error?: string }> {
  if (paybacks.length === 0) return { skipped: false, amounts: {}, importedIds: [] };
  if (
    isSyncFused(FUSE_KEY) ||
    cacheScope() !== scope ||
    getEffectiveRpcUrl() !== readOn ||
    (canImport && !canImport())
  ) {
    return { skipped: true, amounts: {}, importedIds: [] };
  }
  const amounts: Record<string, string> = {};
  const importedIds: string[] = [];
  let importedAny = false;
  try {
    const ran = await withWasmClientLock(async hold => {
      if (isSyncFused(FUSE_KEY) || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) return false;
      for (const payback of paybacks) {
        assertWasmHoldCurrent(hold, 'before a recovered payback import');
        if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn || (canImport && !canImport())) return false;
        try {
          await midenClientProxy.importNoteBytes(payback.noteFileBytes, hold);
          importedAny = true;
        } catch (error) {
          if (isAlreadyConsumedError(error)) {
            amounts[payback.noteId] = payback.fill.toString();
            importedIds.push(payback.noteId);
            continue;
          }
          throw error;
        }
        amounts[payback.noteId] = payback.fill.toString();
        importedIds.push(payback.noteId);
      }
      return true;
    }, LOCK_OPTIONS);
    if (!ran) return { skipped: true, amounts, importedIds };
    if (importedAny && cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
      noteSyncSuccess(FUSE_KEY);
    }
    return { skipped: false, amounts, importedIds };
  } catch (error) {
    if (error instanceof WalletStorageUnavailableError) {
      return { skipped: true, amounts, importedIds };
    }
    if (cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
      noteProbeFailure(FUSE_KEY, error);
    }
    if (isRealmIntactAbort(error)) {
      return { skipped: true, amounts, importedIds };
    }
    return {
      skipped: false,
      amounts,
      importedIds,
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
  readOn: string,
  canImport?: () => boolean
): Promise<{ search: RecoveredPaybackSearch; importedIds: string[] }> {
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
    if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn)
      return { search: { kind: 'skipped' }, importedIds: [] };
    if (read.kind !== 'paybacks') return { search: read, importedIds: [] };
    const known = order.state?.importedAmounts ?? {};
    const toImport = read.paybacks.filter(payback => !Object.prototype.hasOwnProperty.call(known, payback.noteId));
    const imported = await importPaybacks(toImport, scope, readOn, canImport);
    if (imported.skipped || cacheScope() !== scope || getEffectiveRpcUrl() !== readOn) {
      return { search: { kind: 'skipped' }, importedIds: imported.importedIds };
    }
    if (imported.error !== undefined) {
      return {
        search: {
          kind: 'failed',
          error: imported.error,
          importedAmounts: imported.amounts
        },
        importedIds: imported.importedIds
      };
    }
    const allAmounts: Record<string, string> = { ...known, ...imported.amounts };
    return {
      search: {
        kind: 'paybacks',
        importedAmounts: allAmounts,
        paid: sumRecordedAmounts(allAmounts),
        requestedAmount: read.requestedAmount,
        listingComplete: read.listingComplete,
        ...(read.truncated === true ? { truncated: true } : {}),
        ...(read.scannedThroughBlock !== undefined ? { scannedThroughBlock: read.scannedThroughBlock } : {}),
        ...(read.scannedCursorNoteId !== undefined ? { scannedCursorNoteId: read.scannedCursorNoteId } : {}),
        ...(read.listingError !== undefined ? { listingError: read.listingError } : {})
      },
      importedIds: imported.importedIds
    };
  } catch (error) {
    if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn)
      return { search: { kind: 'skipped' }, importedIds: [] };
    return {
      search: { kind: 'failed', error: error instanceof Error ? error.message : String(error) },
      importedIds: []
    };
  }
}

/**
 * Run one pass for `accountId`. It does nothing while a pass is in flight, sooner than
 * {@link RECOVERED_PAYBACK_PASS_INTERVAL_MS} after the last pass, while locked (`canImport`), or while the fuse is
 * lit. It never rejects: a failed search is recorded on the row and waits for its backoff.
 */
export async function recoverPrivateSwapPaybacks(
  accountId: string,
  nowMs?: number,
  canImport?: () => boolean
): Promise<void> {
  if (passInFlight || isSyncFused(FUSE_KEY) || (canImport && !canImport())) return;
  const scope = cacheScope();
  const readOn = getEffectiveRpcUrl();
  const throttleNow = nowMs ?? monotonicNowMs();
  const pendingPriority = new Map<string, number>();
  for (const [txId, entry] of priorityByTxId) {
    if (compareAccountIds(entry.accountId, accountId)) pendingPriority.set(txId, entry.token);
  }
  const bypassThrottle = pendingPriority.size > 0;
  if (
    !bypassThrottle &&
    lastPassScope === scope &&
    lastPassAtMs !== null &&
    throttleNow - lastPassAtMs < RECOVERED_PAYBACK_PASS_INTERVAL_MS
  ) {
    return;
  }
  passInFlight = true;
  const selectionNow = nowMs ?? Date.now();
  try {
    const priorityDue: RecoverablePrivateOrder[] = [];
    const regularDue: RecoverablePrivateOrder[] = [];
    const matchedPriorityIds = new Set<string>();
    await readTransactionIndexChunks(
      Repo.transactions,
      statusTypeIndexSpecs([[ITransactionStatus.Completed, 'swap']]),
      tx => {
        const order = recoverablePrivateOrderOf(tx, accountId, selectionNow);
        if (!order || !maySearch(order.state, selectionNow)) return false;
        if (pendingPriority.has(order.id)) {
          matchedPriorityIds.add(order.id);
          priorityDue.push(order);
        } else if (regularDue.length < RECOVERED_PAYBACK_ORDERS_PER_PASS) {
          regularDue.push(order);
        }
        return true;
      },
      pendingPriority.size > 0 ? undefined : { limit: RECOVERED_PAYBACK_ORDERS_PER_PASS }
    );
    lastPassScope = scope;
    lastPassAtMs = throttleNow;
    if (pendingPriority.size > 0 && cacheScope() === scope && getEffectiveRpcUrl() === readOn) {
      for (const [txId, token] of pendingPriority) {
        if (!matchedPriorityIds.has(txId) && priorityByTxId.get(txId)?.token === token) {
          priorityByTxId.delete(txId);
        }
      }
    }
    const batch = [...priorityDue, ...regularDue].slice(0, RECOVERED_PAYBACK_ORDERS_PER_PASS);
    for (const order of batch) {
      if (cacheScope() !== scope || getEffectiveRpcUrl() !== readOn || (canImport && !canImport())) break;
      const { search, importedIds } = await searchOrder(order, accountId, scope, readOn, canImport);
      if (search.kind === 'skipped') continue;
      const queuedToken = pendingPriority.get(order.id);
      if (queuedToken !== undefined && priorityByTxId.get(order.id)?.token === queuedToken) {
        priorityByTxId.delete(order.id);
      }
      const next = nextRecoveredPaybacks(order.state, search, nowMs ?? Date.now());
      const wrote = await writeRecoveredPaybacks(order.id, order.state, next, scope, readOn);
      if (!wrote) continue;
      if (search.kind === 'paybacks' && importedIds.length > 0) {
        console.info('[Swap] Imported the rebuilt paybacks of a private order the SDK does not track', {
          txId: order.id,
          source: order.source,
          noteIds: importedIds
        });
      } else if (search.kind === 'failed') {
        const log = next.exhaustedAtMs !== undefined ? console.error : console.warn;
        log('[Swap] Could not search the paybacks of a private order the SDK does not track', {
          txId: order.id,
          source: order.source,
          attempt: next.attempts,
          automaticSearchStopped: next.exhaustedAtMs !== undefined,
          error: search.error
        });
      }
    }
  } catch (error) {
    console.warn('[Swap] The private payback search pass failed:', error);
  } finally {
    passInFlight = false;
  }
}
