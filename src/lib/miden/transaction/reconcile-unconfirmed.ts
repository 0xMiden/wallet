// Settles rows whose submit outcome is unknown (#1081): judges each recorded attempt against the node and writes the
// verdict. Every judge-then-write sequence on a row runs under that row's verdict lock (`inVerdictTurn`), taken by
// the caller. What still writes outside the lock (the pipeline's stamps, the out-of-band enders, the Agglayer
// promotion) can only fill or add entries or complete the row, so the status-changing writes re-check the status and
// the entries' evidence, and the landed write the account's other rows.
import type { AbandonStatus } from '@openzeppelin/guardian-client';

import { isSepoliaBurn } from 'lib/bridge/operation';
import { RANGE_ANY, readTransactionIndexChunks, statusIndexSpecs } from 'lib/miden/db/index-query';
import { inVerdictTurn } from 'lib/miden/front/storage';
import { ESTIMATED_MS_PER_BLOCK } from 'lib/miden/helpers';
import * as Repo from 'lib/miden/repo';
import { monotonicNowMs } from 'lib/miden/sync-backoff';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import { classifySwapSettleKind } from 'lib/telemetry/claim-elsewhere-diagnostics';
import { annotateSpentElsewhereActor, type SpentElsewhereActor } from 'lib/telemetry/crash-diagnostics';
import {
  annotateProofWaitAvailability,
  type ProofWaitAvailability
} from 'lib/telemetry/proof-wait-availability-diagnostics';
import { reportTransactionFailure, type TransactionFailure } from 'lib/telemetry/transaction-failure';

import { settleLandedClaimPacketConsume } from './claim-packet-settlement';
import { SEPOLIA_NEVER_COMMITTED_ERROR, TRANSACTION_NEVER_COMMITTED_ERROR } from './constants';
import {
  applyVerifiedLanding,
  countNoteDeliveryWrite,
  landedValueRowFields,
  reportVerifiedLanding,
  storedNoteIds,
  verifiedLandingRowFields
} from './helper';
import { orderFromSavedRequest, sameRequestBytes, swapOpensOrderFromRead } from './pinned-replay-check';
import { accountOthers, deferralHolds, judgeSubmitEvidence, LandingProof, RowJudgement } from './reconcile-judge';
import { createNodeReads, NodeReads, observedCadenceMs } from './reconcile-reads';
import { submitApproach } from './submit-approach-diagnostics';
import {
  admitsInclusionAt,
  awaitingVerdict,
  evidenceKey,
  isCheckable,
  isUnresolvedEntry,
  nowSeconds
} from './verdict-rules';
import { adoptLandedConsume } from '../activity/bridge-in';
import { ISubmitEvidence, ITransaction, ITransactionStatus } from '../db/types';
import { claimNoteKeys } from '../guardian/claims-elsewhere';
import { submittedSwapOrder } from '../sdk/apply-after-submit';
import { canonicalWalletAccountId, sameWalletAccountId } from '../sdk/helpers';
import { retireWasmClientForUnheldTrap } from '../sdk/miden-client';
import { normalizeHex, privateOutputNoteIdsOf } from '../sdk/submit-evidence';
import { isWasmTrap } from '../sdk/wasm-handle';
import { isPrivateSwapOrder } from '../swap/order-note-type';

export { judgeSubmitEvidence } from './reconcile-judge';

export type ReadClaimedNotes = (accountId: string) => Promise<ReadonlySet<string> | 'skip' | undefined>;

export interface DeferredSpentElsewhereReport {
  accountId: string;
  noteKeys: string[];
  failure: TransactionFailure;
}

export interface JudgeContext {
  node: NodeReads;
  nowSec: number;
  cadenceMs: number;
  deferSpentElsewhereReport?: boolean;
}

export type RowOutcome =
  | { kind: 'skipped' }
  | { kind: 'landed' }
  | { kind: 'landing-pending'; judgement: RowJudgement; baseline: string }
  | {
      kind: 'never-committed';
      judgement: RowJudgement;
      baseline: string;
      deferredSpentElsewhere?: DeferredSpentElsewhereReport;
    }
  | { kind: 'pending'; judgement: RowJudgement; baseline: string };

/** Every row of `row`'s account that was not restored, chunk-scanned: dApp rows store the bare address. */
export const accountRowsOf = async (row: ITransaction): Promise<ITransaction[]> =>
  readTransactionIndexChunks(
    Repo.transactions,
    [{ indexName: 'id', range: { type: RANGE_ANY, lower: undefined, upper: undefined } }],
    other => other.restoredFromBackup !== true && sameWalletAccountId(other.accountId, row.accountId)
  );

const accountEvidenceKey = (rows: readonly ITransaction[]): string =>
  JSON.stringify(
    [...rows]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(other => [other.id, evidenceKey(other.submitEvidence)])
  );

/** `entries` with the verdicts, their rules and the network marks this judgement decided; never the seen fields. */
export const applyEntryWrites = (entries: readonly ISubmitEvidence[], judgement: RowJudgement): ISubmitEvidence[] =>
  entries.map(entry => {
    const judged = judgement.entries.find(candidate => candidate.attemptId === entry.attemptId);
    if (judged === undefined) return entry;
    const next: ISubmitEvidence = { ...entry };
    if (judged.result === 'never-committed' || judged.result === 'unresolvable') next.verdict = judged.result;
    if (judged.neverCommittedBy !== undefined) next.neverCommittedBy = judged.neverCommittedBy;
    if (typeof judged.otherNetworkSince === 'number') next.otherNetworkSince = judged.otherNetworkSince;
    if (judged.otherNetworkSince === null) delete next.otherNetworkSince;
    return next;
  });

/**
 * Persist what the account reads saw, before acting on any verdict (#1081): guard-free, because only the verdict
 * lock's holder writes these fields, and none of them counts in a write's evidence check. So the fact survives a
 * landed write that gives up and a pass that ends pending.
 */
async function writeSeenBlocks(rowId: string, judgement: RowJudgement): Promise<void> {
  await Repo.transactions.where({ id: rowId }).modify(tx => {
    let changed = false;
    const entries = (tx.submitEvidence ?? []).map(entry => {
      const judged = judgement.entries.find(candidate => candidate.attemptId === entry.attemptId);
      const asRead = judgement.judgedEntries.find(candidate => candidate.attemptId === entry.attemptId);
      if (judged === undefined || asRead === undefined) return entry;
      const next: ISubmitEvidence = { ...entry };
      if (
        judged.initialSeenAtBlock !== undefined &&
        entry.initialCommitment === asRead.initialCommitment &&
        (entry.initialSeenAtBlock === undefined || judged.initialSeenAtBlock < entry.initialSeenAtBlock)
      ) {
        next.initialSeenAtBlock = judged.initialSeenAtBlock;
        changed = true;
      }
      const record = judged.landingRecord;
      // A row 1 or 3 record is never replaced; one of those replaces a row 2 record, which proves no account state.
      if (
        record !== undefined &&
        (entry.landingSeenAtBlock === undefined || (entry.landingSeenBy === 2 && record.by !== 2))
      ) {
        next.landingSeenAtBlock = record.block;
        next.landingSeenBy = record.by;
        changed = true;
      }
      return next;
    });
    if (!changed) return false;
    tx.submitEvidence = entries;
    return undefined;
  });
}

