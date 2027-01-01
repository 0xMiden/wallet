export type StorageOwner = 'wallet_transactions' | 'wallet_limits' | 'wallet_database';
export type StorageOperation =
  | 'get'
  | 'query'
  | 'count'
  | 'cursor_open'
  | 'cursor_iteration'
  | 'mutate'
  | 'transaction'
  | 'open';

export const STORAGE_OWNERS: readonly StorageOwner[] = ['wallet_transactions', 'wallet_limits', 'wallet_database'];
export const STORAGE_OPERATIONS: readonly StorageOperation[] = [
  'get',
  'query',
  'count',
  'cursor_open',
  'cursor_iteration',
  'mutate',
  'transaction',
  'open'
];

export function isStorageOwner(value: unknown): value is StorageOwner {
  return STORAGE_OWNERS.some(owner => owner === value);
}

export function isStorageOperation(value: unknown): value is StorageOperation {
  return STORAGE_OPERATIONS.some(operation => operation === value);
}

export function isCompatibleStoragePair(owner: StorageOwner, operation: StorageOperation): boolean {
  return owner !== 'wallet_database' || operation === 'transaction' || operation === 'open';
}

export const WALLET_STORAGE_FAILURE_REASONS = Object.freeze<
  readonly [
    'sdk_indexeddb_failure',
    'dexie_storage_error',
    'account_missing_in_store',
    'generation_mismatch',
    'journal_read_failed',
    'journal_write_failed',
    'balance_snapshot_missing_nonce',
    'unknown'
  ]
>([
  'sdk_indexeddb_failure',
  'dexie_storage_error',
  'account_missing_in_store',
  'generation_mismatch',
  'journal_read_failed',
  'journal_write_failed',
  'balance_snapshot_missing_nonce',
  'unknown'
]);

export type WalletStorageFailureReason = (typeof WALLET_STORAGE_FAILURE_REASONS)[number];

export const WALLET_STORAGE_FAILURE_KINDS = Object.freeze<readonly ['quota', 'io', 'unavailable', 'unknown']>([
  'quota',
  'io',
  'unavailable',
  'unknown'
]);

export type WalletStorageFailureKind = (typeof WALLET_STORAGE_FAILURE_KINDS)[number];

export const WALLET_STORAGE_FAILURE_PHASES = Object.freeze<readonly ['open', 'read', 'write', 'commit', 'unknown']>([
  'open',
  'read',
  'write',
  'commit',
  'unknown'
]);

export type WalletStorageFailurePhase = (typeof WALLET_STORAGE_FAILURE_PHASES)[number];

export const WALLET_STORAGE_FAILURE_SITES = Object.freeze<
  readonly [
    'sdk_on_failure',
    'sync_notes_read',
    'recovery_capture',
    'capture_generation_check',
    'retain_generation_check',
    'dexie_middleware',
    'dexie_open',
    'dexie_generation',
    'unknown'
  ]
>([
  'sdk_on_failure',
  'sync_notes_read',
  'recovery_capture',
  'capture_generation_check',
  'retain_generation_check',
  'dexie_middleware',
  'dexie_open',
  'dexie_generation',
  'unknown'
]);

export type WalletStorageFailureSite = (typeof WALLET_STORAGE_FAILURE_SITES)[number];

export const WALLET_STORAGE_GENERATION_MISMATCH_KINDS = Object.freeze<
  readonly ['stored_missing', 'stored_diverged', 'journal_changed_during_retain', 'unknown']
>(['stored_missing', 'stored_diverged', 'journal_changed_during_retain', 'unknown']);

export type WalletStorageGenerationMismatchKind = (typeof WALLET_STORAGE_GENERATION_MISMATCH_KINDS)[number];

export interface WalletStorageUnavailableDetails {
  kind?: WalletStorageFailureKind;
  phase?: WalletStorageFailurePhase;
  site?: WalletStorageFailureSite;
  generationMismatchKind?: WalletStorageGenerationMismatchKind;
  storageOwner?: StorageOwner;
  storageOperation?: StorageOperation;
}

