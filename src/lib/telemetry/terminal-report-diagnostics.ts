import type { ITransactionStage } from 'lib/miden/db/types';
import {
  QUEUE_ADMISSION_OBSERVATIONS,
  QUEUE_LOOP_IDLE_REASONS,
  QUEUE_SIGHTINGS,
  type QueueAdmissionObservation,
  type QueueLoopIdleReason,
  type QueueSighting
} from 'lib/miden/transaction/queue-admission-diagnostics';

import { rootDiagnosticStore, safeOwnDiagnosticData } from './closed-root-diagnostics';
import {
  REAP_AGE_BUCKETS,
  REAP_FURTHEST_STAGES,
  REAP_GUARDIAN_CANDIDATES,
  REAP_MAY_HAVE_SUBMITTED,
  REAP_START_RELATIONS,
  REAP_TRIGGERS,
  type ReapAgeBucket,
  type ReapFurthestStage,
  type ReapGuardianCandidate,
  type ReapMayHaveSubmitted,
  type ReapStartRelation,
  type ReapTrigger
} from './reap-start-diagnostics';
import { PREFLIGHT_SYNC_ERROR_CLASSES, type PreflightSyncErrorClass } from './state-conflict-diagnostics';
import { TRANSACTION_OPERATIONS } from './transaction-operation';
export { QUEUE_LOOP_IDLE_REASONS };
export type { QueueLoopIdleReason };
export const PREFLIGHT_SYNC_REPORTS = ['not_entered', 'entered', 'returned', 'threw'] as const;
export type PreflightSyncReport = (typeof PREFLIGHT_SYNC_REPORTS)[number];
export const BACKPRESSURE_REASONS = [
  'prior_candidate_settling',
  'conflict_pending_delta',
  'conflict_pending_proposal',
  'http_409_unclassified',
  'claim_history_pending',
  'unavailable'
] as const;
export type BackpressureReason = (typeof BACKPRESSURE_REASONS)[number];
export const CANDIDATE_ABANDON_OUTCOMES = [
  'no_prior_candidate',
  'abandon_not_marked',
  'abandon_window_expired',
  'abandon_failed',
  'abandon_succeeded',
  'other_endpoint',
  'unavailable'
] as const;
export type CandidateAbandonOutcome = (typeof CANDIDATE_ABANDON_OUTCOMES)[number];
export const DEFERRAL_COUNT_MAX_STORED = 10;
export const DEFERRAL_COUNT_BUCKETS = ['1', '2_to_3', '4_to_9', '10_or_more', 'unavailable'] as const;
export type DeferralCountBucket = (typeof DEFERRAL_COUNT_BUCKETS)[number];
export const HEAD_OF_LINE_TYPES = [...TRANSACTION_OPERATIONS, 'none', 'unavailable'] as const;
export type HeadOfLineType = (typeof HEAD_OF_LINE_TYPES)[number];
export const HEAD_OF_LINE_STATUSES = ['queued', 'generating', 'none', 'unavailable'] as const;
export type HeadOfLineStatus = (typeof HEAD_OF_LINE_STATUSES)[number];
const HEAD_OF_LINE_STAGE_RECORD = {
  syncing: 'syncing',
  sending: 'sending',
  'creating-proposal': 'creating_proposal',
  'signing-proposal': 'signing_proposal',
  'signing-locally': 'signing_locally',
  executing: 'executing',
  proving: 'proving',
  submitting: 'submitting',
  confirming: 'confirming',
  'registering-guardian': 'registering_guardian',
  delivering: 'delivering',
  'guardian-syncing': 'guardian_syncing',
  'guardian-synced': 'guardian_synced',
  complete: 'complete'
} as const satisfies Record<ITransactionStage, string>;
type MappedHeadOfLineStage = (typeof HEAD_OF_LINE_STAGE_RECORD)[ITransactionStage];
export const HEAD_OF_LINE_STAGES: readonly (MappedHeadOfLineStage | 'none' | 'unknown' | 'unavailable')[] = [
  ...new Set(Object.values(HEAD_OF_LINE_STAGE_RECORD)),
  'none',
  'unknown',
  'unavailable'
];
export type HeadOfLineStage = (typeof HEAD_OF_LINE_STAGES)[number];
export const HEAD_OF_LINE_AGE_BUCKETS = [
  'under_30m',
  '30m_to_1h',
  '1h_to_6h',
  '6h_to_24h',
  'over_24h',
  'none',
  'unavailable'
] as const;
export type HeadOfLineAgeBucket = (typeof HEAD_OF_LINE_AGE_BUCKETS)[number];
export interface HeadOfLineSnapshot {
  type: HeadOfLineType;
  status: HeadOfLineStatus;
  stage: HeadOfLineStage;
  ageBucket: HeadOfLineAgeBucket;
}
const HEAD_OF_LINE_STAGE_BY_RAW = new Map<unknown, HeadOfLineStage>(Object.entries(HEAD_OF_LINE_STAGE_RECORD));
export function headOfLineStageOf(stage: unknown): HeadOfLineStage {
  if (stage === undefined) return 'unknown';
  return HEAD_OF_LINE_STAGE_BY_RAW.get(stage) ?? 'unavailable';
}
const HEAD_OF_LINE_AGE_LIMITS: ReadonlyArray<
  readonly [number, Exclude<HeadOfLineAgeBucket, 'over_24h' | 'none' | 'unavailable'>]
