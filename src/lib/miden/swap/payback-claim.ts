import { isLikelyNetworkError } from 'lib/miden/activity/connectivity-classify';
import { compareAccountIds } from 'lib/miden/activity/utils';
import { type ITransaction, ITransactionStatus, type SwapTransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { isUserCancelledTransaction } from 'lib/miden/transaction/constants';
import { holdsNotes } from 'lib/miden/transaction/verdict-rules';

import { isSwapTransaction } from './classification';
import { hasRecoverableOrderNote, hasUntrackedOrderNote } from './order-note-type';
import { grantManualSyncProbe } from '../front/sync-fuse';

/** Why a swap's payback claim keeps failing, as the swap row and its detail page name it. */
export type PaybackClaimStuckReason = 'fee' | 'guardian' | 'network' | 'other';

/** The failed payout claim of a stuck swap, as the swap's page shows it. */
export interface PaybackClaimStuck {
  failedClaimId: string;
  reason: PaybackClaimStuckReason;
  /** The claim's own reason and thrown error. */
  error?: string;
  rawError?: string;
  /** When the claim failed, in seconds. */
  failedAt?: number;
  /** The notes that the claim names. */
  noteIds?: string[];
}

export type PaybackClaimState = { stuck: false } | ({ stuck: true } & PaybackClaimStuck);

/** What the account's other consumes say about one note: claimed by a Completed one, held by a live one, or neither. */
export type NoteCoverage = (noteId: string) => 'claimed' | 'held' | 'open';

const NOT_STUCK: PaybackClaimState = { stuck: false };

const noteIdsOf = (tx: ITransaction): string[] => tx.noteIds ?? (tx.noteId ? [tx.noteId] : []);

/** The claim dedup's rule (`noteClaimCoverage`): live, Unconfirmed, or Failed while the reconciler still judges it. */
const isInFlight = (tx: ITransaction): boolean =>
  (tx.status !== ITransactionStatus.Completed && tx.status !== ITransactionStatus.Failed) || holdsNotes(tx);

/**
 * Names a failed payback claim's cause from its own error text. The text is the only stable join key across the
 * SDK, the kernel and the Guardian (see `connectivity-classify.ts`), so the classes are coarse on purpose.
 */
export function classifyPaybackClaimFailure(claim: ITransaction): PaybackClaimStuckReason {
  const text = `${claim.rawError ?? ''} ${claim.error ?? ''}`;
  if (/\bfee\b/i.test(text)) return 'fee';
  if (claim.failureDiagnostics !== undefined || /guardian/i.test(text)) return 'guardian';
  if (isLikelyNetworkError(text)) return 'network';
  return 'other';
}

const isCompletedSwap = (swap: ITransaction): boolean =>
  swap.type === 'swap' && swap.status === ITransactionStatus.Completed;

const isPaybackClaimOf = (swap: ITransaction, row: ITransaction): boolean =>
  row.type === 'consume' &&
  row.extraInputs?.swapOrderTxId === swap.id &&
  row.extraInputs?.swapSettleKind !== 'reclaim' &&
  !isUserCancelledTransaction(row.error) &&
  !row.restoredFromBackup;

/**
 * A completed swap reads stuck while no payout claim is live and every note a failed payout claim names is still
 * open: no other consume of the account has claimed or holds it. Retry replays that row whole and a transaction is
 * atomic, so a chunk with one note already claimed is left to settlement, which re-queues only its open notes. Settlement claims are hidden from Activity
 * (`suppressedLinkedConsumeIds`), so this is the only place a failing payout shows. Neither the latest row nor a
 * stamp can say it: settlement queues one claim per chunk, and the stamp repair writes `settledAt` or `reclaimedAt`
 * while a failed chunk remains. The daily retry (#313) keeps running; a claim that lands clears it.
 */
export function paybackClaimStateFrom(
  swap: ITransaction,
  linkedRows: ITransaction[],
  coverage: NoteCoverage
): PaybackClaimState {
  if (!isCompletedSwap(swap)) return NOT_STUCK;
  const claims = linkedRows.filter(row => isPaybackClaimOf(swap, row));
  if (claims.some(isInFlight)) return NOT_STUCK;
  // A claim whose signing was refused is not offered: Retry refuses it (`isRequeueableTransaction`, #2147).
  const unclaimed = claims.filter(
    row =>
      row.status === ITransactionStatus.Failed &&
      row.proposalEffectRefused !== true &&
      noteIdsOf(row).every(noteId => coverage(noteId) === 'open')
  );
  const latest = unclaimed.reduce<ITransaction | undefined>(
    (newest, row) => (newest === undefined || row.initiatedAt > newest.initiatedAt ? row : newest),
    undefined
  );
  if (latest === undefined) return NOT_STUCK;
  return {
    stuck: true,
    failedClaimId: latest.id,
    reason: classifyPaybackClaimFailure(latest),
    error: latest.error,
    rawError: latest.rawError,
    failedAt: latest.completedAt ?? latest.initiatedAt,
    noteIds: noteIdsOf(latest)
  };
}

/**
 * Every swap's state from its linked claims and one note read. A history page that already loaded those claims
 * passes those rows in `linkedRows`, so this does not open `extraInputs.swapOrderTxId` again. Failed and in-flight
 * rows stay in that set. The note read follows the claim dedup's rule (`queueConsumeRows`): a consume of the same
 * account covers a note, Completed or still live, and a row restored from a backup covers nothing. When
 * `linkedRows` is omitted, claims are read here; `null` means the shared read failed.
 */
export async function getPaybackClaimStates(
  swaps: ITransaction[],
  linkedRows?: readonly ITransaction[] | null
): Promise<Map<string, PaybackClaimState>> {
  const states = new Map<string, PaybackClaimState>();
  const completed = swaps.filter(isCompletedSwap);
  if (completed.length === 0) return states;
  if (linkedRows === null) return states;
  const linked =
    linkedRows !== undefined
      ? linkedRows
      : await Repo.transactions
          .where('extraInputs.swapOrderTxId')
          .anyOf(completed.map(swap => swap.id))
          .toArray();
  const failedNoteIds = [...new Set(linked.filter(row => row.status === ITransactionStatus.Failed).flatMap(noteIdsOf))];
  const [byScalar, byBatch] =
    failedNoteIds.length === 0
      ? [[], []]
      : await Promise.all([
          Repo.transactions.where('noteId').anyOf(failedNoteIds).toArray(),
          Repo.transactions.where('noteIds').anyOf(failedNoteIds).toArray()
        ]);
  const coveringByNote = new Map<string, ITransaction[]>();
  const seen = new Set<string>();
  for (const row of [...byScalar, ...byBatch]) {
    if (seen.has(row.id) || row.type !== 'consume' || row.restoredFromBackup) continue;
    if (row.status !== ITransactionStatus.Completed && !isInFlight(row)) continue;
    seen.add(row.id);
    for (const noteId of noteIdsOf(row)) coveringByNote.set(noteId, [...(coveringByNote.get(noteId) ?? []), row]);
  }
  const linkedByOrder = new Map<string, ITransaction[]>();
  for (const row of linked) {
    const order = row.extraInputs?.swapOrderTxId;
    if (typeof order === 'string') linkedByOrder.set(order, [...(linkedByOrder.get(order) ?? []), row]);
  }
  for (const swap of completed) {
    const coverage: NoteCoverage = noteId => {
      const rows = (coveringByNote.get(noteId) ?? []).filter(row => compareAccountIds(row.accountId, swap.accountId));
      if (rows.some(row => row.status === ITransactionStatus.Completed)) return 'claimed';
      return rows.length > 0 ? 'held' : 'open';
    };
    states.set(swap.id, paybackClaimStateFrom(swap, linkedByOrder.get(swap.id) ?? [], coverage));
  }
  return states;
}

export async function getPaybackClaimState(swap: ITransaction): Promise<PaybackClaimState> {
  return (await getPaybackClaimStates([swap])).get(swap.id) ?? NOT_STUCK;
}

/** The history entry's field: the failed claim, its reason and its error while stuck, else nothing. */
export const stuckPaybackClaim = (state: PaybackClaimState | undefined): PaybackClaimStuck | undefined => {
  if (!state?.stuck) return undefined;
  const { failedClaimId, reason, error, rawError, failedAt, noteIds } = state;
  return { failedClaimId, reason, error, rawError, failedAt, noteIds };
};

const sameNoteIds = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
  (a ?? []).length === (b ?? []).length && (a ?? []).every((noteId, index) => noteId === b?.[index]);

/** True when two stuck states show the same thing. A changed error, time or note list makes them different. */
export const samePaybackClaimStuck = (a: PaybackClaimStuck | undefined, b: PaybackClaimStuck | undefined): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.failedClaimId === b.failedClaimId &&
    a.reason === b.reason &&
    a.error === b.error &&
    a.rawError === b.rawError &&
    a.failedAt === b.failedAt &&
    sameNoteIds(a.noteIds, b.noteIds));

