/**
 * Activity / history primitives: reading the wallet's own transaction rows out of
 * Dexie, addressing the rendered activity list and transaction-detail page, and
 * the deterministic queue hold that makes "cancel a pending transaction" testable.
 *
 * WHY A SEPARATE MODULE
 *
 * Nothing in the suite touched `#/history` or `#/history-details` before this, and
 * the two things a history assertion needs are both awkward:
 *
 *   1. A transaction has TWO ids and they are not interchangeable. The route param
 *      and `entry.txId` are the Dexie row uuid (`tx.id`); the "Tx ID" row on the
 *      detail page renders `tx.transactionId` — the on-chain hash stamped at
 *      completion — and renders it TRIMMED (`HashShortView`: first 7 + '...' +
 *      last 4). Asserting one against the other is a guaranteed false failure, so
 *      every helper here is explicit about which id it deals in.
 *   2. The untrimmed hash lives in an `sr-only <input>` that `CopyChip` renders
 *      as a SIBLING of the trimmed Pill button, so it is only addressable through a
 *      container testid (`DetailRow`'s `testId`), never through the chip itself.
 *
 * Everything that waits here either reaches its postcondition or throws naming
 * what it saw versus what it expected — a wait helper that returns without
 * asserting is worse than no test at all.
 */
import type { Locator, Page } from '@playwright/test';

/** `ITransactionStatus` (src/lib/miden/db/types.ts) - the numbers persisted in Dexie. */
export const TxStatus = {
  Queued: 0,
  GeneratingTransaction: 1,
  Completed: 2,
  Failed: 3,
  // Waiting for the node's verdict on an unknown submit outcome (#1081); not terminal.
  Unconfirmed: 4
} as const;

export type TxStatusValue = (typeof TxStatus)[keyof typeof TxStatus];

export type TxStatusName = keyof typeof TxStatus;

const TX_STATUS_NAME: Record<TxStatusValue, TxStatusName> = {
  [TxStatus.Queued]: 'Queued',
  [TxStatus.GeneratingTransaction]: 'GeneratingTransaction',
  [TxStatus.Completed]: 'Completed',
  [TxStatus.Failed]: 'Failed',
  [TxStatus.Unconfirmed]: 'Unconfirmed'
};

/** The name of a persisted status code, or undefined for a code that is not an `ITransactionStatus`. */
export function txStatusName(status: number): TxStatusName | undefined {
  return (TX_STATUS_NAME as Record<number, TxStatusName | undefined>)[status];
}

/** The progress bar that the Pending list shows while it fetches (`ClaimsLoadingBar`); `claim-drain.ts` reads the same. */
export const PENDING_LOADING_BAR = '[role="progressbar"]';

/** Mirror of `USER_CANCELLED_TRANSACTION_REASON` (src/lib/miden/transaction/constants.ts). */
export const USER_CANCELLED_REASON = 'Transaction was cancelled by user';

/**
 * Mirror of `TRANSACTION_STUCK_ERROR` (src/lib/miden/transaction/constants.ts) —
 * the reason `cancelStuckTransactions` hands to
 * `cancelWhilePipelineMayStillRun` for a row that outran
 * `MAX_WAIT_BEFORE_CANCEL`. (Not `cancelStaleQueuedTransactions`, which is a
 * different reaper: it writes `TRANSACTION_EXPIRED_ERROR` through plain
 * `cancelTransaction` and never stamps the in-flight marker.)
 *
 * Not interchangeable with `USER_CANCELLED_REASON`: the details screen derives
 * `isCancelled` from the error string alone (`isUserCancelledTransaction`, which
 * matches only the user-cancel text) and hides Retry entirely when it is set. A
 * row the reaper failed therefore offers Retry; one the user cancelled by hand
 * does not.
 *
 * Unlike `USER_CANCELLED_REASON` — which `history-cancel.spec.ts` compares
 * against what the product actually persisted, so drift fails loudly — this
 * string is only ever written INTO IndexedDB by a plant and never read back off
 * a real cancel. Nothing detects drift from the source constant. That is
 * tolerable because Retry visibility turns only on "not the user-cancel text",
 * which any replacement still satisfies; the specific value is documentation of
 * which route is being imitated, not a load-bearing assertion.
 */
export const TRANSACTION_STUCK_REASON = 'Transaction took too long to process and was cancelled';

/** The Dexie database + store the wallet keeps its transaction rows in (src/lib/miden/repo.ts). */
const TX_DB = 'TridentMain';
const TX_STORE = 'transactions';

