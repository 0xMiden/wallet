import { errorNameOf, isOperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { causeChain, errorMessageParts, isClientTerminatedError } from 'lib/miden/sdk/sdk-error-code';
import { isLockWatchdogEviction, isWasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { isHotKeyFailure } from 'lib/secure-hot-key/failure';

import { classifyError } from './classify';
import { closedDiagnosticPair, rootDiagnosticStore } from './closed-root-diagnostics';

export const SIGNING_TIMEOUT_SOURCES = ['wasm_lock_watchdog', 'guardian_request_timeout', 'other_timeout'] as const;
export type SigningTimeoutSource = (typeof SIGNING_TIMEOUT_SOURCES)[number];

export const SIGNING_STEP_WAIT_BUCKETS = [
  'under_10s',
  '10_to_30s',
  '30_to_60s',
  '60_to_120s',
  'over_120s',
  'unavailable'
] as const;
export type SigningStepWaitBucket = (typeof SIGNING_STEP_WAIT_BUCKETS)[number];

export interface SigningTimeoutDiagnostics {
  signingTimeoutSource: SigningTimeoutSource;
  signingStepWaitBucket: SigningStepWaitBucket;
}

const MAX_CAUSE_LINKS = 4;
const MAX_CLIENT_TERMINATED_LINKS = 64;
const PROTOCOL_TEXT_LIMIT = 4096;
const ASSERTION_CODE = /assertion failed with error code:\s{0,8}(\d{1,20})(?!\d)/;
const U32_ASSERTION_CODE =
  /u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error code:\s{0,8}(\d{1,20})(?!\d)/;

const SIGNING_TIMEOUT_PROPOSAL_STEPS: ReadonlySet<unknown> = new Set([
  'sign_lock',
  'proposal_sign',
  'custom_advice',
  'proposal_request'
]);

const TIMEOUT_SOURCE_BY_ERROR_NAME = new Map<string, SigningTimeoutSource>([
  ['GuardianRequestTimeoutError', 'guardian_request_timeout'],
  ['TimeoutError', 'other_timeout']
]);

export const isSigningTimeoutProposalStep = (step: unknown): boolean => SIGNING_TIMEOUT_PROPOSAL_STEPS.has(step);

export function signingStepWaitBucketOf(elapsedMs: number): SigningStepWaitBucket {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return 'unavailable';
  if (elapsedMs < 10_000) return 'under_10s';
  if (elapsedMs < 30_000) return '10_to_30s';
  if (elapsedMs < 60_000) return '30_to_60s';
  if (elapsedMs < 120_000) return '60_to_120s';
  return 'over_120s';
}

const safeIs = (check: (value: unknown) => boolean, value: unknown): boolean => {
  try {
    return check(value);
  } catch {
    return false;
  }
};

const rootErrorMessage = (error: unknown): string => {
  try {
    return typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  } catch {
    return '';
  }
};

const hasProtocolAssertion = (error: unknown): boolean => {
  try {
    return errorMessageParts(error).some(part => {
      const text = part.slice(0, PROTOCOL_TEXT_LIMIT);
      return ASSERTION_CODE.test(text) || U32_ASSERTION_CODE.test(text);
    });
  } catch {
    return false;
  }
};

export function classifySigningTimeoutSource(error: unknown): SigningTimeoutSource | undefined {
  const links: unknown[] = [];
  for (const link of causeChain(error)) {
    links.push(link);
    if (links.length === MAX_CLIENT_TERMINATED_LINKS) break;
  }
  const shallowLinks = links.slice(0, MAX_CAUSE_LINKS);
  // Match transaction-failure precedence: refusal bodies and non-timeout kills must not read as timeouts.
  for (const link of shallowLinks) {
    if (errorNameOf(link) === 'GuardianHttpError' || safeIs(isHotKeyFailure, link)) return undefined;
  }
  for (const link of shallowLinks) {
    if (safeIs(isOperationAbortedError, link)) return undefined;
    if (safeIs(isWasmClientPoisonedError, link)) {
      return safeIs(isLockWatchdogEviction, link) ? 'wasm_lock_watchdog' : undefined;
    }
  }
  const rootMessage = rootErrorMessage(error);
  if (links.some(link => safeIs(isClientTerminatedError, link)) || /WebClient terminated/.test(rootMessage)) {
    return undefined;
  }
  for (const link of shallowLinks) {
    const name = errorNameOf(link);
    const source = name === undefined ? undefined : TIMEOUT_SOURCE_BY_ERROR_NAME.get(name);
    if (source !== undefined) return source;
  }
  if (
    hasProtocolAssertion(error) ||
    /advice stack read failed/i.test(rootMessage) ||
    /failed to execute transaction/i.test(rootMessage)
  ) {
    return undefined;
  }
  try {
    return classifyError(error) === 'timeout' ? 'other_timeout' : undefined;
  } catch {
    return undefined;
  }
}

const validateSigningTimeoutDiagnostics = (value: unknown): SigningTimeoutDiagnostics | undefined =>
  closedDiagnosticPair<SigningTimeoutDiagnostics>(value, {
    signingTimeoutSource: SIGNING_TIMEOUT_SOURCES,
    signingStepWaitBucket: SIGNING_STEP_WAIT_BUCKETS
  });

const store = rootDiagnosticStore(validateSigningTimeoutDiagnostics);
export const annotateSigningTimeout = store.annotate;
export const snapshotSigningTimeout = store.snapshot;