/** The network check, again, right before a write: a header that moved since voids the verdict. */
async function networkStillMatches(node: NodeReads, entries: readonly ISubmitEvidence[]): Promise<boolean> {
  for (const entry of entries) {
    if (entry.refBlock === undefined) continue;
    if ((await node.blockCommitment(entry.refBlock)) !== entry.refBlockCommitment) return false;
  }
  return true;
}

const noteSetKey = (noteIds: readonly string[]): string => JSON.stringify(noteIds.map(normalizeHex).sort());

/** The notes recorded by the attempts that submitted `transactionId`: none when none did, or two disagree. */
const notesOfTransaction = (row: Pick<ITransaction, 'submitEvidence'>, transactionId: string): string[] => {
  const recorded = (row.submitEvidence ?? [])
    .filter(entry => entry.transactionId === transactionId && entry.outputNoteIds !== undefined)
    .map(entry => storedNoteIds(entry.outputNoteIds));
  const [first] = recorded;
  return first !== undefined && recorded.every(noteIds => noteSetKey(noteIds) === noteSetKey(first)) ? first : [];
};

/**
 * A Guardian attempt pinned before its offscreen dispatch whose replayed stamp never arrived: it may have submitted,
 * and it recorded nothing of what, so it can have produced any unbound landing. An id-less stamp the leaf wrote itself
 * is a hold's that was no longer current, which never submits.
 */
const isPinOnly = (entry: ISubmitEvidence): boolean => entry.source === 'pin' && entry.transactionId === undefined;

/**
 * Can have created `proof.noteId`: not proven dead, not retired before its submit, naming the note with its transaction
 * id or a pin ({@link isPinOnly}) whose notes no list rules out, its window admitting the note's block.
 */
const mayHaveCreatedNote = (entry: ISubmitEvidence, proof: { noteId: string; block: number }): boolean =>
  isUnresolvedEntry(entry) &&
  (isPinOnly(entry)
    ? entry.outputNoteIds?.includes(proof.noteId) !== false
    : entry.transactionId !== undefined && entry.outputNoteIds?.includes(proof.noteId) === true) &&
  admitsInclusionAt(entry, proof.block);

/**
 * The execute stamp whose private notes a landing proven by a note owes, when no transaction id is bound: the execute
 * attempts that can have created that note ({@link mayHaveCreatedNote}) all read the same private notes, the agreement
 * {@link notesOfTransaction} asks. A script whose notes depend on state can create other notes on a replay, and the
 * note alone cannot say which attempt landed, so with none that can, two that disagree, or one that read no list,
 * nothing is owed and the row keeps the warning that a private note may not have been delivered. An unbound landing of
 * any proof kind selects through {@link unboundLandingStamp}, which keeps this filter for a note.
 */
export const landedNoteStamp = (
  row: Pick<ITransaction, 'submitEvidence'>,
  proof: { noteId: string; block: number }
): ISubmitEvidence | undefined => {
  const candidates = (row.submitEvidence ?? []).filter(
    entry => entry.fromExecute === true && mayHaveCreatedNote(entry, proof)
  );
  const owed = candidates.map(entry => privateOutputNoteIdsOf(entry.outputNoteIds, entry.privateOutputNoteIds));
  const [first] = candidates;
  const [firstOwed] = owed;
  if (first === undefined || firstOwed === undefined) return undefined;
  return owed.every(noteIds => noteIds !== undefined && noteSetKey(noteIds) === noteSetKey(firstOwed))
    ? first
    : undefined;
};

/**
 * Attempts that can have produced an unbound landing of `proof`, the execute mark aside: with a transaction id, or a
 * pin ({@link isPinOnly}). Unresolved is the stored row, the same {@link isUnresolvedEntry} test
 * {@link landedNoteStamp} uses, and not judged never-committed by this pass: the write runs before those verdicts are
 * stored, and an attempt the pass proved dead cannot have produced the landing. A note admits
 * {@link mayHaveCreatedNote}, without that pass's verdict, so the order candidates stay the note filter above. A
 * commitment admits one whose recorded final commitment is absent or the landed attempt's. A nullifier admits one a
 * recorded nullifier list does not omit the proof's nullifier from, and whose recorded final commitment does not differ
 * from the proof's.
 */
const unboundLandingAttempts = (
  row: Pick<ITransaction, 'submitEvidence'>,
  proof: LandingProof,
  landedFinal: string | undefined,
  deadThisPass: ReadonlySet<string>
): ISubmitEvidence[] =>
  (row.submitEvidence ?? []).filter(entry => {
    if (proof.kind === 'note') return mayHaveCreatedNote(entry, proof);
    if (!isUnresolvedEntry(entry) || (entry.transactionId === undefined && !isPinOnly(entry))) return false;
    if (deadThisPass.has(entry.attemptId)) return false;
    if (proof.kind === 'commitment') {
      return entry.finalCommitment === undefined || entry.finalCommitment === landedFinal;
    }
    // The judge's nullifier ruled-out test, copied: a list that omits the nullifier, or a different final commitment.
    return !(
      (entry.nullifiers !== undefined && !entry.nullifiers.includes(proof.nullifier)) ||
      (entry.finalCommitment !== undefined && entry.finalCommitment !== proof.finalCommitment)
    );
  });

/**
 * The execute stamp an unbound landing owes. A note proof is {@link landedNoteStamp}. A commitment or nullifier proof
 * owes what every execute {@link unboundLandingAttempts} admits agrees on: each private list reads and the sets match,
 * including an empty list, and the stamp is the first of them. Disagreement, or a list that does not read, owes
 * nothing.
 */
const unboundLandingStamp = (
  row: Pick<ITransaction, 'submitEvidence'>,
  proof: LandingProof,
  landedFinal: string | undefined,
  deadThisPass: ReadonlySet<string>
): ISubmitEvidence | undefined => {
  if (proof.kind === 'note') return landedNoteStamp(row, proof);
  const candidates = unboundLandingAttempts(row, proof, landedFinal, deadThisPass).filter(
    entry => entry.fromExecute === true
  );
  const owed = candidates.map(entry => privateOutputNoteIdsOf(entry.outputNoteIds, entry.privateOutputNoteIds));
  const [first] = candidates;
  const [firstOwed] = owed;
  if (first === undefined || firstOwed === undefined) return undefined;
  return owed.every(noteIds => noteIds !== undefined && noteSetKey(noteIds) === noteSetKey(firstOwed))
    ? first
    : undefined;
};

