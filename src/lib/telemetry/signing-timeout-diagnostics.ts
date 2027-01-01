import { errorNameOf, isOperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { causeChain, isClientTerminatedError } from 'lib/miden/sdk/sdk-error-code';
import { isWasmClientPoisonedError, poisonReasonOf } from 'lib/miden/sdk/wasm-client-poison';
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

const isWebClientTerminatedText = (error: unknown): boolean => {
  try {
    const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
    return /WebClient terminated/.test(message);
  } catch {
    return false;
  }
};

export function classifySigningTimeoutSource(error: unknown): SigningTimeoutSource | undefined {
  const links: unknown[] = [];
  for (const link of causeChain(error)) {
    links.push(link);
    if (links.length === MAX_CAUSE_LINKS) break;
  }
  // Match transaction-failure precedence: refusal bodies and non-timeout kills must not read as timeouts.
  for (const link of links) {
    if (errorNameOf(link) === 'GuardianHttpError' || safeIs(isHotKeyFailure, link)) return undefined;
  }
  for (const link of links) {
    if (safeIs(isOperationAbortedError, link)) return undefined;
    if (safeIs(isWasmClientPoisonedError, link)) {
      return poisonReasonOf(link) === 'watchdog' ? 'wasm_lock_watchdog' : undefined;
    }
  }
  if (links.some(link => safeIs(isClientTerminatedError, link)) || isWebClientTerminatedText(error)) return undefined;
  for (const link of links) {
    const name = errorNameOf(link);
    const source = name === undefined ? undefined : TIMEOUT_SOURCE_BY_ERROR_NAME.get(name);
    if (source !== undefined) return source;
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
