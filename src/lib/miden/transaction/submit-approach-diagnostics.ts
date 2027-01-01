import {
  hiddenMsBetween,
  isBackgroundTimeTrackingInstalled,
  wasRecordingHiddenTimeAt
} from 'lib/mobile/background-time';
import { isMobile } from 'lib/platform';
import { safeOwnDiagnosticData } from 'lib/telemetry/closed-root-diagnostics';
import type {
  PreSubmitDominantPhase,
  PreSubmitElapsedBucket,
  ProofWindowBucket,
  QueueHiddenBucket,
  TerminalReportDiagnostics
} from 'lib/telemetry/terminal-report-diagnostics';

import type { ITransaction } from '../db/types';

/** How much of `span` was hidden; both numbers in one unit. */
export const hiddenShareBucket = (hidden: number, span: number): QueueHiddenBucket => {
  if (!Number.isFinite(hidden) || hidden < 0) return 'unavailable';
  if (hidden === 0) return 'none';
  return hidden * 2 >= span ? 'half_or_more' : 'under_half';
};

/**
 * Hidden share of the way from the proposal to the submit stamp, the stretch a proof's short window has to survive. It
 * opens at the proposal stamp, else at local signing, as the progress screen's first step does.
 */
const hiddenSpanBucket = (startMs: number | undefined, endMs: number | undefined): QueueHiddenBucket => {
  if (!isMobile()) return 'not_measured';
  if (!isBackgroundTimeTrackingInstalled()) return 'unobserved';
  if (startMs === undefined || endMs === undefined) return 'unavailable';
  const spanMs = endMs - startMs;
  if (!Number.isFinite(spanMs) || spanMs <= 0) return 'unavailable';
  // Hidden intervals die with the run that kept them: a row judged after a relaunch would otherwise read `none`, the
  // opposite of what a killed app means.
  if (!wasRecordingHiddenTimeAt(startMs)) return 'unobserved';
  return hiddenShareBucket(hiddenMsBetween(startMs, endMs), spanMs);
};

export const submitApproachHiddenBucket = (row: ITransaction): QueueHiddenBucket => {
  const stamps = row.stageTimestamps;
  const startMs = stamps?.['creating-proposal'] ?? stamps?.['signing-locally'];
  const submittedAtMs = stamps?.submitting;
  return hiddenSpanBucket(startMs, submittedAtMs);
};

const currentEntry = (row: ITransaction) => row.submitEvidence?.find(({ attemptId }) => attemptId === row.attemptId);

/** Blocks this attempt's expiration allowed from its reference block. */
export const proofWindowBucket = (row: ITransaction): ProofWindowBucket => {
  const entry = currentEntry(row);
  const refBlock = entry?.refBlock;
  const expirationBlock = entry?.expirationBlock;
  if (refBlock === undefined || expirationBlock === undefined) return 'unavailable';
  const blocks = expirationBlock - refBlock;
  if (!Number.isFinite(blocks) || blocks <= 0) return 'unavailable';
  if (blocks < 30) return 'under_30_blocks';
  return blocks <= 180 ? '30_to_180_blocks' : 'over_180_blocks';
};

const SUBMIT_CROSSING_EVIDENCE_FIELDS = [
  'transactionId',
  'initialCommitment',
  'finalCommitment',
  'initialNonce',
  'outputNoteIds',
  'nullifiers',
  'refBlock',
  'refBlockCommitment',
  'expirationBlock'
] as const;

/** What the attempt's entry shows. An entry alone shows nothing: every end writes one, crossed or not. */
export const attemptSubmitCrossing = (row: ITransaction): 'crossed' | 'not_crossed' | 'unavailable' => {
  if (row.attemptId === undefined) return 'unavailable';
  const attempt = currentEntry(row);
  if (attempt === undefined) return 'unavailable';
  if (attempt.preSubmitEnd === true) return 'not_crossed';
  return attempt.source === 'stage' || SUBMIT_CROSSING_EVIDENCE_FIELDS.some(field => attempt[field] !== undefined)
    ? 'crossed'
    : 'unavailable';
};

// Either the entry or the stamp shows it, because an offscreen `submitting` stamp is fire-and-forget and may never
// arrive. The stamp precedes the call, so it never outweighs a proven pre-submit end.
const reachedSubmit = (row: ITransaction): boolean => {
  const crossing = attemptSubmitCrossing(row);
  return crossing === 'crossed' || (crossing === 'unavailable' && row.stageTimestamps?.submitting !== undefined);
};

/** What a report says about the way to this row's submit; nothing unless the row shows it reached one. */
export const submitApproach = (
  row: ITransaction
): Pick<TerminalReportDiagnostics, 'submitApproachHidden' | 'proofWindow'> =>
  reachedSubmit(row)
    ? { submitApproachHidden: submitApproachHiddenBucket(row), proofWindow: proofWindowBucket(row) }
    : {};

const validPositiveMs = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

const isPlainObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface PreSubmitBounds {
  startMs: number | undefined;
  executingMs: number | undefined;
  endMs: number | undefined;
}

