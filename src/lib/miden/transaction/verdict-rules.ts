// Pure row predicates for unknown-outcome submits (#1081). A leaf on purpose: constants.ts, get.ts, initiate.ts and
// the claim readers import it, and retry.ts imports those, so living in retry.ts would close an import cycle of the
// kind the service-worker bundle has deadlocked on before (back/transaction-processor.ts).
import {
  IBridgedSendExtraInputs,
  isLiveTransaction,
  ISubmitEvidence,
  ITransaction,
  ITransactionStatus,
  ITransactionType,
  SubmitEvidenceFields,
  SubmitEvidenceSource
} from '../db/types';

/**
 * Retry's types (`REQUEUEABLE_TYPES` in retry.ts) plus `register-name`; a bridged-send only on the Agglayer, USDCx
 * and NEAR Intents routes.
 */
const VERDICT_TYPES: ReadonlySet<ITransactionType> = new Set<ITransactionType>([
  'send',
  'consume',
  'swap',
  'execute',
  'bridged-send',
  'register-name'
]);

/** How long the production Guardian holds a pending candidate: its 600 s grace plus 48 checks 10 s apart (#1644). */
export const GUARDIAN_PENDING_HOLD_SEC = 1080;
/** How long an entry recorded on another network stays checkable. */
export const OTHER_NETWORK_GIVE_UP_SEC = 24 * 60 * 60;

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export type VerdictRow = Pick<
  ITransaction,
  'type' | 'extraInputs' | 'restoredFromBackup' | 'rotationFunding' | 'status' | 'neverCommittedAt' | 'submitEvidence'
>;

/**
 * Whether a row may wait for the node's verdict (#1081). Structural Guardian ops, earn deposits and Epoch bridges
 * keep today's Failed tail: their heals or awaiting callers need a terminal answer. A restored row is a record, never
 * work, and a rotation-funding claim has no Unconfirmed state in the rotation gate.
 */
export const canAwaitVerdict = (
  tx: Pick<ITransaction, 'type' | 'extraInputs' | 'restoredFromBackup' | 'rotationFunding'>
): boolean => {
  if (!VERDICT_TYPES.has(tx.type)) return false;
  if (tx.restoredFromBackup === true || tx.rotationFunding === true) return false;
  if (tx.type !== 'bridged-send') return true;
  const extra: IBridgedSendExtraInputs | undefined = tx.extraInputs;
  switch (extra?.provider) {
    // Nothing awaits an Agglayer or USDCx burn's row, and its note lands on its own once submitted. A NEAR Intents
    // send is a plain P2ID to the 1Click deposit address: its tracking waits for the row to complete, as it did when
    // the row was a `send`. A private bridge-out is one exact private note with its own bytes, like a burn.
    case 'agglayer':
    case 'usdcx':
    case 'near-intents':
    case 'private-usdcx':
      return true;
    case 'epoch':
    case undefined:
      return false;
  }
};

export type ProvableEvidence = ISubmitEvidence &
  Required<
    Pick<
      ISubmitEvidence,
      | 'transactionId'
      | 'initialCommitment'
      | 'finalCommitment'
      | 'initialNonce'
      | 'outputNoteIds'
      | 'nullifiers'
      | 'refBlock'
      | 'refBlockCommitment'
    >
  >;

/** Every field a verdict reads is present; the expiration is optional (without it only rows 5 and 6 prove death). */
export const isProvable = (entry: ISubmitEvidence): entry is ProvableEvidence =>
  entry.transactionId !== undefined &&
  entry.initialCommitment !== undefined &&
  entry.finalCommitment !== undefined &&
  entry.initialNonce !== undefined &&
  entry.outputNoteIds !== undefined &&
  entry.nullifiers !== undefined &&
  entry.refBlock !== undefined &&
  entry.refBlockCommitment !== undefined;

/** Provable, unjudged, not retired before its submit, and not more than a day on another network. */
export const isCheckable = (entry: ISubmitEvidence, nowSec: number): entry is ProvableEvidence =>
  isProvable(entry) &&
  entry.verdict === undefined &&
  entry.preSubmitEnd !== true &&
  (entry.otherNetworkSince === undefined || nowSec - entry.otherNetworkSince <= OTHER_NETWORK_GIVE_UP_SEC);

/** The reconciler's set: Unconfirmed or Failed, eligible, and not already marked safe. */
export const isInVerdictSet = (row: VerdictRow): boolean =>
  (row.status === ITransactionStatus.Unconfirmed || row.status === ITransactionStatus.Failed) &&
  canAwaitVerdict(row) &&
  row.neverCommittedAt === undefined;