export const WALLET_STORAGE_RECOVERY_STAGES = Object.freeze<
  readonly [
    'precheck',
    'journal_read',
    'compatibility_check',
    'store_select',
    'client_reset',
    'offscreen_reload',
    'chain_read',
    'live_store_check',
    'account_fetch',
    'account_verify',
    'transfer_verify',
    'store_restore',
    'transfer_restore',
    'journal_write',
    'clear_failure',
    'unknown'
  ]
>([
  'precheck',
  'journal_read',
  'compatibility_check',
  'store_select',
  'client_reset',
  'offscreen_reload',
  'chain_read',
  'live_store_check',
  'account_fetch',
  'account_verify',
  'transfer_verify',
  'store_restore',
  'transfer_restore',
  'journal_write',
  'clear_failure',
  'unknown'
]);

export type WalletStorageRecoveryStage = (typeof WALLET_STORAGE_RECOVERY_STAGES)[number];

export const WALLET_STORAGE_RECOVERY_CAUSES = Object.freeze<
  readonly [
    'no_guardian_key',
    'account_absent',
    'public_account_unavailable',
    'guardian_denied',
    'guardian_not_found',
    'guardian_rate_limited',
    'guardian_http',
    'guardian_timeout',
    'guardian_network',
    'rpc_timeout',
    'rpc_error',
    'chain_mismatch',
    'wasm_error',
    'storage_error',
    'unknown'
  ]
>([
  'no_guardian_key',
  'account_absent',
  'public_account_unavailable',
  'guardian_denied',
  'guardian_not_found',
  'guardian_rate_limited',
  'guardian_http',
  'guardian_timeout',
  'guardian_network',
  'rpc_timeout',
  'rpc_error',
  'chain_mismatch',
  'wasm_error',
  'storage_error',
  'unknown'
]);

export type WalletStorageRecoveryCause = (typeof WALLET_STORAGE_RECOVERY_CAUSES)[number];

export const WALLET_STORAGE_RECOVERY_JOURNAL_STEPS = Object.freeze<
  readonly [
    'journal_lock',
    'journal_read',
    'network_changed',
    'generation_mismatch',
    'dexie_read',
    'serialize',
    'note_parse',
    'journal_capacity',
    'journal_validate',
    'journal_encrypt',
    'storage_write',
    'readback_mismatch',
    'unknown'
  ]
>([
  'journal_lock',
  'journal_read',
  'network_changed',
  'generation_mismatch',
  'dexie_read',
  'serialize',
  'note_parse',
  'journal_capacity',
  'journal_validate',
  'journal_encrypt',
  'storage_write',
  'readback_mismatch',
  'unknown'
]);

export type WalletStorageRecoveryJournalStep = (typeof WALLET_STORAGE_RECOVERY_JOURNAL_STEPS)[number];

export function isWalletStorageFailureReason(value: unknown): value is WalletStorageFailureReason {
  return WALLET_STORAGE_FAILURE_REASONS.some(reason => reason === value);
}

export function isWalletStorageFailureKind(value: unknown): value is WalletStorageFailureKind {
  return WALLET_STORAGE_FAILURE_KINDS.some(kind => kind === value);
}

export function isWalletStorageFailurePhase(value: unknown): value is WalletStorageFailurePhase {
  return WALLET_STORAGE_FAILURE_PHASES.some(phase => phase === value);
}

export function isWalletStorageFailureSite(value: unknown): value is WalletStorageFailureSite {
  return WALLET_STORAGE_FAILURE_SITES.some(site => site === value);
}

export function isWalletStorageGenerationMismatchKind(value: unknown): value is WalletStorageGenerationMismatchKind {
  return WALLET_STORAGE_GENERATION_MISMATCH_KINDS.some(kind => kind === value);
}

export function isWalletStorageRecoveryStage(value: unknown): value is WalletStorageRecoveryStage {
  return WALLET_STORAGE_RECOVERY_STAGES.some(stage => stage === value);
}

export function isWalletStorageRecoveryCause(value: unknown): value is WalletStorageRecoveryCause {
  return WALLET_STORAGE_RECOVERY_CAUSES.some(cause => cause === value);
}

export function isWalletStorageRecoveryJournalStep(value: unknown): value is WalletStorageRecoveryJournalStep {
  return WALLET_STORAGE_RECOVERY_JOURNAL_STEPS.some(step => step === value);
}
