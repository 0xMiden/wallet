import { SubmitCrossingUnrecordedError, causeChain } from 'lib/miden/sdk/sdk-error-code';

import { closedDiagnosticPair, rootDiagnosticStore } from './closed-root-diagnostics';

export const OFFSCREEN_GUARDIAN_SUBSTEPS = [
  'request_deserialize',
  'prepare_tip',
  'request_guard',
  'request_observation',
  'execute_request',
  'ignored_input_notes',
  'prove_local',
  'prove_delegate',
  'prove_fallback',
  'proof_evidence',
  'submit_gate',
  'one_click_deadline',
  'canary_deadline',
  'unobserved'
] as const;
export type OffscreenGuardianSubstep = (typeof OFFSCREEN_GUARDIAN_SUBSTEPS)[number];

export const OFFSCREEN_GUARDIAN_PASSES = ['initial', 'reexecution', 'unavailable'] as const;
export type OffscreenGuardianPass = (typeof OFFSCREEN_GUARDIAN_PASSES)[number];

export const OFFSCREEN_GUARDIAN_ERROR_CLASSES = [
  'type_error',
  'range_error',
  'reference_error',
  'syntax_error',
  'wasm_runtime_error',
  'prove_worker_error',
  'ignored_input_notes_fee_unknown',
  'empty_ignored_input_notes',
  'bound_block_not_declared',
  'chain_behind_bound_block',
  'offscreen_sign_failed',
  'submit_gate_refused',
  'error',
  'string',
  'non_error',
  'unavailable'
] as const;
export type OffscreenGuardianErrorClass = (typeof OFFSCREEN_GUARDIAN_ERROR_CLASSES)[number];

export const OFFSCREEN_GUARDIAN_SIGN_REASONS = [
  'none',
  'no_ambient_op',
  'no_response',
  'locked',
  'rejected',
  'not_found',
  'internal',
  'other'
] as const;
export type OffscreenGuardianSignReason = (typeof OFFSCREEN_GUARDIAN_SIGN_REASONS)[number];

export type OffscreenGuardianSignFailureReason = Exclude<OffscreenGuardianSignReason, 'none'>;

export const OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS = [
  'none',
  'offscreen_inactive',
  'no_response',
  'not_awaiting_submit',
  'retract_unsupported',
  'already_settled',
  'storage_unavailable',
  'wallet_locked',
  'crossing_write_failed',
  'retain_row_unmarked',
  'retain_journal_lock',
  'retain_journal_read',
  'retain_network_changed',
  'retain_dexie_read',
  'retain_serialize',
  'retain_journal_capacity',
  'retain_journal_validate',
  'retain_journal_encrypt',
  'retain_storage_write',
  'retain_readback_mismatch',
  'retain_failed',
  'record_failed',
  'op_ended_during_record',
  'other'
] as const;
export type OffscreenGuardianSubmitGateReason = (typeof OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS)[number];

export type OffscreenGuardianSubmitGateFailureReason = Exclude<OffscreenGuardianSubmitGateReason, 'none'>;

export interface OffscreenGuardianDiagnostics {
  offscreenGuardianSubstep: OffscreenGuardianSubstep;
  offscreenGuardianPass: OffscreenGuardianPass;
  offscreenGuardianErrorClass: OffscreenGuardianErrorClass;
  offscreenGuardianSignReason: OffscreenGuardianSignReason;
  offscreenGuardianSubmitGateReason: OffscreenGuardianSubmitGateReason;
}

const ERROR_CLASS_BY_NAME = new Map<unknown, OffscreenGuardianErrorClass>([
  ['TypeError', 'type_error'],
  ['RangeError', 'range_error'],
  ['ReferenceError', 'reference_error'],
  ['SyntaxError', 'syntax_error'],
  ['RuntimeError', 'wasm_runtime_error'],
  ['ProveWorkerError', 'prove_worker_error'],
  ['IgnoredInputNotesFeeUnknownError', 'ignored_input_notes_fee_unknown'],
  ['EmptyIgnoredInputNotesError', 'empty_ignored_input_notes'],
  ['BoundBlockNotDeclaredError', 'bound_block_not_declared'],
  ['ChainBehindBoundBlockError', 'chain_behind_bound_block']
]);

const SIGN_FAILURE_REASON_SET: ReadonlySet<unknown> = new Set(
  OFFSCREEN_GUARDIAN_SIGN_REASONS.filter(reason => reason !== 'none')
);

const SUBMIT_GATE_FAILURE_REASON_SET: ReadonlySet<unknown> = new Set(
  OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS.filter(reason => reason !== 'none')
);

const MAX_SUBMIT_GATE_CAUSE_DEPTH = 16;

const signFailureReasons = new WeakMap<object, OffscreenGuardianSignFailureReason>();
const submitGateRefusals = new WeakMap<object, OffscreenGuardianSubmitGateFailureReason>();
const submitGateRecordFailureReasons = new WeakMap<object, OffscreenGuardianSubmitGateFailureReason>();

export function toOffscreenSignFailureReason(reason: unknown): OffscreenGuardianSignFailureReason {
  return SIGN_FAILURE_REASON_SET.has(reason) ? (reason as OffscreenGuardianSignFailureReason) : 'other';
}

export function markOffscreenSignFailure(error: unknown, reason: OffscreenGuardianSignFailureReason): void {
  if (typeof error !== 'object' || error === null) return;
  signFailureReasons.set(error, toOffscreenSignFailureReason(reason));
}

function readOffscreenSignReason(error: unknown): OffscreenGuardianSignReason {
  if (typeof error !== 'object' || error === null) return 'none';
  return signFailureReasons.get(error) ?? 'none';
}

