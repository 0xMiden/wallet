import { closedDiagnosticPair, rootDiagnosticStore } from './closed-root-diagnostics';

export const KERNEL_PROGRAM_OFFSCREEN_METHODS = [
  'newTransaction',
  'sendTransaction',
  'consumeNoteId',
  'swapTransaction',
  'guardianPipeline'
] as const;
export type KernelProgramOffscreenMethod = (typeof KERNEL_PROGRAM_OFFSCREEN_METHODS)[number];

export function isKernelProgramOffscreenMethod(method: unknown): method is KernelProgramOffscreenMethod {
  return typeof method === 'string' && KERNEL_PROGRAM_OFFSCREEN_METHODS.some(item => item === method);
}

export const KERNEL_PROGRAM_SUBCAUSES = [
  'ace_error',
  'advice_map_key_exists',
  'advice_map_key_missing',
  'advice_stack_read',
  'advice_size_budget',
  'deferred_init',
  'merkle_store',
  'cycle_limit',
  'deferred_error',
  'deferred_unsupported',
  'stack_depth_limit',
  'trace_len_limit',
  'prover_memory_limit',
  'memory_error',
  'circular_external_node',
  'divide_by_zero',
  'assertion_with_message',
  'assertion_code',
  'u32_assertion_with_message',
  'u32_assertion_code',
  'fri_error',
  'invalid_horner_point',
  'merkle_path_length',
  'stack_depth_on_return',
  'log_argument_zero',
  'malformed_mast_forest',
  'merkle_depth_range',
  'merkle_path_verify',
  'not_binary_value',
  'not_u32_values',
  'syscall_not_in_kernel',
  'output_stack_overflow',
  'procedure_not_found',
  'stark_proving_error',
  'host_error',
  'vm_internal',
  'package_debug_info',
  'event_account_delta',
  'event_note_asset',
  'event_code_upgrade',
  'event_note_storage',
  'event_missing_signer',
  'event_sign_outside_procedure',
  'event_privileged_outside_kernel',
  'event_signature_required',
  'event_summary_build',
  'event_malformed_data',
  'event_note_advice',
  'event_account_state',
  'event_foreign_account_inputs',
  'event_storage_map_witness',
  'event_handler_missing',
  'event_other',
  'unknown'
] as const;
export type KernelProgramSubcause = (typeof KERNEL_PROGRAM_SUBCAUSES)[number];

export const PROTOCOL_EVENT_SLUGS = {
  'miden::protocol::account::before_foreign_load': 'account_before_foreign_load',
  'miden::protocol::account::vault_before_add_asset': 'account_vault_before_add_asset',
  'miden::protocol::account::vault_after_add_asset': 'account_vault_after_add_asset',
  'miden::protocol::account::vault_before_remove_asset': 'account_vault_before_remove_asset',
  'miden::protocol::account::vault_after_remove_asset': 'account_vault_after_remove_asset',
  'miden::protocol::account::vault_before_mint_asset': 'account_vault_before_mint_asset',
  'miden::protocol::account::vault_before_burn_asset': 'account_vault_before_burn_asset',
  'miden::protocol::account::before_asset_delta_computation': 'account_before_asset_delta',
  'miden::protocol::account::on_asset_delta_computation': 'account_on_asset_delta',
  'miden::protocol::account::vault_before_get_asset': 'account_vault_before_get_asset',
  'miden::protocol::account::storage_before_set_item': 'account_storage_before_set_item',
  'miden::protocol::account::storage_after_set_item': 'account_storage_after_set_item',
  'miden::protocol::account::storage_before_get_map_item': 'account_storage_before_get_map',
  'miden::protocol::account::storage_before_set_map_item': 'account_storage_before_set_map',
  'miden::protocol::account::storage_after_set_map_item': 'account_storage_after_set_map',
  'miden::protocol::account::before_increment_nonce': 'account_before_increment_nonce',
  'miden::protocol::account::after_increment_nonce': 'account_after_increment_nonce',
  'miden::protocol::account::push_procedure_index': 'account_push_procedure_index',
  'miden::protocol::account::before_code_upgrade': 'account_before_code_upgrade',
  'miden::protocol::note::before_created': 'note_before_created',
  'miden::protocol::note::after_created': 'note_after_created',
  'miden::protocol::note::before_add_asset': 'note_before_add_asset',
  'miden::protocol::note::after_add_asset': 'note_after_add_asset',
  'miden::protocol::note::before_add_attachment': 'note_before_add_attachment',
  'miden::protocol::input_note::index_lookup': 'input_note_index_lookup',
  'miden::protocol::tx::before_block_witness_load': 'tx_before_block_witness_load',
  'miden::protocol::auth::request': 'signer_request',
  'miden::protocol::tx::prologue_start': 'tx_prologue_start',
  'miden::protocol::tx::prologue_end': 'tx_prologue_end',
  'miden::protocol::tx::notes_processing_start': 'tx_notes_processing_start',
  'miden::protocol::tx::notes_processing_end': 'tx_notes_processing_end',
  'miden::protocol::tx::note_execution_start': 'tx_note_execution_start',
  'miden::protocol::tx::note_execution_end': 'tx_note_execution_end',
  'miden::protocol::tx::tx_script_processing_start': 'tx_script_processing_start',
  'miden::protocol::tx::tx_script_processing_end': 'tx_script_processing_end',
  'miden::protocol::tx::epilogue_start': 'tx_epilogue_start',
  'miden::protocol::tx::epilogue_end': 'tx_epilogue_end',
  'miden::protocol::epilogue::auth_proc_start': 'epilogue_signer_start',
  'miden::protocol::epilogue::auth_proc_end': 'epilogue_signer_end',
  'miden::protocol::link_map::set': 'link_map_set',
  'miden::protocol::link_map::get': 'link_map_get',
  'miden::protocol::auth::unauthorized': 'signer_rejected'
} as const;