/** True for a row restored from the encrypted backup, which this install did not make. */
const isRestoredRow = (row: ITransaction): boolean => row.restoredFromBackup === true;

/**
 * The history entry's field for a completed swap whose payout this install does not hold yet, else nothing. On a
 * restored row: the search for the payouts of its private order (`extraInputs.recoveredPaybacks`). On a row this
 * install made: the verification of a stored payout note (`extraInputs.paybackVerification`), else the search for the
 * payouts of an order the SDK does not track, once that search saw the order filled.
 */
export const paybackVerificationOf = (row: ITransaction | undefined): PaybackRecoveryEntry | undefined => {
  if (!row || row.status !== ITransactionStatus.Completed) return undefined;
  const restored = isRestoredRow(row);
  if (!isSwapTransaction(row)) return undefined;
  if (restored) return recoveredPaybacksOf(row);
  const state = row.extraInputs?.paybackVerification;
  const states = state ? Object.values(state.failedNotes) : [];
  if (states.length > 0) return { kind: 'verify', exhausted: states.some(note => note.exhaustedAtMs !== undefined) };
  return untrackedPaybacksOf(row);
};

/**
 * The receipt's state of a payout that this install does not hold yet (`swap/recovered-private-paybacks.ts` for the
 * last two): `verify` for a stored payout note that is not verified (`swap/unverified-swap-notes.ts`), `restore` for
 * a private order restored from the encrypted backup, `search` for a filled private order of this install that the SDK
 * does not track.
 */
