import { bridgeOperationOf, isSepoliaBurn } from 'lib/bridge/operation';
import { earnWithdrawalRetryKind } from 'lib/epoch/earn-withdraw-policy';
import { getMessage } from 'lib/i18n/core';
import { claimFeeDecisions } from 'lib/miden/fees/spendable';
import { inVerdictTurn } from 'lib/miden/front/storage';
import * as Repo from 'lib/miden/repo';
import { getBlockTimestamps } from 'lib/miden-chain/block-timestamps';
import { annotatePendingRetry, type PendingRetryReason } from 'lib/telemetry/ui-producer-diagnostics';

import { pipelineMayStillBeRunning, verifySendLanded } from './cancel';
import {
  ClaimFeeContext,
  ClaimFeeRefusedError,
  getClaimFeeAhead,
  persistedClaimFeeNotes,
  readClaimFeeContext
} from './claim-fee';
import {
  PRE_SUBMIT_STAGES,
  PROOF_FRESHNESS_UNKNOWN_ERROR,
  STALE_PROOF_ERROR,
  TRANSACTION_BEING_CHECKED_RETRY_ERROR,
  TRANSACTION_LANDING_PENDING_RETRY_ERROR,
  TRANSACTION_REPLAY_CHECK_FAILED_ERROR,
  TRANSACTION_REPLAY_UNREADABLE_ERROR,
  TRANSACTION_RETRY_UNSAFE_ERROR,
  isOutcomeUnconfirmed,
  isSubmitOutcomeUnknown
} from './constants';
import {
  applyVerifiedLanding,
  completeVerifiedLandedTransaction,
  countNoteDeliveryWrite,
  reportVerifiedLanding,
  storedNoteIds,
  verifiedLandingRowFields
} from './helper';
import {
  checkPinnedReplayNotes,
  orderFromSavedRequest,
  type PinnedReplayCheck,
  sameRequestBytes,
  swapOpensOrderFromRead
} from './pinned-replay-check';
import { latestEndMayStillRun, noteClaimedElsewhere } from './reconcile-judge';
import {
  accountRowsOf,
  checkEvidenceForRetry,
  landedExecuteDeliveryValues,
  landedNoteStamp,
  recordLandedDeliveryTarget
} from './reconcile-unconfirmed';
import { GuardianHoldRetryError } from './retry-refusal';
import { awaitingVerdict, evidenceKey, isUnresolvedEntry, keptCandidateHoldUntil, nowSeconds } from './verdict-rules';
import {
  IBridgeProvider,
  IBridgedSendExtraInputs,
  ICON_BY_TYPE,
  ISubmitEvidence,
  ITransaction,
  ITransactionStage,
  ITransactionStatus,
  ITransactionType,
  nearIntentsSendTrackingOf,
  nextQueuedSeq,
  STRUCTURAL_GUARDIAN_TYPES
} from '../db/types';
import { submittedSwapOrder } from '../sdk/apply-after-submit';
import { normalizeHex } from '../sdk/submit-evidence';
import { isPrivateSwapOrder } from '../swap/order-note-type';

/**
 * Types whose failed row can simply be re-queued through the FIFO loop.
 * Structural Guardian ops (replace-hot-key / switch-guardian /
 * update-procedure-threshold) are deliberately excluded - re-running them
 * blind can mint orphan hardware keys or re-register a stale guardian; the
 * user re-initiates those from Settings instead.
 *
 * `earn-deposit` is ALSO excluded, and for a different reason. The row is only
 * the Miden half of an Epoch lending deposit: `openEarnPosition` quotes the
 * intent, then `solveIntent` calls back into `createEarnP2IDENote`, which queues
 * this row and BLOCKS on it before the intent is submitted. So when the row
 * fails, the surrounding intent has already been abandoned (there is no
 * allocator-side mandate left to satisfy). Re-queueing would re-run only the
 * Miden send - minting a fresh P2IDE collateral note to the allocator with no
 * quote and no intent behind it, i.e. locking the user's collateral in an
 * orphaned note until its reclaim height. A dedicated retry would have to redo
 * the whole flow (new quote → new intent → new row), and that flow needs the
 * caller-supplied `BridgeNoteDeps` (`signTransaction` + guardian provider) that
 * only the earn screens hold - it is not reconstructible from this entry point.
 * Failed earn deposits are therefore non-retryable; the user re-initiates from
 * the Earn flow, and the orphaned note (if any) reclaims itself.
 *
 * How the other two "retry-ish" paths treat `earn-deposit` - different lists,
 * different reasoning, both deliberately unchanged:
 *
 *  - The pre-submit LOCKED-WALLET path in `generateTransactionsLoop` leaves the
 *    row `Queued` (never Failed) when the sign callback reports a locked vault.
 *    Nothing was abandoned there: `openEarnPosition` is still awaiting this row
 *    via `waitForTransactionCompletion`, and the quote/mandate are still live -
 *    so `earn-deposit` SHOULD keep participating, and it does.
 *  - `ApplyTransactionAfterSubmitFailed` marks the row `Failed`, not `Completed`,
 *    in both the Guardian catch and the loop catch: the note IS on chain, but no
 *    `TransactionResult` survives, and a Completed row without one would leave the
 *    awaiting `createEarnP2IDENote` waiting forever. The caller resolves through
 *    its error branch; the collateral note reclaims itself at its recall height.
 *
 * The first keeps a live intent's row queued and the second ends the row without
 * sending it again; only the terminal FIFO requeue, which reruns a send whose
 * intent is gone, has to exclude it.
 *
 * An Epoch (Fast) `bridged-send` is excluded for EXACTLY the earn-deposit reason,
 * and is gated separately below because the type alone doesn't say which route the
 * row took. Agglayer (Slow) rows carry a self-contained, pre-built B2AGG
 * `requestBytes`, so replaying one is meaningful. Epoch rows carry no request at
 * all: they are a recallable P2IDE collateral note sent to the allocator, whose
 * only meaning comes from an out-of-band Epoch intent that `bridgeEpochSend`
 * already abandoned when the row failed (it throws at that point, and
 * `markBridgedSendFailed` demotes an already-Completed row when the allocator
 * rejects the intent after the note committed). Re-queueing would mint a SECOND
 * collateral note with no quote and no intent, lock that amount until its reclaim
 * height, and then report "Bridged to EVM" - so the user must re-initiate from the
 * bridge flow instead.
 *
 * `register-name` is excluded too. A Failed register row is a record for the
 * Miden Name tracker (`failed/tx-failed`), and its bytes hold a quote (price) and
 * a reclaim height that can be stale. The user starts a new registration from
 * the claim screen, which reads a fresh quote and builds new bytes.
 */
const REQUEUEABLE_TYPES: ITransactionType[] = ['send', 'consume', 'swap', 'bridged-send', 'execute'];

