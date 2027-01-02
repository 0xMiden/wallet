import { closedDiagnosticPair, ownDiagnosticData, rootDiagnosticStore } from './closed-root-diagnostics';

export const PROOF_FRESHNESS_REASONS = ['timeout_silent', 'timeout_after_error', 'rejected'] as const;
export type ProofFreshnessReason = (typeof PROOF_FRESHNESS_REASONS)[number];

export const PROOF_FRESHNESS_PHASES = ['before_gate', 'after_gate'] as const;
export type ProofFreshnessPhase = (typeof PROOF_FRESHNESS_PHASES)[number];

export const PROOF_FRESHNESS_ATTEMPTS = ['1', '2'] as const;
export type ProofFreshnessAttempts = (typeof PROOF_FRESHNESS_ATTEMPTS)[number];

export const PROOF_FRESHNESS_FIRST_ERROR_CLASSES = [
  'unsettled_read_cap',
  'timeout',
  'network',
  'grpc',
  'wasm_trap',
  'other'
] as const;
export type ProofFreshnessFirstErrorClass = (typeof PROOF_FRESHNESS_FIRST_ERROR_CLASSES)[number];

export const PROOF_FRESHNESS_ERROR_CLASSES = ['none', ...PROOF_FRESHNESS_FIRST_ERROR_CLASSES] as const;
export type ProofFreshnessErrorClass = (typeof PROOF_FRESHNESS_ERROR_CLASSES)[number];

const SILENT_TIMEOUT_PATHS = ['timer_fired', 'late_resolve'] as const;
export type ProofFreshnessSilentTimeoutPath = (typeof SILENT_TIMEOUT_PATHS)[number];

const ATTEMPT_1_ONLY_TIMEOUT_PATHS = [
  'rejected_past_bound',
  'remaining_below_retry_delay',
  'retry_delay_expired'
] as const;
const RETRY_REJECTED_TIMEOUT_PATH = 'retry_rejected_past_bound' as const;

const TIMEOUT_AFTER_ERROR_ATTEMPT_1_PATHS = [SILENT_TIMEOUT_PATHS[0], ...ATTEMPT_1_ONLY_TIMEOUT_PATHS] as const;
export type ProofFreshnessAttempt1TimeoutPath = (typeof TIMEOUT_AFTER_ERROR_ATTEMPT_1_PATHS)[number];

export const PROOF_FRESHNESS_TIMEOUT_PATHS = [
  ...SILENT_TIMEOUT_PATHS,
  ...ATTEMPT_1_ONLY_TIMEOUT_PATHS,
  RETRY_REJECTED_TIMEOUT_PATH
] as const;
export type ProofFreshnessTimeoutPath = (typeof PROOF_FRESHNESS_TIMEOUT_PATHS)[number];

export const PROOF_FRESHNESS_ELAPSED_BUCKETS = ['3_to_5s', '5_to_15s', 'over_15s'] as const;
export type ProofFreshnessElapsedBucket = (typeof PROOF_FRESHNESS_ELAPSED_BUCKETS)[number];

export const PROOF_FRESHNESS_REEXECUTIONS = ['0', '1', '2'] as const;
export type ProofFreshnessReexecution = (typeof PROOF_FRESHNESS_REEXECUTIONS)[number];

export const PROOF_FRESHNESS_UNSETTLED_TIP_READS = ['0', '1', '2', '3'] as const;
export type ProofFreshnessUnsettledTipReads = (typeof PROOF_FRESHNESS_UNSETTLED_TIP_READS)[number];

export interface ProofFreshnessUnknownDiagnostics {
  proofFreshnessReason: ProofFreshnessReason;
  proofFreshnessPhase: ProofFreshnessPhase;
  proofFreshnessAttempts: ProofFreshnessAttempts;
  proofFreshnessErrorClass: ProofFreshnessErrorClass;
  proofFreshnessFirstErrorClass?: ProofFreshnessFirstErrorClass;
  proofFreshnessTimeoutPath?: ProofFreshnessTimeoutPath;
  proofFreshnessElapsedBucket?: ProofFreshnessElapsedBucket;
  proofFreshnessReexecution?: ProofFreshnessReexecution;
  proofFreshnessUnsettledTipReads?: ProofFreshnessUnsettledTipReads;
}

export const STALE_PROOF_REASONS = ['max_reexecutions', 'budget_exceeded', 'retract_failed'] as const;
export type StaleProofReason = (typeof STALE_PROOF_REASONS)[number];

export const STALE_PROOF_PHASES = ['before_gate', 'after_gate'] as const;
export type StaleProofPhase = (typeof STALE_PROOF_PHASES)[number];

export const STALE_PROOF_REEXECUTIONS = PROOF_FRESHNESS_REEXECUTIONS;
export type StaleProofReexecutions = (typeof STALE_PROOF_REEXECUTIONS)[number];

export const STALE_PROOF_PACES = ['under_16s', '16_to_48s', 'over_48s'] as const;
export type StaleProofPace = (typeof STALE_PROOF_PACES)[number];