/** The reconciler will still judge this row: it is in the set and holds a checkable entry. */
export const awaitingVerdict = (row: VerdictRow, nowSec: number = nowSeconds()): boolean =>
  isInVerdictSet(row) && (row.submitEvidence ?? []).some(entry => isCheckable(entry, nowSec));

/**
 * The only definition of a claim holding its notes: only a verdict can release them, so a consume the reconciler
 * will never judge (restored, rotation funding, marked safe, nothing checkable left) holds nothing.
 */
export const holdsNotes = (row: VerdictRow, nowSec?: number): boolean =>
  row.type === 'consume' && awaitingVerdict(row, nowSec);

/**
 * How long a completed dApp transaction still holds its notes, counted from `completedAt` (seconds). The note list
 * shows a consumed note until a sync reads its nullifier, which a completion with no local apply leaves to a later
 * lap; this spans ten 30 s service-worker laps. A note the dApp named but did not consume is claimable after it, which
 * is why the hold, unlike a completed claim's, does not last forever. A landed verdict keeps the `completedAt` of the
 * row leaving the queue, so a late one finds the window already spent.
 */
export const COMPLETED_HOLD_GRACE_SEC = 5 * 60;

/**
 * A row keeping its notes from every other consume (`getNoteHoldingTransactions`): a claim or a dApp transaction that
 * is live or that the reconciler will still judge, or a dApp transaction inside `COMPLETED_HOLD_GRACE_SEC` of its
 * completion. Wider than `holdsNotes`, which also decides what the claim cards offer to retry, and a dApp transaction
 * is retried from History, not from there.
 */
export const isNoteHoldingRow = (
  row: VerdictRow & Pick<ITransaction, 'heldNoteIds' | 'completedAt'>,
  nowSec: number = nowSeconds()
): boolean => {
  if ((row.type === 'consume' || row.type === 'execute') && (isLiveTransaction(row) || awaitingVerdict(row, nowSec))) {
    return true;
  }
  // Recognised by its recorded notes, not its type: completion re-types an input-only one as a consume.
  return (
    row.heldNoteIds !== undefined &&
    row.status === ITransactionStatus.Completed &&
    row.completedAt !== undefined &&
    nowSec - row.completedAt < COMPLETED_HOLD_GRACE_SEC
  );
};

/** The notes a note-holding row holds: a claim's own, and whatever a dApp transaction recorded when it was queued. */
export const heldNoteIdsOf = (row: Pick<ITransaction, 'type' | 'noteId' | 'noteIds' | 'heldNoteIds'>): string[] => {
  const claimed = row.type === 'consume' ? (row.noteIds ?? (row.noteId != null ? [row.noteId] : [])) : [];
  return row.heldNoteIds === undefined ? claimed : [...new Set([...claimed, ...row.heldNoteIds])];
};

/** The hold's complement for claims: a Failed or Unconfirmed consume whose notes a fresh claim may take. */
export const isFailedClaim = (row: VerdictRow, nowSec?: number): boolean =>
  row.type === 'consume' &&
  (row.status === ITransactionStatus.Failed || row.status === ITransactionStatus.Unconfirmed) &&
  !holdsNotes(row, nowSec);

export type NotConfirmedHintKey =
  | 'transactionNotConfirmedHint'
  | 'transactionUndeterminedHint'
  | 'transactionRestoredHint';

/**
 * The not-confirmed hint (#1081): "it may still complete" only while the reconciler still judges the row; a restored
 * row is never judged and Retry refuses it, so its copy offers no retry; any other row the reconciler does not judge
 * (every entry unresolvable, evidence-less, a day on another network, or a #1250 row from before this change) says
 * the wallet is not checking it. The 'Not confirmed' label and pill stay for all three.
 */
export const notConfirmedHintKey = (row: VerdictRow, nowSec?: number): NotConfirmedHintKey => {
  if (awaitingVerdict(row, nowSec)) return 'transactionNotConfirmedHint';
  return row.restoredFromBackup === true ? 'transactionRestoredHint' : 'transactionUndeterminedHint';
};

/** Not proven dead and not retired before its submit: this attempt may still have landed. */
export const isUnresolvedEntry = (entry: ISubmitEvidence): boolean =>
  entry.verdict !== 'never-committed' && entry.preSubmitEnd !== true;

export const isFailedSignatureSwitchBeforeSubmit = (row: ITransaction | undefined): row is ITransaction =>
  row?.type === 'switch-signature-scheme' &&
  row.status === ITransactionStatus.Failed &&
  !row.restoredFromBackup &&
  row.transactionId === undefined &&
  row.cancelledInFlightAt === undefined &&
  !row.mayHaveSubmitted &&
  !row.submitEvidence?.some(entry => entry.preSubmitEnd !== true) &&
  typeof row.extraInputs?.newHotPublicKey === 'string' &&
  row.extraInputs?.previousWalletSigners === undefined &&
  row.stage !== 'submitting' &&
  row.stage !== 'confirming' &&
  row.stage !== 'complete';

