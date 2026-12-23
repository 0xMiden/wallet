import { Note, NoteFile, TransactionSummary } from '@miden-sdk/miden-sdk/lazy';
import type { GuardianHttpClient, ProposalExecution, StatusResponse } from '@openzeppelin/guardian-client';
import {
  GuardianExecutionInDoubtError,
  GuardianExecutionRefusedError,
  GuardianHttpError,
  describeLocalExecutionReason,
  localExecutionReason,
  type ExecutionWaitOptions,
  type LocalExecutionReason,
  type Proposal,
  type ProposalExecutionMode
} from '@openzeppelin/miden-multisig-client';

import { splitExecutedOutputNotes } from 'lib/miden/activity/fee-notes';
import type { IConsumedAssetTotal, SubmitEvidenceFields } from 'lib/miden/db/types';
import { toNoteTypeString } from 'lib/miden/helpers';
import { isMobile } from 'lib/platform';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';

import { withTimeout } from './discover';
import { getBech32AddressFromAccountId } from '../sdk/helpers';
import {
  assertWasmHoldCurrent,
  getCurrentWasmLockHold,
  retireWasmClientForCaughtTrap,
  retireWasmClientForUnheldTrap,
  yieldWasmClientLock,
  type WasmLockHold
} from '../sdk/miden-client';
import { isKilledPipeline, isWasmTrap, rethrowTrapOrKill } from '../sdk/sdk-error-code';

export const GUARDIAN_STATUS_TIMEOUT_MS = 5_000;
export const GUARDIAN_EXECUTION_CACHE_TTL_MS = 60_000;
export const GUARDIAN_EXECUTION_FAILURE_CACHE_TTL_MS = 15_000;
export const getDefaultGuardianExecutionWaitMs = (): number => (isMobile() ? 90_000 : 5 * 60 * 1_000);

const guardianSubmitEvidence = new WeakMap<object, SubmitEvidenceFields>();

export function attachGuardianSubmitEvidence(error: unknown, evidence: SubmitEvidenceFields | undefined): void {
  if (!evidence || typeof error !== 'object' || error === null) return;
  guardianSubmitEvidence.set(error, evidence);
}

export function getGuardianSubmitEvidence(error: unknown): SubmitEvidenceFields | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return guardianSubmitEvidence.get(error);
}

type ExecutionCacheEntry = {
  enabled: boolean;
  expiresAt: number;
};

const executionCapabilityCache = new Map<string, ExecutionCacheEntry>();
const disabledOverrideVersions = new Map<string, number>();
let executionCacheGeneration = 0;

function normalizeEndpointKey(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '').toLowerCase();
}

export function clearGuardianExecutionCache(): void {
  executionCacheGeneration += 1;
  disabledOverrideVersions.clear();
  executionCapabilityCache.clear();
}

export function cacheGuardianExecutionDisabled(endpoint: string, nowMs = Date.now()): void {
  const key = normalizeEndpointKey(endpoint);
  disabledOverrideVersions.set(key, (disabledOverrideVersions.get(key) ?? 0) + 1);
  executionCapabilityCache.set(key, {
    enabled: false,
    expiresAt: nowMs + GUARDIAN_EXECUTION_CACHE_TTL_MS
  });
}

function isGuardianExecutionSupportedVersion(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return Number.isSafeInteger(major) && Number.isSafeInteger(minor) && (major > 0 || (major === 0 && minor >= 22));
}

export function isGuardianExecutionStatusEnabled(status: StatusResponse | undefined | null): boolean {
  return status?.execution?.enabled === true && isGuardianExecutionSupportedVersion(status?.version);
}

/**
 * Probe `GET /status` to check whether a Guardian server supports delegated
 * execution (`version >= 0.22.0` and `execution.enabled === true`). Never
 * throws: pre-0.22 servers, servers without a configured prover, and transient
 * network failures all return `false` so callers fall back cleanly to
 * local/Miden-delegated proving.
 */