export type KernelProgramEvent =
  | 'none'
  | 'unlisted'
  | 'unavailable'
  | (typeof PROTOCOL_EVENT_SLUGS)[keyof typeof PROTOCOL_EVENT_SLUGS];

export const KERNEL_PROGRAM_EVENTS: readonly KernelProgramEvent[] = [
  'none',
  'unlisted',
  'unavailable',
  ...Object.values(PROTOCOL_EVENT_SLUGS)
];

export const KERNEL_PROGRAM_UNKNOWN_REASONS = [
  'empty_after_marker',
  'truncated_limit',
  'truncated_opaque_data_store',
  'truncated_opaque_storage',
  'truncated_opaque_rpc',
  'unmatched_text'
] as const;
export type KernelProgramUnknownReason = (typeof KERNEL_PROGRAM_UNKNOWN_REASONS)[number];

export const KERNEL_PROGRAM_TEXT_SHAPES = [
  'has_event_phrase',
  'has_miette_chrome',
  'has_error_prefix',
  'has_debug_struct',
  'plain_other'
] as const;
export type KernelProgramTextShape = (typeof KERNEL_PROGRAM_TEXT_SHAPES)[number];

export interface KernelProgramDiagnostics {
  kernelProgramSubcause: KernelProgramSubcause;
  kernelProgramEvent: KernelProgramEvent;
  kernelProgramUnknownReason?: KernelProgramUnknownReason;
  kernelProgramTextShape?: KernelProgramTextShape;
}

export const validateKernelProgramDiagnostics = (value: unknown): KernelProgramDiagnostics | undefined => {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    if (Object.prototype.hasOwnProperty.call(value, 'kernelProgramTextShape')) {
      return closedDiagnosticPair<KernelProgramDiagnostics>(value, {
        kernelProgramSubcause: ['unknown'],
        kernelProgramEvent: ['none'],
        kernelProgramUnknownReason: ['unmatched_text'],
        kernelProgramTextShape: KERNEL_PROGRAM_TEXT_SHAPES
      });
    }
    if (Object.prototype.hasOwnProperty.call(value, 'kernelProgramUnknownReason')) {
      return closedDiagnosticPair<KernelProgramDiagnostics>(value, {
        kernelProgramSubcause: ['unknown'],
        kernelProgramEvent: ['none'],
        kernelProgramUnknownReason: KERNEL_PROGRAM_UNKNOWN_REASONS
      });
    }
    const safe = closedDiagnosticPair<KernelProgramDiagnostics>(value, {
      kernelProgramSubcause: KERNEL_PROGRAM_SUBCAUSES,
      kernelProgramEvent: KERNEL_PROGRAM_EVENTS
    });
    if (!safe) return undefined;
    const isEventSubcause = safe.kernelProgramSubcause.startsWith('event_');
    if (isEventSubcause ? safe.kernelProgramEvent === 'none' : safe.kernelProgramEvent !== 'none') return undefined;
    return safe;
  } catch {
    return undefined;
  }
};

const store = rootDiagnosticStore(validateKernelProgramDiagnostics);
export const annotateKernelProgram = store.annotate;
export const snapshotKernelProgram = store.snapshot;