/** Block `block` can include this attempt: after its reference block and at or before its expiration, where recorded. */
export const admitsInclusionAt = (
  entry: Pick<ISubmitEvidence, 'refBlock' | 'expirationBlock'>,
  block: number
): boolean =>
  (entry.refBlock === undefined || block > entry.refBlock) &&
  (entry.expirationBlock === undefined || block <= entry.expirationBlock);

/**
 * This attempt may have reached its submit call: a crossing is on record for it, and its leaf did not prove it ended
 * before that call. The row's `stage` cannot say so alone, because the stamp swallows a stage write that fails after
 * the crossing write landed (#2060).
 */
export const attemptMayHaveCrossed = (
  row: Pick<ITransaction, 'submitEvidence'> | undefined,
  attemptId: string | undefined
): boolean => row?.submitEvidence?.some(entry => entry.attemptId === attemptId && entry.preSubmitEnd !== true) === true;

/**
 * The nonce of the candidate an end from outside this row's pipeline leaves on its Guardian (#2060): only an attempt
 * that may have crossed, on a row that can await a verdict, and only a nonce known to be this attempt's. Nothing
 * outside the leaf abandons, so such a candidate stays until the node's verdict or the Guardian's own discard.
 */
export const crossedCandidateNonce = (
  row: Pick<
    ITransaction,
    | 'type'
    | 'extraInputs'
    | 'restoredFromBackup'
    | 'rotationFunding'
    | 'attemptId'
    | 'submitEvidence'
    | 'guardianCandidate'
  >
): number | undefined => {
  if (!canAwaitVerdict(row) || !attemptMayHaveCrossed(row, row.attemptId)) return undefined;
  const recorded = row.submitEvidence?.find(entry => entry.attemptId === row.attemptId)?.guardianProposalNonce;
  if (recorded !== undefined) return recorded;
  return row.guardianCandidate?.attemptId === row.attemptId ? row.guardianCandidate?.nonce : undefined;
};

/** The row's latest attempt entry; entries are appended in attempt order. */
export const latestEntry = (row: Pick<ITransaction, 'submitEvidence'>): ISubmitEvidence | undefined => {
  const entries = row.submitEvidence ?? [];
  return entries[entries.length - 1];
};

/**
 * When Retry's Guardian hold clears (#1081): the latest `capturedAt + GUARDIAN_PENDING_HOLD_SEC` over the entries
 * whose candidate the Guardian may still hold, while that is still ahead. A capture ahead of the clock means the
 * clock stepped back since, so the candidate's age is unknown; it is not held, because an unbounded hold would strand
 * the row, and the Guardian's pending-delta conflict still stops a second proposal.
 */
export const keptCandidateHoldUntil = (
  row: Pick<ITransaction, 'submitEvidence'>,
  nowSec: number
): number | undefined => {
  let until: number | undefined;
  for (const entry of row.submitEvidence ?? []) {
    if (entry.candidateKept !== true || entry.capturedAt > nowSec) continue;
    const clears = entry.capturedAt + GUARDIAN_PENDING_HOLD_SEC;
    if (clears > nowSec && (until === undefined || clears > until)) until = clears;
  }
  return until;
};

export interface EvidencePatch {
  source: SubmitEvidenceSource;
  evidence?: SubmitEvidenceFields;
  guardianProposalNonce?: number;
  fromExecute?: boolean;
  endedBy?: 'kill' | 'out-of-band';
  raisedFlag?: true;
  candidateKept?: true;
  preSubmitEnd?: true;
}

/**
 * Upsert the entry of `attemptId` (#1081). Evidence fills what the entry lacks, a swap's order as a pair, and the
 * private notes only with the note list they narrow; an id never changes once set, because an attempt submits at most
 * one transaction and its stamp precedes any error text about it, so evidence naming another id is a contradiction:
 * logged, not recorded. The first end wins, and `fromExecute` and `preSubmitEnd` are sticky. `raisedFlag` is honoured
 * only when the pin creates the entry. A pre-submit end drops a kept mark an outside end left, since the leaf that
 * proves it abandons that candidate itself; a keep that follows records it again.
 */