export const STALE_PROOF_PASS_PROVERS = ['delegated', 'delegated_fallback', 'local_forced', 'local_preferred'] as const;
export type StaleProofPassProver = (typeof STALE_PROOF_PASS_PROVERS)[number];

export const STALE_PROOF_FALLBACK_REASONS = ['none', 'remote_unavailable', 'timeout', 'error'] as const;
export type StaleProofFallbackReason = (typeof STALE_PROOF_FALLBACK_REASONS)[number];

export const STALE_PROOF_DOMINANT_LEGS = [
  'prepare_tip',
  'execute_request',
  'prove_delegated',
  'prove_local',
  'read_tip',
  'unavailable'
] as const;
export type StaleProofDominantLeg = (typeof STALE_PROOF_DOMINANT_LEGS)[number];

export const STALE_PROOF_PRIOR_PHASES = ['none', 'before_gate', 'after_gate'] as const;
export type StaleProofPriorPhase = (typeof STALE_PROOF_PRIOR_PHASES)[number];

export interface StaleProofDiagnostics {
  staleProofReason: StaleProofReason;
  staleProofPhase: StaleProofPhase;
  staleProofReexecutions: StaleProofReexecutions;
  staleProofPace: StaleProofPace;
  staleProofPassProver?: StaleProofPassProver;
  staleProofFallbackReason?: StaleProofFallbackReason;
  staleProofDominantLeg?: StaleProofDominantLeg;
  staleProofPriorPhase?: StaleProofPriorPhase;
}

const BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS = {
  proofFreshnessReason: PROOF_FRESHNESS_REASONS,
  proofFreshnessPhase: PROOF_FRESHNESS_PHASES,
  proofFreshnessAttempts: PROOF_FRESHNESS_ATTEMPTS,
  proofFreshnessErrorClass: PROOF_FRESHNESS_ERROR_CLASSES
};

const TIMEOUT_DETAIL_KEYS = [
  'proofFreshnessFirstErrorClass',
  'proofFreshnessTimeoutPath',
  'proofFreshnessElapsedBucket',
  'proofFreshnessReexecution',
  'proofFreshnessUnsettledTipReads'
] as const;

export const validateProofFreshnessUnknownDiagnostics = (
  value: unknown
): ProofFreshnessUnknownDiagnostics | undefined => {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const hasTimeoutDetails = TIMEOUT_DETAIL_KEYS.some(key => Object.prototype.hasOwnProperty.call(value, key));
    if (!hasTimeoutDetails) {
      const safe = closedDiagnosticPair<ProofFreshnessUnknownDiagnostics>(value, BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS);
      if (!safe) return undefined;
      if ((safe.proofFreshnessReason === 'timeout_silent') !== (safe.proofFreshnessErrorClass === 'none')) {
        return undefined;
      }
      if (safe.proofFreshnessReason === 'timeout_silent' && safe.proofFreshnessAttempts !== '1') return undefined;
      if (safe.proofFreshnessReason === 'rejected' && safe.proofFreshnessAttempts !== '2') return undefined;
      return safe;
    }
    const reason = ownDiagnosticData(value, 'proofFreshnessReason');
    const attempts = ownDiagnosticData(value, 'proofFreshnessAttempts');
    const hasUnsettledTipReads = Object.prototype.hasOwnProperty.call(value, 'proofFreshnessUnsettledTipReads');
    if (reason === 'timeout_silent') {
      return closedDiagnosticPair<ProofFreshnessUnknownDiagnostics>(value, {
        ...BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS,
        proofFreshnessReason: ['timeout_silent'],
        proofFreshnessAttempts: ['1'],
        proofFreshnessErrorClass: ['none'],
        proofFreshnessTimeoutPath: SILENT_TIMEOUT_PATHS,
        proofFreshnessElapsedBucket: PROOF_FRESHNESS_ELAPSED_BUCKETS,
        proofFreshnessReexecution: PROOF_FRESHNESS_REEXECUTIONS,
        ...(hasUnsettledTipReads ? { proofFreshnessUnsettledTipReads: PROOF_FRESHNESS_UNSETTLED_TIP_READS } : {})
      });
    }
    if (reason === 'timeout_after_error' && attempts === '1') {
      return closedDiagnosticPair<ProofFreshnessUnknownDiagnostics>(value, {
        ...BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS,
        proofFreshnessReason: ['timeout_after_error'],
        proofFreshnessAttempts: ['1'],
        proofFreshnessErrorClass: PROOF_FRESHNESS_FIRST_ERROR_CLASSES,
        proofFreshnessTimeoutPath: TIMEOUT_AFTER_ERROR_ATTEMPT_1_PATHS,
        proofFreshnessElapsedBucket: PROOF_FRESHNESS_ELAPSED_BUCKETS,
        proofFreshnessReexecution: PROOF_FRESHNESS_REEXECUTIONS,
        ...(hasUnsettledTipReads ? { proofFreshnessUnsettledTipReads: PROOF_FRESHNESS_UNSETTLED_TIP_READS } : {})
      });
    }
    if (reason === 'timeout_after_error' && attempts === '2') {
      const timeoutPath = ownDiagnosticData(value, 'proofFreshnessTimeoutPath');
      if (timeoutPath === RETRY_REJECTED_TIMEOUT_PATH) {
        return closedDiagnosticPair<ProofFreshnessUnknownDiagnostics>(value, {
          ...BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS,
          proofFreshnessReason: ['timeout_after_error'],
          proofFreshnessAttempts: ['2'],
          proofFreshnessErrorClass: PROOF_FRESHNESS_FIRST_ERROR_CLASSES,
          proofFreshnessFirstErrorClass: PROOF_FRESHNESS_FIRST_ERROR_CLASSES,
          proofFreshnessTimeoutPath: [RETRY_REJECTED_TIMEOUT_PATH],
          proofFreshnessElapsedBucket: PROOF_FRESHNESS_ELAPSED_BUCKETS,
          proofFreshnessReexecution: PROOF_FRESHNESS_REEXECUTIONS,
          ...(hasUnsettledTipReads ? { proofFreshnessUnsettledTipReads: PROOF_FRESHNESS_UNSETTLED_TIP_READS } : {})
        });
      }
      return closedDiagnosticPair<ProofFreshnessUnknownDiagnostics>(value, {
        ...BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS,
        proofFreshnessReason: ['timeout_after_error'],
        proofFreshnessAttempts: ['2'],
        proofFreshnessErrorClass: PROOF_FRESHNESS_FIRST_ERROR_CLASSES,
        proofFreshnessTimeoutPath: SILENT_TIMEOUT_PATHS,
        proofFreshnessElapsedBucket: PROOF_FRESHNESS_ELAPSED_BUCKETS,
        proofFreshnessReexecution: PROOF_FRESHNESS_REEXECUTIONS,
        ...(hasUnsettledTipReads ? { proofFreshnessUnsettledTipReads: PROOF_FRESHNESS_UNSETTLED_TIP_READS } : {})
      });
    }
    return undefined;
  } catch {
    return undefined;
  }
};