/** What a row's free-form fields become once they cross the evaluate boundary. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * The fields of an `ITransaction` row this suite asserts on, with `amount`
 * stringified (base units) so a bigint never has to cross the evaluate boundary.
 */
export interface TransactionRowSnapshot {
  id: string;
  type?: string;
  accountId?: string;
  noteId?: string;
  noteIds?: string[];
  status?: number;
  /** Base units, as a decimal string. `undefined` when the row carries no amount. */
  amount?: string;
  faucetId?: string;
  secondaryAccountId?: string;
  /** The ON-CHAIN transaction hash, stamped at completion. NOT the row id. */
  transactionId?: string;
  /** Set on a receipt imported from a peer device or recovered from Guardian history. */
  restoredFromBackup?: boolean;
  /** Set on a row recovered from Guardian history. */
  recovered?: boolean;
  /** Set atomically with the flip to GeneratingTransaction — the "it started building" tripwire. */
  processingStartedAt?: number;
  /** First written by `setTransactionStage(id, 'syncing')`, before the status flip. */
  stage?: string;
  /**
   * Unix seconds before which the loop skips a requeued row, rewritten by every requeue. A later sample of the same
   * row with a larger value proves the loop ran it again and requeued it again.
   */
  nextEligibleAt?: number;
  error?: string;
  /**
   * The untouched thrown error, kept only when the display message rewrote it
   * (`cancel.ts`). The friendly copy is deliberately non-technical, so this is the
   * field that names WHICH procedure root a prover could not resolve, or which
   * kernel assertion tripped.
   */
  rawError?: string;
  /**
   * Fee actually paid, in the fee asset's smallest unit, read off the emitted
   * `0xfee` note at completion (`activity/fee.ts`). `undefined` on a zero-fee chain,
   * where no fee note is created at all -- so `undefined` and `'0'` mean different
   * things and a test must not conflate them.
   */
  feeAmount?: string;
  /** Faucet the fee was paid in. Should be the chain's native fee faucet. */
  feeFaucetId?: string;
  displayMessage?: string;
  /** Unix seconds the row went terminal; with `processingStartedAt` it bounds when the row ran. */
  completedAt?: number;
  /** Set on the everyday-key rotation gate's own funding claim (#805). */
  rotationFunding?: boolean;
  /** Whether the row was queued for a delegated prove; a dApp write carries the popup's setting (`confirmReq.delegate`). */
  delegateTransaction?: boolean;
  /** bigints as decimal strings, Uint8Array as base64, recursively. */
  extraInputs?: { [key: string]: JsonValue };
  /** Wall-clock ms of each stage's first entry in the current attempt; a requeue clears it. */
  stageTimestamps?: Record<string, number>;
  /** One entry per attempt that may have crossed its submit (#1081), JSON-safe like `extraInputs`. */
  submitEvidence?: JsonValue[];
  /** Unix seconds at which the reaper released `resultBytes`; a Completed row without either took a landed path. */
  resultReleasedAt?: number;
  /** Only from {@link readTransactionRowsWithBytes}: the row's output note ids. */
  outputNoteIds?: string[];
  /** Only from {@link readTransactionRowsWithBytes}: the queued request, as plain numbers. */
  requestBytes?: number[];
  /** Only from {@link readTransactionRowsWithBytes}: the serialized `TransactionResult`, base64. */
  resultBytes?: string;
}

/** Which rows {@link readTransactionRowsInPage} reads, and whether it carries their byte fields. */
export interface TransactionRowsQuery {
  dbName: string;
  storeName: string;
  type?: string;
  withBytes?: boolean;
}

/** Anything with a Playwright page and hash navigation — both wallet page objects qualify. */
export interface HistoryWallet {
  page: Page;
  navigateTo(hash: string): Promise<void>;
  navigateHome(): Promise<void>;
}

// ── Dexie row reads ─────────────────────────────────────────────────────────

/**
 * Every transaction row on this wallet's extension origin, read straight from
 * IndexedDB (same idiom as helpers/bridge.ts and wallet-page.ts) rather than
 * through the UI, so a row that is deliberately NOT rendered — a queued send,
 * the queue blocker — is still observable.
 * `[]` when there is no transactions store; rejects on a failed read.
 */
export async function readTransactionRows(page: Page): Promise<TransactionRowSnapshot[]> {
  return (await streamTransactionRows(page)) ?? [];
}