/**
 * Whether a failed `bridged-send` of this route may be re-queued. Not Epoch (see above). Not NEAR Intents: its row
 * carries a 1Click deposit quote with a deadline of minutes, so a replay after it fails on the deadline check, and a
 * replay before it could pay the deposit address a second time (the request is rebuilt with a new note serial). The
 * user starts a new send, which asks for a new quote.
 */
const isRequeueableBridgeProvider = (provider: IBridgeProvider | undefined): boolean => {
  switch (provider) {
    case 'epoch':
    case 'near-intents':
      return false;
    case 'agglayer':
    case 'usdcx':
    case undefined:
      return true;
  }
};

/** Reads `provider` off a `bridged-send` row; `undefined` for every other type. */
export const bridgeProviderOf = (tx: Pick<ITransaction, 'type' | 'extraInputs'>): IBridgeProvider | undefined => {
  if (tx.type !== 'bridged-send') return undefined;
  const extra: IBridgedSendExtraInputs | undefined = tx.extraInputs;
  return extra?.provider;
};

/**
 * Whether a Failed row can be retried by re-queueing it through the loop.
 *
 * `bridgeProvider` is the row's `extraInputs.provider` for a `bridged-send`
 * (callers that hold the raw row can pass `bridgeProviderOf(tx)`; UI callers pass
 * the value they already projected). It is required to tell the replayable
 * Agglayer route from the non-replayable Epoch one - see `REQUEUEABLE_TYPES`.
 *
 * A row restored from a backup is excluded no matter how retryable its type
 * looks. Requeueing signs and broadcasts whatever the row says - recipient,
 * amount, `requestBytes` - and for an imported row all of that was authored by
 * whoever supplied the file, not by the user. Without this clause, landing
 * imported rows in `Failed` would only move an unattended signature one tap
 * away, since Retry asks for no confirmation of what it is about to send.
 *
 * Deliberately does NOT decide the double-send question, which is a different
 * kind of doubt and gets a different answer. There the row IS the user's own
 * instruction and only its outcome is unknown, so the affordance must still
 * appear: the refusal comes from `requeueFailedTransaction`, which can explain
 * itself and take the user's acknowledgement (see `UnverifiableSendRetryError`).
 * Hiding the button instead leaves those rows with no exit at all, which is what
 * makes people re-send by hand - the double payment the guard exists to prevent.
 * An imported row has no such exit to offer, because there is no user intent
 * behind it to confirm; hence the hard exclusion above.
 *
 * Unconfirmed too: Retry is the exit while no verdict exists (#1081).
 *
 * A row whose proposal signing refused for moving more than was approved is excluded too: its retry
 * would execute the same request and be refused again (#2147).
 */
export const isRequeueableTransaction = (tx: {
  status?: ITransactionStatus;
  type: ITransactionType;
  bridgeProvider?: IBridgeProvider;
  extraInputs?: ITransaction['extraInputs'];
  restoredFromBackup?: boolean;
  proposalEffectRefused?: boolean;
}): boolean => {
  if (tx.status !== ITransactionStatus.Failed && tx.status !== ITransactionStatus.Unconfirmed) return false;
  if (tx.restoredFromBackup || tx.proposalEffectRefused) return false;
  if (!REQUEUEABLE_TYPES.includes(tx.type)) return false;
  if (tx.type === 'bridged-send' && !isRequeueableBridgeProvider(tx.bridgeProvider)) return false;
  // Both `bridged-send` (provider: 'near-intents') and legacy `send` NEAR Intents rows bind to a single-use 1Click quote.
  if (nearIntentsSendTrackingOf({ type: tx.type, extraInputs: tx.extraInputs }) !== undefined) return false;
  // Market deposits pair a Miden burn with a perpsTransfers/predictionsTransfers row that marks
  // itself failed once the Miden row fails; retrying the Miden row alone would leave the transfer
  // row terminal and strand Arbitrum funds. Offer "Start a new deposit" instead.
  if (
    tx.type === 'bridged-send' &&
    tx.extraInputs &&
    'marketDeposit' in tx.extraInputs &&
    tx.extraInputs.marketDeposit !== undefined
  ) {
    return false;
  }
  return true;
};

/**
 * Structural account operations. None of them is requeueable (see
 * `REQUEUEABLE_TYPES`): the user re-initiates them from Settings.
 */
const STRUCTURAL_TYPES = STRUCTURAL_GUARDIAN_TYPES;

/**
 * Whether the UI should still offer Cancel on an in-flight row.
 *
 * Cancel has never aborted anything - it marks the row Failed and the pipeline
 * runs on (see `cancelWhilePipelineMayStillRun`). For a value transfer that is
 * an honest deal: the retry machinery is built around the resulting ambiguity,
 * and the user gets an exit for a row that would otherwise hang.
 *
 * A structural op that has been PICKED UP offers neither half of that deal. Its
 * tail is long - the direct guardian switch waits for the commit and then
 * retries registration up to eight times with backoff, minutes in the worst case
 * - and everything in it happens after the `update_guardian` write is already on
 * chain. Cancelling there does not stop the rotation, it cannot be retried, and
 * the completion's terminal write is refused because the row went terminal
 * first: the account's guardian has moved, the endpoint has been persisted, and
 * the only thing the user is left with is a row that says the whole thing
 * failed. That is strictly worse than no button.
 *
 * Queued is different and stays cancellable: nothing has been picked up, so
 * failing the row genuinely does prevent the rotation.
 */
export const isCancellableTransaction = (tx: { status?: ITransactionStatus; type: ITransactionType }): boolean => {
  if (tx.status !== ITransactionStatus.Queued && tx.status !== ITransactionStatus.GeneratingTransaction) return false;
  return !(STRUCTURAL_TYPES.includes(tx.type) && tx.status === ITransactionStatus.GeneratingTransaction);
};

/** Output-producing types whose Retry must first node-verify it didn't already
 *  land (double-send guard). Consume is excluded - it has its own input-note
 *  landed check (verifyConsumeLanded) on the kill/reaper path. `register-name`
 *  is excluded because it has no Retry (it is not in `REQUEUEABLE_TYPES`). */
const NODE_VERIFIED_RETRY_TYPES: ITransactionType[] = ['send', 'swap', 'bridged-send', 'execute'];