/**
 * The note a landed send owes, at the root where `completeSendTransaction` records it and the delivery sweep reads it
 * (#1473): every note of the attempt the landing binds, else the note a note landing was proven by (attempts replaying
 * one request share it), else none. Never an execute's: its attempt notes mix public and private ones, and an applied
 * execute owes only the private ones, apart from the root ({@link landedExecuteDeliveryValues}). A root holding only
 * those notes is the landed attempt's own record and stays as written; one another attempt recorded is replaced. A row
 * whose relay recorded the notes it owes in `relayNoteIds`, which the sweep reads before the root, gets none. Undefined
 * when the landing records no target. Retry's landing on the transaction the node verified binds that id and has no
 * proof.
 */
const landedDeliveryTarget = (
  row: ITransaction,
  landing: { boundTransactionId?: string; proof?: LandingProof }
): string[] | undefined => {
  if (row.type !== 'send' || row.noteDelivery === undefined || row.relayNoteIds != null) return undefined;
  const proven =
    landing.boundTransactionId !== undefined
      ? notesOfTransaction(row, landing.boundTransactionId)
      : landing.proof?.kind === 'note'
        ? [landing.proof.noteId]
        : [];
  if (proven.length === 0) return undefined;
  const own = new Set(proven.map(normalizeHex));
  const root = storedNoteIds(row.outputNoteIds);
  return root.length > 0 && root.every(noteId => own.has(normalizeHex(noteId))) ? undefined : proven;
};

/**
 * Record on `row`, which already carries the landing's completed fields, the delivery target the landing owes
 * ({@link landedDeliveryTarget}), and return it; undefined, with the row left as it is, when there is none. Both
 * landings record theirs here: the reconciler's and Retry's on the transaction the node verified.
 */
export const recordLandedDeliveryTarget = (
  row: ITransaction,
  landing: { boundTransactionId?: string; proof?: LandingProof }
): string[] | undefined => {
  const target = landedDeliveryTarget(row, landing);
  if (target === undefined) return undefined;
  const replacesNotes = storedNoteIds(row.outputNoteIds).length > 0;
  row.outputNoteIds = target;
  // Its completion records a note at the root before relaying it, so this one was never pushed: its delivery window
  // opens now, and the attempts, the next push and the stopped mark of the target it replaces are not its own.
  row.completedAt = nowSeconds();
  delete row.relayAttempts;
  delete row.nextRelayAt;
  delete row.relayRetriesStopped;
  // Nor is the outcome the sweep recorded for another attempt's notes. On an empty root a recorded outcome is the
  // relay's own (#1233) and stays.
  if (replacesNotes) {
    row.noteDelivery = 'undelivered';
    row.displayMessage = landedValueRowFields(row).displayMessage;
    delete row.relayVerifyPushes;
    delete row.relayOutageDeferred;
    delete row.relayAckedNoteIds;
    delete row.relayDeadNoteIds;
  }
  return target;
};

/**
 * {@link recordLandedDeliveryTarget} as values for a write that assigns them rather than mutating the stored row
 * (`updateTransactionStatus`), each field it deletes as undefined; undefined when the landing records no target. Every
 * field that function writes is listed here, so the two record the same delivery.
 */
export const landedDeliveryTargetValues = (
  row: ITransaction,
  landing: { boundTransactionId?: string; proof?: LandingProof }
):
  | Pick<
      ITransaction,
      | 'outputNoteIds'
      | 'completedAt'
      | 'noteDelivery'
      | 'displayMessage'
      | 'relayAttempts'
      | 'nextRelayAt'
      | 'relayRetriesStopped'
      | 'relayVerifyPushes'
      | 'relayOutageDeferred'
      | 'relayAckedNoteIds'
      | 'relayDeadNoteIds'
    >
  | undefined => {
  const recorded = { ...row };
  if (recordLandedDeliveryTarget(recorded, landing) === undefined) return undefined;
  return {
    outputNoteIds: recorded.outputNoteIds,
    completedAt: recorded.completedAt,
    noteDelivery: recorded.noteDelivery,
    displayMessage: recorded.displayMessage,
    relayAttempts: recorded.relayAttempts,
    nextRelayAt: recorded.nextRelayAt,
    relayRetriesStopped: recorded.relayRetriesStopped,
    relayVerifyPushes: recorded.relayVerifyPushes,
    relayOutageDeferred: recorded.relayOutageDeferred,
    relayAckedNoteIds: recorded.relayAckedNoteIds,
    relayDeadNoteIds: recorded.relayDeadNoteIds
  };
};

/**
 * The delivery an applied execute's landing owes when its tail recorded none, from `entry`, the landing attempt's own
 * stamp: the private notes it read off the executed transaction its leaf then submitted and applied, so the store holds
 * them. A recipient the row names is who `completeCustomTransaction` relays them to. A missing or empty recipient still
 * records the note ids and the undelivered label, with the relay recipient left unset, as that completion counts a
 * recipient-less private note. `row` is the row as the write finds it. A stamp that proves no private note leaves the
 * clean label on a row that recorded no delivery. Undefined when the tail recorded which notes it owes, including an
 * empty list, or the stamp did not read its notes' types. Never the root `outputNoteIds`, which the sweep would read
 * as owed, public notes and all. The pipeline binds `entry` to an applied landing, since an apply that failed left
 * the notes out of the store; the reconciler's landing and Retry's two (on its pinned note, on the transaction the
 * node verified) cannot tell the two apart, and the sweep records a note the store never took dead at its push.
 */
export const landedExecuteDeliveryValues = (
  row: ITransaction,
  entry: ISubmitEvidence
):
  | Pick<
      ITransaction,
      | 'relayNoteIds'
      | 'relayRecipientId'
      | 'displayMessage'
      | 'noteDelivery'
      | 'relayAttempts'
      | 'nextRelayAt'
      | 'relayRetriesStopped'
    >
  | undefined => {
  if (row.type !== 'execute' || entry.fromExecute !== true || entry.transactionId === undefined) return undefined;
  if (row.relayNoteIds != null) return undefined;
  const owed = privateOutputNoteIdsOf(entry.outputNoteIds, entry.privateOutputNoteIds);
  if (owed === undefined) return undefined;
  const fields = landedValueRowFields(row, owed.length);
  if (owed.length === 0) {
    return row.noteDelivery === undefined
      ? { displayMessage: fields.displayMessage, noteDelivery: undefined }
      : undefined;
  }
  // Nothing pushed these notes yet, so their delivery window opens with the landed write's completedAt. A missing or
  // empty recipient is left unset: the notes are still owed, and the sweep has nobody to push them to.
  const relayRecipientId = row.secondaryAccountId ? row.secondaryAccountId : undefined;
  return {
    relayNoteIds: owed,
    relayRecipientId,
    ...fields,
    relayAttempts: undefined,
    nextRelayAt: undefined,
    relayRetriesStopped: undefined
  };
};