/**
 * {@link readTransactionRows} for a caller that must not mistake a wrong read for an empty table: `null` on a missing
 * transactions store or any failed read, a reload destroying the page's context included.
 */
export async function readTransactionRowsOrNull(page: Page): Promise<TransactionRowSnapshot[] | null> {
  try {
    return await streamTransactionRows(page);
  } catch {
    return null;
  }
}

/**
 * The in-page read behind {@link readTransactionRows} and {@link readTransactionRowsOrNull}: every row, projected, in
 * key order, or `null` when the database has no transactions store (`open` creates an empty database when none
 * exists, so a missing store is told apart from an empty one). A cursor, not `getAll`, for the reason
 * `unlandedSendTotals` gives: rows carry request and result bytes, and a claim drain reads them every lap, on both
 * wallets at once in the stress drain. Rejects on a failed read.
 */
function streamTransactionRows(page: Page): Promise<TransactionRowSnapshot[] | null> {
  return page.evaluate(readTransactionRowsInPage, { dbName: TX_DB, storeName: TX_STORE });
}

/**
 * Rows of one `type` with their byte fields (`outputNoteIds`, `requestBytes`, `resultBytes`), for a reader that needs
 * the queued request or the result, such as `readBridgedSendRows`. `[]` when there is no transactions store.
 */
export async function readTransactionRowsWithBytes(page: Page, type: string): Promise<TransactionRowSnapshot[]> {
  return (
    (await page.evaluate(readTransactionRowsInPage, { dbName: TX_DB, storeName: TX_STORE, type, withBytes: true })) ??
    []
  );
}

/**
 * The projection itself, run inside the page by `page.evaluate`, so it closes over nothing: every helper it needs is
 * declared in its body. Exported for the unit test, which runs it against fake-indexeddb.
 */