/**
 * The types where a resubmit of an already-landed tx is a real double-send of the
 * user's funds, whether the request is rebuilt or replayed. A rebuilt request draws
 * a new note serial the node has no reason to reject. A request replayed from the
 * row's `requestBytes` (a Guardian recallable send or swap, an Agglayer or USDCx
 * `bridged-send`) re-creates the same note, which the node rejects only while the
 * first copy is still in flight: it checks output notes against its mempool, not
 * against committed notes. So holding bytes exempts none of these types, and before
 * such a replay Retry asks the node for the notes the bytes create
 * (`checkPinnedReplayNotes`): one already on chain completes the row instead.
 *
 * An `execute` is left out of this list but not out of the doubt: `newTransaction`
 * re-executes its request against the account's current state, so a script that
 * reads the vault can pay a different amount, and an execute that may have
 * submitted meets the acknowledgeable refusal on its own rule
 * (`executeMayHaveSubmitted`, #1081). Once the user acknowledged that refusal, its
 * Retry still asks the node for the notes its bytes create and its approval
 * recorded, as a send's does; the refusal itself takes no lock and reads no node.
 * (`consume` is excluded for the same reason its Retry needs no node check - its
 * input note's nullifier makes a duplicate unusable.) `register-name` is excluded:
 * it has no Retry, and its pipeline requeues use the persisted bytes, so the
 * register note id does not change.
 *
 * Why these need a guard beyond `verifySendLanded`: that check is keyed on
 * `ITransaction.transactionId`, which is written only once a row landed. A row
 * that failed before that reaches Retry with `transactionId === undefined`, where
 * `verifySendLanded` short-circuits to `'unknown'`. The id the attempt submitted is
 * recorded at the stamped crossing instead, on the attempt's evidence entry, and
 * Retry's tap-time check judges it against the node (#1081). An attempt that check
 * cannot prove falls back to the one durable fact that IS on the row - did it ever
 * leave the queue - and the replay is refused whenever the answer is yes
 * (`isSubmitOutcomeUnknown`).
 *
 * That is deliberately conservative: it also refuses a send that failed provably
 * pre-submit (say, insufficient funds during execute), because nothing durable
 * distinguishes that from a submit whose reply was lost. Which is why the refusal
 * is acknowledgeable rather than final - the user can tell the two apart from
 * their own balance, so see `RetryOptions.acknowledged`.
 */
const RESUBMIT_GUARDED_TYPES: ITransactionType[] = ['send', 'swap', 'bridged-send'];

/** How long Retry waits for a reconciler pass that holds the row's verdict lock (#1081). */
export const RETRY_VERDICT_WAIT_MS = 10_000;

/**
 * Retry's refusals (#1081), English rendered verbatim, passed as the error's message so the class and the "Retry
 * anyway" gate that reads it stay. The acknowledgeable copy follows whether the reconciler still judges the row; the
 * liveness copy for a proven row says the attempt is proven dead, so it never contradicts "It is safe to retry".
 */
export const RETRY_REFUSAL_COPY = {
  sendStopped:
    'This send may already have reached the network, and there is no way to confirm it. Retrying could send it twice. Check your balance first - if it did not go through, you can retry anyway.',
  sendChecking:
    'The wallet is still checking whether this went through. Retrying now could send it twice. Check your balance: if it did not go through, you can retry anyway.',
  swapChecking:
    'The wallet is still checking whether this swap went through. Retrying now could place it twice. Check your balance: if it did not go through, you can retry anyway.',
  swapStopped:
    'This swap may already have reached the network, and there is no way to confirm it. Retrying could place it twice. Check your balance first: if it did not go through, you can retry anyway.',
  executeChecking:
    'The wallet is still checking whether this went through. Retrying would run it again, and the result can differ. If you know it did not go through, you can retry anyway.',
  executeStopped:
    'This transaction may already have reached the network, and there is no way to confirm it. Retrying would run it again, and the result can differ. Check with the app that requested it: if it did not go through, you can retry anyway.',
  sendLive:
    'This send may still be finishing in the background, so retrying now could send it twice. Wait a few minutes, check your balance, and retry then.',
  swapLive:
    'This swap may still be finishing in the background, so retrying now could place it twice. Wait a few minutes, check your balance, and retry then.',
  executeLive:
    'This transaction may still be finishing in the background, so retrying now could run it twice. Wait a few minutes and retry then.',
  sendLiveProven:
    'The network confirmed this send never went through, but a cancelled run of it may still be finishing in the background, so retrying now could send it twice. Wait a few minutes and retry then.',
  swapLiveProven:
    'The network confirmed this swap never went through, but a cancelled run of it may still be finishing in the background, so retrying now could place it twice. Wait a few minutes and retry then.',
  executeLiveProven:
    'The network confirmed this transaction never went through, but a cancelled run of it may still be finishing in the background, so retrying now could run it twice. Wait a few minutes and retry then.'
};

/**
 * Thrown when Retry cannot rule out that the row already went through, or that a cancelled run of it is still
 * finishing. Its own class so the UI can offer the one thing that resolves the first kind: the user's word, given for
 * the attempt the refusal names (`acknowledgeableAttemptId`, #1081). The liveness refusal carries no attempt id, and
 * no surface offers "Retry anyway" for it.
 */
export class UnverifiableSendRetryError extends Error {
  /** The attempt an acknowledgeable refusal is about: the row's `attemptId`, or null for a row that has none. */
  readonly acknowledgeableAttemptId?: string | null;

  constructor(message: string = RETRY_REFUSAL_COPY.sendStopped, acknowledgeableAttemptId?: string | null) {
    super(message);
    this.name = 'UnverifiableSendRetryError';
    if (acknowledgeableAttemptId !== undefined) this.acknowledgeableAttemptId = acknowledgeableAttemptId;
  }
}

/**
 * Matched by `name`, not `instanceof`: the retry can be driven from the UI bundle
 * or the service worker, which do not share a class identity.
 */
export const isUnverifiableSendRetryError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'UnverifiableSendRetryError';

/** The acknowledgement a rendered refusal offers, kept exactly as rendered; null when it offers none (#1081). */
export const acknowledgementOf = (error: unknown): { attemptId: string | null } | null => {
  if (!isUnverifiableSendRetryError(error) || typeof error !== 'object' || error === null) return null;
  if (!('acknowledgeableAttemptId' in error)) return null;
  const attemptId = error.acknowledgeableAttemptId;
  return typeof attemptId === 'string' || attemptId === null ? { attemptId } : null;
};

export interface RetryOptions {
  /**
   * The user confirmed that the attempt the refusal named did not go through (#1081): the `acknowledgeableAttemptId`
   * that refusal carried, `null` included. The lock cannot cover an acknowledgement, which is given before the call
   * starts, so Retry honours it only while it still names the row's attempt; one given before another surface's
   * Retry ran a newer attempt counts as absent. Taken as the premise being false, so both crossing markers are
   * cleared in the requeue write rather than stepped over, except a `send`'s `mayHaveSubmitted` while it holds
   * `requestBytes`: that crossing pins the bytes, so the acknowledged Retry re-creates their note rather than drawing a
   * new serial. It replays them only once the node shows none of the notes they create on chain. So does an execute,
   * whose Retry replays its bytes too, for those notes and the ones its approval recorded.
   */
  acknowledged?: { attemptId: string | null };
}