export async function fetchGuardianExecutionEnabled(
  guardian: Pick<GuardianHttpClient, 'getStatus'> | undefined,
  endpoint: string,
  options: { timeoutMs?: number; skipCache?: boolean; nowMs?: number } = {}
): Promise<boolean> {
  if (!guardian || typeof guardian.getStatus !== 'function') {
    return false;
  }
  const key = normalizeEndpointKey(endpoint);
  const now = options.nowMs ?? Date.now();
  if (!options.skipCache) {
    const cached = executionCapabilityCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.enabled;
    }
  }
  const clearGen = executionCacheGeneration;
  const overrideGen = disabledOverrideVersions.get(key) ?? 0;
  try {
    const status = await withTimeout(
      guardian.getStatus(),
      options.timeoutMs ?? GUARDIAN_STATUS_TIMEOUT_MS,
      'Guardian status capability check'
    );
    const enabled = isGuardianExecutionStatusEnabled(status);
    if (clearGen === executionCacheGeneration && overrideGen === (disabledOverrideVersions.get(key) ?? 0)) {
      executionCapabilityCache.set(key, {
        enabled,
        expiresAt: now + GUARDIAN_EXECUTION_CACHE_TTL_MS
      });
    }
    return enabled;
  } catch {
    if (clearGen === executionCacheGeneration && overrideGen === (disabledOverrideVersions.get(key) ?? 0)) {
      executionCapabilityCache.set(key, {
        enabled: false,
        expiresAt: now + GUARDIAN_EXECUTION_FAILURE_CACHE_TTL_MS
      });
    }
    return false;
  }
}

export function guardianLocalExecutionReason(
  proposal: Pick<Proposal, 'metadata' | 'txSummary'>
): LocalExecutionReason | null {
  return localExecutionReason(proposal as Proposal);
}

export function shouldRequestGuardianExecution(
  executionMode: ProposalExecutionMode,
  proposal: Pick<Proposal, 'metadata' | 'txSummary'>
): boolean {
  return executionMode === 'guardian_executable' && guardianLocalExecutionReason(proposal) === null;
}

export function describeGuardianLocalExecutionFallback(reason: LocalExecutionReason): string {
  return describeLocalExecutionReason(reason);
}

export class GuardianExecutionFailedError extends Error {
  readonly proposalId: string;
  readonly execution: ProposalExecution;
  readonly pendingTransactionId: string | null;
  readonly rolledBack: boolean;

  constructor(details: {
    proposalId: string;
    execution: ProposalExecution;
    pendingTransactionId: string | null;
    rolledBack: boolean;
  }) {
    const code = details.execution.error?.code ?? 'unknown';
    const message = details.execution.error?.message ?? 'Guardian execution failed';
    super(`Guardian execution failed for proposal ${details.proposalId} (${code}): ${message}`);
    this.name = 'GuardianExecutionFailedError';
    this.proposalId = details.proposalId;
    this.execution = details.execution;
    this.pendingTransactionId = details.pendingTransactionId;
    this.rolledBack = details.rolledBack;
  }
}

export interface GuardianExecutionResult {
  execution: ProposalExecution;
  pendingTransactionId: string | null;
  outputNoteIds: string[];
  feeAmount?: bigint;
  feeFaucetId?: string;
}

export interface SummaryOutputInfo {
  outputNoteIds: string[];
  feeAmount?: bigint;
  feeFaucetId?: string;
}

export function isGuardianExecutionInDoubt(error: unknown): error is GuardianExecutionInDoubtError {
  return error instanceof GuardianExecutionInDoubtError;
}

function isConclusiveHttpRefusal(error: GuardianHttpError): boolean {
  return error.rawCode !== null && error.status >= 400 && error.status < 500 && error.code !== 'execution_busy';
}

export function isConclusiveGuardianExecutionRefusal(error: unknown): boolean {
  if (error instanceof GuardianHttpError) {
    return isConclusiveHttpRefusal(error);
  }
  if (error instanceof GuardianExecutionRefusedError) {
    // GuardianExecutionRefusedError drops HTTP status and stores the GuardianHttpError on `cause`.
    // Using `retryable` misclassifies both non-retryable 5xx (in-doubt) and retryable 429 (conclusive).
    return error.cause instanceof GuardianHttpError && isConclusiveHttpRefusal(error.cause);
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'ProposalNotHeldLocallyError' || error.name === 'LocalExecutionRequiredError')
  );
}

export function retireTrapForCurrentContext(error: unknown): void {
  if (!isWasmTrap(error)) return;
  const hold = getCurrentWasmLockHold();
  if (hold !== null) {
    retireWasmClientForCaughtTrap(hold, error);
  } else if (typeof retireWasmClientForUnheldTrap === 'function') {
    retireWasmClientForUnheldTrap(error);
  }
}