interface SavedRequestOrder {
  decodedBytes?: Uint8Array;
  savedOrder?: Awaited<ReturnType<typeof orderFromSavedRequest>>;
}

const NO_SAVED_ORDER: SavedRequestOrder = {};

/** A swap row that holds no order: the bytes its saved request had when decoded, and the order they name. */
async function savedRequestOrder(rowId: string): Promise<SavedRequestOrder> {
  const preview = await Repo.transactions.where({ id: rowId }).first();
  if (preview === undefined || preview.type !== 'swap' || !swapOpensOrderFromRead(preview)) return NO_SAVED_ORDER;
  return {
    decodedBytes: preview.requestBytes,
    savedOrder: await orderFromSavedRequest(preview.requestBytes, { includePrivate: isPrivateSwapOrder(preview) })
  };
}

/**
 * The landed write: one rw transaction that re-reads every row of the account, the target's included. If any entry
 * differs from what the judgement read, or the deferral now holds the landing, it writes nothing and the next pass
 * judges again from the fresh rows. One that records a delivery target, or the private notes an execute owes, is a
 * delivery write, counted once it commits, so an idle sweep looks again.
 */
async function writeLanding(
  rowId: string,
  judgement: RowJudgement,
  accountKey: string,
  saved: SavedRequestOrder
): Promise<boolean> {
  const landing = judgement.landed;
  const landedEntry = judgement.judgedEntries.find(entry => entry.attemptId === landing?.attemptId);
  if (landing === undefined || landedEntry === undefined) return false;
  // The saved request was decoded before the final network check, since the write cannot await the WASM lock. Its
  // order is the `read` only while the fresh row still holds the bytes that were decoded.
  const { decodedBytes, savedOrder } = saved;
  let landed: ITransaction | undefined;
  let addedTarget: string[] | undefined;
  let addedExecuteNotes = false;
  await Repo.db.transaction('rw', Repo.transactions, async () => {
    const fresh = await Repo.transactions.where({ id: rowId }).first();
    if (
      fresh === undefined ||
      (fresh.status !== ITransactionStatus.Unconfirmed && fresh.status !== ITransactionStatus.Failed)
    )
      return;
    const freshRows = await accountRowsOf(fresh);
    if (accountEvidenceKey(freshRows) !== accountKey) return;
    if (deferralHolds(landedEntry, landing.proof, accountOthers(fresh, freshRows))) return;
    // An execute whose tail recorded nothing before its row was failed (its realm died after the apply, or its landed
    // write spent its budget and the reaper failed it) owes the private notes its stamp read. Read from the row as
    // found, before the landed fields label an execute undelivered; such a row never took the completion's write, so
    // its recipient is the one its request named. A landing that binds no transaction id names no attempt, so it owes
    // only what every attempt that can have produced it agrees on.
    const deadThisPass = new Set(
      judgement.entries.filter(judged => judged.result === 'never-committed').map(judged => judged.attemptId)
    );
    const landedAttempt = fresh.submitEvidence?.find(entry => entry.attemptId === landing.attemptId);
    const landedFinal = landedAttempt?.finalCommitment;
    const unboundAttempts =
      landing.boundTransactionId === undefined
        ? unboundLandingAttempts(fresh, landing.proof, landedFinal, deadThisPass)
        : undefined;
    const landedStamp =
      landing.boundTransactionId === undefined
        ? unboundLandingStamp(fresh, landing.proof, landedFinal, deadThisPass)
        : landedAttempt;
    const executeDelivery = landedStamp && landedExecuteDeliveryValues(fresh, landedStamp);
    // A single-key swap saves no request. A landing that binds an attempt opens that attempt's order; one that binds
    // none opens an order only when every attempt the proof admits names the same one, since a silent one may be the
    // attempt that landed.
    const silentCandidate = unboundAttempts?.some(
      entry => entry.orderId === undefined && entry.orderNoteId === undefined
    );
    applyVerifiedLanding(
      fresh,
      {
        ...verifiedLandingRowFields(fresh),
        ...executeDelivery,
        ...(landing.boundTransactionId === undefined ? {} : { transactionId: landing.boundTransactionId }),
        completedAt: fresh.completedAt
      },
      (sameRequestBytes(fresh.requestBytes, decodedBytes) ? savedOrder : undefined) ??
        (silentCandidate === true
          ? undefined
          : submittedSwapOrder(fresh.submitEvidence, entry =>
              unboundAttempts !== undefined ? unboundAttempts.includes(entry) : entry.attemptId === landing.attemptId
            ))
    );
    const target = recordLandedDeliveryTarget(fresh, landing);
    await Repo.transactions.put(fresh);
    landed = fresh;
    addedTarget = target;
    addedExecuteNotes = (executeDelivery?.relayNoteIds?.length ?? 0) > 0;
  });
  if (landed === undefined) return false;
  if (addedTarget !== undefined || addedExecuteNotes) countNoteDeliveryWrite();
  reportVerifiedLanding(landed);
  if (landed.type === 'consume') {
    await adoptLandedConsume(landed.id);
    await settleLandedClaimPacketConsume(landed.id);
  }
  return true;
}

/**
 * Every entry provable and dead, or retired before its submit: the row is marked safe to retry. Guarded on the status
 * and the entries' evidence (the seen fields aside), so a late stamp voids it. Sentry records the definitive failure;
 * no product event or notice is raised for a verdict that can arrive long after.
 */
const HEX_NOTE_KEY = /^[0-9a-f]{64}$/;

const spentElsewhereNoteKeysOf = (row: Pick<ITransaction, 'noteIds' | 'noteId'>): string[] | undefined => {
  if (row.noteIds !== undefined) {
    if (!Array.isArray(row.noteIds)) return undefined;
    const keys: string[] = [];
    let sawBlank = false;
    for (const raw of row.noteIds) {
      if (typeof raw !== 'string') return undefined;
      const [normalized = ''] = claimNoteKeys([raw]);
      if (normalized.length === 0) {
        sawBlank = true;
        continue;
      }
      if (!HEX_NOTE_KEY.test(normalized)) return undefined;
      keys.push(normalized);
    }
    if (keys.length > 0) return sawBlank ? undefined : [...new Set(keys)];
  }
  if (typeof row.noteId !== 'string') return undefined;
  const [fallback = ''] = claimNoteKeys([row.noteId]);
  return HEX_NOTE_KEY.test(fallback) ? [fallback] : undefined;
};

