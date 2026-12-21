import { errorMessageParts, isKilledPipeline, opaqueErrorBoundary } from 'lib/miden/sdk/sdk-error-code';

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
  return typeof method === 'string' && (KERNEL_PROGRAM_OFFSCREEN_METHODS as readonly string[]).includes(method);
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
  'event_account_delta',
  'event_note_asset',
  'event_code_upgrade',
  'event_note_storage',
  'event_missing_signer',
  'event_sign_outside_procedure',
  'event_privileged_outside_kernel',
  'event_signature_failed',
  'event_signature_required',
  'event_summary_mismatch',
  'event_summary_build',
  'event_malformed_data',
  'event_note_advice',
  'event_account_state',
  'event_foreign_account_inputs',
  'event_vault_witness',
  'event_storage_map_witness',
  'event_handler_missing',
  'event_other',
  'unknown'
] as const;
export type KernelProgramSubcause = (typeof KERNEL_PROGRAM_SUBCAUSES)[number];

const PROTOCOL_EVENT_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['miden::protocol::account::before_foreign_load', 'account_before_foreign_load'],
  ['miden::protocol::account::vault_before_add_asset', 'account_vault_before_add_asset'],
  ['miden::protocol::account::vault_after_add_asset', 'account_vault_after_add_asset'],
  ['miden::protocol::account::vault_before_remove_asset', 'account_vault_before_remove_asset'],
  ['miden::protocol::account::vault_after_remove_asset', 'account_vault_after_remove_asset'],
  ['miden::protocol::account::vault_before_mint_asset', 'account_vault_before_mint_asset'],
  ['miden::protocol::account::vault_before_burn_asset', 'account_vault_before_burn_asset'],
  ['miden::protocol::account::before_asset_delta_computation', 'account_before_asset_delta'],
  ['miden::protocol::account::on_asset_delta_computation', 'account_on_asset_delta'],
  ['miden::protocol::account::vault_before_get_asset', 'account_vault_before_get_asset'],
  ['miden::protocol::account::storage_before_set_item', 'account_storage_before_set_item'],
  ['miden::protocol::account::storage_after_set_item', 'account_storage_after_set_item'],
  ['miden::protocol::account::storage_before_get_map_item', 'account_storage_before_get_map'],
  ['miden::protocol::account::storage_before_set_map_item', 'account_storage_before_set_map'],
  ['miden::protocol::account::storage_after_set_map_item', 'account_storage_after_set_map'],
  ['miden::protocol::account::before_increment_nonce', 'account_before_increment_nonce'],
  ['miden::protocol::account::after_increment_nonce', 'account_after_increment_nonce'],
  ['miden::protocol::account::push_procedure_index', 'account_push_procedure_index'],
  ['miden::protocol::account::before_code_upgrade', 'account_before_code_upgrade'],
  ['miden::protocol::note::before_created', 'note_before_created'],
  ['miden::protocol::note::after_created', 'note_after_created'],
  ['miden::protocol::note::before_add_asset', 'note_before_add_asset'],
  ['miden::protocol::note::after_add_asset', 'note_after_add_asset'],
  ['miden::protocol::note::before_add_attachment', 'note_before_add_attachment'],
  ['miden::protocol::input_note::index_lookup', 'input_note_index_lookup'],
  ['miden::protocol::tx::before_block_witness_load', 'tx_before_block_witness_load'],
  ['miden::protocol::auth::request', 'signer_request'],
  ['miden::protocol::tx::prologue_start', 'tx_prologue_start'],
  ['miden::protocol::tx::prologue_end', 'tx_prologue_end'],
  ['miden::protocol::tx::notes_processing_start', 'tx_notes_processing_start'],
  ['miden::protocol::tx::notes_processing_end', 'tx_notes_processing_end'],
  ['miden::protocol::tx::note_execution_start', 'tx_note_execution_start'],
  ['miden::protocol::tx::note_execution_end', 'tx_note_execution_end'],
  ['miden::protocol::tx::tx_script_processing_start', 'tx_script_processing_start'],
  ['miden::protocol::tx::tx_script_processing_end', 'tx_script_processing_end'],
  ['miden::protocol::tx::epilogue_start', 'tx_epilogue_start'],
  ['miden::protocol::tx::epilogue_end', 'tx_epilogue_end'],
  ['miden::protocol::epilogue::auth_proc_start', 'epilogue_signer_start'],
  ['miden::protocol::epilogue::auth_proc_end', 'epilogue_signer_end'],
  ['miden::protocol::link_map::set', 'link_map_set'],
  ['miden::protocol::link_map::get', 'link_map_get'],
  ['miden::protocol::auth::unauthorized', 'signer_rejected']
];