const acknowledgeableCopy = (tx: ITransaction, nowSec: number): string => {
  const checking = awaitingVerdict(tx, nowSec);
  if (tx.type === 'swap') return checking ? RETRY_REFUSAL_COPY.swapChecking : RETRY_REFUSAL_COPY.swapStopped;
  if (tx.type === 'execute') return checking ? RETRY_REFUSAL_COPY.executeChecking : RETRY_REFUSAL_COPY.executeStopped;
  return checking ? RETRY_REFUSAL_COPY.sendChecking : RETRY_REFUSAL_COPY.sendStopped;
};

const livenessCopy = (type: ITransactionType, proven: boolean): string => {
  if (type === 'swap') return proven ? RETRY_REFUSAL_COPY.swapLiveProven : RETRY_REFUSAL_COPY.swapLive;
  if (type === 'execute') return proven ? RETRY_REFUSAL_COPY.executeLiveProven : RETRY_REFUSAL_COPY.executeLive;
  return proven ? RETRY_REFUSAL_COPY.sendLiveProven : RETRY_REFUSAL_COPY.sendLive;
};

/** Every attempt replays the same inputs, so a replay after any landing fails on the spent input. */
const listsNullifier = (tx: ITransaction): boolean =>
  (tx.submitEvidence ?? []).some(entry => (entry.nullifiers?.length ?? 0) > 0);

/**
 * An execute that may have submitted (#1081): Unconfirmed, holding an entry not ruled out, or, for a row from before
 * this change (no attempt id), the send rule's own test. A run that may have crossed always leaves an entry, so a run
 * with an id and no entry provably ended before its submit. A replay of `requestBytes` re-executes against the
 * account's current state, so a script that reads the vault can pay a different amount: an execute is not exempt.
 */
const executeMayHaveSubmitted = (tx: ITransaction): boolean =>
  tx.status === ITransactionStatus.Unconfirmed ||
  (tx.submitEvidence ?? []).some(isUnresolvedEntry) ||
  (tx.attemptId === undefined &&
    (tx.mayHaveSubmitted === true || pipelineMayStillBeRunning(tx.cancelledInFlightAt) || isSubmitOutcomeUnknown(tx)));

/**
 * Only a leaf that stopped before its submit writes this copy, and the copy tells the user to try again, so unless an
 * earlier attempt's entry is still in doubt the row has nothing left for an acknowledgement to rule out (#2060).
 */
const endedUnsent = (tx: ITransaction): boolean =>
  (tx.error === STALE_PROOF_ERROR || tx.error === PROOF_FRESHNESS_UNKNOWN_ERROR || tx.preSubmitKill === true) &&
  !(tx.submitEvidence ?? []).some(isUnresolvedEntry);

// Before reviewed burns, acknowledging a negative lookup could clear both crossing flags and leave no
// attempt evidence. The saved request still pins a note that can land after that lookup.
const legacySepoliaRetry = (row: ITransaction): boolean =>
  row.firstInitiatedAt !== undefined &&
  !!row.requestBytes?.length &&
  row.attemptId === undefined &&
  !row.submitEvidence?.length &&
  !endedUnsent(row) &&
  isSepoliaBurn(row) &&
  !bridgeOperationOf(row)?.sepoliaBurn;

/** A previous source can still land. A recorded pre-submit stop or a node verdict takes precedence. */
export const hasPendingBridgeSubmit = (row: ITransaction): boolean =>
  row.neverCommittedAt === undefined &&
  (row.submitEvidence?.some(isUnresolvedEntry) === true ||
    (row.mayHaveSubmitted === true && !row.submitEvidence?.length) ||
    (row.transactionId !== undefined && isSepoliaBurn(row)) ||
    legacySepoliaRetry(row));

// An acknowledgement cannot make an uncertain burn safe. Keep the row where the reconciler can see it.
function refuseUncertainSepoliaRetry(row: ITransaction): void {
  if (
    isSepoliaBurn(row) &&
    row.neverCommittedAt === undefined &&
    (hasPendingBridgeSubmit(row) || isOutcomeUnconfirmed(row) || (isSubmitOutcomeUnknown(row) && !endedUnsent(row)))
  ) {
    throw retryRefusal(new Error(TRANSACTION_RETRY_UNSAFE_ERROR), 'unsafe_retry');
  }
}

interface RequeuePlan {
  failedStage: ITransactionStage | undefined;
  clearFlags: boolean;
  proven: boolean;
  endedUnsent: boolean;
  /** The entries' evidence as Retry judged and wrote them, never re-read. */
  baseline: string;
}

/**
 * Complete `tx` when the node holds a note its saved request creates (for an execute, also one its approval recorded):
 * true when written, false when the node holds none or there is none to ask for. No answer refuses, since the replay
 * needs the same node, and so does a note on chain that another row of the account may own.
 */
const completedFromPinnedNotes = async (tx: ITransaction, baseline: string): Promise<boolean> => {
  const pinned = await checkPinnedReplayNotes(tx);
  if (pinned.kind === 'unknown') {
    // Bytes that do not decode, or that declare a note under another account, can never be sent from this row.
    throw pinned.cause === 'decode' || pinned.cause === 'sender'
      ? retryRefusal(new Error(TRANSACTION_REPLAY_UNREADABLE_ERROR), 'replay_request_unreadable')
      : retryRefusal(new Error(TRANSACTION_REPLAY_CHECK_FAILED_ERROR), 'replay_check_failed');
  }
  if (pinned.kind !== 'committed') return false;
  // A swap's order expires a window after it landed. Read before the write, which cannot await the network.
  const landedAt =
    tx.type === 'swap' ? (await getBlockTimestamps([pinned.block], pinned.scope)).get(pinned.block) : undefined;
  const written = await writePinnedLanding(tx, baseline, pinned, landedAt);
  // On chain, but maybe not this row's: neither a replay nor a completion.
  if (written === 'claimed') throw retryRefusal(new Error(TRANSACTION_RETRY_UNSAFE_ERROR), 'unsafe_retry');
  if (written === 'declined') throw retryRefusal(new Error(TRANSACTION_BEING_CHECKED_RETRY_ERROR), 'verdict_busy');
  return true;
};