const resolveSpentElsewhereActor = (
  noteKeys: readonly string[],
  claimed: ReadonlySet<string> | 'skip' | undefined
): SpentElsewhereActor | undefined => {
  if (noteKeys.length === 0 || claimed === 'skip') return undefined;
  if (claimed == null || typeof claimed.has !== 'function') return 'read_failed';
  try {
    return noteKeys.every(noteKey => claimed.has(noteKey)) ? 'self_canonical_history' : 'external_or_unlisted';
  } catch {
    return 'read_failed';
  }
};

/**
 * Resolves deferred spent_elsewhere diagnostic reads outside verdict locks and reconciler passes.
 * Coalesces concurrent lookups per canonical account id and reports every deferred failure once.
 */
export async function flushSpentElsewhereReports(
  reports: readonly DeferredSpentElsewhereReport[],
  readClaimedNotes: ReadClaimedNotes
): Promise<void> {
  const readsByAccount = new Map<string, Promise<ReadonlySet<string> | 'skip' | undefined>>();
  const readFor = (accountId: string): Promise<ReadonlySet<string> | 'skip' | undefined> => {
    let key: string;
    try {
      key = canonicalWalletAccountId(accountId);
    } catch (error) {
      if (isWasmTrap(error)) retireWasmClientForUnheldTrap(error);
      return Promise.resolve('skip');
    }
    if (!key) return Promise.resolve('skip');
    const existing = readsByAccount.get(key);
    if (existing !== undefined) return existing;
    const pending = (async () => {
      try {
        return await readClaimedNotes(accountId);
      } catch {
        return undefined;
      }
    })();
    readsByAccount.set(key, pending);
    return pending;
  };
  await Promise.allSettled(
    reports.map(async ({ accountId, noteKeys, failure }) => {
      try {
        if (noteKeys.length > 0) {
          const claimed = await readFor(accountId);
          const actor = resolveSpentElsewhereActor(noteKeys, claimed);
          if (actor !== undefined) annotateSpentElsewhereActor(failure, actor);
        }
      } finally {
        reportTransactionFailure(failure);
      }
    })
  );
}

async function writeNeverCommitted(
  rowId: string,
  judgement: RowJudgement,
  nowSec: number,
  deferSpentElsewhereReport = false
): Promise<{ wrote: boolean; deferredSpentElsewhere?: DeferredSpentElsewhereReport }> {
  const baseline = evidenceKey(judgement.judgedEntries);
  let wrote = false;
  let failed: ITransaction | undefined;
  // A row already Failed was reported when it failed; only an Unconfirmed row's verdict is a failure of its own.
  let alreadyReported = false;
  await Repo.transactions.where({ id: rowId }).modify(fresh => {
    if (fresh.status !== ITransactionStatus.Unconfirmed && fresh.status !== ITransactionStatus.Failed) return false;
    if (fresh.neverCommittedAt !== undefined || evidenceKey(fresh.submitEvidence) !== baseline) return false;
    alreadyReported = fresh.status === ITransactionStatus.Failed;
    fresh.submitEvidence = applyEntryWrites(fresh.submitEvidence ?? [], judgement);
    fresh.rawError = fresh.rawError ?? fresh.error;
    fresh.status = ITransactionStatus.Failed;
    fresh.error = isSepoliaBurn(fresh) ? SEPOLIA_NEVER_COMMITTED_ERROR : TRANSACTION_NEVER_COMMITTED_ERROR;
    fresh.displayMessage = 'Failed';
    fresh.displayIcon = 'FAILED';
    fresh.neverCommittedAt = nowSec;
    failed = { ...fresh };
    wrote = true;
    return undefined;
  });
  if (failed !== undefined && !failed.restoredFromBackup) {
    const failedAttemptId = judgement.neverCommittedBy === 'expired' ? failed.attemptId : undefined;
    let timingAvailability: ProofWaitAvailability | undefined = 'current_attempt_missing';
    const expiredEntry =
      failedAttemptId === undefined
        ? undefined
        : ((timingAvailability = 'current_entry_missing'),
          failed.submitEvidence?.find(entry => entry.attemptId === failedAttemptId));
    const executing = failed.stageTimestamps?.executing;
    const submitting = failed.stageTimestamps?.submitting;
    let proofWaitBlocks: number | undefined;
    if (expiredEntry !== undefined) {
      if (typeof executing !== 'number' || !Number.isFinite(executing)) timingAvailability = 'execution_time_invalid';
      else if (typeof submitting !== 'number' || !Number.isFinite(submitting))
        timingAvailability = 'submit_time_invalid';
      else if (!(submitting >= executing)) timingAvailability = 'time_order_invalid';
      else {
        proofWaitBlocks = Math.floor((submitting - executing) / ESTIMATED_MS_PER_BLOCK);
        timingAvailability = undefined;
      }
    }
    let windowAvailability: ProofWaitAvailability | undefined;
    let expiryWindowBlocks: number | undefined;
    if (expiredEntry?.refBlock === undefined) windowAvailability = 'reference_block_missing';
    else if (expiredEntry.expirationBlock === undefined) windowAvailability = 'expiration_block_missing';
    else if (!Number.isFinite(expiredEntry.refBlock)) windowAvailability = 'reference_block_invalid';
    else if (!Number.isFinite(expiredEntry.expirationBlock)) windowAvailability = 'expiration_block_invalid';
    else if (!(expiredEntry.expirationBlock > expiredEntry.refBlock)) windowAvailability = 'expiry_order_invalid';
    else expiryWindowBlocks = expiredEntry.expirationBlock - expiredEntry.refBlock;
    let availability = timingAvailability ?? windowAvailability;
    if (availability === undefined && proofWaitBlocks !== undefined && expiryWindowBlocks !== undefined) {
      availability =
        !Number.isFinite(proofWaitBlocks) || proofWaitBlocks < 0
          ? 'derived_wait_invalid'
          : !Number.isFinite(expiryWindowBlocks) || expiryWindowBlocks <= 0
            ? 'derived_window_invalid'
            : 'available';
    }
    const failure: TransactionFailure = {
      point: 'node_verdict',
      type: failed.type,
      stage: failed.stage,
      delegateTransaction: failed.delegateTransaction,
      diagnostics: failed.failureDiagnostics,
      entryPoint: failed.consumeEntryPoint,
      ...(failed.type === 'consume' && failed.consumeEntryPoint === 'swap_settlement'
        ? { swapSettleKind: classifySwapSettleKind(failed) }
        : {}),
      lastDeferral: failed.lastDeferral,
      feeAdmission: failed.feeAdmission,
      feeBalanceUnknownReason: failed.feeBalanceUnknownReason,
      reason: 'never_committed',
      neverCommittedRule: judgement.neverCommittedBy,
      alreadyReported,
      ...(judgement.neverCommittedBy !== 'expired' || failed.rawError === undefined
        ? {}
        : { priorError: failed.rawError }),
      ...(failed.attemptId !== undefined &&
      failed.submitEvidence?.length === 1 &&
      failed.submitEvidence[0] !== undefined &&
      failed.submitEvidence[0].attemptId === failed.attemptId &&
      failed.submitEvidence[0].submitContext !== undefined
        ? { priorSubmitContext: failed.submitEvidence[0].submitContext }
        : {}),
      ...(proofWaitBlocks === undefined ? {} : { proofWaitBlocks }),
      ...(expiryWindowBlocks === undefined ? {} : { expiryWindowBlocks }),
      ...submitApproach(failed),
      error: isSepoliaBurn(failed) ? SEPOLIA_NEVER_COMMITTED_ERROR : TRANSACTION_NEVER_COMMITTED_ERROR
    };
    if (judgement.neverCommittedBy === 'expired') annotateProofWaitAvailability(failure, availability);
    if (deferSpentElsewhereReport && judgement.neverCommittedBy === 'spent_elsewhere' && failed.type === 'consume') {
      const noteKeys = spentElsewhereNoteKeysOf(failed);
      if (noteKeys !== undefined) {
        return { wrote, deferredSpentElsewhere: { accountId: failed.accountId, noteKeys, failure } };
      }
    }
    reportTransactionFailure(failure);
  }
  return { wrote };
}

