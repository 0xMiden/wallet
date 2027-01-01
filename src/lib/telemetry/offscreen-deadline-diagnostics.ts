import { TRANSACTION_STAGES, type ITransactionStage } from 'lib/miden/db/types';
import { causeChain } from 'lib/miden/sdk/sdk-error-code';

import {
  closedDiagnosticPair,
  rootDiagnosticStore,
  ownDiagnosticData,
  safeOwnDiagnosticData
} from './closed-root-diagnostics';

export const OFFSCREEN_DEADLINE_METHODS = [
  'sendTransaction',
  'swapTransaction',
  'consumeNoteId',
  'newTransaction',
  'guardianPipeline',
  'unobserved'
] as const;
export type OffscreenDeadlineMethod = (typeof OFFSCREEN_DEADLINE_METHODS)[number];
export type OffscreenDeadlineStage = ITransactionStage | 'not_observed';
export interface OffscreenDeadlineDiagnostics {
  offscreenDeadlineMethod: OffscreenDeadlineMethod;
  offscreenDeadlineStage: OffscreenDeadlineStage;
}
export const validateOffscreenDeadlineDiagnostics = (value: unknown): OffscreenDeadlineDiagnostics | undefined =>
  closedDiagnosticPair(value, {
    offscreenDeadlineMethod: OFFSCREEN_DEADLINE_METHODS,
    offscreenDeadlineStage: [...TRANSACTION_STAGES, 'not_observed']
  });
const store = rootDiagnosticStore(validateOffscreenDeadlineDiagnostics);
export const annotateOffscreenDeadline = store.annotate;
export const snapshotOffscreenDeadline = store.snapshot;
export function isOwnStartedWriteDeadline(error: unknown): boolean {
  try {
    const facts = ownDiagnosticData(error, 'facts');
    const deadline = ownDiagnosticData(facts, 'deadline');
    return (
      ownDiagnosticData(error, 'reason') === 'deadline' &&
      ownDiagnosticData(facts, 'started') === true &&
      ownDiagnosticData(deadline, 'owner') === 'own' &&
      ownDiagnosticData(deadline, 'killer') === 'write' &&
      ownDiagnosticData(deadline, 'timer') === 'started'
    );
  } catch {
    return false;
  }
}

const reports = rootDiagnosticStore(validateOffscreenDeadlineDiagnostics);
export function transferOffscreenDeadline(source: unknown, target: unknown): void {
  reports.annotate(target, isOwnStartedWriteDeadline(source) ? store.snapshot(source) : undefined);
}
export function snapshotOffscreenDeadlineForCrash(error: unknown): OffscreenDeadlineDiagnostics | undefined {
  const observed = store.snapshot(error);
  return observed && isOwnStartedWriteDeadline(error) ? observed : reports.snapshot(error);
}

export const OFFSCREEN_DEADLINE_OWNERS = ['own', 'collateral', 'unavailable'] as const;
export const OFFSCREEN_DEADLINE_TIMERS = ['dispatch', 'backstop', 'started', 'resumed', 'unavailable'] as const;
export const OFFSCREEN_DEADLINE_KILLERS = ['write', 'read', 'unavailable'] as const;
export type OffscreenDeadlineOwner = (typeof OFFSCREEN_DEADLINE_OWNERS)[number];
export type OffscreenDeadlineTimerValue = (typeof OFFSCREEN_DEADLINE_TIMERS)[number];
export type OffscreenDeadlineKiller = (typeof OFFSCREEN_DEADLINE_KILLERS)[number];

export interface OffscreenDeadlineFacts {
  offscreenDeadlineOwner: OffscreenDeadlineOwner;
  offscreenDeadlineKiller: OffscreenDeadlineKiller;
  offscreenDeadlineTimer: OffscreenDeadlineTimerValue;
}