export async function readTransactionRowsInPage(query: TransactionRowsQuery): Promise<TransactionRowSnapshot[] | null> {
  // By tag, not instanceof: the unit test's IndexedDB clones through another realm's Uint8Array.
  const isBytes = (value: unknown): value is Uint8Array =>
    Object.prototype.toString.call(value) === '[object Uint8Array]';
  const base64 = (bytes: Uint8Array): string => {
    let binary = '';
    // Chunked: one spread of a 300 KB result would overflow the argument limit.
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  };
  const toJson = (value: unknown): JsonValue | undefined => {
    if (value === null) return null;
    switch (typeof value) {
      case 'string':
      case 'boolean':
        return value;
      case 'number':
        return Number.isFinite(value) ? value : String(value);
      case 'bigint':
        return value.toString();
      case 'object':
        break;
      default:
        return undefined;
    }
    if (isBytes(value)) return base64(value);
    if (Array.isArray(value)) return value.map(item => toJson(item) ?? null);
    const out: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(value)) {
      const json = toJson(item);
      if (json !== undefined) out[key] = json;
    }
    return out;
  };
  const jsonObject = (value: unknown): { [key: string]: JsonValue } | undefined => {
    const json = toJson(value);
    return json !== null && typeof json === 'object' && !Array.isArray(json) ? json : undefined;
  };
  const numbers = (value: unknown): Record<string, number> | undefined => {
    if (value === null || typeof value !== 'object') return undefined;
    const out: Record<string, number> = {};
    for (const [key, item] of Object.entries(value)) if (typeof item === 'number') out[key] = item;
    return out;
  };

  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(query.dbName);
    // A blocked open can still succeed later; close that late connection rather than leak it.
    let settled = false;
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      settled = true;
      resolve(request.result);
    };
    request.onerror = () => {
      settled = true;
      reject(request.error ?? new Error('readTransactionRows: open failed'));
    };
    request.onblocked = () => {
      settled = true;
      reject(new Error('readTransactionRows: open blocked'));
    };
  });
  try {
    if (!db.objectStoreNames.contains(query.storeName)) return null;
    return await new Promise<TransactionRowSnapshot[]>((resolve, reject) => {
      const rows: TransactionRowSnapshot[] = [];
      const tx = db.transaction(query.storeName, 'readonly');
      tx.onabort = () => reject(tx.error ?? new Error('readTransactionRows: transaction aborted'));
      tx.onerror = () => reject(tx.error ?? new Error('readTransactionRows: transaction failed'));
      const cursorRequest = tx.objectStore(query.storeName).openCursor();
      cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error('readTransactionRows: cursor failed'));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          resolve(rows);
          return;
        }
        const row: Record<string, unknown> = cursor.value;
        if (query.type !== undefined && row.type !== query.type) {
          cursor.continue();
          return;
        }
        const snapshot: TransactionRowSnapshot = {
          id: String(row.id ?? ''),
          type: row.type === undefined ? undefined : String(row.type),
          accountId: row.accountId === undefined ? undefined : String(row.accountId),
          noteId: row.noteId === undefined ? undefined : String(row.noteId),
          noteIds: Array.isArray(row.noteIds) ? row.noteIds.map(String) : undefined,
          status: row.status === undefined ? undefined : Number(row.status),
          amount: row.amount === undefined || row.amount === null ? undefined : String(row.amount),
          faucetId: row.faucetId === undefined ? undefined : String(row.faucetId),
          secondaryAccountId: row.secondaryAccountId === undefined ? undefined : String(row.secondaryAccountId),
          transactionId: row.transactionId === undefined ? undefined : String(row.transactionId),
          restoredFromBackup: row.restoredFromBackup === true ? true : undefined,
          recovered: row.recovered === true ? true : undefined,
          processingStartedAt: row.processingStartedAt === undefined ? undefined : Number(row.processingStartedAt),
          stage: row.stage === undefined ? undefined : String(row.stage),
          nextEligibleAt: row.nextEligibleAt === undefined ? undefined : Number(row.nextEligibleAt),
          error: row.error === undefined ? undefined : String(row.error),
          rawError: row.rawError === undefined ? undefined : String(row.rawError),
          // Stringified like `amount`: a bigint cannot cross the evaluate boundary.
          feeAmount: row.feeAmount === undefined || row.feeAmount === null ? undefined : String(row.feeAmount),
          feeFaucetId: row.feeFaucetId === undefined ? undefined : String(row.feeFaucetId),
          displayMessage: row.displayMessage === undefined ? undefined : String(row.displayMessage),
          completedAt: row.completedAt === undefined ? undefined : Number(row.completedAt),
          rotationFunding: row.rotationFunding === true ? true : undefined,
          delegateTransaction: typeof row.delegateTransaction === 'boolean' ? row.delegateTransaction : undefined,
          extraInputs: jsonObject(row.extraInputs),
          stageTimestamps: numbers(row.stageTimestamps),
          submitEvidence: Array.isArray(row.submitEvidence)
            ? row.submitEvidence.map(entry => toJson(entry) ?? null)
            : undefined,
          resultReleasedAt: typeof row.resultReleasedAt === 'number' ? row.resultReleasedAt : undefined
        };
        if (query.withBytes) {
          snapshot.outputNoteIds = Array.isArray(row.outputNoteIds) ? row.outputNoteIds.map(String) : undefined;
          snapshot.requestBytes = isBytes(row.requestBytes) ? Array.from(row.requestBytes) : undefined;
          snapshot.resultBytes = isBytes(row.resultBytes) ? base64(row.resultBytes) : undefined;
        }
        rows.push(snapshot);
        cursor.continue();
      };
    });
  } finally {
    db.close();
  }
}

/** One row by its Dexie uuid, or `null` when no such row exists. */
export async function readTransactionRow(page: Page, rowId: string): Promise<TransactionRowSnapshot | null> {
  const rows = await readTransactionRows(page);
  return rows.find(row => row.id === rowId) ?? null;
}

/** True when a row originated on this device rather than backup restore or Guardian history recovery. */
export function isOwnTransactionRow(row: Pick<TransactionRowSnapshot, 'restoredFromBackup' | 'recovered'>): boolean {
  return !row.restoredFromBackup && !row.recovered;
}

/** Compact one-line rendering of a row, for timeout diagnostics. */
export function describeTransactionRow(row: TransactionRowSnapshot): string {
  const status = row.status === undefined ? 'no-status' : (txStatusName(row.status) ?? `status=${row.status}`);
  return (
    `${row.id} type=${row.type ?? '?'} ${status} amount=${row.amount ?? '-'} ` +
    `to=${row.secondaryAccountId ?? '-'} txHash=${row.transactionId ?? '-'} ` +
    `stage=${row.stage ?? '-'} processingStartedAt=${row.processingStartedAt ?? '-'}` +
    (row.restoredFromBackup ? ' restored' : '') +
    (row.recovered ? ' recovered' : '') +
    (row.error ? ` error=${JSON.stringify(row.error)}` : '')
  );
}