export const KERNEL_PROGRAM_EVENTS = [
  'none',
  'unlisted',
  'unavailable',
  'account_before_foreign_load',
  'account_vault_before_add_asset',
  'account_vault_after_add_asset',
  'account_vault_before_remove_asset',
  'account_vault_after_remove_asset',
  'account_vault_before_mint_asset',
  'account_vault_before_burn_asset',
  'account_before_asset_delta',
  'account_on_asset_delta',
  'account_vault_before_get_asset',
  'account_storage_before_set_item',
  'account_storage_after_set_item',
  'account_storage_before_get_map',
  'account_storage_before_set_map',
  'account_storage_after_set_map',
  'account_before_increment_nonce',
  'account_after_increment_nonce',
  'account_push_procedure_index',
  'account_before_code_upgrade',
  'note_before_created',
  'note_after_created',
  'note_before_add_asset',
  'note_after_add_asset',
  'note_before_add_attachment',
  'input_note_index_lookup',
  'tx_before_block_witness_load',
  'signer_request',
  'tx_prologue_start',
  'tx_prologue_end',
  'tx_notes_processing_start',
  'tx_notes_processing_end',
  'tx_note_execution_start',
  'tx_note_execution_end',
  'tx_script_processing_start',
  'tx_script_processing_end',
  'tx_epilogue_start',
  'tx_epilogue_end',
  'epilogue_signer_start',
  'epilogue_signer_end',
  'link_map_set',
  'link_map_get',
  'signer_rejected'
] as const;
export type KernelProgramEvent = (typeof KERNEL_PROGRAM_EVENTS)[number];

const EVENT_SLUG_BY_NAME = new Map<string, KernelProgramEvent>(
  PROTOCOL_EVENT_ENTRIES.map(([name, slug]) => [name, slug as KernelProgramEvent])
);

export interface KernelProgramDiagnostics {
  kernelProgramSubcause: KernelProgramSubcause;
  kernelProgramEvent: KernelProgramEvent;
}

const KERNEL_TEXT_LIMIT = 8192;
const KERNEL_PROGRAM_MARKER = /failed to execute transaction kernel program/g;
const ANSI_CSI = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]{0,32}m`, 'g');
const EVENT_ERROR_PATTERN =
  /error during processing of event(?:\s+'([^'\n]{1,160})'(?:\s+\(ID:\s*\d{1,20}\))?|\s+with ID:\s*\d{1,20})?/;
const MIETTE_OPAQUE_BOUNDARY =
  /(?:^|[\r\n]\s{0,32}(?:[x×|╰├`─▶>-]{1,4}\s{0,8})?|:\s{1,8})(?:data store error|storage error|RPC error)(?=:|$|\r|\n)/;

// Fixed Display strings from miden-tx 0.19.0 TransactionKernelError and miden-processor 0.36.3 host EventError.
const EVENT_SUBCAUSE_TEXT: ReadonlyArray<readonly [KernelProgramSubcause, RegExp]> = [
  ['event_foreign_account_inputs', /failed to get inputs for foreign account/],
  ['event_vault_witness', /failed to get vault asset witness from data store/],
  ['event_storage_map_witness', /failed to get storage map witness from data store/],
  ['event_signature_failed', /failed to generate signature/],
  ['event_signature_required', /transaction requires a signature/],
  ['event_missing_signer', /failed to respond to signature requested since no authenticator is assigned/],
  ['event_sign_outside_procedure', /received an auth request event emitted outside the authentication procedure/],
  ['event_privileged_outside_kernel', /received privileged event [^\n]{0,160} emitted outside the tx kernel context/],
  [
    'event_summary_mismatch',
    /transaction returned unauthorized event but a commitment did not match|transaction summary binds expiration delta \d+ but the transaction's expiration delta is|transaction summary binds block \d+, which the transaction does not authenticate/
  ],
  ['event_summary_build', /failed to construct transaction summary/],
  ['event_account_delta', /failed to (?:add|remove) asset (?:to|from) account delta/],
  ['event_note_asset', /failed to add asset to note/],
  [
    'event_code_upgrade',
    /transaction initialized an upgrade to account code|account code upgrade is not allowed for new accounts/
  ],
  [
    'event_note_storage',
    /note storage has commitment|note storage data extracted from the advice map|note storage in advice provider contains fewer items/
  ],
  [
    'event_malformed_data',
    /asset data extracted from the stack by event handler|note script elements|recipient data [^\n]{0,120} in the advice provider is not well formed|encoded signature under advice map key/
  ],
  [
    'event_note_advice',
    /cannot add asset to note with index|public note with metadata|commitment of note attachment advice data/
  ],
  [
    'event_account_state',
    /is not in the account procedure index map|account storage slots number is missing in memory|account nonce can only be incremented once|partial storage of a new account is missing the storage map/
  ],
  ['event_handler_missing', /no event handler registered/]
];