/** Persist only the verdicts and network marks that changed, each on an entry whose evidence is still as judged. */
async function writeVerdicts(rowId: string, judgement: RowJudgement): Promise<void> {
  await Repo.transactions.where({ id: rowId }).modify(fresh => {
    let changed = false;
    const entries = (fresh.submitEvidence ?? []).map(entry => {
      const asRead = judgement.judgedEntries.find(candidate => candidate.attemptId === entry.attemptId);
      if (asRead === undefined || evidenceKey([entry]) !== evidenceKey([asRead])) return entry;
      const [written] = applyEntryWrites([entry], judgement);
      if (written === undefined || evidenceKey([written]) === evidenceKey([entry])) return entry;
      changed = true;
      return written;
    });
    if (!changed) return false;
    fresh.submitEvidence = entries;
    return undefined;
  });
}

export async function settleUncommittedSignatureSwitch(rowId: string): Promise<boolean> {
  const turn = await inVerdictTurn(
    rowId,
    async () => {
      const row = await Repo.transactions.get(rowId);
      const nowSec = nowSeconds();
      if (
        row?.type !== 'switch-signature-scheme' ||
        row.restoredFromBackup ||
        row.status !== ITransactionStatus.Unconfirmed ||
        !row.submitEvidence?.some(entry => isCheckable(entry, nowSec))
      ) {
        return false;
      }
      const node = await createNodeReads();
      const judgement = await judgeSubmitEvidence(row, {
        node,
        accountRows: await accountRowsOf(row),
        nowSec,
        cadenceMs: observedCadenceMs()
      });
      // A landed switch can complete only after the Guardian and new keys are verified.
      if (!judgement.allDead) return false;
      const submitted = judgement.judgedEntries.filter(entry => entry.preSubmitEnd !== true);
      if (!(await networkStillMatches(node, submitted))) return false;
      return (await writeNeverCommitted(row.id, judgement, nowSec)).wrote;
    },
    { ifAvailable: true }
  );
  return turn.ran && turn.value;
}

/**
 * Judge one row and write its verdict. The caller holds the row's verdict lock. `baseline` is the row's evidence key
 * as this call judged and wrote it, which Retry's requeue write compares against instead of re-reading.
 */
export async function judgeAndWrite(rowId: string, context: JudgeContext): Promise<RowOutcome> {
  const row = await Repo.transactions.where({ id: rowId }).first();
  if (row === undefined || !awaitingVerdict(row, context.nowSec)) return { kind: 'skipped' };
  const accountRows = await accountRowsOf(row);
  const accountKey = accountEvidenceKey(accountRows);
  const judgement = await judgeSubmitEvidence(row, {
    node: context.node,
    accountRows,
    nowSec: context.nowSec,
    cadenceMs: context.cadenceMs
  });
  await writeSeenBlocks(row.id, judgement);

  // The network check runs once more before any verdict is written: a header that moved since voids them all.
  const decided = judgement.judgedEntries.filter(entry =>
    judgement.entries.some(
      judged =>
        judged.attemptId === entry.attemptId &&
        (judged.result === 'landed' || judged.result === 'never-committed' || judged.result === 'unresolvable')
    )
  );
  // A landing this call found but did not write still reads as one, so Retry refuses it rather than reach the
  // acknowledgeable refusal a plain send could pay twice through.
  const unsettled = judgement.landed !== undefined || judgement.landingHeld ? 'landing-pending' : 'pending';
  // A swap landing that holds no order decodes its saved request here, before the network check that has to come
  // right before the write: the decode can wait on the WASM lock.
  const saved = judgement.landed === undefined ? NO_SAVED_ORDER : await savedRequestOrder(row.id);
  if (!(await networkStillMatches(context.node, decided))) {
    return { kind: unsettled, judgement, baseline: evidenceKey(judgement.judgedEntries) };
  }
  const baseline = evidenceKey(applyEntryWrites(judgement.judgedEntries, judgement));

  if (judgement.landed !== undefined) {
    if (await writeLanding(row.id, judgement, accountKey, saved)) return { kind: 'landed' };
    return { kind: 'landing-pending', judgement, baseline };
  }
  if (judgement.allDead) {
    const result = await writeNeverCommitted(row.id, judgement, context.nowSec, context.deferSpentElsewhereReport);
    if (result.wrote) {
      return {
        kind: 'never-committed',
        judgement,
        baseline,
        ...(result.deferredSpentElsewhere === undefined
          ? {}
          : { deferredSpentElsewhere: result.deferredSpentElsewhere })
      };
    }
  }
  await writeVerdicts(row.id, judgement);
  return { kind: unsettled, judgement, baseline };
}

export type RetryEvidenceCheck =
  | { kind: 'landed' }
  | { kind: 'landing-pending' }
  | { kind: 'proven'; baseline: string }
  | { kind: 'undecided'; baseline: string };

/**
 * Retry's tap-time proof (#1081): the same judgement and network check as a pass, with no schedule. The caller holds
 * the row's verdict lock. It never releases a Guardian candidate: Retry never abandons one.
 */
export async function checkEvidenceForRetry(
  row: ITransaction,
  deps: { createReads?: () => Promise<NodeReads> } = {}
): Promise<RetryEvidenceCheck> {
  const node = await (deps.createReads ?? createNodeReads)();
  const outcome = await judgeAndWrite(row.id, { node, nowSec: nowSeconds(), cadenceMs: observedCadenceMs() });
  switch (outcome.kind) {
    case 'landed':
      return { kind: 'landed' };
    case 'landing-pending':
      return { kind: 'landing-pending' };
    case 'never-committed':
      return { kind: 'proven', baseline: outcome.baseline };
    case 'pending':
      return { kind: 'undecided', baseline: outcome.baseline };
    case 'skipped':
      return { kind: 'undecided', baseline: evidenceKey(row.submitEvidence) };
  }
}