/** Steps 1 to 5: refuse, complete, or say how to requeue. Undefined when the row was completed instead. */
const planRequeue = async (
  tx: ITransaction,
  acknowledged: RetryOptions['acknowledged']
): Promise<RequeuePlan | undefined> => {
  // Pass the WHOLE row: the gate reads the bridge provider off `extraInputs`.
  if (!isRequeueableTransaction({ ...tx, bridgeProvider: bridgeProviderOf(tx) })) {
    throw retryRefusal(new Error(`Transaction ${tx.id} (${tx.type}) is not retryable`), 'not_retryable');
  }
  const nowSec = nowSeconds();
  // The next proposal would meet the kept candidate: the 409 arm for most types, an outright failure for a
  // bridged-send. Proven or not, and acknowledged or not, the row waits for the Guardian's own discard.
  const holdUntil = keptCandidateHoldUntil(tx, nowSec);
  if (holdUntil !== undefined) throw retryRefusal(new GuardianHoldRetryError(holdUntil), 'guardian_hold');
  let proven = tx.neverCommittedAt !== undefined;
  let baseline = evidenceKey(tx.submitEvidence);
  let checked = false;
  if (!proven && awaitingVerdict(tx, nowSec)) {
    const check = await checkEvidenceForRetry(tx);
    checked = true;
    if (check.kind === 'landed') return undefined;
    // The row may already have landed, and a candidate note can still prove to be a sibling's: it must not reach the
    // acknowledgeable refusal below, where a plain send could pay twice.
    if (check.kind === 'landing-pending')
      throw retryRefusal(new Error(TRANSACTION_LANDING_PENDING_RETRY_ERROR), 'landing_pending');
    proven = check.kind === 'proven';
    baseline = check.baseline;
  }

  const packetClaim = tx.type === 'consume' ? tx.extraInputs?.claimPacketClaim : undefined;
  if (tx.status === ITransactionStatus.Failed && packetClaim && packetClaim.isReclaim !== true) {
    // Terminal failure discards the session's claim secret. The row only holds note metadata.
    throw retryRefusal(new Error(getMessage('redPacketsSecretUnavailable')), 'not_retryable');
  }

  // Idempotency guard (resilience gap 2): a send/swap can be marked Failed by an
  // ambiguous post-submit abort even though its original submit actually LANDED.
  // Blindly re-queueing it through the loop would broadcast a SECOND send - a
  // real double-spend of the user's funds. So node-verify first: if the tx is
  // provably on chain (committed) or in the mempool (pending), complete the row
  // instead of resubmitting. An indeterminate result keeps the resubmit path (no
  // captured id / no record → we couldn't confirm it landed).
  if (!proven && NODE_VERIFIED_RETRY_TYPES.includes(tx.type)) {
    const verdict = await verifySendLanded(tx);
    if (verdict === 'landed') {
      // Completed as the landed catches complete a row (#1233). Only `completeSendTransaction`
      // relays a private send's note, and with no delivery recorded that relay never ran, so the
      // note the verified transaction's attempt recorded becomes the delivery target by the
      // reconciler's rule for a bound landing (#1473). An execute whose tail recorded nothing owes
      // the private notes that attempt's stamp read, as at the reconciler's landing.
      const completedAt = Math.floor(Date.now() / 1000);
      const verifiedId = tx.transactionId;
      const ofVerified = (entry: ISubmitEvidence): boolean =>
        verifiedId !== undefined &&
        entry.transactionId !== undefined &&
        normalizeHex(entry.transactionId) === normalizeHex(verifiedId);
      let target: string[] | undefined;
      let owesNotes = false;
      // A swap that holds no order opens the one its saved request names. Decoded before the write, which
      // cannot await the lock, and passed only while the fresh row still holds those bytes. A single-key swap saves no
      // request, so its order is the one the verified transaction's attempt recorded on its stamp.
      const decodedBytes = tx.requestBytes;
      const savedOrder =
        tx.type === 'swap' && swapOpensOrderFromRead(tx)
          ? await orderFromSavedRequest(decodedBytes, { includePrivate: isPrivateSwapOrder(tx) })
          : undefined;
      // Not `updateTransactionStatus`: its terminal guard rejects the Failed row
      // this function is defined over, so this branch used to throw rather than
      // complete and the guard's only success path never once worked.
      await completeVerifiedLandedTransaction(tx.id, fresh => {
        if (isSepoliaBurn(tx) && fresh.neverCommittedAt !== undefined)
          throw retryRefusal(new Error(TRANSACTION_BEING_CHECKED_RETRY_ERROR), 'verdict_busy');
        // `fresh` is the row this write stores. The landing is applied to it here, not returned, so the target is
        // recorded on the completed row and nothing assigned after it can overwrite a replaced target's relabel. An
        // execute's notes are read from the row as found, before the landed fields label one with a recipient
        // undelivered.
        const landedStamp = fresh.submitEvidence?.find(ofVerified);
        const executeDelivery = landedStamp && landedExecuteDeliveryValues(fresh, landedStamp);
        applyVerifiedLanding(
          fresh,
          { ...verifiedLandingRowFields(fresh), ...executeDelivery, completedAt },
          (sameRequestBytes(fresh.requestBytes, decodedBytes) ? savedOrder : undefined) ??
            submittedSwapOrder(fresh.submitEvidence, ofVerified)
        );
        target =
          verifiedId === undefined ? undefined : recordLandedDeliveryTarget(fresh, { boundTransactionId: verifiedId });
        owesNotes = (executeDelivery?.relayNoteIds?.length ?? 0) > 0;
        return {};
      });
      if (target !== undefined || owesNotes) countNoteDeliveryWrite();
      return undefined;
    }
    // Not provably landed. For a row that executed, `'unknown'` means "we could
    // not confirm", NOT "it did not land" - and for a guarded type a resubmit
    // would broadcast a SECOND send. This covers the row that HAS a
    // captured id the node has no record of, which the acknowledgeable refusal
    // below deliberately does not: an id proves the submit call was reached, so
    // there is nothing for the user to rule out from their balance.
    if (RESUBMIT_GUARDED_TYPES.includes(tx.type) && tx.transactionId !== undefined && isSubmitOutcomeUnknown(tx)) {
      throw retryRefusal(new Error(TRANSACTION_RETRY_UNSAFE_ERROR), 'unsafe_retry');
    }
  }

  // A send, swap or bridged-send is refused while a submit cannot be ruled out, whether it rebuilds its request or
  // reuses the note its `requestBytes` pin, since the node rejects a duplicate note only while the first copy is in
  // flight. The signals are a recorded crossing (`mayHaveSubmitted`, a live cancel) or the coarse reading that the row
  // left the queue at all. The coarse one also catches failures that were provably pre-submit, which is why the
  // refusal is acknowledgeable: the user can tell the two apart from their balance, and a refusal with no exit is what
  // makes people re-send by hand.
  const live =
    pipelineMayStillBeRunning(tx.cancelledInFlightAt) ||
    ((tx.type === 'execute' || tx.type === 'swap' || tx.type === 'bridged-send') && latestEndMayStillRun(tx));
  const guarded = RESUBMIT_GUARDED_TYPES.includes(tx.type) && tx.transactionId === undefined;
  const unsentProof = endedUnsent(tx);
  const resubmitInDoubt =
    guarded &&
    (proven ||
      tx.mayHaveSubmitted === true ||
      live ||
      (isSubmitOutcomeUnknown(tx) && !unsentProof) ||
      // A prior Retry may have cleared both flags while keeping the original note and its crossing.
      (isSepoliaBurn(tx) && (hasPendingBridgeSubmit(tx) || isOutcomeUnconfirmed(tx))));
  const executeInDoubt = tx.type === 'execute' && !listsNullifier(tx) && (proven || executeMayHaveSubmitted(tx));

  // An acknowledgement can rule out the past, not the future: while a cancelled or abandoned run may still submit,
  // even a proven row waits.
  if ((resubmitInDoubt || executeInDoubt) && live) {
    throw retryRefusal(new UnverifiableSendRetryError(livenessCopy(tx.type, proven)), 'retry_run_active');
  }
  // Bytes in doubt are replayed as they are, so the user's word cannot rule out what the node can: a note they create
  // that is already on chain. No answer replays nothing, since the replay needs the same node.
  if (!proven && resubmitInDoubt && tx.requestBytes !== undefined && (await completedFromPinnedNotes(tx, baseline))) {
    return undefined;
  }
  if (!proven) refuseUncertainSepoliaRetry(tx);
  let clearFlags = proven;
  if (!proven && (resubmitInDoubt || executeInDoubt)) {
    const attemptId = tx.attemptId ?? null;
    if (acknowledged === undefined || acknowledged.attemptId !== attemptId) {
      // The copy only: the check may have just ended the reconciler's interest (an 'unresolvable' verdict), and the
      // refusal must not say the wallet is still checking a row whose hint says it is not.
      const asLeft = checked ? ((await Repo.transactions.where({ id: tx.id }).first()) ?? tx) : tx;
      throw retryRefusal(
        new UnverifiableSendRetryError(acknowledgeableCopy(asLeft, nowSeconds()), attemptId),
        'retry_ack_required'
      );
    }
    clearFlags = true;
  }
  // An acknowledged execute replays the same bytes, so a note they create, or one its approval recorded (the only
  // notes signing lets it create), already on chain means a run created it: the user's word cannot rule that out. Asked
  // only here, behind the acknowledgement, so the refusal above takes no lock and reads no node, and a request that
  // names no note keeps the user's word (#1081). Bytes that declare a note under another account never run as this
  // one, and an older wallet saved such a dApp request when its approval run failed, so the check refuses them before
  // any read; it counts only a copy this account created, and refuses on node metadata that contradicts a note's id.
  if (!proven && executeInDoubt && tx.requestBytes !== undefined && (await completedFromPinnedNotes(tx, baseline))) {
    return undefined;
  }
  // Read off the pre-reset row: the requeue write clears `stage`.
  return { failedStage: tx.stage, clearFlags, proven, endedUnsent: unsentProof, baseline };
};