// Fixed Display strings from miden-processor 0.36.3 ExecutionError, AdviceError, MemoryError, OperationError, and AceError.
const NON_EVENT_SUBCAUSE_TEXT: ReadonlyArray<readonly [KernelProgramSubcause, RegExp]> = [
  ['ace_error', /failed to execute arithmetic circuit evaluation operation:|ace circuit evaluation failed:/],
  ['advice_map_key_exists', /already present in the advice map/],
  ['advice_map_key_missing', /not present in the advice map/],
  ['advice_stack_read', /advice stack read failed/],
  ['advice_size_budget', /advice provider size budget exceeded/],
  ['deferred_init', /failed to initialize deferred state/],
  [
    'merkle_store',
    /failed to lookup value in Merkle store|Merkle store backend (?:merge|update) failed|provided merkle tree [^\n]{0,80} is out of bounds|provided node index [^\n]{0,80} is out of bounds for a merkle tree node at depth/
  ],
  ['cycle_limit', /exceeded the allowed number of max cycles/],
  [
    'deferred_error',
    /invalid or unknown deferred tag|referenced digest is not present in deferred state|conflicting node definition for digest|payload is not valid for the given tag|equality assertion failed|deferred insertion requires \d+ elements|invalid deferred root transition|deferred DAG is missing a node|node failed precompile validation|deferred assertion failed|invalid or non-canonical precompile witness structure/
  ],
  ['stack_depth_limit', /operand stack depth \d+ exceeds the maximum of/],
  ['trace_len_limit', /trace length exceeded the maximum of/],
  ['prover_memory_limit', /estimated prover memory of \d+ bytes exceeds the budget of/],
  [
    'memory_error',
    /memory address cannot exceed|was read and written, or written twice, in the same clock cycle|memory range start address cannot exceed end address|word access at memory address [^\n]{0,80} is unaligned|failed to read from memory:|would exceed the maximum number of memory elements/
  ],
  [
    'u32_assertion_with_message',
    /u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error message:/
  ],
  [
    'u32_assertion_code',
    /u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error code:/
  ],
  ['assertion_with_message', /assertion failed with error message:/],
  ['assertion_code', /assertion failed with error code:/],
  ['circular_external_node', /resolved to an external node/],
  ['divide_by_zero', /division by zero: divisor must be non-zero for division or modulo operations/],
  ['fri_error', /FRI operation failed:/],
  ['invalid_horner_point', /Horner evaluation point at memory address/],
  ['merkle_path_length', /Merkle path length \d+ does not match expected depth/],
  ['stack_depth_on_return', /when returning from a call, stack depth must be/],
  ['log_argument_zero', /ilog2 requires a non-zero argument/],
  ['malformed_mast_forest', /MAST forest in host indexed by procedure root/],
  ['merkle_depth_range', /Merkle tree depth must be in the range/],
  ['merkle_path_verify', /merkle path verification failed for value/],
  [
    'not_binary_value',
    /operation expected a binary value|if statement expected a binary value|loop condition must be a binary value/
  ],
  ['not_u32_values', /operation expected u32 values, but got values:/],
  ['syscall_not_in_kernel', /syscall failed: procedure with root [^\n]{0,160} was not found in the kernel/],
  ['output_stack_overflow', /stack should have at most \d+ elements at the end of program execution/],
  ['procedure_not_found', /procedure with root digest [^\n]{0,160} could not be found/],
  ['stark_proving_error', /failed to generate STARK proof:/],
  ['host_error', /attempted to add event handler for/],
  ['vm_internal', /failed to execute the (?:program|operation) for internal reason:/]
];