export interface SendRowQuery {
  /** The recipient string the send flow was handed — persisted as `secondaryAccountId`. */
  recipient: string;
  /** Exact amount in base units. */
  amountBaseUnits: bigint;
  status: TxStatusValue;
  /** Require the on-chain hash to be present (only ever true for a Completed row). */
  requireTransactionId?: boolean;
  timeoutMs?: number;
}

/**
 * Poll for the wallet's own `send` row matching recipient + exact amount + status.
 *
 * Identity is the (recipient, amount) pair rather than the URL's `:txId`, because
 * `WalletPage.sendTokens` returns void and the progress URL is gone by the time a
 * spec's later steps run. Throws with a dump of EVERY send row it saw, so a
 * mismatch says whether the row is missing, in the wrong state, or for a
 * different amount.
 */
export async function waitForSendRow(page: Page, query: SendRowQuery): Promise<TransactionRowSnapshot> {
  const timeoutMs = query.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  const wantAmount = query.amountBaseUnits.toString();
  let seen: TransactionRowSnapshot[] = [];

  for (;;) {
    const rows = await readTransactionRows(page);
    seen = rows.filter(row => row.type === 'send');
    const match = seen.find(
      row =>
        isOwnTransactionRow(row) &&
        row.secondaryAccountId === query.recipient &&
        row.amount === wantAmount &&
        row.status === query.status &&
        (!query.requireTransactionId || Boolean(row.transactionId))
    );
    if (match) return match;
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(2_000);
  }

  throw new Error(
    `waitForSendRow timed out after ${timeoutMs}ms.\n` +
      `  wanted: type=send to=${query.recipient} amount=${wantAmount} ` +
      `status=${txStatusName(query.status)}` +
      `${query.requireTransactionId ? ' with an on-chain transactionId' : ''}\n` +
      `  send rows present (${seen.length}):\n` +
      (seen.length === 0 ? '    (none)\n' : seen.map(row => `    ${describeTransactionRow(row)}\n`).join(''))
  );
}

/** Poll one row by id until `accept` holds; throws naming the last state it saw. */
export async function waitForTransactionRow(
  page: Page,
  rowId: string,
  accept: (row: TransactionRowSnapshot | null) => boolean,
  opts: { what: string; timeoutMs?: number }
): Promise<TransactionRowSnapshot> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  let last: TransactionRowSnapshot | null = null;

  for (;;) {
    last = await readTransactionRow(page, rowId);
    if (accept(last) && last) return last;
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(1_000);
  }

  throw new Error(
    `waitForTransactionRow(${rowId}) timed out after ${timeoutMs}ms waiting for ${opts.what}.\n` +
      `  last seen: ${last ? describeTransactionRow(last) : 'row not found'}`
  );
}

// ── Queue hold (the deterministic path to a cancellable transaction) ────────

/**
 * A synthetic row that parks the wallet's FIFO transaction loop, so a real send
 * initiated afterwards stays Queued for as long as the spec needs it to.
 *
 * WHY THIS EXISTS, and why the obvious alternative is not acceptable
 *
 * "Cancel it while it is still Queued" is the right shape — `updateTransactionStatus`
 * refuses to move a finalized row ("Transaction already in a finalized state"), so a
 * cancel that lands before the loop picks the row means the transaction provably
 * never builds and no funds can move. But the natural queued window is a race the
 * harness LOSES silently: `ReviewTransaction` enqueues and kicks the service worker
 * in the same tick, and `generateTransactionsLoop` grabs the oldest Queued row on its
 * first pass. Lose that race and the send goes on chain while the row reads cancelled
 * — i.e. a red run on a wallet that is working perfectly, which is worse than no test.
 *
 * So the hold is taken from a product invariant instead of from timing:
 * `generateTransactionsLoop` returns early while ANY row is `GeneratingTransaction`
 * (src/lib/miden/transaction/index.ts), so one such row parks the whole queue. The
 * planted row carries `processingStartedAt = now`, which is what keeps
 * `cancelStuckTransactions` from reaping it — that reaper only takes rows with no
 * `processingStartedAt` at all, or older than `MAX_WAIT_BEFORE_CANCEL` (30 min on
 * the extension). Its `accountId` is deliberately not any wallet's, so it renders in
 * no account's history and can only affect the loop.
 *
 * This is a harness fixture writing product DB state, which is a real cost — it is
 * taken deliberately, in exchange for a spec with no race in it at all. Always pair
 * with `releaseQueueBlocker` so the wallet is left in a normal state.
 *
 * WHAT THIS FUNCTION DOES **NOT** VERIFY
 *
 * That the hold is EFFECTIVE. Reading the row back and checking it says
 * `status === 1` only proves IndexedDB round-tripped a literal this function just
 * wrote; the invariant the spec rests on is that `getTransactionsInProgress()`
 * (src/lib/miden/transaction/get.ts) returns it, which is not observable from the
 * page. That is asserted by the caller instead, and asserted for real: the send
 * queued afterwards must still read Queued. Callers should say so when that wait
 * fails, because "the send never reached Queued" and "the hold went inert" look
 * identical from the send flow's side.
 */
