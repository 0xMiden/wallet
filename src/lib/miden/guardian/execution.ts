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
import { yieldWasmClientLock, type WasmLockHold } from '../sdk/miden-client';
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

/**
 * Temporarily wrap Guardian HTTP methods invoked by `requestGuardianExecution`
 * so the shared WASM client lock is yielded during network waits.
 */
export async function withYieldedGuardianExecutionHttp<T>(
  guardian: Partial<Pick<GuardianHttpClient, 'executeDeltaProposal' | 'getDeltaProposal' | 'signDeltaProposal'>>,
  hold: WasmLockHold | null,
  operation: () => Promise<T>
): Promise<T> {
  const originalExecute = guardian.executeDeltaProposal;
  const originalGet = guardian.getDeltaProposal;
  const originalSign = guardian.signDeltaProposal;

  if (typeof originalExecute === 'function') {
    guardian.executeDeltaProposal = (...args) => yieldWasmClientLock(() => originalExecute.apply(guardian, args), hold);
  }
  if (typeof originalGet === 'function') {
    guardian.getDeltaProposal = (...args) => yieldWasmClientLock(() => originalGet.apply(guardian, args), hold);
  }
  if (typeof originalSign === 'function') {
    guardian.signDeltaProposal = (...args) => yieldWasmClientLock(() => originalSign.apply(guardian, args), hold);
  }

  try {
    return await operation();
  } finally {
    if (originalExecute !== undefined) guardian.executeDeltaProposal = originalExecute;
    if (originalGet !== undefined) guardian.getDeltaProposal = originalGet;
    if (originalSign !== undefined) guardian.signDeltaProposal = originalSign;
  }
}

export function extractSummaryOutputInfo(txSummaryBase64: string): SummaryOutputInfo {
  if (!txSummaryBase64) return { outputNoteIds: [] };
  let summary: TransactionSummary | undefined;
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
    rethrowTrapOrKill(error);
    return { outputNoteIds: [] };
  } finally {
    summary?.free?.();
  }
}

export function extractNoteB64FromNoteFileBytes(noteFileBytes: Uint8Array): string | undefined {
  let noteFile: NoteFile | undefined;
  let note: ReturnType<NoteFile['note']>;
  let skipFree = false;
  try {
    noteFile = NoteFile.deserialize(noteFileBytes);
    note = noteFile.note();
    if (!note) return undefined;
    return u8ToB64(note.serialize());
  } catch (error) {
    skipFree = isWasmTrap(error);
    rethrowTrapOrKill(error);
    return undefined;
  } finally {
    if (!skipFree) {
      note?.free?.();
      noteFile?.free?.();
    }
  }
}

export type GuardianExecutionWaitOptions = ExecutionWaitOptions;