function stripAnsiBounded(text: string): string {
  return text.slice(0, KERNEL_TEXT_LIMIT).replace(ANSI_CSI, '');
}

function kernelSafePart(part: string): string {
  const clean = stripAnsiBounded(part.slice(0, opaqueErrorBoundary(part)));
  const mietteOpaque = MIETTE_OPAQUE_BOUNDARY.exec(clean);
  return mietteOpaque === null ? clean : clean.slice(0, mietteOpaque.index);
}

/**
 * Classifies a `failed to execute transaction kernel program` error into closed subcause and protocol-event enums.
 * Reads only bounded slices before `opaqueErrorBoundary` (including miette-indented causes), ignores killed pipelines,
 * and never returns raw error text.
 */
export function classifyKernelProgramDiagnostics(error: unknown): KernelProgramDiagnostics | undefined {
  try {
    if (isKilledPipeline(error)) return undefined;
    const parts = errorMessageParts(error).map(kernelSafePart);
    let marker: { part: number; end: number } | undefined;
    for (const [index, part] of parts.entries()) {
      for (const match of part.matchAll(KERNEL_PROGRAM_MARKER)) {
        const end = match.index + match[0].length;
        if (marker === undefined || index > marker.part || (index === marker.part && end > marker.end)) {
          marker = { part: index, end };
        }
      }
    }
    if (marker === undefined) return undefined;

    const kernelParts: string[] = [];
    for (let index = marker.part; index < parts.length; index++) {
      const part = parts[index];
      if (part === undefined) continue;
      const start = index === marker.part ? marker.end : 0;
      if (start < part.length) {
        kernelParts.push(part.slice(start));
      }
    }

    let eventMatch: RegExpExecArray | undefined;
    for (const part of kernelParts) {
      const matched = EVENT_ERROR_PATTERN.exec(part);
      if (matched !== null) {
        eventMatch = matched;
        break;
      }
    }
    if (eventMatch !== undefined) {
      const rawEventName = eventMatch[1];
      const kernelProgramEvent: KernelProgramEvent =
        rawEventName !== undefined
          ? (EVENT_SLUG_BY_NAME.get(rawEventName) ?? 'unlisted')
          : eventMatch[0].includes('with ID:')
            ? 'unlisted'
            : 'unavailable';
      for (const [subcause, pattern] of EVENT_SUBCAUSE_TEXT) {
        if (kernelParts.some(part => pattern.test(part))) {
          return { kernelProgramSubcause: subcause, kernelProgramEvent };
        }
      }
      return { kernelProgramSubcause: 'event_other', kernelProgramEvent };
    }

    for (const [subcause, pattern] of NON_EVENT_SUBCAUSE_TEXT) {
      if (kernelParts.some(part => pattern.test(part))) {
        return { kernelProgramSubcause: subcause, kernelProgramEvent: 'none' };
      }
    }

    return { kernelProgramSubcause: 'unknown', kernelProgramEvent: 'none' };
  } catch {
    return undefined;
  }
}

export const validateKernelProgramDiagnostics = (value: unknown): KernelProgramDiagnostics | undefined => {
  const safe = closedDiagnosticPair<KernelProgramDiagnostics>(value, {
    kernelProgramSubcause: KERNEL_PROGRAM_SUBCAUSES,
    kernelProgramEvent: KERNEL_PROGRAM_EVENTS
  });
  if (!safe) return undefined;
  const isEventSubcause = safe.kernelProgramSubcause.startsWith('event_');
  if (isEventSubcause ? safe.kernelProgramEvent === 'none' : safe.kernelProgramEvent !== 'none') return undefined;
  return safe;
};

const store = rootDiagnosticStore(validateKernelProgramDiagnostics);
export const annotateKernelProgram = store.annotate;
export const snapshotKernelProgram = store.snapshot;