export function isGuardianExecutionNotEnabled(error: unknown): boolean {
  const target = error instanceof GuardianExecutionInDoubtError ? error.cause : error;
  if (target instanceof GuardianExecutionRefusedError) {
    return (
      target.code === 'proving_unavailable' ||
      target.code === 'GUARDIAN_PROVING_UNAVAILABLE' ||
      (target.cause instanceof GuardianHttpError &&
        (target.cause.code === 'proving_unavailable' || target.cause.rawCode === 'GUARDIAN_PROVING_UNAVAILABLE'))
    );
  }
  if (target instanceof GuardianHttpError) {
    return target.code === 'proving_unavailable' || target.rawCode === 'GUARDIAN_PROVING_UNAVAILABLE';
  }
  return (
    typeof target === 'object' &&
    target !== null &&
    (('code' in target && (target.code === 'proving_unavailable' || target.code === 'GUARDIAN_PROVING_UNAVAILABLE')) ||
      ('rawCode' in target && target.rawCode === 'GUARDIAN_PROVING_UNAVAILABLE'))
  );
}

export function isGuardianExecutionNotFound(error: unknown): boolean {
  if (error instanceof GuardianExecutionRefusedError) {
    return error.code === 'GUARDIAN_EXECUTION_NOT_FOUND' || error.code === 'execution_not_found';
  }
  if (error instanceof GuardianHttpError) {
    return error.code === 'execution_not_found' || error.rawCode === 'GUARDIAN_EXECUTION_NOT_FOUND';
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    (('code' in error && (error.code === 'execution_not_found' || error.code === 'GUARDIAN_EXECUTION_NOT_FOUND')) ||
      ('rawCode' in error && error.rawCode === 'GUARDIAN_EXECUTION_NOT_FOUND'))
  );
}

export function isGuardianExecutionBusyRefusal(error: unknown): boolean {
  if (error instanceof GuardianExecutionRefusedError) {
    return error.code === 'GUARDIAN_EXECUTION_BUSY' || error.code === 'execution_busy';
  }
  if (error instanceof GuardianHttpError) {
    return error.code === 'execution_busy' || error.rawCode === 'GUARDIAN_EXECUTION_BUSY';
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    (('code' in error && (error.code === 'execution_busy' || error.code === 'GUARDIAN_EXECUTION_BUSY')) ||
      ('rawCode' in error && error.rawCode === 'GUARDIAN_EXECUTION_BUSY'))
  );
}

export function isGuardianExecutionConflictRefusal(error: unknown): boolean {
  if (error instanceof GuardianExecutionRefusedError) {
    return error.code === 'GUARDIAN_EXECUTION_CONFLICT' || error.code === 'execution_conflict';
  }
  if (error instanceof GuardianHttpError) {
    return error.code === 'execution_conflict' || error.rawCode === 'GUARDIAN_EXECUTION_CONFLICT';
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    (('code' in error && (error.code === 'execution_conflict' || error.code === 'GUARDIAN_EXECUTION_CONFLICT')) ||
      ('rawCode' in error && error.rawCode === 'GUARDIAN_EXECUTION_CONFLICT'))
  );
}

function readBlockingProposalIdFromObject(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if ('blockingProposalId' in value && typeof value.blockingProposalId === 'string') {
    const trimmed = value.blockingProposalId.trim();
    if (trimmed.length > 0) return trimmed;
  }
  if ('meta' in value && typeof value.meta === 'object' && value.meta !== null) {
    const meta = value.meta as Record<string, unknown>;
    for (const key of ['blockingProposalId', 'blocking_proposal_id'] as const) {
      const candidate = meta[key];
      if (typeof candidate === 'string') {
        const trimmed = candidate.trim();
        if (trimmed.length > 0) return trimmed;
      }
    }
  }
  return undefined;
}

export function extractBlockingProposalId(error: unknown): string | undefined {
  const direct = readBlockingProposalIdFromObject(error);
  if (direct !== undefined) return direct;
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    return readBlockingProposalIdFromObject(error.cause);
  }
  return undefined;
}