export const validateOffscreenDeadlineFacts = (value: unknown): OffscreenDeadlineFacts | undefined =>
  closedDiagnosticPair(value, {
    offscreenDeadlineOwner: OFFSCREEN_DEADLINE_OWNERS,
    offscreenDeadlineKiller: OFFSCREEN_DEADLINE_KILLERS,
    offscreenDeadlineTimer: OFFSCREEN_DEADLINE_TIMERS
  });

const deadlineFactsReports = rootDiagnosticStore(validateOffscreenDeadlineFacts);
export const annotateOffscreenDeadlineFacts = deadlineFactsReports.annotate;
export const snapshotOffscreenDeadlineFacts = deadlineFactsReports.snapshot;

export const TIMEOUT_ORIGINS = [
  'rpc_timeout',
  'delegated_prove_timeout',
  'prove_worker_init_timeout',
  'prove_worker_prove_timeout',
  'confirmation_timeout',
  'guardian_request_timeout',
  'sync_timeout',
  'grpc_deadline_exceeded',
  'offscreen_ready_timeout',
  'unclassified'
] as const;
export type TimeoutOrigin = (typeof TIMEOUT_ORIGINS)[number];
export type ClassifiedTimeoutOrigin = Exclude<TimeoutOrigin, 'unclassified'>;

export const validateTimeoutOrigin = (value: unknown): TimeoutOrigin | undefined =>
  TIMEOUT_ORIGINS.find(origin => origin === value);

export const validateClassifiedTimeoutOrigin = (value: unknown): ClassifiedTimeoutOrigin | undefined => {
  const origin = validateTimeoutOrigin(value);
  return origin === 'unclassified' ? undefined : origin;
};

const MAX_TIMEOUT_TEXT_LENGTH = 4096;
const MAX_TIMEOUT_CAUSE_LINKS = 64;
const OFFSCREEN_CALL_PREFIX = /^Offscreen call '[A-Za-z0-9_]+' failed: /;
const RPC_TIMEOUT_TEXT = /^RPC "[^"\r\n]{1,128}" timed out after \d{1,12}ms$/;
const DELEGATED_PROVE_TIMEOUT_TEXT = /^[A-Za-z0-9 _-]{1,64} timed out after \d{1,12}ms waiting for the remote prover$/;
const CONFIRMATION_TIMEOUT_TEXT = /^Transaction confirmation timed out after \d{1,12}ms$/;
const GUARDIAN_REQUEST_TIMEOUT_SUFFIX = / timed out after \d{1,12} ms$/;
export const GRPC_DEADLINE_TEXT = 'request to Miden node timed out; the node may be under heavy load';
const GRPC_DEADLINE_VARIANT = /\bDeadlineExceeded\b/;

function timeoutOriginFromLink(link: unknown): ClassifiedTimeoutOrigin | undefined {
  if (typeof link === 'object' && link !== null) {
    const name = safeOwnDiagnosticData(link, 'name');
    if (name === 'RpcTimeoutError') return 'rpc_timeout';
    if (name === 'ProveWorkerError') {
      const kind = safeOwnDiagnosticData(link, 'kind');
      if (kind === 'init-timeout') return 'prove_worker_init_timeout';
      if (kind === 'prove-timeout') return 'prove_worker_prove_timeout';
    }
    if (name === 'GuardianRequestTimeoutError' || name === 'GuardianProbeTimeoutError') {
      return 'guardian_request_timeout';
    }
  }
  const rawMessage = typeof link === 'string' ? link : safeOwnDiagnosticData(link, 'message');
  if (typeof rawMessage !== 'string') return undefined;
  const bounded = rawMessage.slice(0, MAX_TIMEOUT_TEXT_LENGTH);
  const text = bounded.replace(OFFSCREEN_CALL_PREFIX, '');
  if (text === 'Local prove failed in the prove worker (init-timeout)') return 'prove_worker_init_timeout';
  if (text === 'Local prove failed in the prove worker (prove-timeout)') return 'prove_worker_prove_timeout';
  if (RPC_TIMEOUT_TEXT.test(text)) return 'rpc_timeout';
  if (DELEGATED_PROVE_TIMEOUT_TEXT.test(text)) return 'delegated_prove_timeout';
  if (CONFIRMATION_TIMEOUT_TEXT.test(text)) return 'confirmation_timeout';
  if (text.startsWith('Guardian request to ') && GUARDIAN_REQUEST_TIMEOUT_SUFFIX.test(text)) {
    return 'guardian_request_timeout';
  }
  if (text === 'Sync timeout') return 'sync_timeout';
  if (text === 'Offscreen prover ready signal timed out (>30s)') return 'offscreen_ready_timeout';
  if (text.includes(GRPC_DEADLINE_TEXT) || GRPC_DEADLINE_VARIANT.test(text)) return 'grpc_deadline_exceeded';
  return undefined;
}