> = [
  [1_800_000, 'under_30m'],
  [3_600_000, '30m_to_1h'],
  [21_600_000, '1h_to_6h'],
  [86_400_000, '6h_to_24h']
];
export function headOfLineAgeBucketOf(initiatedAt: unknown, nowMs: number): HeadOfLineAgeBucket {
  if (typeof initiatedAt !== 'number' || !Number.isFinite(initiatedAt) || initiatedAt < 0 || !Number.isFinite(nowMs)) {
    return 'unavailable';
  }
  const ageMs = nowMs - initiatedAt * 1000;
  if (!Number.isFinite(ageMs) || ageMs < 0) return 'unavailable';
  return HEAD_OF_LINE_AGE_LIMITS.find(([limit]) => ageMs < limit)?.[1] ?? 'over_24h';
}
export function bucketDeferralCount(count: unknown): DeferralCountBucket {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) return 'unavailable';
  if (count === 1) return '1';
  if (count <= 3) return '2_to_3';
  if (count <= 9) return '4_to_9';
  return '10_or_more';
}
export function validateBackpressureReason(value: unknown): BackpressureReason | undefined {
  return listed(value, BACKPRESSURE_REASONS);
}
export function validateCandidateAbandonOutcome(value: unknown): CandidateAbandonOutcome | undefined {
  return listed(value, CANDIDATE_ABANDON_OUTCOMES);
}
export const QUEUE_HIDDEN_BUCKETS = [
  'not_measured',
  'unobserved',
  'none',
  'under_half',
  'half_or_more',
  'unavailable'
] as const;
export type QueueHiddenBucket = (typeof QUEUE_HIDDEN_BUCKETS)[number];
export const PROOF_WINDOW_BUCKETS = ['under_30_blocks', '30_to_180_blocks', 'over_180_blocks', 'unavailable'] as const;
export type ProofWindowBucket = (typeof PROOF_WINDOW_BUCKETS)[number];
export const PRE_SUBMIT_ELAPSED_BUCKETS = [
  'under_1m',
  '1m_to_5m',
  '5m_to_9m',
  '9m_to_15m',
  'over_15m',
  'unavailable'
] as const;
export type PreSubmitElapsedBucket = (typeof PRE_SUBMIT_ELAPSED_BUCKETS)[number];
export const PRE_SUBMIT_DOMINANT_PHASES = ['before_executing', 'executing_to_end', 'unavailable'] as const;
export type PreSubmitDominantPhase = (typeof PRE_SUBMIT_DOMINANT_PHASES)[number];
export const APPROVAL_EXPIRED_REEXECUTIONS = ['yes', 'no'] as const;
export type ApprovalExpiredReexecution = (typeof APPROVAL_EXPIRED_REEXECUTIONS)[number];
export const SUBMIT_HIDDEN_ANSWERS = ['yes', 'no', 'unavailable'] as const;
export type SubmitHiddenAnswer = (typeof SUBMIT_HIDDEN_ANSWERS)[number];
export const SUBMIT_LEG_BUCKETS: readonly ['under_9s', '9_to_11s', 'over_11s', 'unavailable'] = [
  'under_9s',
  '9_to_11s',
  'over_11s',
  'unavailable'
];
export type SubmitLegBucket = (typeof SUBMIT_LEG_BUCKETS)[number];
export interface TerminalReportDiagnostics {
  queueAdmissionObservation?: QueueAdmissionObservation;
  queueSighting?: QueueSighting;
  preflightSync?: PreflightSyncReport;
  preflightSyncErrorClass?: PreflightSyncErrorClass;
  backpressureReason?: BackpressureReason;
  candidateAbandonOutcome?: CandidateAbandonOutcome;
  deferralCount?: DeferralCountBucket;
  headOfLineType?: HeadOfLineType;
  headOfLineStatus?: HeadOfLineStatus;
  headOfLineStage?: HeadOfLineStage;
  headOfLineAgeBucket?: HeadOfLineAgeBucket;
  queueLoopIdleReason?: QueueLoopIdleReason;
  queueHidden?: QueueHiddenBucket;
  reapStartRelation?: ReapStartRelation;
  reapTrigger?: ReapTrigger;
  reapAgeBucket?: ReapAgeBucket;
  reapFurthestStage?: ReapFurthestStage;
  reapGuardianCandidate?: ReapGuardianCandidate;
  reapMayHaveSubmitted?: ReapMayHaveSubmitted;
  submitApproachHidden?: QueueHiddenBucket;
  proofWindow?: ProofWindowBucket;
  preSubmitElapsed?: PreSubmitElapsedBucket;
  preSubmitHidden?: QueueHiddenBucket;
  preSubmitDominantPhase?: PreSubmitDominantPhase;
  approvalExpiredReexecution?: ApprovalExpiredReexecution;
  submitHidden?: SubmitHiddenAnswer;
  submitLeg?: SubmitLegBucket;
}
const listed = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  allowed.find(item => item === value);
const store = rootDiagnosticStore<TerminalReportDiagnostics>(value => {
  const queue = listed(safeOwnDiagnosticData(value, 'queueAdmissionObservation'), QUEUE_ADMISSION_OBSERVATIONS);
  const sighting = listed(safeOwnDiagnosticData(value, 'queueSighting'), QUEUE_SIGHTINGS);
  const sync = listed(safeOwnDiagnosticData(value, 'preflightSync'), PREFLIGHT_SYNC_REPORTS);
  const syncErrorClass =
    sync === 'threw'
      ? listed(safeOwnDiagnosticData(value, 'preflightSyncErrorClass'), PREFLIGHT_SYNC_ERROR_CLASSES)
      : undefined;
  const backpressureReason = listed(safeOwnDiagnosticData(value, 'backpressureReason'), BACKPRESSURE_REASONS);
  const candidateAbandonOutcome =
    backpressureReason === 'conflict_pending_delta'
      ? listed(safeOwnDiagnosticData(value, 'candidateAbandonOutcome'), CANDIDATE_ABANDON_OUTCOMES)
      : undefined;
  const deferralCount = listed(safeOwnDiagnosticData(value, 'deferralCount'), DEFERRAL_COUNT_BUCKETS);
  const canCarryHeadOfLine = sighting === 'not_reached' || sighting === 'in_progress_gate';
  const rawHolType = canCarryHeadOfLine
    ? listed(safeOwnDiagnosticData(value, 'headOfLineType'), HEAD_OF_LINE_TYPES)
    : undefined;
  const rawHolStatus = canCarryHeadOfLine
    ? listed(safeOwnDiagnosticData(value, 'headOfLineStatus'), HEAD_OF_LINE_STATUSES)
    : undefined;
  const rawHolStage = canCarryHeadOfLine
    ? listed(safeOwnDiagnosticData(value, 'headOfLineStage'), HEAD_OF_LINE_STAGES)
    : undefined;
  const rawHolAge = canCarryHeadOfLine
    ? listed(safeOwnDiagnosticData(value, 'headOfLineAgeBucket'), HEAD_OF_LINE_AGE_BUCKETS)
    : undefined;
  const anyHolNone = rawHolType === 'none' || rawHolStatus === 'none' || rawHolStage === 'none' || rawHolAge === 'none';
  const allHolNone = rawHolType === 'none' && rawHolStatus === 'none' && rawHolStage === 'none' && rawHolAge === 'none';
  const headOfLineValid =
    rawHolType !== undefined &&
    rawHolStatus !== undefined &&
    rawHolStage !== undefined &&
    rawHolAge !== undefined &&
    (!anyHolNone || allHolNone);
  const queueLoopIdleReason =
    sighting === undefined || sighting === 'never'
      ? listed(safeOwnDiagnosticData(value, 'queueLoopIdleReason'), QUEUE_LOOP_IDLE_REASONS)
      : undefined;
  const hidden = listed(safeOwnDiagnosticData(value, 'queueHidden'), QUEUE_HIDDEN_BUCKETS);
  const reap = listed(safeOwnDiagnosticData(value, 'reapStartRelation'), REAP_START_RELATIONS);
  const reapTrigger = listed(safeOwnDiagnosticData(value, 'reapTrigger'), REAP_TRIGGERS);
  const reapAgeBucket = listed(safeOwnDiagnosticData(value, 'reapAgeBucket'), REAP_AGE_BUCKETS);
  const reapFurthestStage = listed(safeOwnDiagnosticData(value, 'reapFurthestStage'), REAP_FURTHEST_STAGES);
  const reapGuardianCandidate = listed(safeOwnDiagnosticData(value, 'reapGuardianCandidate'), REAP_GUARDIAN_CANDIDATES);
  const reapMayHaveSubmitted = listed(safeOwnDiagnosticData(value, 'reapMayHaveSubmitted'), REAP_MAY_HAVE_SUBMITTED);
  const approach = listed(safeOwnDiagnosticData(value, 'submitApproachHidden'), QUEUE_HIDDEN_BUCKETS);
  const proofWindow = listed(safeOwnDiagnosticData(value, 'proofWindow'), PROOF_WINDOW_BUCKETS);
  const preSubmitElapsed = listed(safeOwnDiagnosticData(value, 'preSubmitElapsed'), PRE_SUBMIT_ELAPSED_BUCKETS);
  const preSubmitHidden = listed(safeOwnDiagnosticData(value, 'preSubmitHidden'), QUEUE_HIDDEN_BUCKETS);
  const preSubmitDominantPhase = listed(
    safeOwnDiagnosticData(value, 'preSubmitDominantPhase'),
    PRE_SUBMIT_DOMINANT_PHASES
  );
  const approvalExpiredReexecution = listed(
    safeOwnDiagnosticData(value, 'approvalExpiredReexecution'),
    APPROVAL_EXPIRED_REEXECUTIONS
  );
  const submitHidden = listed(safeOwnDiagnosticData(value, 'submitHidden'), SUBMIT_HIDDEN_ANSWERS);
  const submitLeg = listed(safeOwnDiagnosticData(value, 'submitLeg'), SUBMIT_LEG_BUCKETS);
  return queue ||
    sighting ||
    sync ||
    syncErrorClass ||
    backpressureReason ||
    candidateAbandonOutcome ||
    deferralCount ||
    headOfLineValid ||
    queueLoopIdleReason ||
    hidden ||
    reap ||
    reapTrigger ||
    reapAgeBucket ||
    reapFurthestStage ||
    reapGuardianCandidate ||
    reapMayHaveSubmitted ||
    approach ||
    proofWindow ||
    preSubmitElapsed ||
    preSubmitHidden ||
    preSubmitDominantPhase ||
    approvalExpiredReexecution ||
    submitHidden ||
    submitLeg
    ? {
        ...(queue ? { queueAdmissionObservation: queue } : {}),
        ...(sighting ? { queueSighting: sighting } : {}),
        ...(sync ? { preflightSync: sync } : {}),
        ...(syncErrorClass ? { preflightSyncErrorClass: syncErrorClass } : {}),
        ...(backpressureReason ? { backpressureReason } : {}),
        ...(candidateAbandonOutcome ? { candidateAbandonOutcome } : {}),
        ...(deferralCount ? { deferralCount } : {}),
        ...(headOfLineValid
          ? {
              headOfLineType: rawHolType,
              headOfLineStatus: rawHolStatus,
              headOfLineStage: rawHolStage,
              headOfLineAgeBucket: rawHolAge
            }
          : {}),
        ...(queueLoopIdleReason ? { queueLoopIdleReason } : {}),
        ...(hidden ? { queueHidden: hidden } : {}),
        ...(reap ? { reapStartRelation: reap } : {}),
        ...(reapTrigger ? { reapTrigger } : {}),
        ...(reapAgeBucket ? { reapAgeBucket } : {}),
        ...(reapFurthestStage ? { reapFurthestStage } : {}),
        ...(reapGuardianCandidate ? { reapGuardianCandidate } : {}),
        ...(reapMayHaveSubmitted ? { reapMayHaveSubmitted } : {}),
        ...(approach ? { submitApproachHidden: approach } : {}),
        ...(proofWindow ? { proofWindow } : {}),
        ...(preSubmitElapsed ? { preSubmitElapsed } : {}),
        ...(preSubmitHidden ? { preSubmitHidden } : {}),
        ...(preSubmitDominantPhase ? { preSubmitDominantPhase } : {}),
        ...(approvalExpiredReexecution ? { approvalExpiredReexecution } : {}),
        ...(submitHidden ? { submitHidden } : {}),
        ...(submitLeg ? { submitLeg } : {})
      }
    : undefined;
});
export const annotateTerminalReport = store.annotate;
export const snapshotTerminalReport = store.snapshot;