type PinnedLandingWrite = 'written' | 'declined' | 'claimed';

/**
 * Complete a row whose pinned note the node holds, as the reconciler's note landing completes one: in one write that
 * declines once the row moved from what Retry judged (its status, stage, evidence or bytes), and that re-reads the
 * account's rows, since another attempt naming that note may be the one that created it. A swap opens the order its
 * pinned note names when the row holds none ({@link applyVerifiedLanding}), with its expiry anchored at `landedAt`,
 * the including block's time; without it at now, which is later and so never cancels the order early. An execute
 * whose tail recorded nothing owes the private notes every attempt that can have created the pinned note read
 * ({@link landedNoteStamp}), as at the reconciler's note landing ({@link landedExecuteDeliveryValues}), a delivery write
 * counted once it commits.
 */
const writePinnedLanding = async (
  tx: ITransaction,
  baseline: string,
  pinned: Extract<PinnedReplayCheck, { kind: 'committed' }>,
  landedAt: number | undefined
): Promise<PinnedLandingWrite> => {
  const outcome = await Repo.db.transaction(
    'rw',
    Repo.transactions,
    async (): Promise<{ write: PinnedLandingWrite; landed?: ITransaction; target?: string[]; owesNotes?: boolean }> => {
      const fresh = await Repo.transactions.where({ id: tx.id }).first();
      if (
        fresh === undefined ||
        (fresh.status !== ITransactionStatus.Failed && fresh.status !== ITransactionStatus.Unconfirmed) ||
        fresh.stage !== tx.stage ||
        (isSepoliaBurn(tx) && fresh.neverCommittedAt !== undefined) ||
        evidenceKey(fresh.submitEvidence) !== baseline ||
        !sameRequestBytes(fresh.requestBytes, tx.requestBytes)
      ) {
        return { write: 'declined' };
      }
      if (noteClaimedElsewhere(fresh, pinned.noteId, await accountRowsOf(fresh))) return { write: 'claimed' };
      // Read from the row as found, before the landed fields label an execute undelivered. The pinned check cannot
      // say which attempt created the note, so only what every attempt that can have created it read.
      const notePin = { noteId: pinned.noteId, block: pinned.block };
      const landedStamp = landedNoteStamp(fresh, notePin);
      const executeDelivery = landedStamp && landedExecuteDeliveryValues(fresh, landedStamp);
      applyVerifiedLanding(
        fresh,
        { ...verifiedLandingRowFields(fresh), ...executeDelivery, completedAt: landedAt ?? nowSeconds() },
        pinned.order
      );
      const target = recordLandedDeliveryTarget(fresh, { proof: { kind: 'note', ...notePin } });
      // Never an execute's root: the delivery sweep reads root notes as owed to the recipient, public ones and all, and
      // these were found on the node, never put in this client's store to relay.
      if (fresh.type !== 'execute' && storedNoteIds(fresh.outputNoteIds).length === 0) {
        fresh.outputNoteIds = pinned.noteIds;
      }
      await Repo.transactions.put(fresh);
      return {
        write: 'written',
        landed: fresh,
        target,
        owesNotes: (executeDelivery?.relayNoteIds?.length ?? 0) > 0
      };
    }
  );
  if (outcome.target !== undefined || outcome.owesNotes === true) countNoteDeliveryWrite();
  if (outcome.landed !== undefined) reportVerifiedLanding(outcome.landed);
  return outcome.write;
};

type RequeueWrite = 'written' | 'declined' | 'evidence-changed';

/**
 * Step 6, one Dexie write that also takes the flag clear (once a separate write). Today's guard, widened to
 * Unconfirmed, plus the entries' evidence against what Retry judged and wrote: pipeline stamps stay outside the lock,
 * so a stamp that lands after the judging read counts as a change.
 */