const BASE_STALE_PROOF_FIELDS = {
  staleProofReason: STALE_PROOF_REASONS,
  staleProofPhase: STALE_PROOF_PHASES,
  staleProofReexecutions: STALE_PROOF_REEXECUTIONS,
  staleProofPace: STALE_PROOF_PACES
};

const STALE_PROOF_DETAIL_KEYS = [
  'staleProofPassProver',
  'staleProofFallbackReason',
  'staleProofDominantLeg',
  'staleProofPriorPhase'
] as const;

export const validateStaleProofDiagnostics = (value: unknown): StaleProofDiagnostics | undefined => {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const hasDetails = STALE_PROOF_DETAIL_KEYS.some(key => Object.prototype.hasOwnProperty.call(value, key));
    const safe = closedDiagnosticPair<StaleProofDiagnostics>(
      value,
      hasDetails
        ? {
            ...BASE_STALE_PROOF_FIELDS,
            staleProofPassProver: STALE_PROOF_PASS_PROVERS,
            staleProofFallbackReason: STALE_PROOF_FALLBACK_REASONS,
            staleProofDominantLeg: STALE_PROOF_DOMINANT_LEGS,
            staleProofPriorPhase: STALE_PROOF_PRIOR_PHASES
          }
        : BASE_STALE_PROOF_FIELDS
    );
    if (!safe) return undefined;
    const baseValid =
      safe.staleProofReason === 'max_reexecutions'
        ? safe.staleProofReexecutions === '2'
        : safe.staleProofReason === 'budget_exceeded'
          ? safe.staleProofReexecutions !== '2'
          : safe.staleProofPhase === 'after_gate' && safe.staleProofReexecutions !== '2';
    if (!baseValid) return undefined;
    if (!hasDetails) return safe;
    if ((safe.staleProofReexecutions === '0') !== (safe.staleProofPriorPhase === 'none')) return undefined;
    if (safe.staleProofPassProver === 'local_forced' && safe.staleProofReexecutions === '0') return undefined;
    if (
      (safe.staleProofPassProver === 'delegated' || safe.staleProofPassProver === 'local_preferred') &&
      safe.staleProofFallbackReason !== 'none'
    ) {
      return undefined;
    }
    if (safe.staleProofPassProver === 'delegated_fallback' && safe.staleProofFallbackReason === 'none') {
      return undefined;
    }
    return safe;
  } catch {
    return undefined;
  }
};

const unknownStore = rootDiagnosticStore(validateProofFreshnessUnknownDiagnostics);
export const annotateProofFreshnessUnknown = unknownStore.annotate;
export const snapshotProofFreshnessUnknown = unknownStore.snapshot;

const staleStore = rootDiagnosticStore(validateStaleProofDiagnostics);
export const annotateStaleProof = staleStore.annotate;
export const snapshotStaleProof = staleStore.snapshot;
