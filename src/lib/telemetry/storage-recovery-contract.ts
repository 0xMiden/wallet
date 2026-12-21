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

export function isWalletStorageFailureReason(value: unknown): value is WalletStorageFailureReason {
  return WALLET_STORAGE_FAILURE_REASONS.some(reason => reason === value);
}

export function isWalletStorageRecoveryStage(value: unknown): value is WalletStorageRecoveryStage {
  return WALLET_STORAGE_RECOVERY_STAGES.some(stage => stage === value);
}
