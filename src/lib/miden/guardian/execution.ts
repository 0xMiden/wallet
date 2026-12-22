import { NoteFile, TransactionSummary } from '@miden-sdk/miden-sdk/lazy';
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
import { isWasmTrap, rethrowTrapOrKill } from '../sdk/sdk-error-code';

export const GUARDIAN_STATUS_TIMEOUT_MS = 5_000;
export const GUARDIAN_EXECUTION_CACHE_TTL_MS = 60_000;
export const GUARDIAN_EXECUTION_FAILURE_CACHE_TTL_MS = 15_000;

type ExecutionCacheEntry = {
  enabled: boolean;
  expiresAt: number;
};

const executionCapabilityCache = new Map<string, ExecutionCacheEntry>();

function normalizeEndpointKey(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '').toLowerCase();
}

export function clearGuardianExecutionCache(): void {
  executionCapabilityCache.clear();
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
  try {
    const status = await withTimeout(
      guardian.getStatus(),
      options.timeoutMs ?? GUARDIAN_STATUS_TIMEOUT_MS,
      'Guardian status capability check'
    );
    const enabled = isGuardianExecutionStatusEnabled(status);
    executionCapabilityCache.set(key, {
      enabled,
      expiresAt: now + GUARDIAN_EXECUTION_CACHE_TTL_MS
    });
    return enabled;
  } catch {
    executionCapabilityCache.set(key, {
      enabled: false,
      expiresAt: now + GUARDIAN_EXECUTION_FAILURE_CACHE_TTL_MS
    });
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

export function isConclusiveGuardianExecutionRefusal(error: unknown): boolean {
  if (error instanceof GuardianHttpError) {
    return error.rawCode !== null && error.status >= 400 && error.status < 500 && error.code !== 'execution_busy';
  }
  if (error instanceof GuardianExecutionRefusedError) {
    return error.code !== 'execution_busy' && error.code !== 'GUARDIAN_EXECUTION_BUSY' && !error.retryable;
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'ProposalNotHeldLocallyError' || error.name === 'LocalExecutionRequiredError')
  );
}

function retireTrapForCurrentContext(error: unknown): void {
  if (!isWasmTrap(error)) return;
  const hold = getCurrentWasmLockHold();
  if (hold !== null) {
    retireWasmClientForCaughtTrap(hold, error);
  } else if (typeof retireWasmClientForUnheldTrap === 'function') {
    retireWasmClientForUnheldTrap(error);
  }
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

export function isGuardianExecutionBusyInDoubt(error: unknown): boolean {
  if (!(error instanceof GuardianExecutionInDoubtError)) return false;
  const cause = error.cause;
  if (cause instanceof GuardianExecutionRefusedError) {
    return cause.code === 'GUARDIAN_EXECUTION_BUSY' || cause.code === 'execution_busy';
  }
  if (cause instanceof GuardianHttpError) {
    return cause.code === 'execution_busy' || cause.rawCode === 'GUARDIAN_EXECUTION_BUSY';
  }
  return (
    typeof cause === 'object' &&
    cause !== null &&
    (('code' in cause && (cause.code === 'execution_busy' || cause.code === 'GUARDIAN_EXECUTION_BUSY')) ||
      ('rawCode' in cause && cause.rawCode === 'GUARDIAN_EXECUTION_BUSY'))
  );
}

type GuardianHttpMethods = Partial<
  Pick<GuardianHttpClient, 'executeDeltaProposal' | 'getDeltaProposal' | 'signDeltaProposal'>
>;

const yieldedHttpWrappers = new WeakMap<
  GuardianHttpMethods,
  {
    depth: number;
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

/**
 * Temporarily wrap Guardian HTTP methods invoked by `requestGuardianExecution`
 * so the shared WASM client lock is yielded during network waits. Reference-counted
 * per client instance so concurrent calls cannot clobber restoration, and checks
 * `assertWasmHoldCurrent` across the yield so an evicted hold never resumes unlocked.
 */
export async function withYieldedGuardianExecutionHttp<T>(
  guardian: GuardianHttpMethods,
  hold: WasmLockHold | null,
  operation: () => Promise<T>
): Promise<T> {
  const wrapMethod = <F extends (...args: never[]) => Promise<unknown>>(orig: F): F =>
    ((...args: Parameters<F>) => {
      if (hold !== null) {
        assertWasmHoldCurrent(hold, 'guardian execution: before yielding WASM lock for HTTP');
      }
      return yieldWasmClientLock(() => orig.apply(guardian, args), hold).then(result => {
        if (hold !== null) {
          assertWasmHoldCurrent(hold, 'guardian execution: after resuming WASM lock from HTTP');
        }
        return result;
      });
    }) as F;

  let entry = yieldedHttpWrappers.get(guardian);
  if (!entry) {
    entry = {
      depth: 0,
      originalExecute: guardian.executeDeltaProposal,
      originalGet: guardian.getDeltaProposal,
      originalSign: guardian.signDeltaProposal
    };
    yieldedHttpWrappers.set(guardian, entry);
    if (typeof entry.originalExecute === 'function') {
      guardian.executeDeltaProposal = wrapMethod(entry.originalExecute);
    }
    if (typeof entry.originalGet === 'function') {
      guardian.getDeltaProposal = wrapMethod(entry.originalGet);
    }
    if (typeof entry.originalSign === 'function') {
      guardian.signDeltaProposal = wrapMethod(entry.originalSign);
    }
  }
  entry.depth += 1;

  try {
    return await operation();
  } finally {
    entry.depth -= 1;
    if (entry.depth === 0) {
      if (entry.originalExecute !== undefined) guardian.executeDeltaProposal = entry.originalExecute;
      if (entry.originalGet !== undefined) guardian.getDeltaProposal = entry.originalGet;
      if (entry.originalSign !== undefined) guardian.signDeltaProposal = entry.originalSign;
      yieldedHttpWrappers.delete(guardian);
    }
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

export function inspectNoteFileBytes(noteFileBytes: Uint8Array): { noteB64?: string; authenticated: boolean } {
  let noteFile: NoteFile | undefined;
  let note: ReturnType<NoteFile['note']>;
  let proof: ReturnType<NoteFile['inclusionProof']>;
  let skipFree = false;
  try {
    noteFile = NoteFile.deserialize(noteFileBytes);
    note = noteFile.note();
    proof = noteFile.inclusionProof();
    return {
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
      proof?.free?.();
      note?.free?.();
      noteFile?.free?.();
    }
  }
}

export function extractNoteB64FromNoteFileBytes(noteFileBytes: Uint8Array): string | undefined {
  return inspectNoteFileBytes(noteFileBytes).noteB64;
}

export type GuardianExecutionWaitOptions = ExecutionWaitOptions;
