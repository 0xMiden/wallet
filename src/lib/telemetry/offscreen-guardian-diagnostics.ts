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

export interface OffscreenGuardianDiagnostics {
  offscreenGuardianSubstep: OffscreenGuardianSubstep;
  offscreenGuardianPass: OffscreenGuardianPass;
  offscreenGuardianErrorClass: OffscreenGuardianErrorClass;
  offscreenGuardianSignReason: OffscreenGuardianSignReason;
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

const signFailureReasons = new WeakMap<object, OffscreenGuardianSignFailureReason>();
const submitGateRefusals = new WeakSet<object>();

export function toOffscreenSignFailureReason(reason: unknown): OffscreenGuardianSignFailureReason {
  return SIGN_FAILURE_REASON_SET.has(reason) ? (reason as OffscreenGuardianSignFailureReason) : 'other';
}

export function markOffscreenSignFailure(error: unknown, reason: OffscreenGuardianSignFailureReason): void {
  if (typeof error !== 'object' || error === null) return;
  signFailureReasons.set(error, toOffscreenSignFailureReason(reason));
}

export function readOffscreenSignReason(error: unknown): OffscreenGuardianSignReason {
  if (typeof error !== 'object' || error === null) return 'none';
  return signFailureReasons.get(error) ?? 'none';
}

export function markSubmitGateRefusal(error: unknown): void {
  if (typeof error !== 'object' || error === null) return;
  submitGateRefusals.add(error);
}

export function isSubmitGateRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return submitGateRefusals.has(error);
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
    offscreenGuardianSignReason: OFFSCREEN_GUARDIAN_SIGN_REASONS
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
  return {
    offscreenGuardianSubstep: substep,
    offscreenGuardianPass: pass,
    offscreenGuardianErrorClass: errorClass === 'offscreen_sign_failed' && signReason === 'none' ? 'error' : errorClass,
    offscreenGuardianSignReason: signReason
  };
}

const store = rootDiagnosticStore(validateOffscreenGuardianDiagnostics);
export const annotateOffscreenGuardian = store.annotate;
export const snapshotOffscreenGuardian = store.snapshot;