/** One storage key for the schedule; no storage hook reads it, so a direct provider write is safe. */
export const SCHEDULE_KEY = 'miden_unconfirmed_reconcile_schedule';
export const PENDING_BACKOFF_BASE_MS = 15_000;
export const PENDING_BACKOFF_CAP_MS = 300_000;
export const STALE_ROW_INTERVAL_MS = 3_600_000;
const STALE_ROW_AGE_SEC = 24 * 60 * 60;
const NULLIFIER_WATCH_SEC = 60 * 60;

export interface ScheduleEntry {
  nextCheckAt: number; // ms
  step: number;
}
export type Schedule = Record<string, ScheduleEntry>;

/** A spend can lose its binding read within ~40 blocks, so a nullifier is watched every 10 blocks, never backed off. */
export const nullifierIntervalMs = (cadenceMs: number): number => Math.min(15_000, Math.max(2_000, 10 * cadenceMs));

/** A malformed stored value (an older build, a corrupted store) reads as an empty schedule. */
export const parseSchedule = (value: unknown): Schedule => {
  const schedule: Schedule = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return schedule;
  for (const id of Object.keys(value)) {
    const entry: unknown = Reflect.get(value, id);
    if (typeof entry !== 'object' || entry === null) continue;
    const nextCheckAt: unknown = Reflect.get(entry, 'nextCheckAt');
    const step: unknown = Reflect.get(entry, 'step');
    if (
      typeof nextCheckAt === 'number' &&
      Number.isFinite(nextCheckAt) &&
      typeof step === 'number' &&
      Number.isSafeInteger(step) &&
      step >= 0
    ) {
      schedule[id] = { nextCheckAt, step };
    }
  }
  return schedule;
};

/** Due at its time, or when that time lies further ahead than any interval: a clock stepped back never starves a row. */
export const isDue = (entry: ScheduleEntry | undefined, nowMs: number): boolean =>
  entry === undefined || entry.nextCheckAt <= nowMs || entry.nextCheckAt - nowMs > STALE_ROW_INTERVAL_MS;

/**
 * Only an entry the pass reads can use the binding budget, so one on another network is not watched. A tip the pass
 * could not read (a reset chain still short of refBlock never answers the network check) ends the watch as if E had
 * no X: an hour after the crossing.
 */
const watchesNullifier = (entries: readonly ISubmitEvidence[], tipBlock: number | undefined, nowSec: number): boolean =>
  entries.some(
    entry =>
      isCheckable(entry, nowSec) &&
      entry.otherNetworkSince === undefined &&
      entry.nullifiers.length > 0 &&
      (entry.expirationBlock !== undefined && tipBlock !== undefined
        ? tipBlock <= entry.expirationBlock
        : nowSec - entry.capturedAt < NULLIFIER_WATCH_SEC)
  );

/** The next check after a pass that reached no final verdict for the row. */
export const nextScheduleEntry = (
  previous: ScheduleEntry | undefined,
  row: Pick<ITransaction, 'initiatedAt'>,
  entries: readonly ISubmitEvidence[],
  tipBlock: number | undefined,
  nowMs: number,
  cadenceMs: number
): ScheduleEntry => {
  const step = previous?.step ?? 0;
  const nowSec = Math.floor(nowMs / 1000);
  if (watchesNullifier(entries, tipBlock, nowSec)) return { nextCheckAt: nowMs + nullifierIntervalMs(cadenceMs), step };
  const waitMs =
    nowSec - row.initiatedAt > STALE_ROW_AGE_SEC
      ? STALE_ROW_INTERVAL_MS
      : Math.min(PENDING_BACKOFF_BASE_MS * 2 ** step, PENDING_BACKOFF_CAP_MS);
  return { nextCheckAt: nowMs + waitMs, step: step + 1 };
};

/** Polls one abandon's resolution on the service that asked for it. */
export interface KeptCandidatePoll {
  /**
   * Where the abandon stands. Rejects once `timeoutMs`, or the outgoing-guardian deadline if that comes first, passes
   * with no answer.
   */
  status(timeoutMs: number): Promise<AbandonStatus>;
}

/**
 * Releases a kept Guardian candidate (#1081). Injected, because only `index.ts` can build the cold service and each
 * realm passes its own provider: the service worker its vault, the app realm its store.
 */
export interface CandidateRelease {
  /**
   * Asks the account's Guardian to abandon the candidate at `nonce` that the attempt `attemptId` kept. Undefined when
   * there is nothing to poll: this realm's record of the account's candidate is not that attempt's at that nonce
   * (another realm, a process that ended it without the startup sweep, another write's record), its abandon window
   * closed, the account's Guardian changed, no service could be built, or the abandon failed, so the Guardian may never
   * have taken it.
   */
  abandon(accountId: string, nonce: number, attemptId: string): Promise<KeptCandidatePoll | undefined>;
}

export const CANDIDATE_RELEASE_POLL_MS = 3_000;
export const CANDIDATE_RELEASE_BOUND_MS = 60_000;
const CANDIDATE_CLEAR_WAIT_MS = 10_000;

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Clear the kept mark of one candidate the Guardian released, under the row's verdict lock like every evidence write. */
const clearKeptCandidate = async (rowId: string, attemptId: string, nonce: number): Promise<void> => {
  await inVerdictTurn(
    rowId,
    () =>
      Repo.transactions.where({ id: rowId }).modify(row => {
        const entries = row.submitEvidence ?? [];
        const index = entries.findIndex(
          entry =>
            entry.attemptId === attemptId && entry.guardianProposalNonce === nonce && entry.candidateKept === true
        );
        const current = entries[index];
        if (current === undefined) return false;
        const released: ISubmitEvidence = { ...current };
        delete released.candidateKept;
        row.submitEvidence = entries.map((entry, at) => (at === index ? released : entry));
        return undefined;
      }),
    { waitMs: CANDIDATE_CLEAR_WAIT_MS }
  );
};

/**
 * After a never-committed write, ask the Guardian to abandon each candidate the row's attempts kept (#1081). An
 * accepted abandon is only an intent: the Guardian quarantines the candidate before it releases the account, so the
 * resolution is polled every 3 s for at most 60 s. Only 'abandoned' clears the mark; any other answer, no poll
 * (nothing asked, or an abandon that failed), or the time running out leaves it, and Retry's hold then waits for the
 * Guardian's own discard. Best-effort and bounded: a later pass joins this one meanwhile, which is rare (only right
 * after such a proof) and cheaper than a second release. The bound reads the monotonic clock and caps every read at
 * the time left, so neither a wall clock set back nor a Guardian slow to answer can hold the pass past it, except on a
 * read a freeze crosses: its cap is running time (#2060), which a freeze does not spend, so that read can run on for
 * what was left of the cap after the resume, while the bound has already passed.
 */