const preSubmitApprovalBounds = (row: ITransaction, returnedAtMs: number): PreSubmitBounds => {
  try {
    const rawStamps = safeOwnDiagnosticData(row, 'stageTimestamps');
    const stamps = isPlainObject(rawStamps) ? rawStamps : undefined;
    const rawCreating = stamps === undefined ? undefined : safeOwnDiagnosticData(stamps, 'creating-proposal');
    const rawSigning = stamps === undefined ? undefined : safeOwnDiagnosticData(stamps, 'signing-locally');
    let rawStart: unknown = rawCreating !== undefined ? rawCreating : rawSigning;
    if (rawStart === undefined) {
      const rawCandidate = safeOwnDiagnosticData(row, 'guardianCandidate');
      const candidate = isPlainObject(rawCandidate) ? rawCandidate : undefined;
      const attemptId = safeOwnDiagnosticData(row, 'attemptId');
      if (
        candidate !== undefined &&
        typeof attemptId === 'string' &&
        attemptId.length > 0 &&
        safeOwnDiagnosticData(candidate, 'attemptId') === attemptId
      ) {
        rawStart = safeOwnDiagnosticData(candidate, 'proposedAt');
      }
    }
    const rawSubmitting = stamps === undefined ? undefined : safeOwnDiagnosticData(stamps, 'submitting');
    const rawEnd: unknown = rawSubmitting !== undefined ? rawSubmitting : returnedAtMs;
    const rawExecuting = stamps === undefined ? undefined : safeOwnDiagnosticData(stamps, 'executing');
    return {
      startMs: validPositiveMs(rawStart),
      executingMs: validPositiveMs(rawExecuting),
      endMs: validPositiveMs(rawEnd)
    };
  } catch {
    return { startMs: undefined, executingMs: undefined, endMs: undefined };
  }
};

// 540_000 ms aligns with the 180-block Guardian approval window at the 3 s estimated block cadence.
const elapsedBucketForBounds = ({ startMs, endMs }: PreSubmitBounds): PreSubmitElapsedBucket => {
  if (startMs === undefined || endMs === undefined) return 'unavailable';
  const spanMs = endMs - startMs;
  if (!Number.isFinite(spanMs) || spanMs <= 0) return 'unavailable';
  if (spanMs < 60_000) return 'under_1m';
  if (spanMs < 300_000) return '1m_to_5m';
  if (spanMs < 540_000) return '5m_to_9m';
  return spanMs < 900_000 ? '9m_to_15m' : 'over_15m';
};

const dominantPhaseForBounds = ({ startMs, executingMs, endMs }: PreSubmitBounds): PreSubmitDominantPhase => {
  if (startMs === undefined || executingMs === undefined || endMs === undefined) return 'unavailable';
  const beforeMs = executingMs - startMs;
  const afterMs = endMs - executingMs;
  if (!Number.isFinite(beforeMs) || !Number.isFinite(afterMs) || beforeMs < 0 || afterMs < 0) return 'unavailable';
  if (beforeMs + afterMs <= 0) return 'unavailable';
  return beforeMs >= afterMs ? 'before_executing' : 'executing_to_end';
};

const safeProofWindowBucket = (row: ITransaction): ProofWindowBucket => {
  const attemptId = safeOwnDiagnosticData(row, 'attemptId');
  if (typeof attemptId !== 'string' || attemptId.length === 0) return 'unavailable';
  const evidence = safeOwnDiagnosticData(row, 'submitEvidence');
  if (!Array.isArray(evidence)) return 'unavailable';
  const entry = evidence.find(item => isPlainObject(item) && safeOwnDiagnosticData(item, 'attemptId') === attemptId);
  if (!isPlainObject(entry)) return 'unavailable';
  const refBlock = safeOwnDiagnosticData(entry, 'refBlock');
  const expirationBlock = safeOwnDiagnosticData(entry, 'expirationBlock');
  if (typeof refBlock !== 'number' || typeof expirationBlock !== 'number') return 'unavailable';
  const blocks = expirationBlock - refBlock;
  if (!Number.isFinite(blocks) || blocks <= 0) return 'unavailable';
  if (blocks < 30) return 'under_30_blocks';
  return blocks <= 180 ? '30_to_180_blocks' : 'over_180_blocks';
};

/** Closed pre-submit timing, hidden-app, dominant-phase, and proof-window context for approval-expiry reports. */
export const preSubmitApprovalContext = (
  row: ITransaction,
  returnedAtMs: number,
  knownProofWindow?: ProofWindowBucket
): Pick<
  TerminalReportDiagnostics,
  'preSubmitElapsed' | 'preSubmitHidden' | 'preSubmitDominantPhase' | 'proofWindow'
> => {
  const bounds = preSubmitApprovalBounds(row, returnedAtMs);
  return {
    preSubmitElapsed: elapsedBucketForBounds(bounds),
    preSubmitHidden: hiddenSpanBucket(bounds.startMs, bounds.endMs),
    preSubmitDominantPhase: dominantPhaseForBounds(bounds),
    proofWindow: knownProofWindow ?? safeProofWindowBucket(row)
  };
};