export function isGuardianExecutionBusyInDoubt(error: unknown): boolean {
  return error instanceof GuardianExecutionInDoubtError && isGuardianExecutionBusyRefusal(error.cause);
}

type GuardianHttpMethods = Partial<
  Pick<GuardianHttpClient, 'executeDeltaProposal' | 'getDeltaProposal' | 'signDeltaProposal'>
>;

type YieldedHttpFrame = {
  hold: WasmLockHold | null;
  aborted: boolean;
  assertGeneration?: () => void;
  onPrepareExecute?: () => void | Promise<void>;
  onBeforeExecute?: () => Promise<void>;
  onExecuteStart?: () => void;
  onAbort?: (error: unknown) => void;
  abort: (error: unknown) => void;
};

const yieldedHttpWrappers = new WeakMap<
  GuardianHttpMethods,
  {
    frames: YieldedHttpFrame[];
    originalExecute: GuardianHttpMethods['executeDeltaProposal'];
    originalGet: GuardianHttpMethods['getDeltaProposal'];
    originalSign: GuardianHttpMethods['signDeltaProposal'];
  }
>();

const noOpRollbackWrappers = new WeakMap<
  object,
  {
    depth: number;
    originalRollback: unknown;
  }
>();

const NEVER_SETTLING = new Promise<never>(() => {});

/**
 * Temporarily wrap Guardian HTTP methods invoked by `requestGuardianExecution`
 * so the shared WASM client lock is yielded during network waits. Reference-counted
 * per client instance for strict LIFO nesting; callers sharing a `GuardianHttpClient`
 * must serialize calls (as `MultisigService.executionRequestChain` does) rather than
 * interleave concurrent invocations. When `assertWasmHoldCurrent` or `onExecuteStart`
 * throws, the outer promise rejects immediately and the SDK caller receives a
 * never-settling promise so catch/continuation paths cannot touch the store unlocked.
 */
