import { ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { carriesIndefiniteSubmitOutcome, isApplyAfterSubmitError } from 'lib/miden/sdk/sdk-error-code';
import {
  SUBMIT_UNKNOWN_OUTCOME_STATUSES,
  submitGrpcFailure,
  type SubmitGrpcFailure
} from 'lib/telemetry/transaction-failure';
import type { SubmissionFeedbackBranch, UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';

import {
  hasUnresolvedAttempt,
  isAccountBlockedError,
  isOutcomeUnconfirmed,
  isUserCancelledTransaction,
  REMOTE_PROVER_FAILED_ERROR,
  TRANSACTION_ENGINE_RECOVERED_ERROR,
  TRANSACTION_INTERRUPTED_ERROR,
  TRANSACTION_INTERRUPTED_ON_STARTUP,
  TRANSACTION_STUCK_ERROR
} from './constants';
import { awaitingVerdict, isUnresolvedEntry, keptCandidateHoldUntil, nowSeconds } from './verdict-rules';

export type SubmissionFeedbackKind = 'rejected' | 'interrupted' | 'unanswered' | 'guardianHold';

export type SubmissionMessageKey =
  | 'submissionRejectedByNetwork'
  | 'submissionRejectedByGuardian'
  | 'submissionBlockedByIssuer'
  | 'submissionHeldByGuardian'
  | 'submissionProvenHeldByGuardian'
  | 'submissionInterrupted'
  | 'submissionUnanswered';

export interface SubmissionFeedback {
  errorDiagnostics?: UiEvidenceInput;
  submissionFeedbackBranch?: SubmissionFeedbackBranch;
  kind: SubmissionFeedbackKind;
  messageKey: SubmissionMessageKey;
  /** A sentence the row already stored, shown in place of the category line. */
  rowCopy?: string;
  /** The stored client, RPC, or Guardian text, for the existing full-error disclosure. */
  details?: string;
}

type FeedbackRow = Pick<
  ITransaction,
  'status' | 'stage' | 'error' | 'rawError' | 'preSubmitStop' | 'submitEvidence' | 'mayHaveSubmitted'
>;

const isSettledPreSubmitStop = (row: FeedbackRow): boolean =>
  row.preSubmitStop === true &&
  !(row.submitEvidence ?? []).some(isUnresolvedEntry) &&
  !(row.mayHaveSubmitted === true && !row.submitEvidence?.length);

const NETWORK_DROP =
  /failed to fetch|load failed|networkerror|network error|connection refused|connection reset|econnreset|err_internet_disconnected|\boffline\b/i;

const UNKNOWN_OUTCOME: ReadonlySet<string> = new Set(SUBMIT_UNKNOWN_OUTCOME_STATUSES);

// Telemetry's submit-request extraction and gRPC table, so the miden-client prefixes are listed once.
const grpcKind = (
  text: string
): { kind: 'refused' | 'unknown' | 'pre-submit'; failure: SubmitGrpcFailure } | undefined => {
  const failure = submitGrpcFailure(text);
  if (failure === undefined) return undefined;
  if (failure.endpoint === 'get_transaction_encryption_key' && UNKNOWN_OUTCOME.has(failure.status)) {
    return { kind: 'pre-submit', failure };
  }
  return { kind: UNKNOWN_OUTCOME.has(failure.status) ? 'unknown' : 'refused', failure };
};

const guardianKind = (text: string): 'rejected' | 'unanswered' | undefined => {
  const status = /GUARDIAN HTTP error (\d{3})/.exec(text)?.[1];
  if (status === undefined) {
    return /Guardian request to \S+ timed out after \d+ ms/.test(text) ? 'unanswered' : undefined;
  }
  const code = Number(status);
  if (code === 408 || code === 409 || code >= 500) return 'unanswered';
  if (code >= 400) return 'rejected';
  return 'unanswered';
};

const isNoAnswer = (text: string): boolean =>
  text === TRANSACTION_STUCK_ERROR ||
  text === TRANSACTION_INTERRUPTED_ERROR ||
  text === TRANSACTION_INTERRUPTED_ON_STARTUP ||
  text === TRANSACTION_ENGINE_RECOVERED_ERROR ||
  carriesIndefiniteSubmitOutcome(text) ||
  /timed out|timeout|deadline exceeded/i.test(text);

const pack = (kind: SubmissionFeedbackKind, messageKey: SubmissionMessageKey, raw: string): SubmissionFeedback => ({
  kind,
  messageKey,
  ...(raw !== '' ? { details: raw } : {})
});

/**
 * Copy for a consume that already finished its submit attempt. An in-progress row stays on the
 * existing spinner: the wait is the request deadline the client, RPC, or Guardian already uses.
 * A completed row, including one whose local apply failed after the node accepted it, stays on
 * the success path. Checking this never submits, and it never starts a timer of its own.
 */
export function submissionFeedback(row: FeedbackRow | undefined): SubmissionFeedback | undefined {
  if (row === undefined) return undefined;
  if (row.status !== ITransactionStatus.Failed && row.status !== ITransactionStatus.Unconfirmed) return undefined;
  if (isUserCancelledTransaction(row.error) || isUserCancelledTransaction(row.rawError)) return undefined;
  if (isApplyAfterSubmitError(row.rawError ?? row.error)) return undefined;
  if (isSettledPreSubmitStop(row)) return undefined;

  const raw = (row.rawError ?? row.error ?? '').trim();
  const display = (row.error ?? raw).trim();
  const prose = `${raw}\n${display}`;
  const classified = grpcKind(raw) ?? (raw === display ? undefined : grpcKind(display));
  const guardian = guardianKind(raw) ?? (raw === display ? undefined : guardianKind(display));

  // A proving failure keeps its existing sentence. At submit, that sentence would claim no funds
  // moved, which this screen cannot know.
  if (display === REMOTE_PROVER_FAILED_ERROR || raw === REMOTE_PROVER_FAILED_ERROR) {
    return row.stage === 'submitting'
      ? { ...pack('unanswered', 'submissionUnanswered', raw), submissionFeedbackBranch: 'prover_at_submit' }
      : undefined;
  }
  // Ahead of the generic refusal: the node's answer can carry this code, and the issuer's block is the cause.
  if (isAccountBlockedError(prose)) return pack('rejected', 'submissionBlockedByIssuer', raw);
  if (guardian === 'rejected') return pack('rejected', 'submissionRejectedByGuardian', raw);
  if (guardian === 'unanswered')
    return { ...pack('unanswered', 'submissionUnanswered', raw), submissionFeedbackBranch: 'guardian_unanswered' };
  if (classified !== undefined && classified.kind === 'refused') {
    return {
      ...pack('rejected', 'submissionRejectedByNetwork', raw),
      errorDiagnostics: {
        kind: 'submission_rejected',
        submissionRejectedEndpoint: classified.failure.endpoint,
        submissionRejectedStatus: classified.failure.status
      }
    };
  }
  if (classified !== undefined && classified.kind === 'unknown')
    return { ...pack('unanswered', 'submissionUnanswered', raw), submissionFeedbackBranch: 'grpc_unknown' };
  if (classified !== undefined && classified.kind === 'pre-submit') return undefined;

  const dropped = NETWORK_DROP.test(prose);
  const noAnswer = isNoAnswer(raw) || isNoAnswer(display);
  if (dropped && (row.stage === 'submitting' || /failed to submit /i.test(prose))) {
    return pack('interrupted', 'submissionInterrupted', raw);
  }
  if (noAnswer && (row.stage === 'submitting' || carriesIndefiniteSubmitOutcome(prose))) {
    return { ...pack('unanswered', 'submissionUnanswered', raw), submissionFeedbackBranch: 'no_answer' };
  }
  // An error no category recognizes gets no verdict: the row keeps its existing failed or not-confirmed copy.
  return undefined;
}

type FinishedRow = FeedbackRow &
  Parameters<typeof isOutcomeUnconfirmed>[0] &
  Pick<ITransaction, 'restoredFromBackup' | 'restoredOutcomeUnconfirmed'>;

// The rotation gate reads these through `isUnconfirmedFailure`, which decides whether it offers its key-pair exit, so
// Activity reads them by that rule, whatever text they stored.
const readByRotationGate = (row: FinishedRow): boolean =>
  row.type === 'replace-hot-key' || row.rotationFunding === true;

/**
 * Whether a finished row reads Not confirmed, the one rule every surface shares (#2060). A row the node proved never
 * committed and a rotation row follow the outcome rule, whatever text they stored. Otherwise a stored timeout, drop or
 * missing answer does, including on a Failed row. A stored refusal does while the reconciler still judges the row: a
 * refusal past the crossing cannot be told from a lost answer, which is why the leaf keeps its candidate, so only a
 * verdict can rule the attempt dead. With nothing left to judge the refusal is the row's outcome, whatever the node
 * said.
 */
export function readsAsNotConfirmed(row: FinishedRow, nowSec: number = nowSeconds()): boolean {
  if (row.restoredFromBackup && row.restoredOutcomeUnconfirmed === true) return true;
  const feedback = submissionFeedback(row);
  if (feedback === undefined || row.neverCommittedAt !== undefined || readByRotationGate(row)) {
    return isOutcomeUnconfirmed(row);
  }
  return feedback.kind !== 'rejected' || (hasUnresolvedAttempt(row) && awaitingVerdict(row, nowSec));
}

/**
 * What a surface may say about a finished row's outcome (#2060): the stored outcome only where the row's reading agrees
 * with it. While the Guardian holds the candidate a retry would meet, the row says that instead, since its refusal, a
 * proven row's "safe to retry" and a claim card's Retry hint would all invite a Retry the hold refuses. The exception
 * is a row that reads Not confirmed while the reconciler still judges it: that row keeps its reading until the verdict.
 */
export function shownSubmissionFeedback(
  row: FinishedRow,
  nowSec: number = nowSeconds()
): SubmissionFeedback | undefined {
  if (row.status !== ITransactionStatus.Failed && row.status !== ITransactionStatus.Unconfirmed) return undefined;
  const feedback = submissionFeedback(row);
  const refused = feedback?.kind === 'rejected';
  const notConfirmed = readsAsNotConfirmed(row, nowSec);
  if (!(notConfirmed && awaitingVerdict(row, nowSec)) && keptCandidateHoldUntil(row, nowSec) !== undefined) {
    const details = feedback?.details ?? row.rawError;
    return {
      kind: 'guardianHold',
      messageKey: row.neverCommittedAt === undefined ? 'submissionHeldByGuardian' : 'submissionProvenHeldByGuardian',
      ...(details === undefined ? {} : { details })
    };
  }
  if (notConfirmed) return refused ? undefined : feedback;
  return refused ? feedback : undefined;
}
