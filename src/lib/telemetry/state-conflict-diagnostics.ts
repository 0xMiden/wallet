import { ownDiagnosticData, rootDiagnosticStore } from './closed-root-diagnostics';

export const TX_GUARDIAN_ACTIONS = [
  'switch-guardian',
  'replace-hot-key',
  'switch-signature-scheme',
  'update-procedure-threshold'
] as const;
export type TxGuardianAction = (typeof TX_GUARDIAN_ACTIONS)[number];

export const STATE_CONFLICT_KINDS = ['account_state', 'note_nullifier', 'unknown'] as const;
export type StateConflictKind = (typeof STATE_CONFLICT_KINDS)[number];

export const CONCURRENT_ACTIVE_TX_STATES = [
  'none',
  'same_note',
  'other_account_tx',
  'other_tx',
  'unavailable'
] as const;
export type ConcurrentActiveTxState = (typeof CONCURRENT_ACTIVE_TX_STATES)[number];

export const RECENT_STATE_CONFLICT_STATES = ['none', 'same_note', 'same_account'] as const;
export type RecentStateConflictState = (typeof RECENT_STATE_CONFLICT_STATES)[number];

export const ACCOUNT_COMMITMENT_RELATIONS = [
  'local_behind_chain',
  'guardian_behind_chain',
  'both_behind_chain',
  'local_ahead_of_guardian',
  'matched_before_submit',
  'unavailable'
] as const;
export type AccountCommitmentRelation = (typeof ACCOUNT_COMMITMENT_RELATIONS)[number];

export const PREFLIGHT_SYNC_IPC_ERROR_CLASSES = [
  'lock_watchdog',
  'lock_realm_error',
  'offscreen_deadline',
  'offscreen_doc_closed',
  'offscreen_transport',
  'storage',
  'timeout',
  'network',
  'grpc',
  'wasm_trap',
  'client_terminated',
  'other'
] as const;
export type PreflightSyncIpcErrorClass = (typeof PREFLIGHT_SYNC_IPC_ERROR_CLASSES)[number];

export const PREFLIGHT_SYNC_ERROR_CLASSES = [...PREFLIGHT_SYNC_IPC_ERROR_CLASSES, 'unavailable'] as const;
export type PreflightSyncErrorClass = (typeof PREFLIGHT_SYNC_ERROR_CLASSES)[number];

export interface StateConflictReportDiagnostics {
  stateConflictKind?: StateConflictKind;
  concurrentActiveTx?: ConcurrentActiveTxState;
  recentStateConflict?: RecentStateConflictState;
  accountCommitmentRelation?: AccountCommitmentRelation;
  securityChange?: TxGuardianAction;
}

const STATE_CONFLICT_REPORT_KEYS = new Set([
  'stateConflictKind',
  'concurrentActiveTx',
  'recentStateConflict',
  'accountCommitmentRelation',
  'securityChange'
]);

const listed = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  allowed.find(item => item === value);

export function validateStateConflictReportDiagnostics(value: unknown): StateConflictReportDiagnostics | undefined {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !STATE_CONFLICT_REPORT_KEYS.has(key))) {
      return undefined;
    }
    const rawKind = ownDiagnosticData(value, 'stateConflictKind');
    const rawConcurrent = ownDiagnosticData(value, 'concurrentActiveTx');
    const rawRecent = ownDiagnosticData(value, 'recentStateConflict');
    const rawCommitmentRelation = ownDiagnosticData(value, 'accountCommitmentRelation');
    const rawSecurityChange = ownDiagnosticData(value, 'securityChange');
    const stateConflictKind = listed(rawKind, STATE_CONFLICT_KINDS);
    const concurrentActiveTx = listed(rawConcurrent, CONCURRENT_ACTIVE_TX_STATES);
    const recentStateConflict = listed(rawRecent, RECENT_STATE_CONFLICT_STATES);
    const accountCommitmentRelation = listed(rawCommitmentRelation, ACCOUNT_COMMITMENT_RELATIONS);
    const securityChange = listed(rawSecurityChange, TX_GUARDIAN_ACTIONS);
    if (
      (rawKind !== undefined && stateConflictKind === undefined) ||
      (rawConcurrent !== undefined && concurrentActiveTx === undefined) ||
      (rawRecent !== undefined && recentStateConflict === undefined) ||
      (rawCommitmentRelation !== undefined && accountCommitmentRelation === undefined) ||
      (rawSecurityChange !== undefined && securityChange === undefined)
    ) {
      return undefined;
    }
    if (
      stateConflictKind === undefined &&
      concurrentActiveTx === undefined &&
      recentStateConflict === undefined &&
      accountCommitmentRelation === undefined &&
      securityChange === undefined
    ) {
      return undefined;
    }
    return {
      ...(stateConflictKind !== undefined ? { stateConflictKind } : {}),
      ...(concurrentActiveTx !== undefined ? { concurrentActiveTx } : {}),
      ...(recentStateConflict !== undefined ? { recentStateConflict } : {}),
      ...(accountCommitmentRelation !== undefined ? { accountCommitmentRelation } : {}),
      ...(securityChange !== undefined ? { securityChange } : {})
    };
  } catch {
    return undefined;
  }
}

export function validatePreflightSyncErrorClass(value: unknown): PreflightSyncIpcErrorClass | undefined {
  return listed(value, PREFLIGHT_SYNC_IPC_ERROR_CLASSES);
}

export function validateStoredPreflightSyncErrorClass(value: unknown): PreflightSyncErrorClass | undefined {
  return listed(value, PREFLIGHT_SYNC_ERROR_CLASSES);
}

const reportStore = rootDiagnosticStore(validateStateConflictReportDiagnostics);
export const annotateStateConflictReport = reportStore.annotate;
export const snapshotStateConflictReport = reportStore.snapshot;

const preflightErrorStore = rootDiagnosticStore<PreflightSyncIpcErrorClass>(validatePreflightSyncErrorClass);
export const annotatePreflightSyncError = preflightErrorStore.annotate;
export const snapshotPreflightSyncError = preflightErrorStore.snapshot;