export function classifyTimeoutOrigin(error: unknown): ClassifiedTimeoutOrigin | undefined {
  try {
    let links = 0;
    for (const link of causeChain(error)) {
      const origin = timeoutOriginFromLink(link);
      if (origin !== undefined) return origin;
      if (++links >= MAX_TIMEOUT_CAUSE_LINKS) break;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const timeoutOriginStore = rootDiagnosticStore(validateClassifiedTimeoutOrigin);
export const annotateTimeoutOrigin = timeoutOriginStore.annotate;
export const snapshotTimeoutOrigin = timeoutOriginStore.snapshot;

export function resolveTimeoutOrigin(error: unknown): ClassifiedTimeoutOrigin | undefined {
  try {
    let links = 0;
    for (const link of causeChain(error)) {
      const origin = snapshotTimeoutOrigin(link) ?? timeoutOriginFromLink(link);
      if (origin !== undefined) return origin;
      if (++links >= MAX_TIMEOUT_CAUSE_LINKS) break;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const timeoutOriginReports = rootDiagnosticStore(validateTimeoutOrigin);
export const annotateTimeoutOriginReport = timeoutOriginReports.annotate;
export const snapshotTimeoutOriginForCrash = timeoutOriginReports.snapshot;

export const OFFSCREEN_TRANSPORT_CALL_SITES = ['sync_throw', 'async_reject', 'unavailable'] as const;
export const OFFSCREEN_TRANSPORT_ERROR_KINDS = [
  'dom_exception',
  'type_error',
  'range_error',
  'reference_error',
  'syntax_error',
  'error',
  'string',
  'plain_object',
  'undefined',
  'null',
  'other',
  'unavailable'
] as const;
export const OFFSCREEN_TRANSPORT_MESSAGE_SHAPES = [
  'missing_or_null',
  'accessor_or_non_own',
  'non_string',
  'empty',
  'port_or_channel',
  'context_invalidated',
  'no_receiver',
  'message_size',
  'frame_removed',
  'clone_error',
  'unrecognized_text',
  'unavailable'
] as const;

export type OffscreenTransportCallSite = (typeof OFFSCREEN_TRANSPORT_CALL_SITES)[number];
export type OffscreenTransportErrorKind = (typeof OFFSCREEN_TRANSPORT_ERROR_KINDS)[number];
export type OffscreenTransportMessageShape = (typeof OFFSCREEN_TRANSPORT_MESSAGE_SHAPES)[number];

export interface OffscreenTransportDiagnostics {
  offscreenTransportCallSite: OffscreenTransportCallSite;
  offscreenTransportErrorKind: OffscreenTransportErrorKind;
  offscreenTransportMessageShape: OffscreenTransportMessageShape;
}

export const validateOffscreenTransportDiagnostics = (value: unknown): OffscreenTransportDiagnostics | undefined =>
  closedDiagnosticPair(value, {
    offscreenTransportCallSite: OFFSCREEN_TRANSPORT_CALL_SITES,
    offscreenTransportErrorKind: OFFSCREEN_TRANSPORT_ERROR_KINDS,
    offscreenTransportMessageShape: OFFSCREEN_TRANSPORT_MESSAGE_SHAPES
  });

function classifyTransportErrorKind(error: unknown): OffscreenTransportErrorKind {
  if (error === undefined) return 'undefined';
  if (error === null) return 'null';
  if (typeof error === 'string') return 'string';
  if (typeof error !== 'object') return 'other';
  try {
    if (typeof DOMException === 'function' && error instanceof DOMException) return 'dom_exception';
    if (error instanceof TypeError) return 'type_error';
    if (error instanceof RangeError) return 'range_error';
    if (error instanceof ReferenceError) return 'reference_error';
    if (error instanceof SyntaxError) return 'syntax_error';
    if (error instanceof Error) return 'error';
    const proto = Object.getPrototypeOf(error);
    return proto === Object.prototype || proto === null ? 'plain_object' : 'other';
  } catch {
    return 'other';
  }
}

function classifyTransportMessageText(raw: string): OffscreenTransportMessageShape {
  const trimmed = raw.slice(0, MAX_TIMEOUT_TEXT_LENGTH).trim();
  if (trimmed.length === 0) return 'empty';
  const lower = trimmed.toLowerCase();
  if (/\b(?:port|channel)\b/.test(lower) && (lower.includes('closed') || lower.includes('disconnected'))) {
    return 'port_or_channel';
  }
  if (lower.includes('context invalidated')) return 'context_invalidated';
  if (lower.includes('receiving end')) return 'no_receiver';
  if (
    (lower.includes('message') || lower.includes('payload')) &&
    (lower.includes('exceeded') || lower.includes('maximum') || lower.includes('too large'))
  ) {
    return 'message_size';
  }
  if (/\bframe\b/.test(lower) && /\bremoved\b/.test(lower)) return 'frame_removed';
  if (lower.includes('could not be cloned') || lower.includes('structured clone')) return 'clone_error';
  return 'unrecognized_text';
}

function classifyTransportMessageShape(error: unknown): OffscreenTransportMessageShape {
  if (error === null || error === undefined) return 'missing_or_null';
  if (typeof error === 'string') return classifyTransportMessageText(error);
  if (typeof error !== 'object') return 'missing_or_null';
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'message');
    if (descriptor === undefined) {
      return 'message' in error ? 'accessor_or_non_own' : 'missing_or_null';
    }
    if (!Object.prototype.hasOwnProperty.call(descriptor, 'value')) return 'accessor_or_non_own';
    if (typeof descriptor.value !== 'string') return 'non_string';
    return classifyTransportMessageText(descriptor.value);
  } catch {
    return 'accessor_or_non_own';
  }
}

export function classifyOffscreenTransportError(
  error: unknown,
  callSite: OffscreenTransportCallSite = 'unavailable'
): OffscreenTransportDiagnostics {
  return {
    offscreenTransportCallSite: OFFSCREEN_TRANSPORT_CALL_SITES.find(site => site === callSite) ?? 'unavailable',
    offscreenTransportErrorKind: classifyTransportErrorKind(error),
    offscreenTransportMessageShape: classifyTransportMessageShape(error)
  };
}

const transportStore = rootDiagnosticStore(validateOffscreenTransportDiagnostics);
export const annotateOffscreenTransport = transportStore.annotate;
export const snapshotOffscreenTransport = transportStore.snapshot;

const transportReports = rootDiagnosticStore(validateOffscreenTransportDiagnostics);
export function transferOffscreenTransport(source: unknown, target: unknown): void {
  try {
    const isTransport = ownDiagnosticData(source, 'reason') === 'transport';
    transportReports.annotate(target, isTransport ? transportStore.snapshot(source) : undefined);
  } catch {
    transportReports.annotate(target, undefined);
  }
}
export const snapshotOffscreenTransportForCrash = transportReports.snapshot;

export const OFFSCREEN_DEADLINE_EXTRA_KEYS = [
  'offscreenDeadlineOwner',
  'offscreenDeadlineKiller',
  'offscreenDeadlineTimer',
  'timeoutOrigin',
  'offscreenTransportCallSite',
  'offscreenTransportErrorKind',
  'offscreenTransportMessageShape'
] as const;
