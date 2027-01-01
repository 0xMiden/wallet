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

export const CHAIN_SYNC_TIMEOUT_OWNERS = [
  'proposal_sync_chain',
  'proposal_fee_faucet_read',
  'switch_guardian_sync_state',
  'adopt_commitment_read',
  'adopt_sync_chain'
] as const;
export type ChainSyncTimeoutOwner = (typeof CHAIN_SYNC_TIMEOUT_OWNERS)[number];

export interface ChainSyncTimeoutDiagnostics {
  chainSyncTimeoutOwner: ChainSyncTimeoutOwner;
}

export const TIP_PREPARATION_SUBSTEPS = ['sync_chain', 'fee_faucet_read', 'sync_height_read'] as const;
export type TipPreparationSubstep = (typeof TIP_PREPARATION_SUBSTEPS)[number];

export const TIP_PREPARATION_TIMEOUT_SOURCES = ['timeout_error', 'node_deadline', 'other_timeout'] as const;
export type TipPreparationTimeoutSource = (typeof TIP_PREPARATION_TIMEOUT_SOURCES)[number];

export interface TipPreparationDiagnostics {
  tipPreparationSubstep: TipPreparationSubstep;
  tipPreparationTimeoutSource: TipPreparationTimeoutSource;
}

const MAX_CAUSE_LINKS = 4;
const MAX_CLIENT_TERMINATED_LINKS = 64;
export const PROTOCOL_TEXT_LIMIT = 4096;
export const ASSERTION_CODE = /assertion failed with error code:\s{0,8}(\d{1,20})(?!\d)/;
// VM 0.35 `U32AssertionFailed` puts its code after the check's own text, beside the stack values it refused.
export const U32_ASSERTION_CODE =
  /u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error code:\s{0,8}(\d{1,20})(?!\d)/;
export const REQUEST_FAILED = /grpc request failed for ([a-z_]{1,64}): /;
export const GRPC_DEADLINE_EXCEEDED_TEXT = 'request to Miden node timed out; the node may be under heavy load';
const NODE_DEADLINE_PATTERN = new RegExp(`${REQUEST_FAILED.source}${GRPC_DEADLINE_EXCEEDED_TEXT}`);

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
const SIGNING_TIMEOUT_NAMES: ReadonlySet<string> = new Set(TIMEOUT_SOURCE_BY_ERROR_NAME.keys());
const CHAIN_SYNC_TIMEOUT_NAMES: ReadonlySet<string> = new Set(['TimeoutError', 'RpcTimeoutError']);
const TIP_PREPARATION_TIMEOUT_NAMES: ReadonlySet<string> = new Set(['TimeoutError']);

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

const hasNodeDeadline = (links: readonly unknown[]): boolean => {
  for (const link of links) {
    const message = rootErrorMessage(link);
    if (message.length > 0 && NODE_DEADLINE_PATTERN.test(message.slice(0, PROTOCOL_TEXT_LIMIT))) {
      return true;
    }
  }
  return false;
};

type TimeoutMatch =
  | { kind: 'watchdog' }
  | { kind: 'named'; name: string }
  | { kind: 'node_deadline' }
  | { kind: 'classified' };

function matchTimeoutRejection(
  error: unknown,
  acceptedNames: ReadonlySet<string>,
  includeNodeDeadline = false
): TimeoutMatch | undefined {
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
      return safeIs(isLockWatchdogEviction, link) ? { kind: 'watchdog' } : undefined;
    }
  }
  const rootMessage = rootErrorMessage(error);
  if (links.some(link => safeIs(isClientTerminatedError, link)) || /WebClient terminated/.test(rootMessage)) {
    return undefined;
  }
  if (
    hasProtocolAssertion(error) ||
    /advice stack read failed/i.test(rootMessage) ||
    /failed to execute transaction/i.test(rootMessage)
  ) {
    return undefined;
  }
  for (const link of shallowLinks) {
    const name = errorNameOf(link);
    if (name !== undefined && acceptedNames.has(name)) return { kind: 'named', name };
  }
  if (includeNodeDeadline && hasNodeDeadline(shallowLinks)) return { kind: 'node_deadline' };
  try {
    return classifyError(error) === 'timeout' ? { kind: 'classified' } : undefined;
  } catch {
    return undefined;
  }
}

export function classifySigningTimeoutSource(error: unknown): SigningTimeoutSource | undefined {
  const match = matchTimeoutRejection(error, SIGNING_TIMEOUT_NAMES);
  if (match === undefined) return undefined;
  if (match.kind === 'watchdog') return 'wasm_lock_watchdog';
  if (match.kind === 'named') return TIMEOUT_SOURCE_BY_ERROR_NAME.get(match.name) ?? 'other_timeout';
  return 'other_timeout';
}

export function isChainSyncTimeoutError(error: unknown): boolean {
  const match = matchTimeoutRejection(error, CHAIN_SYNC_TIMEOUT_NAMES, true);
  return match !== undefined && match.kind !== 'watchdog';
}

export function classifyTipPreparationTimeoutSource(error: unknown): TipPreparationTimeoutSource | undefined {
  const match = matchTimeoutRejection(error, TIP_PREPARATION_TIMEOUT_NAMES, true);
  if (match === undefined || match.kind === 'watchdog') return undefined;
  if (match.kind === 'named') return 'timeout_error';
  if (match.kind === 'node_deadline') return 'node_deadline';
  return 'other_timeout';
}

const validateSigningTimeoutDiagnostics = (value: unknown): SigningTimeoutDiagnostics | undefined =>
  closedDiagnosticPair<SigningTimeoutDiagnostics>(value, {
    signingTimeoutSource: SIGNING_TIMEOUT_SOURCES,
    signingStepWaitBucket: SIGNING_STEP_WAIT_BUCKETS
  });

const validateChainSyncTimeoutDiagnostics = (value: unknown): ChainSyncTimeoutDiagnostics | undefined =>
  closedDiagnosticPair<ChainSyncTimeoutDiagnostics>(value, {
    chainSyncTimeoutOwner: CHAIN_SYNC_TIMEOUT_OWNERS
  });

const validateTipPreparationDiagnostics = (value: unknown): TipPreparationDiagnostics | undefined =>
  closedDiagnosticPair<TipPreparationDiagnostics>(value, {
    tipPreparationSubstep: TIP_PREPARATION_SUBSTEPS,
    tipPreparationTimeoutSource: TIP_PREPARATION_TIMEOUT_SOURCES
  });

const store = rootDiagnosticStore(validateSigningTimeoutDiagnostics);
export const annotateSigningTimeout = store.annotate;
export const snapshotSigningTimeout = store.snapshot;

const chainSyncTimeoutStore = rootDiagnosticStore(validateChainSyncTimeoutDiagnostics);
export const annotateChainSyncTimeout = chainSyncTimeoutStore.annotate;
export const snapshotChainSyncTimeout = chainSyncTimeoutStore.snapshot;

const tipPreparationStore = rootDiagnosticStore(validateTipPreparationDiagnostics);
export const annotateTipPreparation = tipPreparationStore.annotate;
export const snapshotTipPreparation = tipPreparationStore.snapshot;
