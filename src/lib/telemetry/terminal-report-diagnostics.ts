import {
  QUEUE_ADMISSION_OBSERVATIONS,
  QUEUE_SIGHTINGS,
  type QueueAdmissionObservation,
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
export const PREFLIGHT_SYNC_REPORTS = ['not_entered', 'entered', 'returned', 'threw'] as const;
export type PreflightSyncReport = (typeof PREFLIGHT_SYNC_REPORTS)[number];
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
  queueHidden?: QueueHiddenBucket;
  reapStartRelation?: ReapStartRelation;
  reapTrigger?: ReapTrigger;
  reapAgeBucket?: ReapAgeBucket;
  reapFurthestStage?: ReapFurthestStage;
  reapGuardianCandidate?: ReapGuardianCandidate;
  reapMayHaveSubmitted?: ReapMayHaveSubmitted;
  submitApproachHidden?: QueueHiddenBucket;
  proofWindow?: ProofWindowBucket;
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
  const hidden = listed(safeOwnDiagnosticData(value, 'queueHidden'), QUEUE_HIDDEN_BUCKETS);
  const reap = listed(safeOwnDiagnosticData(value, 'reapStartRelation'), REAP_START_RELATIONS);
  const reapTrigger = listed(safeOwnDiagnosticData(value, 'reapTrigger'), REAP_TRIGGERS);
  const reapAgeBucket = listed(safeOwnDiagnosticData(value, 'reapAgeBucket'), REAP_AGE_BUCKETS);
  const reapFurthestStage = listed(safeOwnDiagnosticData(value, 'reapFurthestStage'), REAP_FURTHEST_STAGES);
  const reapGuardianCandidate = listed(safeOwnDiagnosticData(value, 'reapGuardianCandidate'), REAP_GUARDIAN_CANDIDATES);
  const reapMayHaveSubmitted = listed(safeOwnDiagnosticData(value, 'reapMayHaveSubmitted'), REAP_MAY_HAVE_SUBMITTED);
  const approach = listed(safeOwnDiagnosticData(value, 'submitApproachHidden'), QUEUE_HIDDEN_BUCKETS);
  const proofWindow = listed(safeOwnDiagnosticData(value, 'proofWindow'), PROOF_WINDOW_BUCKETS);
  const submitHidden = listed(safeOwnDiagnosticData(value, 'submitHidden'), SUBMIT_HIDDEN_ANSWERS);
  const submitLeg = listed(safeOwnDiagnosticData(value, 'submitLeg'), SUBMIT_LEG_BUCKETS);
  return queue ||
    sighting ||
    sync ||
    syncErrorClass ||
    hidden ||
    reap ||
    reapTrigger ||
    reapAgeBucket ||
    reapFurthestStage ||
    reapGuardianCandidate ||
    reapMayHaveSubmitted ||
    approach ||
    proofWindow ||
    submitHidden ||
    submitLeg
    ? {
        ...(queue ? { queueAdmissionObservation: queue } : {}),
        ...(sighting ? { queueSighting: sighting } : {}),
        ...(sync ? { preflightSync: sync } : {}),
        ...(syncErrorClass ? { preflightSyncErrorClass: syncErrorClass } : {}),
        ...(hidden ? { queueHidden: hidden } : {}),
        ...(reap ? { reapStartRelation: reap } : {}),
        ...(reapTrigger ? { reapTrigger } : {}),
        ...(reapAgeBucket ? { reapAgeBucket } : {}),
        ...(reapFurthestStage ? { reapFurthestStage } : {}),
        ...(reapGuardianCandidate ? { reapGuardianCandidate } : {}),
        ...(reapMayHaveSubmitted ? { reapMayHaveSubmitted } : {}),
        ...(approach ? { submitApproachHidden: approach } : {}),
        ...(proofWindow ? { proofWindow } : {}),
        ...(submitHidden ? { submitHidden } : {}),
        ...(submitLeg ? { submitLeg } : {})
      }
    : undefined;
});
export const annotateTerminalReport = store.annotate;
export const snapshotTerminalReport = store.snapshot;