export function toOffscreenSubmitGateFailureReason(reason: unknown): OffscreenGuardianSubmitGateFailureReason {
  return SUBMIT_GATE_FAILURE_REASON_SET.has(reason) ? (reason as OffscreenGuardianSubmitGateFailureReason) : 'other';
}

export function markSubmitGateRefusal(
  error: unknown,
  reason: OffscreenGuardianSubmitGateFailureReason = 'other'
): void {
  if (typeof error !== 'object' || error === null) return;
  submitGateRefusals.set(error, toOffscreenSubmitGateFailureReason(reason));
}

export function readOffscreenSubmitGateReason(error: unknown): OffscreenGuardianSubmitGateReason {
  if (typeof error !== 'object' || error === null) return 'none';
  return submitGateRefusals.get(error) ?? 'none';
}

function findSubmitGateRecordFailureReason(
  error: unknown,
  includeErrorField = true
): OffscreenGuardianSubmitGateFailureReason | undefined {
  let depth = 0;
  let fallback: OffscreenGuardianSubmitGateFailureReason | undefined;
  for (const current of causeChain(error)) {
    if (depth++ >= MAX_SUBMIT_GATE_CAUSE_DEPTH) return fallback;
    if (typeof current !== 'object' || current === null) return fallback;
    const tagged = submitGateRecordFailureReasons.get(current);
    if (tagged !== undefined) return tagged;
    if (
      includeErrorField &&
      fallback === undefined &&
      current instanceof SubmitCrossingUnrecordedError &&
      current.gateFailureReason !== undefined
    ) {
      fallback = toOffscreenSubmitGateFailureReason(current.gateFailureReason);
    }
  }
  return fallback;
}

export function markSubmitGateRecordFailure(error: unknown, reason: OffscreenGuardianSubmitGateFailureReason): void {
  if (typeof error !== 'object' || error === null) return;
  if (findSubmitGateRecordFailureReason(error, false) !== undefined) return;
  submitGateRecordFailureReasons.set(error, toOffscreenSubmitGateFailureReason(reason));
}

export function readSubmitGateRecordFailureReason(error: unknown): OffscreenGuardianSubmitGateFailureReason {
  return findSubmitGateRecordFailureReason(error) ?? 'record_failed';
}

export function classifyOffscreenGuardianErrorClass(error: unknown): OffscreenGuardianErrorClass {
  if (error === null || error === undefined) return 'unavailable';
  if (typeof error === 'string') return 'string';
  if (typeof error !== 'object') return 'non_error';
  if (signFailureReasons.has(error)) return 'offscreen_sign_failed';
  if (submitGateRefusals.has(error)) return 'submit_gate_refused';
  try {
    if (error instanceof WebAssembly.RuntimeError) return 'wasm_runtime_error';
  } catch {
    return 'non_error';
  }
  let name: unknown;
  try {
    name = Reflect.get(error, 'name');
  } catch {
    name = undefined;
  }
  const mapped = ERROR_CLASS_BY_NAME.get(name);
  if (mapped !== undefined) return mapped;
  try {
    return error instanceof Error ? 'error' : 'non_error';
  } catch {
    return 'non_error';
  }
}

export function validateOffscreenGuardianDiagnostics(value: unknown): OffscreenGuardianDiagnostics | undefined {
  const safe = closedDiagnosticPair<OffscreenGuardianDiagnostics>(value, {
    offscreenGuardianSubstep: OFFSCREEN_GUARDIAN_SUBSTEPS,
    offscreenGuardianPass: OFFSCREEN_GUARDIAN_PASSES,
    offscreenGuardianErrorClass: OFFSCREEN_GUARDIAN_ERROR_CLASSES,
    offscreenGuardianSignReason: OFFSCREEN_GUARDIAN_SIGN_REASONS,
    offscreenGuardianSubmitGateReason: OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS
  });
  if (safe === undefined) return undefined;
  if (
    safe.offscreenGuardianSignReason !== 'none' &&
    safe.offscreenGuardianSubstep !== 'execute_request' &&
    safe.offscreenGuardianSubstep !== 'unobserved'
  ) {
    return undefined;
  }
  if (safe.offscreenGuardianErrorClass === 'offscreen_sign_failed' && safe.offscreenGuardianSignReason === 'none') {
    return undefined;
  }
  if (
    (safe.offscreenGuardianErrorClass === 'submit_gate_refused') !==
    (safe.offscreenGuardianSubmitGateReason !== 'none')
  ) {
    return undefined;
  }
  return safe;
}

export function buildOffscreenGuardianDiagnostics(
  error: unknown,
  substep: OffscreenGuardianSubstep,
  pass: OffscreenGuardianPass,
  explicitSignReason?: OffscreenGuardianSignReason
): OffscreenGuardianDiagnostics {
  const errorClass = classifyOffscreenGuardianErrorClass(error);
  const directSignReason = readOffscreenSignReason(error);
  const candidateSignReason = directSignReason !== 'none' ? directSignReason : (explicitSignReason ?? 'none');
  const signReason = substep === 'execute_request' || substep === 'unobserved' ? candidateSignReason : 'none';
  const submitGateReason = errorClass === 'submit_gate_refused' ? readOffscreenSubmitGateReason(error) : 'none';
  return {
    offscreenGuardianSubstep: substep,
    offscreenGuardianPass: pass,
    offscreenGuardianErrorClass: errorClass === 'offscreen_sign_failed' && signReason === 'none' ? 'error' : errorClass,
    offscreenGuardianSignReason: signReason,
    offscreenGuardianSubmitGateReason: submitGateReason
  };
}

const store = rootDiagnosticStore(validateOffscreenGuardianDiagnostics);
export const annotateOffscreenGuardian = store.annotate;
export const snapshotOffscreenGuardian = store.snapshot;