const writeRequeue = async (txId: string, plan: RequeuePlan, feeContext?: ClaimFeeContext): Promise<RequeueWrite> =>
  Repo.db.transaction('rw', Repo.transactions, async (): Promise<RequeueWrite> => {
    const live = await Repo.transactions.where({ id: txId }).first();
    if (
      live === undefined ||
      (live.status !== ITransactionStatus.Failed && live.status !== ITransactionStatus.Unconfirmed) ||
      live.stage !== plan.failedStage
    ) {
      return 'declined';
    }
    if (evidenceKey(live.submitEvidence) !== plan.baseline) return 'evidence-changed';
    // A crossing flag may arrive during the node reads without changing the evidence array.
    refuseUncertainSepoliaRetry(live);
    // A legacy burn can be reconciled, but cannot start again without a new review. Requeue would
    // erase its definitive verdict or pre-submit stop, making the old request look uncertain again.
    if (isSepoliaBurn(live) && !bridgeOperationOf(live)?.sepoliaBurn)
      throw retryRefusal(new Error(getMessage('withdrawalRecoveryUnavailable')), 'not_retryable');
    let decision: ReturnType<typeof claimFeeDecisions>[number] | undefined;
    if (live.type === 'consume' && feeContext !== undefined) {
      const ahead = await getClaimFeeAhead(live.accountId, txId);
      [decision] = claimFeeDecisions(
        [persistedClaimFeeNotes(live)],
        ahead,
        feeContext.vaultFeeAsset,
        feeContext.nativeAssetId,
        feeContext.verificationBaseFee
      );
      // Throw before modify: Dexie must preserve the refusal class and every field of the failed row.
      if (decision?.shortfall) throw new ClaimFeeRefusedError();
    }
    let result: RequeueWrite = 'declined';
    await Repo.transactions.where({ id: txId }).modify((dbTx: ITransaction) => {
      // Re-checked against what the plan was made from: a write outside the verdict lock (a completion, a pipeline's
      // stamp) can move the row after Retry read it. `false`, so Dexie skips the put rather than re-writing the
      // unchanged clone.
      if (
        (dbTx.status !== ITransactionStatus.Failed && dbTx.status !== ITransactionStatus.Unconfirmed) ||
        dbTx.stage !== plan.failedStage
      ) {
        return false;
      }
      if (evidenceKey(dbTx.submitEvidence) !== plan.baseline) {
        result = 'evidence-changed';
        return false;
      }
      const dbEndedUnsent = plan.endedUnsent && endedUnsent(dbTx);
      // Cleared first, so the send branch below reads them as it always has. An acknowledgement keeps the crossing
      // that pins a send's bytes; only a proven row's attempts are dead enough to rebuild them.
      if (plan.clearFlags) {
        if (plan.proven || dbTx.type !== 'send' || dbTx.requestBytes === undefined) {
          dbTx.mayHaveSubmitted = undefined;
          if (dbTx.submitEvidence !== undefined) {
            dbTx.submitEvidence = dbTx.submitEvidence.map(({ raisedFlag: _staleFlag, ...entry }) => entry);
          }
        }
        dbTx.cancelledInFlightAt = undefined;
      }
      dbTx.status = ITransactionStatus.Queued;
      if (decision !== undefined) {
        dbTx.feeAdmission = decision.admission;
        dbTx.feeBalanceUnknownReason =
          decision.admission === 'balance_unknown' ? (feeContext?.balanceUnknownReason ?? 'unavailable') : undefined;
      }
      dbTx.firstInitiatedAt ??= dbTx.initiatedAt;
      dbTx.initiatedAt = Math.floor(Date.now() / 1000);
      // Re-stamped with the timestamp, not left at the original. `initiatedAt` is
      // whole SECONDS, so the processing loop breaks ties on `queuedSeq` - and a
      // requeued row keeping its old (smaller) sequence would sort AHEAD of a
      // transaction queued in the same second, which is the opposite of the FIFO
      // order the tie-break exists to impose.
      dbTx.queuedSeq = nextQueuedSeq();
      dbTx.processingStartedAt = undefined;
      dbTx.attemptId = undefined;
      dbTx.preSubmitKill = undefined;
      delete dbTx.failureDiagnostics;
      dbTx.completedAt = undefined;
      dbTx.stage = undefined;
      // Clear the stage stamps with the stage. `setTransactionStage` is
      // first-entry-wins (#524), so leaving the FAILED attempt's boundaries behind
      // would make the retried attempt's steps render that attempt's durations -
      // and only `complete` would be re-stamped. This matters now that the retry
      // footer (#483) is reachable at all: #507 removed the receipt auto-close, so
      // a failed receipt stays up until the user acts on it.
      dbTx.stageTimestamps = undefined;
      dbTx.nextEligibleAt = undefined;
      // A deliberate retry earns a fresh unauthorized-retry budget. Carrying the
      // spent deadline over would make the new attempt terminal on its FIRST
      // unauthorized failure, so a row that had exhausted its budget would behave
      // worse under Retry than an identical send the user initiated from scratch.
      dbTx.unauthorizedRetryUntil = undefined;
      // And a fresh Guardian-history check window for a multi-device claim retry.
      dbTx.claimedElsewhereCheckUntil = undefined;
      // And a fresh guardian backoff: the retry's first requeue waits its arm's base cooldown, not one the failed
      // attempts had doubled (#1223).
      dbTx.requeueStreak = undefined;
      dbTx.lastDeferral = undefined;
      dbTx.backpressureReason = undefined;
      dbTx.deferralCount = undefined;
      dbTx.deferralAt = undefined;
      dbTx.deferralSeq = undefined;
      dbTx.queueSighting = undefined;
      dbTx.queueSightingAt = undefined;
      dbTx.queueSightingSeq = undefined;
      dbTx.headOfLineType = undefined;
      dbTx.headOfLineStatus = undefined;
      dbTx.headOfLineStage = undefined;
      dbTx.preflightSync = undefined;
      dbTx.preflightSyncErrorClass = undefined;
      dbTx.preflightSyncAt = undefined;
      dbTx.preflightSyncSeq = undefined;
      // And the Guardian-busy mark, so the retried row does not open on a wait it is not in (#312).
      dbTx.guardianBusy = undefined;
      dbTx.error = undefined;
      dbTx.rawError = undefined;
      dbTx.displayMessage = undefined;
      dbTx.displayIcon = ICON_BY_TYPE[dbTx.type];
      // The safe marker belongs to the attempts it judged; the evidence stays, so an earlier attempt can still land.
      dbTx.neverCommittedAt = undefined;
      // The order a proven-dead attempt's landing held goes too, so it never opens on a later attempt's landing. An
      // unproven attempt can still land, and keeps it.
      if (plan.proven && dbTx.type === 'swap' && dbTx.extraInputs?.landedOrder !== undefined) {
        const { landedOrder: _deadAttempt, ...extraInputs } = dbTx.extraInputs;
        dbTx.extraInputs = extraInputs;
      }
      // A proven row's attempts are all dead, and an unsent freshness stop never reached submit, so its send bytes
      // may be rebuilt like a pre-submit failure's.
      const failedPreSubmit =
        plan.proven || dbEndedUnsent || (plan.failedStage !== undefined && PRE_SUBMIT_STAGES.has(plan.failedStage));
      // A `send` row's cached bytes only exist for a GUARDIAN recallable send
      // (`ensureGuardianRecallableSendRequestBytes`) - the non-guardian path
      // rebuilds its request on every call and never reads `requestBytes`. Those
      // bytes froze an absolute reclaim height and the outgoing asset as built at
      // first attempt, so a retry has to rebuild them to stand any chance of
      // succeeding. But they also pin the note id, which is what lets the node
      // reject a duplicate while the first copy is in flight - hence the gate; see
      // `PRE_SUBMIT_STAGES` for what the stage does and does not prove.
      //
      // No other requeueable type may be cleared, whatever its stage. A swap's
      // bytes must be reused byte-identically (the PSWAP flow requires it). A
      // `bridged-send` carries a pre-built note whose attachment this builder
      // cannot reproduce - the Epoch mandate binding, or the AggLayer B2AGG
      // destination - and behind an Epoch row the intent is already spent, so the
      // answer for a broken one is a new intent, not a fresh note.
      //
      // Scoped to `send` on both arms because `send` is the only type whose bytes
      // this gate can drop. A swap or bridged-send keeps its bytes whatever the
      // flag says, and its leaf records its own crossing, so a flag written here
      // from the stage alone would protect nothing and could refuse a later
      // Retry that the row's own evidence clears.
      if (dbTx.type === 'send') {
        // Read off the LIVE row rather than the snapshot taken at the top of this
        // function: `verifySendLanded` above makes a network round trip, and
        // `markMayHaveSubmitted` writes that field and nothing else, so a crossing
        // recorded during that window sails through the status/stage re-check
        // untouched. Deciding from the snapshot would clear the bytes of a send
        // that had just broadcast. IndexedDB serializes the two writes, so by the
        // time this callback runs the flag is committed and visible.
        const submitPossible =
          dbTx.mayHaveSubmitted === true || pipelineMayStillBeRunning(dbTx.cancelledInFlightAt) || !failedPreSubmit;

        if (!submitPossible) {
          dbTx.requestBytes = undefined;
        } else if (dbTx.requestBytes !== undefined && !failedPreSubmit) {
          // Persist the STAGE's verdict before the stage is forgotten, so the next
          // failure - which may land early and look pre-submit - still keeps these
          // bytes. Two conditions, and both are load-bearing:
          //
          //   - only when bytes EXIST. The flag's whole job is to protect them,
          //     and `mayHaveSubmitted` is permanent. Writing it to a byteless row
          //     protects nothing and instead manufactures a crossing that never
          //     happened, which the refusal above then reads as fact: a plain send
          //     is never stage-narrowed (its pipeline stamps 'sending' once, at
          //     pickup, and that is deliberately not pre-submit), so EVERY plain
          //     send would earn the flag on its first requeue and be refused on
          //     its second - the vault-slot failure this release fixes included.
          //     Nothing is lost by the scoping: bytes are persisted to the row
          //     before they are ever submitted (`ensureGuardianRecallableSend-
          //     RequestBytes`), so a byteless attempt provably never broadcast.
          //   - only from the STAGE. A live `cancelledInFlightAt` also makes a
          //     submit possible, but it says "we don't know YET" and expires
          //     saying so (see its docstring); it also survives the reset below on
          //     its own, so it needs no persisting. Promoting it here would freeze
          //     an unresolved maybe into a permanent yes and pin the request -
          //     with it the frozen absolute reclaim height - for good, which is
          //     the bricking this field was split in two to avoid.
          dbTx.mayHaveSubmitted = true;
        }
      }
      result = 'written';
      return undefined;
    });
    return result;
  });