async function releaseKeptCandidates(
  accountId: string,
  rowId: string,
  entries: readonly ISubmitEvidence[],
  release: CandidateRelease,
  nowMono: () => number,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  for (const entry of entries) {
    const nonce = entry.guardianProposalNonce;
    if (entry.candidateKept !== true || nonce === undefined) continue;
    try {
      const poll = await release.abandon(accountId, nonce, entry.attemptId);
      if (poll === undefined) continue;
      const deadline = nowMono() + CANDIDATE_RELEASE_BOUND_MS;
      let status: AbandonStatus = 'waiting';
      // Another interval only while a read would still have time after it.
      while (status === 'waiting' && deadline - nowMono() > CANDIDATE_RELEASE_POLL_MS) {
        await sleep(CANDIDATE_RELEASE_POLL_MS);
        // A timer can fire late, so the time left is read again after the sleep.
        const left = deadline - nowMono();
        if (left <= 0) break;
        // A failed or cut-off read is no answer: keep polling until the bound.
        status = await poll.status(left).catch((): AbandonStatus => 'waiting');
      }
      if (status === 'abandoned') await clearKeptCandidate(rowId, entry.attemptId, nonce);
      else console.warn(`[reconcile] the Guardian has not released candidate ${nonce} of ${rowId} (${status})`);
    } catch (error) {
      console.warn(`[reconcile] could not release candidate ${nonce} of ${rowId}`, error);
    }
  }
}

export interface ReconcileDeps {
  storage?: StorageProvider;
  createReads?: () => Promise<NodeReads>;
  now?: () => number;
  /** Releases kept Guardian candidates after a never-committed write; absent, none is released. */
  release?: CandidateRelease;
  /** Reads canonical Guardian-claimed notes for spent_elsewhere diagnostics; absent, omitted. */
  readClaimedNotes?: ReadClaimedNotes;
  sleep?: (ms: number) => Promise<void>;
  /** The release's clock (`monotonicNowMs` when absent): a wall clock set back must not stretch its 60 s. */
  nowMono?: () => number;
}

let runningPass: Promise<void> | undefined;

/**
 * One reconciler pass in this realm (#1081), fired and forgotten after a successful sync; a second call joins the
 * running pass. Its node reads take no WASM client lock. A swap landing that holds no order decodes its saved
 * request in a short WASM-lock hold before the final network check, outside the Dexie transaction. With a `release`,
 * each kept Guardian candidate of a row proven never committed adds a short WASM-lock read to build the cold service,
 * a Guardian abandon under the outgoing deadline, and at most 60 s of polling. Never rejects: each row is judged, and
 * each candidate released, in its own try.
 */
export const reconcileUnconfirmedTransactions = (deps: ReconcileDeps = {}): Promise<void> => {
  runningPass ??= runPass(deps).finally(() => {
    runningPass = undefined;
  });
  return runningPass;
};

async function runPass(deps: ReconcileDeps): Promise<void> {
  const storage = deps.storage ?? getStorageProvider();
  const now = deps.now ?? Date.now;
  try {
    const startedMs = now();
    const nowSec = Math.floor(startedMs / 1000);
    const rows = await readTransactionIndexChunks(
      Repo.transactions,
      statusIndexSpecs([ITransactionStatus.Unconfirmed, ITransactionStatus.Failed]),
      row => awaitingVerdict(row, nowSec)
    );
    const raw: unknown = (await storage.get([SCHEDULE_KEY]))[SCHEDULE_KEY];
    const stored = parseSchedule(raw);
    const schedule: Schedule = {};
    const released: Array<{ accountId: string; rowId: string; entries: ISubmitEvidence[] }> = [];
    const deferredReports: DeferredSpentElsewhereReport[] = [];
    for (const row of rows) {
      const entry = stored[row.id];
      if (entry !== undefined) schedule[row.id] = entry;
    }
    const due = rows.filter(row => isDue(schedule[row.id], startedMs));
    try {
      if (due.length > 0) {
        const node = await (deps.createReads ?? createNodeReads)();
        const failures: Record<string, unknown> = {};
        for (const row of due) {
          try {
            const turn = await inVerdictTurn(
              row.id,
              () =>
                judgeAndWrite(row.id, {
                  node,
                  nowSec: Math.floor(now() / 1000),
                  cadenceMs: observedCadenceMs(),
                  deferSpentElsewhereReport: deps.readClaimedNotes !== undefined
                }),
              { ifAvailable: true }
            );
            if (!turn.ran) continue;
            const outcome = turn.value;
            if (outcome.kind === 'pending' || outcome.kind === 'landing-pending') {
              schedule[row.id] = nextScheduleEntry(
                schedule[row.id],
                row,
                applyEntryWrites(outcome.judgement.judgedEntries, outcome.judgement),
                outcome.judgement.tipBlock,
                now(),
                observedCadenceMs()
              );
            } else {
              delete schedule[row.id];
              if (outcome.kind === 'never-committed') {
                if (outcome.deferredSpentElsewhere !== undefined) {
                  deferredReports.push(outcome.deferredSpentElsewhere);
                }
                released.push({
                  accountId: row.accountId,
                  rowId: row.id,
                  entries: applyEntryWrites(outcome.judgement.judgedEntries, outcome.judgement)
                });
              }
            }
          } catch (error) {
            // No reachable read throws, so this is a fault: it backs off like a pass with no verdict, never every lap.
            schedule[row.id] = nextScheduleEntry(schedule[row.id], row, [], undefined, now(), observedCadenceMs());
            failures[row.id] = error;
          }
        }
        if (Object.keys(failures).length > 0) console.warn('[reconcile] could not judge these transactions', failures);
      }
      if (JSON.stringify(raw) !== JSON.stringify(schedule)) await storage.set({ [SCHEDULE_KEY]: schedule });
    } finally {
      if (deferredReports.length > 0 && deps.readClaimedNotes !== undefined) {
        void flushSpentElsewhereReports(deferredReports, deps.readClaimedNotes);
      }
    }
    // After the schedule is saved, so a slow Guardian never costs a row its next check time.
    if (deps.release !== undefined) {
      for (const { accountId, rowId, entries } of released) {
        await releaseKeptCandidates(
          accountId,
          rowId,
          entries,
          deps.release,
          deps.nowMono ?? monotonicNowMs,
          deps.sleep ?? delay
        );
      }
    }
  } catch (error) {
    console.warn('[reconcile] the unconfirmed reconcile pass failed', error);
  }
}