export async function plantQueueBlocker(page: Page): Promise<string> {
  const blockerId = `e2e-queue-blocker-${Date.now()}`;

  const storePresent = await page.evaluate(
    async ({ dbName, storeName, id }) => {
      const idb = (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB;
      const db: IDBDatabase = await new Promise((res, rej) => {
        const r = idb.open(dbName);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      try {
        if (!db.objectStoreNames.contains(storeName)) return false;
        const nowSeconds = Math.floor(Date.now() / 1000);
        const row = {
          id,
          type: 'execute',
          // Not a wallet account: `getUncompletedTransactions` filters history by
          // account, so this row is invisible in every account's activity list.
          accountId: 'e2e-harness-queue-blocker',
          status: 1, // ITransactionStatus.GeneratingTransaction
          initiatedAt: nowSeconds,
          // Recent + present: the two conditions that keep cancelStuckTransactions away.
          processingStartedAt: nowSeconds,
          stage: 'sending',
          displayIcon: 'DEFAULT',
          displayMessage: 'E2E queue blocker'
        };
        await new Promise<void>((res, rej) => {
          const r = db.transaction(storeName, 'readwrite').objectStore(storeName).put(row);
          r.onsuccess = () => res();
          r.onerror = () => rej(r.error);
        });
        return true;
      } finally {
        db.close();
      }
    },
    { dbName: TX_DB, storeName: TX_STORE, id: blockerId }
  );

  if (!storePresent) {
    throw new Error(
      `plantQueueBlocker: "${TX_DB}" has no "${TX_STORE}" object store on this origin, so the blocker row ` +
        `was never written. The wallet creates it on first use — this usually means the extension page was ` +
        `addressed before the vault finished initialising.`
    );
  }
  return blockerId;
}

/** Delete the queue blocker so the wallet's transaction loop runs normally again. */
export async function releaseQueueBlocker(page: Page, blockerId: string): Promise<void> {
  const stillThere = await page.evaluate(
    async ({ dbName, storeName, id }) => {
      const idb = (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB;
      const db: IDBDatabase = await new Promise((res, rej) => {
        const r = idb.open(dbName);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      try {
        if (!db.objectStoreNames.contains(storeName)) return false;
        await new Promise<void>((res, rej) => {
          const r = db.transaction(storeName, 'readwrite').objectStore(storeName).delete(id);
          r.onsuccess = () => res();
          r.onerror = () => rej(r.error);
        });
        const readBack: unknown = await new Promise((res, rej) => {
          const r = db.transaction(storeName, 'readonly').objectStore(storeName).get(id);
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        return readBack !== undefined;
      } finally {
        db.close();
      }
    },
    { dbName: TX_DB, storeName: TX_STORE, id: blockerId }
  );

  if (stillThere) {
    throw new Error(`releaseQueueBlocker: blocker row ${blockerId} survived the delete — the queue is still parked.`);
  }
}

/**
 * Assert a row has not been touched by the transaction loop: exactly the status
 * the caller expects, no `processingStartedAt`, no `stage`.
 *
 * `stage` is the earliest tripwire there is — `generateTransaction` writes
 * `setTransactionStage(id, 'syncing')` BEFORE it flips the status — so a row with
 * neither field is one the loop has provably never picked up.
 *
 * `expectStatus` is required rather than defaulted, because callers before and
 * after a cancel want DIFFERENT statuses and accepting either would let a row
 * terminated by some other path pass: `cancelStaleQueuedTransactions`
 * (MAX_QUEUED_AGE) and `failInterruptedTransactions` (browser restart) both
 * produce a Failed row with no `stage` and no `processingStartedAt`, which is
 * indistinguishable from a user-cancelled one on those two fields alone — so a
 * pre-cancel check that accepted Failed would be satisfied by the reaper.
 */
export function assertNeverStartedBuilding(
  row: TransactionRowSnapshot,
  when: string,
  expectStatus: TxStatusValue
): void {
  const problems: string[] = [];
  if (row.status !== expectStatus) {
    problems.push(`status is ${txStatusName(row.status ?? -1) ?? row.status} (wanted ${txStatusName(expectStatus)})`);
  }
  if (row.processingStartedAt !== undefined) problems.push(`processingStartedAt=${row.processingStartedAt} is set`);
  if (row.stage !== undefined) problems.push(`stage=${row.stage} is set`);
  if (problems.length === 0) return;

  throw new Error(
    `The queue hold failed ${when}: transaction ${row.id} entered the build pipeline, so this run ` +
      `may have put a real transaction on chain and "no funds moved" is no longer a valid assertion.\n` +
      `  ${problems.join('; ')}\n` +
      `  row: ${describeTransactionRow(row)}`
  );
}

/**
 * With the transaction queue LIVE again, watch a cancelled row long enough to
 * prove the FIFO loop does not pick it back up.
 *
 * This is the one funds-safety fact the pre-release assertions cannot establish.
 * While the blocker is planted `generateTransactionsLoop` returns early, so
 * "the row never started building" is trivially true; the question that actually
 * matters is whether it stays true once the loop is running and free to select.
 * The named breakage: the loop's selection widening beyond
 * `status === Queued` (src/lib/miden/transaction/index.ts) — or any retry path
 * re-queueing a user-cancelled row — would build the send for real and move the
 * user's money AFTER they were told it was cancelled.
 *
 * Watches the ROW, not the balance, deliberately: `generateTransaction` stamps
 * `stage`/`processingStartedAt` in its first two statements, so a pickup shows up
 * here within a poll, whereas the resulting debit only lands a whole
 * prove+submit+commit cycle later — long after any window a spec can afford.
 */
export async function assertStaysCancelledWithQueueLive(
  page: Page,
  rowId: string,
  expectedError: string,
  opts: { forMs?: number } = {}
): Promise<void> {
  const forMs = opts.forMs ?? 15_000;
  const intervalMs = 1_000;
  const deadline = Date.now() + forMs;

  for (;;) {
    const row = await readTransactionRow(page, rowId);
    if (!row) {
      throw new Error(
        `assertStaysCancelledWithQueueLive: transaction row ${rowId} disappeared while the queue was live.`
      );
    }
    if (row.status !== TxStatus.Failed || row.error !== expectedError) {
      throw new Error(
        `assertStaysCancelledWithQueueLive: the cancelled row was re-opened once the queue was unparked.\n` +
          `  expected: Failed with error ${JSON.stringify(expectedError)}\n` +
          `  actual:   ${describeTransactionRow(row)}\n` +
          `  A cancelled transaction the loop can still select puts the user's money on chain ` +
          `after they were told it would not be.`
      );
    }
    assertNeverStartedBuilding(row, 'while the transaction queue was live again', TxStatus.Failed);
    if (Date.now() >= deadline) return;
    await page.waitForTimeout(intervalMs);
  }
}

// ── Rendered activity list / detail page ───────────────────────────────────

/**
 * The recipient string as the ACTIVITY ROW renders it — mirror of `shortAddr`
 * in src/app/templates/history/HistoryView.tsx (the harness never imports from
 * `src/`; every product constant it needs is mirrored with its source named).
 *
 * The mirror is pinned on the product side by `HistoryView.test.tsx`, which
 * asserts the rendered subtitle verbatim for both branches
 * ('to: mtst1_…address', 'from: mtst1a…mnop'), so a truncation change fails jest
 * before it can reach a live-chain run. `activityRowFor` names this file anyway
 * if the strings ever do diverge.
 *
 * Deliberately not shared with the detail page's truncation: `AddressShortView`
 * there uses `truncateAddress(addr, false, 8)` (8 leading chars), so one helper
 * for both would silently assert the wrong string on one of the two surfaces.
 */
export function activityRowAddress(address: string): string {
  if (address.length <= 12) return address;
  const underscoreIdx = address.indexOf('_');
  if (underscoreIdx === -1) return `${address.slice(0, 6)}…${address.slice(-4)}`;
  return `${address.slice(0, 6)}…${address.slice(-7)}`;
}

/** Open Activity in List view for assertions against individual transaction rows. */
export async function openHistory(wallet: HistoryWallet, timeoutMs: number = 60_000): Promise<Locator> {
  await wallet.navigateTo('/history?filter=all&view=list');
  const view = wallet.page.getByTestId('history-view');
  await view.waitFor({ state: 'visible', timeout: timeoutMs }).catch((cause: unknown) => {
    throw new Error(
      `openHistory: Activity List rendered no transaction rows within ${timeoutMs}ms. ` +
        `The list container ("history-view") is only rendered when there is at least one entry, ` +
        `so an empty history — or an account that never became ready — looks like this.\n` +
        `  underlying: ${cause instanceof Error ? cause.message : String(cause)}`
    );
  });
  return view;
}

/**
 * The single activity row for transaction `txId`, or a throw naming why not.
 *
 * Addressed by the row's `data-entry-key` (`<state>-<txId>`), NOT by the rendered
 * recipient. The rendered address is TRUNCATED, and on a composite account id
 * `activityRowAddress` keeps only the first 6 and last 7 characters — both of
 * which are shared network-wide (`mtst1a…qq9wr6w` is the same string for every
 * account on testnet). Matching on it selected every row on screen, which is
 * exactly how this was found: "wanted exactly 1 … found 2", with the funding
 * mint's row and the send's row both matching.
 *
 * The count is still enforced here rather than by the caller, and a zero-match
 * dumps every row's text, which distinguishes "the wallet never rendered this
 * transfer" from "the entry key changed shape".
 */
export async function activityRowFor(page: Page, txId: string, timeoutMs: number = 60_000): Promise<Locator> {
  const wanted = txId;
  // `data-entry-key` is on the row element itself, so this is one selector, not a
  // descendant filter. The key is `<state>-<txId>`, hence the suffix match.
  const row = page.locator(`[data-testid="activity-row"][data-entry-key$="${txId}"]`);
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const matches = await row.count();
    if (matches === 1) return row;
    if (Date.now() >= deadline) {
      const allRows = await page.getByTestId('activity-row').allTextContents();
      throw new Error(
        `activityRowFor: wanted exactly 1 activity row containing ${JSON.stringify(wanted)}, found ${matches} ` +
          `after ${timeoutMs}ms.\n` +
          `  activity rows on screen (${allRows.length}):\n` +
          (allRows.length === 0 ? '    (none)\n' : allRows.map(text => `    ${JSON.stringify(text)}\n`).join('')) +
          (matches === 0 && allRows.length > 0
            ? `  Rows ARE rendering, so check the truncation first: the searched string mirrors \`shortAddr\` ` +
              `(src/app/templates/history/HistoryView.tsx) — if that changed, this helper's ` +
              `\`activityRowAddress\` is stale and the transfer itself may be fine.\n`
            : '')
      );
    }
    await page.waitForTimeout(1_000);
  }
}

/** Open `#/history-details/:rowId` for a Dexie transaction row uuid (NOT the on-chain hash). */
export async function openHistoryDetails(wallet: HistoryWallet, rowId: string): Promise<void> {
  await wallet.navigateTo(`/history-details/${rowId}`);
}

/**
 * The FULL, untruncated value behind a detail row's hash/address chip.
 *
 * `HashChip`/`AddressChip` render a trimmed Pill button plus an `sr-only
 * <input value={hash}>` as SIBLINGS (via `CopyChip`), so the whole value is only
 * reachable by scoping to the row container — which is exactly what `DetailRow`'s
 * `testId` is for. Throws rather than returning '' when the row or the input is
 * missing, because an empty string would compare "not equal" against a real hash
 * and read as a product bug.
 */
export async function readDetailRowFullValue(
  page: Page,
  rowTestId: string,
  timeoutMs: number = 60_000
): Promise<string> {
  const row = page.getByTestId(rowTestId);
  await row.waitFor({ state: 'visible', timeout: timeoutMs }).catch((cause: unknown) => {
    throw new Error(
      `readDetailRowFullValue: no detail row "${rowTestId}" on the transaction detail page within ${timeoutMs}ms.\n` +
        `  underlying: ${cause instanceof Error ? cause.message : String(cause)}`
    );
  });
  const input = row.locator('input');
  const count = await input.count();
  if (count !== 1) {
    throw new Error(
      `readDetailRowFullValue: detail row "${rowTestId}" holds ${count} sr-only inputs, expected exactly 1 ` +
        `(the CopyChip field carrying the untruncated value). Row text: ${JSON.stringify(
          (await row.textContent()) ?? ''
        )}`
    );
  }
  const value = (await input.inputValue()).trim();
  if (!value) {
    throw new Error(`readDetailRowFullValue: detail row "${rowTestId}" carries an empty value.`);
  }
  return value;
}
