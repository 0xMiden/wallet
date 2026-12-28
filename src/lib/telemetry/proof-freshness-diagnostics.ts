import { closedDiagnosticPair, rootDiagnosticStore } from './closed-root-diagnostics';

export const PROOF_FRESHNESS_REASONS = ['timeout_silent', 'timeout_after_error', 'rejected'] as const;
export type ProofFreshnessReason = (typeof PROOF_FRESHNESS_REASONS)[number];

export const PROOF_FRESHNESS_PHASES = ['before_gate', 'after_gate'] as const;
export type ProofFreshnessPhase = (typeof PROOF_FRESHNESS_PHASES)[number];

export const PROOF_FRESHNESS_ATTEMPTS = ['1', '2'] as const;
export type ProofFreshnessAttempts = (typeof PROOF_FRESHNESS_ATTEMPTS)[number];

export const PROOF_FRESHNESS_ERROR_CLASSES = [
  'none',
  'unsettled_read_cap',
  'timeout',
  'network',
  'grpc',
  'wasm_trap',
  'other'
] as const;
export type ProofFreshnessErrorClass = (typeof PROOF_FRESHNESS_ERROR_CLASSES)[number];

export const PROOF_FRESHNESS_TIMEOUT_PATHS = ['timer_fired', 'late_resolve'] as const;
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

export interface StaleProofDiagnostics {
  staleProofReason: StaleProofReason;
  staleProofPhase: StaleProofPhase;
  staleProofReexecutions: StaleProofReexecutions;
  staleProofPace: StaleProofPace;
}

const BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS = {
  proofFreshnessReason: PROOF_FRESHNESS_REASONS,
  proofFreshnessPhase: PROOF_FRESHNESS_PHASES,
  proofFreshnessAttempts: PROOF_FRESHNESS_ATTEMPTS,
  proofFreshnessErrorClass: PROOF_FRESHNESS_ERROR_CLASSES
};

const SILENT_TIMEOUT_DETAIL_KEYS = [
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
    const hasSilentDetails = SILENT_TIMEOUT_DETAIL_KEYS.some(key => Object.prototype.hasOwnProperty.call(value, key));
    if (!hasSilentDetails) {
      const safe = closedDiagnosticPair<ProofFreshnessUnknownDiagnostics>(value, BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS);
      if (!safe) return undefined;
      if ((safe.proofFreshnessReason === 'timeout_silent') !== (safe.proofFreshnessErrorClass === 'none')) {
        return undefined;
      }
      if (safe.proofFreshnessReason === 'timeout_silent' && safe.proofFreshnessAttempts !== '1') return undefined;
      if (safe.proofFreshnessReason === 'rejected' && safe.proofFreshnessAttempts !== '2') return undefined;
      return safe;
    }
    const hasUnsettledTipReads = Object.prototype.hasOwnProperty.call(value, 'proofFreshnessUnsettledTipReads');
    return closedDiagnosticPair<ProofFreshnessUnknownDiagnostics>(value, {
      ...BASE_PROOF_FRESHNESS_UNKNOWN_FIELDS,
      proofFreshnessReason: ['timeout_silent'],
      proofFreshnessAttempts: ['1'],
      proofFreshnessErrorClass: ['none'],
      proofFreshnessTimeoutPath: PROOF_FRESHNESS_TIMEOUT_PATHS,
      proofFreshnessElapsedBucket: PROOF_FRESHNESS_ELAPSED_BUCKETS,
      proofFreshnessReexecution: PROOF_FRESHNESS_REEXECUTIONS,
      ...(hasUnsettledTipReads ? { proofFreshnessUnsettledTipReads: PROOF_FRESHNESS_UNSETTLED_TIP_READS } : {})
    });
  } catch {
    return undefined;
  }
};

export const validateStaleProofDiagnostics = (value: unknown): StaleProofDiagnostics | undefined => {
  const safe = closedDiagnosticPair<StaleProofDiagnostics>(value, {
    staleProofReason: STALE_PROOF_REASONS,
    staleProofPhase: STALE_PROOF_PHASES,
    staleProofReexecutions: STALE_PROOF_REEXECUTIONS,
    staleProofPace: STALE_PROOF_PACES
  });
  if (!safe) return undefined;
  const valid =
    safe.staleProofReason === 'max_reexecutions'
      ? safe.staleProofReexecutions === '2'
      : safe.staleProofReason === 'budget_exceeded'
        ? safe.staleProofReexecutions !== '2'
        : safe.staleProofPhase === 'after_gate' && safe.staleProofReexecutions !== '2';
  return valid ? safe : undefined;
};

const unknownStore = rootDiagnosticStore(validateProofFreshnessUnknownDiagnostics);
export const annotateProofFreshnessUnknown = unknownStore.annotate;
export const snapshotProofFreshnessUnknown = unknownStore.snapshot;

const staleStore = rootDiagnosticStore(validateStaleProofDiagnostics);
export const annotateStaleProof = staleStore.annotate;
export const snapshotStaleProof = staleStore.snapshot;
