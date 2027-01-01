import { classifyError } from './classify';
import { closedDiagnosticPair, rootDiagnosticStore, safeOwnDiagnosticData } from './closed-root-diagnostics';

export const EARN_SETTLEMENT_FROM_PHASES = ['redeeming', 'delivering', 'unknown'] as const;
export type EarnSettlementFromPhase = (typeof EARN_SETTLEMENT_FROM_PHASES)[number];

const STORED_SUBMISSION_STATES = ['preparing', 'prepared', 'accepted'] as const;

export const EARN_SETTLEMENT_SUBMISSION_STATES = [...STORED_SUBMISSION_STATES, 'absent', 'unknown'] as const;
export type EarnSettlementSubmissionState = (typeof EARN_SETTLEMENT_SUBMISSION_STATES)[number];

export const EARN_SETTLEMENT_STEPS = [
  'delivery_poll_destination_failed',
  'delivery_poll_source_failed',
  'resume_stale_timeout',
  'resume_invalid_owner',
  'resume_missing_nonce',
  'retry_allocation_solve',
  'unrecorded'
] as const;
export type EarnSettlementStep = (typeof EARN_SETTLEMENT_STEPS)[number];

export const EARN_SETTLEMENT_ERROR_CLASSES = [
  'epoch_intent_failed',
  'interrupted',
  'timeout',
  'network',
  'rpc',
  'proving',
  'storage',
  'access_denied',
  'validation',
  'http_429',
  'http_access_denied',
  'http_4xx',
  'http_5xx',
  'other',
  'unavailable'
] as const;
export type EarnSettlementErrorClass = (typeof EARN_SETTLEMENT_ERROR_CLASSES)[number];

export type EarnSettlementFailureSource = {
  step?: Exclude<EarnSettlementStep, 'unrecorded'>;
  cause?: unknown;
};

export interface EarnSettlementDiagnostics {
  earnSettlementFromPhase: EarnSettlementFromPhase;
  earnSettlementSubmissionState: EarnSettlementSubmissionState;
  earnSettlementStep: EarnSettlementStep;
  earnSettlementErrorClass: EarnSettlementErrorClass;
}

export const EARN_SETTLEMENT_DIAGNOSTIC_KEYS = [
  'earnSettlementFromPhase',
  'earnSettlementSubmissionState',
  'earnSettlementStep',
  'earnSettlementErrorClass'
] as const satisfies ReadonlyArray<keyof EarnSettlementDiagnostics>;

const earnSettlementStore = rootDiagnosticStore<EarnSettlementDiagnostics>(value =>
  closedDiagnosticPair<EarnSettlementDiagnostics>(value, {
    earnSettlementFromPhase: EARN_SETTLEMENT_FROM_PHASES,
    earnSettlementSubmissionState: EARN_SETTLEMENT_SUBMISSION_STATES,
    earnSettlementStep: EARN_SETTLEMENT_STEPS,
    earnSettlementErrorClass: EARN_SETTLEMENT_ERROR_CLASSES
  })
);

export const annotateEarnSettlement = earnSettlementStore.annotate;
export const snapshotEarnSettlement = earnSettlementStore.snapshot;

function pickClosed<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find(item => item === value) ?? fallback;
}

/** Classify an earn-withdraw settlement error strictly into a closed label without emitting raw text or status numbers. */
export function classifyEarnSettlementError(step: EarnSettlementStep, error: unknown): EarnSettlementErrorClass {
  if (step === 'delivery_poll_destination_failed' || step === 'delivery_poll_source_failed') {
    return 'epoch_intent_failed';
  }
  if (step === 'resume_invalid_owner' || step === 'resume_missing_nonce') {
    return 'interrupted';
  }
  if (step === 'resume_stale_timeout') {
    return 'timeout';
  }
  if (error === undefined || error === null || (typeof error === 'string' && error.length === 0)) {
    return 'unavailable';
  }
  try {
    if (error instanceof Error && safeOwnDiagnosticData(error, 'name') === 'APIError') {
      const status = safeOwnDiagnosticData(error, 'status');
      if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
        if (status === 401 || status === 403) return 'http_access_denied';
        if (status === 429) return 'http_429';
        if (status >= 400 && status <= 499) return 'http_4xx';
        if (status >= 500 && status <= 599) return 'http_5xx';
      }
    }
    const category = classifyError(error);
    if (category === 'auth') return 'access_denied';
    if (category === 'unknown') return 'other';
    return category;
  } catch {
    return 'other';
  }
}

export function buildEarnSettlementDiagnostics(input: {
  fromPhase?: unknown;
  submissionState?: unknown;
  step?: unknown;
  error?: unknown;
}): EarnSettlementDiagnostics {
  const earnSettlementFromPhase = pickClosed(input.fromPhase, EARN_SETTLEMENT_FROM_PHASES, 'unknown');
  const earnSettlementSubmissionState =
    input.submissionState === undefined
      ? 'absent'
      : pickClosed<EarnSettlementSubmissionState>(input.submissionState, STORED_SUBMISSION_STATES, 'unknown');
  const earnSettlementStep = pickClosed(input.step, EARN_SETTLEMENT_STEPS, 'unrecorded');
  const earnSettlementErrorClass = classifyEarnSettlementError(earnSettlementStep, input.error);
  return {
    earnSettlementFromPhase,
    earnSettlementSubmissionState,
    earnSettlementStep,
    earnSettlementErrorClass
  };
}