export interface PaybackRecoveryEntry {
  kind: 'verify' | 'restore' | 'search';
  exhausted: boolean;
}

/** A restored row's entry: shown after a partial or failed search (including right after Retry), never for open, empty, Guardian-recovered, or note-less orders. */
function recoveredPaybacksOf(row: SwapTransaction): PaybackRecoveryEntry | undefined {
  if (!hasRecoverableOrderNote(row)) return undefined;
  const state = row.extraInputs?.recoveredPaybacks;
  if (state === undefined || state.finishedAtMs !== undefined) return undefined;
  if (state.lastOutcome === undefined || state.lastOutcome === 'open' || state.lastOutcome === 'no-paybacks') {
    return undefined;
  }
  return { kind: 'restore', exhausted: state.exhaustedAtMs !== undefined };
}

/**
 * The entry of an own order the SDK does not track: shown only once a search saw its order note spent (`filled`).
 * Unlike a restored order, a spent own order with no payback found shows it too: only a fill spends the order note
 * of this install without a `reclaimedAt` stamp, so its payout is missing.
 */
function untrackedPaybacksOf(row: SwapTransaction): PaybackRecoveryEntry | undefined {
  if (!hasUntrackedOrderNote(row)) return undefined;
  const state = row.extraInputs?.recoveredPaybacks;
  if (state === undefined || state.filled !== true || state.finishedAtMs !== undefined) return undefined;
  if (state.lastOutcome === undefined || state.lastOutcome === 'open') return undefined;
  return { kind: 'search', exhausted: state.exhaustedAtMs !== undefined };
}

/**
 * The receipt's Retry after the automatic retry of the payout notes' verification or of the payout search stopped.
 * Grants a manual probe through the matching fuse in this realm and resets the stopped row's counter so the next pass
 * tries again (`swap/unverified-swap-notes.ts`, `swap/recovered-private-paybacks.ts`).
 * Returns false when the row is not a completed swap with an exhausted recovery state.
 */
export async function retrySwapPaybackVerification(txId: string): Promise<boolean> {
  let appliedKind: 'verify' | 'search' | undefined;
  let appliedAccountId: string | undefined;
  await Repo.transactions.where({ id: txId }).modify(tx => {
    // `false`, not a bare return: Dexie writes the clone again for any other value.
    if (tx.status !== ITransactionStatus.Completed || !isSwapTransaction(tx)) return false;
    const restored = isRestoredRow(tx);
    const verification = tx.extraInputs?.paybackVerification;
    const recovered = tx.extraInputs?.recoveredPaybacks;
    // The verification runs only for a row this install made. Without it, Retry starts the payout search again.
    const noteIds = !restored && verification ? Object.keys(verification.failedNotes) : [];
    if (noteIds.length === 0) {
      const searchable = restored ? hasRecoverableOrderNote(tx) : hasUntrackedOrderNote(tx);
      if (!searchable || recovered === undefined || recovered.exhaustedAtMs === undefined) return false;
      // The next pass searches again from the spend block, keeping imported notes and showing active recovery.
      tx.extraInputs = {
        ...tx.extraInputs,
        recoveredPaybacks: {
          importedAmounts: recovered.importedAmounts,
          ...(recovered.filled ? { filled: true } : {}),
          lastOutcome: recovered.lastOutcome === 'partial' ? 'partial' : 'failed',
          attempts: 0,
          nextAttemptAtMs: 0
        }
      };
      appliedKind = 'search';
      appliedAccountId = tx.accountId;
    } else {
      if (
        verification === undefined ||
        !Object.values(verification.failedNotes).some(note => note.exhaustedAtMs !== undefined)
      ) {
        return false;
      }
      const failedNotes = Object.fromEntries(noteIds.map(noteId => [noteId, { attempts: 0, nextAttemptAtMs: 0 }]));
      tx.extraInputs = {
        ...tx.extraInputs,
        paybackVerification: { failedNotes }
      };
      appliedKind = 'verify';
    }
    return undefined;
  });
  if (appliedKind !== undefined) {
    grantManualSyncProbe(appliedKind === 'search' ? 'swap-payback-recover' : 'swap-note-verify');
    if (appliedKind === 'search') {
      if (appliedAccountId !== undefined) {
        const { allowImmediateRecoveredPaybackPass } = await import('./recovered-private-paybacks');
        allowImmediateRecoveredPaybackPass(txId, appliedAccountId);
      }
    } else {
      const { allowImmediateSwapNoteVerify } = await import('./unverified-swap-notes');
      allowImmediateSwapNoteVerify(txId);
    }
    return true;
  }
  return false;
}