export function upsertEvidenceEntry(
  entries: readonly ISubmitEvidence[] | undefined,
  attemptId: string,
  patch: EvidencePatch,
  nowSec: number
): ISubmitEvidence[] {
  const list = [...(entries ?? [])];
  const index = list.findIndex(entry => entry.attemptId === attemptId);
  const current = index === -1 ? undefined : list[index];
  const evidence = patch.evidence ?? {};
  if (
    current?.transactionId !== undefined &&
    evidence.transactionId !== undefined &&
    current.transactionId !== evidence.transactionId
  ) {
    console.warn(
      `[submit-evidence] attempt ${attemptId} already names ${current.transactionId}; not recording ${evidence.transactionId}`
    );
    return list;
  }
  const next: ISubmitEvidence =
    current === undefined ? { attemptId, capturedAt: nowSec, source: patch.source } : { ...current };
  if (next.transactionId === undefined && evidence.transactionId !== undefined) {
    next.transactionId = evidence.transactionId;
  }
  if (next.initialCommitment === undefined && evidence.initialCommitment !== undefined) {
    next.initialCommitment = evidence.initialCommitment;
  }
  if (next.finalCommitment === undefined && evidence.finalCommitment !== undefined) {
    next.finalCommitment = evidence.finalCommitment;
  }
  if (next.initialNonce === undefined && evidence.initialNonce !== undefined) next.initialNonce = evidence.initialNonce;
  if (next.outputNoteIds === undefined && evidence.outputNoteIds !== undefined) {
    next.outputNoteIds = evidence.outputNoteIds;
    // Only with the list it narrows, so both come from one stamp's read.
    if (evidence.privateOutputNoteIds !== undefined) next.privateOutputNoteIds = evidence.privateOutputNoteIds;
  }
  if (next.nullifiers === undefined && evidence.nullifiers !== undefined) next.nullifiers = evidence.nullifiers;
  if (next.refBlock === undefined && evidence.refBlock !== undefined) next.refBlock = evidence.refBlock;
  if (next.refBlockCommitment === undefined && evidence.refBlockCommitment !== undefined) {
    next.refBlockCommitment = evidence.refBlockCommitment;
  }
  if (next.expirationBlock === undefined && evidence.expirationBlock !== undefined) {
    next.expirationBlock = evidence.expirationBlock;
  }
  // Both or neither, so an order and a note never come from two stamps.
  if (
    next.orderId === undefined &&
    next.orderNoteId === undefined &&
    evidence.orderId !== undefined &&
    evidence.orderNoteId !== undefined
  ) {
    next.orderId = evidence.orderId;
    next.orderNoteId = evidence.orderNoteId;
  }
  if (next.guardianProposalNonce === undefined && patch.guardianProposalNonce !== undefined) {
    next.guardianProposalNonce = patch.guardianProposalNonce;
  }
  if (patch.fromExecute === true) next.fromExecute = true;
  if (patch.endedBy !== undefined && next.endedBy === undefined) {
    next.endedBy = patch.endedBy;
    next.endedAt = nowSec;
  }
  if (patch.raisedFlag === true && current === undefined) next.raisedFlag = true;
  if (patch.candidateKept === true) next.candidateKept = true;
  if (patch.preSubmitEnd === true) {
    next.preSubmitEnd = true;
    delete next.candidateKept;
  }
  if (index === -1) list.push(next);
  else list[index] = next;
  return list;
}

// Fixed field order, so two writers that built the same entry in different key orders still compare equal.
const canonicalEntry = (entry: ISubmitEvidence): unknown[] => [
  entry.attemptId,
  entry.submitContext ?? null,
  entry.capturedAt,
  entry.source,
  entry.transactionId ?? null,
  entry.initialCommitment ?? null,
  entry.finalCommitment ?? null,
  entry.initialNonce ?? null,
  entry.outputNoteIds ?? null,
  entry.nullifiers ?? null,
  entry.refBlock ?? null,
  entry.refBlockCommitment ?? null,
  entry.expirationBlock ?? null,
  entry.guardianProposalNonce ?? null,
  entry.candidateKept ?? null,
  entry.otherNetworkSince ?? null,
  entry.verdict ?? null,
  entry.endedBy ?? null,
  entry.endedAt ?? null,
  entry.preSubmitEnd ?? null,
  entry.raisedFlag ?? null,
  entry.fromExecute ?? null
];

/**
 * The entries' evidence as one comparable string, the seen fields aside (`initialSeenAtBlock`, `landingSeenAtBlock`,
 * `landingSeenBy`): only the verdict lock's holder writes those, so recording a seen block never voids its own next
 * write (#1081). `neverCommittedBy` is aside too: it only names why a verdict the key already holds was reached.
 */
export const evidenceKey = (entries: readonly ISubmitEvidence[] | undefined): string =>
  JSON.stringify((entries ?? []).map(canonicalEntry));