export async function withYieldedGuardianExecutionHttp<T>(
  guardian: GuardianHttpMethods,
  hold: WasmLockHold | null,
  operation: () => Promise<T>,
  options?: {
    assertGeneration?: () => void;
    onPrepareExecute?: () => void | Promise<void>;
    onBeforeExecute?: () => Promise<void>;
    onExecuteStart?: () => void;
    onAbort?: (error: unknown) => void;
  }
): Promise<T> {
  let entry = yieldedHttpWrappers.get(guardian);
  let detached = false;
  let rejectAborted!: (error: unknown) => void;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAborted = reject;
  });
  let frame!: YieldedHttpFrame;
  const detachFrame = () => {
    if (detached) return;
    detached = true;
    const idx = entry?.frames.lastIndexOf(frame) ?? -1;
    if (entry && idx !== -1) {
      entry.frames.splice(idx, 1);
    }
    if (entry && entry.frames.length === 0) {
      if (entry.originalExecute !== undefined) guardian.executeDeltaProposal = entry.originalExecute;
      if (entry.originalGet !== undefined) guardian.getDeltaProposal = entry.originalGet;
      if (entry.originalSign !== undefined) guardian.signDeltaProposal = entry.originalSign;
      yieldedHttpWrappers.delete(guardian);
    }
  };
  frame = {
    hold,
    aborted: false,
    assertGeneration: options?.assertGeneration,
    onPrepareExecute: options?.onPrepareExecute,
    onBeforeExecute: options?.onBeforeExecute,
    onExecuteStart: options?.onExecuteStart,
    onAbort: options?.onAbort,
    abort: (error: unknown) => {
      if (frame.aborted) return;
      frame.aborted = true;
      frame.onAbort?.(error);
      detachFrame();
      rejectAborted(error);
    }
  };
  const wrapMethod = <F extends (...args: never[]) => Promise<unknown>>(orig: F, isExecute: boolean): F =>
    ((...args: Parameters<F>) => {
      const current = yieldedHttpWrappers.get(guardian);
      const activeFrame = current?.frames[current.frames.length - 1];
      if (activeFrame?.aborted) {
        return NEVER_SETTLING;
      }
      const activeHold = activeFrame?.hold ?? null;
      if (activeHold !== null) {
        try {
          assertWasmHoldCurrent(activeHold, 'guardian execution: before yielding WASM lock for HTTP');
        } catch (error) {
          activeFrame?.abort(error);
          return NEVER_SETTLING;
        }
      }
      try {
        activeFrame?.assertGeneration?.();
      } catch (error) {
        activeFrame?.abort(error);
        return NEVER_SETTLING;
      }
      const checkResume = (label: string): boolean => {
        if (activeHold !== null) {
          try {
            assertWasmHoldCurrent(activeHold, label);
          } catch (error) {
            activeFrame?.abort(error);
            return false;
          }
        }
        try {
          activeFrame?.assertGeneration?.();
        } catch (error) {
          activeFrame?.abort(error);
          return false;
        }
        return true;
      };
      const invokeOriginal = () =>
        yieldWasmClientLock(() => orig.apply(guardian, args), activeHold).then(
          result => {
            if (!checkResume('guardian execution: after resuming WASM lock from HTTP')) {
              return NEVER_SETTLING;
            }
            return result;
          },
          error => {
            if (!checkResume('guardian execution: after resuming WASM lock from HTTP failure')) {
              return NEVER_SETTLING;
            }
            throw error;
          }
        );
      const continueExecute = () => {
        if (isExecute && activeFrame?.onBeforeExecute) {
          return yieldWasmClientLock(() => activeFrame.onBeforeExecute!(), activeHold).then(
            () => {
              if (activeFrame.aborted) {
                return NEVER_SETTLING;
              }
              if (!checkResume('guardian execution: after pre-submit crossing before HTTP')) {
                return NEVER_SETTLING;
              }
              try {
                activeFrame.onExecuteStart?.();
              } catch (error) {
                activeFrame.abort(error);
                return NEVER_SETTLING;
              }
              return invokeOriginal();
            },
            error => {
              if (isKilledPipeline(error) || isWasmTrap(error)) {
                activeFrame.abort(error);
                return NEVER_SETTLING;
              }
              if (!checkResume('guardian execution: after failed pre-submit crossing')) {
                return NEVER_SETTLING;
              }
              throw error;
            }
          );
        }
        return invokeOriginal();
      };
      if (isExecute) {
        const proceedAfterPrepare = () => {
          if (activeFrame?.aborted) {
            return NEVER_SETTLING;
          }
          if (!checkResume('guardian execution: after preparing execution')) {
            return NEVER_SETTLING;
          }
          if (!activeFrame?.onBeforeExecute) {
            try {
              activeFrame?.onExecuteStart?.();
            } catch (error) {
              activeFrame?.abort(error);
              return NEVER_SETTLING;
            }
          }
          return continueExecute();
        };
        try {
          const prepared = activeFrame?.onPrepareExecute?.();
          if (prepared && typeof (prepared as Promise<void>).then === 'function') {
            return (prepared as Promise<void>).then(proceedAfterPrepare, error => {
              activeFrame?.abort(error);
              return NEVER_SETTLING;
            });
          }
          return proceedAfterPrepare();
        } catch (error) {
          activeFrame?.abort(error);
          return NEVER_SETTLING;
        }
      }
      return continueExecute();
    }) as F;

  if (!entry) {
    entry = {
      frames: [],
      originalExecute: guardian.executeDeltaProposal,
      originalGet: guardian.getDeltaProposal,
      originalSign: guardian.signDeltaProposal
    };
    yieldedHttpWrappers.set(guardian, entry);
    if (typeof entry.originalExecute === 'function') {
      guardian.executeDeltaProposal = wrapMethod(entry.originalExecute, true);
    }
    if (typeof entry.originalGet === 'function') {
      guardian.getDeltaProposal = wrapMethod(entry.originalGet, false);
    }
    if (typeof entry.originalSign === 'function') {
      guardian.signDeltaProposal = wrapMethod(entry.originalSign, false);
    }
  }
  entry.frames.push(frame);

  try {
    return await Promise.race([operation(), abortPromise]);
  } finally {
    detachFrame();
  }
}

/**
 * Suppress `multisig.rollBackFailedExecution` while `waitForGuardianExecution`
 * polls outside `withWasmClientLock`, because `@openzeppelin/miden-multisig-client`
 * 0.22.0 mutates the shared WASM client store inside that callback on `state === 'failed'`.
 * `executeViaGuardian` performs the rollback under `withWasmClientLock` immediately afterward.
 */