/** Steps 1 to 6 under the row's verdict lock, judged at most twice. */
const retryUnderVerdictLock = async (txId: string, options: RetryOptions): Promise<void> => {
  let acknowledged = options.acknowledged;
  for (let judging = 0; judging < 2; judging += 1) {
    const tx = await Repo.transactions.where({ id: txId }).first();
    if (!tx) throw retryRefusal(new Error(`Transaction ${txId} not found`), 'row_missing');
    const plan = await planRequeue(tx, acknowledged);
    if (plan === undefined) return;
    const feeContext = tx.type === 'consume' ? await readClaimFeeContext(tx.accountId) : undefined;
    if ((await writeRequeue(txId, plan, feeContext)) !== 'evidence-changed') return;
    // The evidence the user answered for has changed: judge the fresh row once more, without their word.
    acknowledged = undefined;
  }
  throw retryRefusal(new Error(TRANSACTION_BEING_CHECKED_RETRY_ERROR), 'verdict_busy');
};

/**
 * Retry a Failed or Unconfirmed row by resetting it to Queued (#1081). The whole call runs under the row's verdict
 * lock, so no reconciler pass judges or writes the row between Retry's read and its write, and a second Retry runs
 * after the first and reads its result. It waits at most `RETRY_VERDICT_WAIT_MS` for a pass. It never abandons a
 * Guardian candidate: it runs in the UI realm, which on the extension holds no Guardian service.
 */
export const requeueFailedTransaction = async (txId: string, options: RetryOptions = {}): Promise<void> => {
  const turn = await inVerdictTurn(txId, () => retryUnderVerdictLock(txId, options), {
    waitMs: RETRY_VERDICT_WAIT_MS
  });
  if (!turn.ran) throw retryRefusal(new Error(TRANSACTION_BEING_CHECKED_RETRY_ERROR), 'verdict_busy');
};

// NOTE: a failed `consume` of a bridged-in (EVM → Miden) note IS retryable via
// `requeueFailedTransaction` - the Miden-side claim is ours to re-run. What the
// wallet cannot replay are EVM-side failures (a reverted source tx, or a rejected
// Epoch intent). A rejected Epoch intent DOES leave a Failed Miden row - either the
// bridged-send row failed on its own and `bridgeEpochSend` threw, or
// `markBridgedSendFailed` demoted an already-Completed row after the allocator
// rejected the intent. That row is exactly the case `isRequeueableTransaction`
// excludes above: its collateral note is (or would be) on chain with no intent
// behind it, so it is reported Failed and left to reclaim at its recall height.

/** Retries the saved delivery, or a source withdrawal proven not to have been sent. */
export const retryEarnWithdrawReceive = async (txId: string): Promise<void> => {
  const tx = await Repo.transactions.where({ id: txId }).first();
  if (!tx || tx.type !== 'earn-withdraw') throw new Error(`Transaction ${txId} is not an earn-withdraw`);
  // Same rule as `isRequeueableTransaction`, and it matters more here: resubmit
  // signs EVM operations with the vault key using this row's own `evmOwner`,
  // `marketUid` and `sourceAmount`. An earn-withdraw row is born `Completed`
  // with its lifecycle in `extraInputs.phase`, so import leaves its status
  // untouched - the flag is the only thing marking it as not-ours.
  if (tx.restoredFromBackup) {
    throw new Error(`Transaction ${txId} was restored from a backup and cannot be resubmitted`);
  }
  if (!earnWithdrawalRetryKind(tx)) return;

  // Dynamic import: lib/epoch statically imports lib/miden/activity, which
  // re-exports this module, so the domain service is loaded only on Retry.
  const { retryEarnWithdrawal } = await import('lib/epoch');
  await retryEarnWithdrawal(txId);
};

function retryRefusal(error: Error, reason: PendingRetryReason): Error {
  annotatePendingRetry(error, reason);
  return error;
}