export async function withNoOpFailedExecutionRollback<T>(multisig: object, operation: () => Promise<T>): Promise<T> {
  const target = multisig as { rollBackFailedExecution?: (...args: unknown[]) => Promise<void> };
  if (typeof target.rollBackFailedExecution !== 'function') {
    return operation();
  }
  let entry = noOpRollbackWrappers.get(multisig);
  if (!entry) {
    entry = { depth: 0, originalRollback: target.rollBackFailedExecution };
    noOpRollbackWrappers.set(multisig, entry);
    target.rollBackFailedExecution = async () => {};
  }
  entry.depth += 1;
  try {
    return await operation();
  } finally {
    entry.depth -= 1;
    if (entry.depth === 0) {
      target.rollBackFailedExecution = entry.originalRollback as (...args: unknown[]) => Promise<void>;
      noOpRollbackWrappers.delete(multisig);
    }
  }
}

export function extractSummaryOutputInfo(txSummaryBase64: string): SummaryOutputInfo {
  if (!txSummaryBase64) return { outputNoteIds: [] };
  let summary: TransactionSummary | undefined;
  let skipFree = false;
  try {
    summary = TransactionSummary.deserialize(b64ToU8(txSummaryBase64));
    const { feeNote, userNotes } = splitExecutedOutputNotes(summary, 'recorded');
    const outputNoteIds = userNotes.map(note => note.id().toString());
    const first = feeNote?.assets()?.fungibleAssets()[0];
    if (!first) {
      return { outputNoteIds };
    }
    return {
      outputNoteIds,
      feeAmount: BigInt(first.amount()),
      feeFaucetId: getBech32AddressFromAccountId(first.faucetId())
    };
  } catch (error) {
    skipFree = isWasmTrap(error);
    retireTrapForCurrentContext(error);
    rethrowTrapOrKill(error);
    return { outputNoteIds: [] };
  } finally {
    if (!skipFree) {
      summary?.free?.();
    }
  }
}

export function inspectNoteFileBytes(noteFileBytes: Uint8Array): {
  noteId?: string;
  noteB64?: string;
  authenticated: boolean;
} {
  let noteFile: NoteFile | undefined;
  let note: ReturnType<NoteFile['note']>;
  let noteIdHandle: { toString: () => string; free?: () => void } | undefined;
  let proof: ReturnType<NoteFile['inclusionProof']>;
  let skipFree = false;
  try {
    noteFile = NoteFile.deserialize(noteFileBytes);
    note = noteFile.note();
    proof = noteFile.inclusionProof();
    let noteId: string | undefined;
    if (note && typeof note.id === 'function') {
      noteIdHandle = note.id() as { toString: () => string; free?: () => void };
      noteId = noteIdHandle.toString();
    }
    return {
      ...(noteId !== undefined ? { noteId } : {}),
      ...(note ? { noteB64: u8ToB64(note.serialize()) } : {}),
      authenticated: Boolean(note && proof)
    };
  } catch (error) {
    skipFree = isWasmTrap(error);
    retireTrapForCurrentContext(error);
    rethrowTrapOrKill(error);
    return { authenticated: false };
  } finally {
    if (!skipFree) {
      noteIdHandle?.free?.();
      proof?.free?.();
      note?.free?.();
      noteFile?.free?.();
    }
  }
}

export function extractSummarySubmitEvidence(txSummaryBase64: string, refBlock?: number): SubmitEvidenceFields {
  if (!txSummaryBase64) return {};
  let summary: TransactionSummary | undefined;
  let inputNotes: ReturnType<TransactionSummary['inputNotes']> | undefined;
  let skipFree = false;
  try {
    summary = TransactionSummary.deserialize(b64ToU8(txSummaryBase64));
    const evidence: SubmitEvidenceFields = {};
    const { userNotes } = splitExecutedOutputNotes(summary, 'recorded');
    evidence.outputNoteIds = userNotes.map(note => note.id().toString().toLowerCase());
    inputNotes = summary.inputNotes();
    evidence.nullifiers = inputNotes.notes().map(inputNote => inputNote.note().nullifier().toHex().toLowerCase());
    evidence.refBlockCommitment = summary.blockCommitment().toHex().toLowerCase();
    if (refBlock !== undefined && Number.isSafeInteger(refBlock) && refBlock >= 0) {
      evidence.refBlock = refBlock;
    }
    return evidence;
  } catch (error) {
    skipFree = isWasmTrap(error);
    retireTrapForCurrentContext(error);
    rethrowTrapOrKill(error);
    return {};
  } finally {
    if (!skipFree) {
      inputNotes?.free?.();
      summary?.free?.();
    }
  }
}

export interface ConsumeProposalMetadata {
  sender?: string;
  faucetId?: string;
  amount?: bigint;
  assetTotals?: IConsumedAssetTotal[];
  noteType?: ReturnType<typeof toNoteTypeString>;
  adoptableNotes?: Array<{ id: string; senderAddress: string; faucetId: string; amount?: bigint }>;
}

/**
 * Recover consume metadata from embedded `consume_notes` proposal notes so
 * delegated consumes queued via `initiateConsumeTransactionFromId` populate
 * the same fields `completeConsumeTransaction` reads from `TransactionResult`.
 */
export function extractConsumeMetadataFromProposalNotes(
  notesB64: readonly string[] | undefined
): ConsumeProposalMetadata {
  if (!Array.isArray(notesB64) || notesB64.length === 0) return {};
  const notes: Note[] = [];
  let skipFree = false;
  try {
    for (const encoded of notesB64) {
      if (typeof encoded !== 'string' || encoded.length === 0) continue;
      notes.push(Note.deserialize(b64ToU8(encoded)));
    }
    const first = notes[0];
    if (!first) return {};
    const sender = getBech32AddressFromAccountId(first.metadata().sender());
    const firstAsset = first.assets().fungibleAssets()[0];
    const faucetId = firstAsset ? getBech32AddressFromAccountId(firstAsset.faucetId()) : undefined;
    const totalsByFaucet = new Map<string, bigint>();
    const adoptableNotes: Array<{ id: string; senderAddress: string; faucetId: string; amount?: bigint }> = [];
    for (const [index, note] of notes.entries()) {
      const assets = note.assets().fungibleAssets();
      let firstNoteFaucetId: string | undefined;
      let firstNoteAmount: bigint | undefined;
      for (const [assetIndex, asset] of assets.entries()) {
        const assetFaucetId = getBech32AddressFromAccountId(asset.faucetId());
        const assetAmount = BigInt(asset.amount());
        if (assetIndex === 0) {
          firstNoteFaucetId = assetFaucetId;
          firstNoteAmount = assetAmount;
        }
        totalsByFaucet.set(assetFaucetId, (totalsByFaucet.get(assetFaucetId) ?? 0n) + assetAmount);
      }
      if (typeof note.id === 'function' && firstNoteFaucetId !== undefined && firstNoteAmount !== undefined) {
        const noteSender = index === 0 ? sender : getBech32AddressFromAccountId(note.metadata().sender());
        const noteIdHandle = note.id() as { toString: () => string; free?: () => void };
        try {
          adoptableNotes.push({
            id: noteIdHandle.toString(),
            senderAddress: noteSender,
            faucetId: firstNoteFaucetId,
            amount: firstNoteAmount
          });
        } finally {
          noteIdHandle.free?.();
        }
      }
    }
    const assetTotals: IConsumedAssetTotal[] = Array.from(totalsByFaucet, ([id, total]) => ({
      faucetId: id,
      amount: total
    }));
    const noteTypes = notes.map(note => toNoteTypeString(note.metadata().noteType()));
    const firstNoteType = noteTypes[0];
    return {
      sender,
      ...(faucetId !== undefined ? { faucetId, amount: totalsByFaucet.get(faucetId) ?? 0n } : {}),
      ...(assetTotals.length > 0 ? { assetTotals } : {}),
      ...(noteTypes.every(t => t === firstNoteType) ? { noteType: firstNoteType } : {}),
      ...(adoptableNotes.length > 0 ? { adoptableNotes } : {})
    };
  } catch (error) {
    skipFree = isWasmTrap(error);
    retireTrapForCurrentContext(error);
    rethrowTrapOrKill(error);
    return {};
  } finally {
    if (!skipFree) {
      for (const note of notes) {
        note.free?.();
      }
    }
  }
}

export function extractNoteB64FromNoteFileBytes(noteFileBytes: Uint8Array): string | undefined {
  return inspectNoteFileBytes(noteFileBytes).noteB64;
}

export type GuardianExecutionWaitOptions = ExecutionWaitOptions;
