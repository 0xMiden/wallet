import {
  PROTOCOL_EVENT_SLUGS,
  type KernelProgramDiagnostics,
  type KernelProgramEvent,
  type KernelProgramSubcause,
  type KernelProgramTextShape,
  type KernelProgramUnknownReason
} from 'lib/telemetry/kernel-program-diagnostics';

import { errorMessageParts, isKilledPipeline, opaqueErrorBoundary } from './sdk-error-code';

const EVENT_SLUG_BY_NAME = new Map<string, KernelProgramEvent>(Object.entries(PROTOCOL_EVENT_SLUGS));

const KERNEL_TEXT_LIMIT = 8192;
const KERNEL_PROGRAM_MARKER = /failed to execute transaction kernel program/g;
const ANSI_CSI = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]{0,32}m`, 'g');
const LINE_OR_MIETTE_PREFIX =
  '(?:^(?:Error:\\s{0,8})?|[\\r\\n]\\s{0,32}(?:(?:[x\\u00d7|\\u2502\\u2570\\u2514\\u251c`\\u2500\\u25b6>-]{1,4}|Error:)\\s{0,8})?|:\\s{1,8})';
const EVENT_ERROR_PATTERN = new RegExp(
  `${LINE_OR_MIETTE_PREFIX}error during processing of event(?:\\s+'([^'\\n]{1,160})'(?:\\s+\\(ID:\\s*\\d{1,20}\\))?|\\s+with ID:\\s*\\d{1,20})?`
);
const MIETTE_OPAQUE_BOUNDARY = new RegExp(
  `${LINE_OR_MIETTE_PREFIX}(data store error|storage error|RPC error)(?=:|$|\\r|\\n)`
);
// Truncate untrusted contract/note message payloads immediately after their fixed VM header so nothing inside
// `err_msg` can spoof a deeper kernel marker, protocol event, or earlier VM subcause.
const ASSERTION_MESSAGE_HEADERS = new RegExp(
  `${LINE_OR_MIETTE_PREFIX}(?:u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error message:|assertion failed with error message:|merkle path verification failed for value)`
);

// Fixed Display strings from miden-tx 0.19.0 TransactionKernelError and miden-processor 0.36.3 host EventError.
// Excludes event_vault_witness, event_signature_failed, and event_summary_mismatch, which EXECUTION_CAUSE_TEXT maps
// before reportTransactionFailure reaches `cause kernel_program`.
const EVENT_SUBCAUSE_TEXT: ReadonlyArray<readonly [KernelProgramSubcause, RegExp]> = [
  ['event_foreign_account_inputs', /failed to get inputs for foreign account/],
  ['event_storage_map_witness', /failed to get storage map witness from data store/],
  ['event_signature_required', /transaction requires a signature/],
  ['event_missing_signer', /failed to respond to signature requested since no authenticator is assigned/],
  ['event_sign_outside_procedure', /received an auth request event emitted outside the authentication procedure/],
  ['event_privileged_outside_kernel', /received privileged event [^\n]{0,160} emitted outside the tx kernel context/],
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
// Retains advice_stack_read (reachable on nested cause links) and assertion_code/u32_assertion_code (reachable past
// PROTOCOL_TEXT_LIMIT = 4096 or for malformed codes).
const NON_EVENT_SUBCAUSE_TEXT: ReadonlyArray<readonly [KernelProgramSubcause, RegExp]> = [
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
  ['merkle_path_verify', /merkle path verification failed for value/],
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
  ['deferred_unsupported', /operation is not supported by this handler/],
  ['stack_depth_limit', /operand stack depth \d+ exceeds the maximum of/],
  ['trace_len_limit', /trace length exceeded the maximum of/],
  ['prover_memory_limit', /estimated prover memory of \d+ bytes exceeds the budget of/],
  [
    'memory_error',
    /memory address cannot exceed|was read and written, or written twice, in the same clock cycle|memory range start address cannot exceed end address|word access at memory address [^\n]{0,80} is unaligned|failed to read from memory:|would exceed the maximum number of memory elements/
  ],
  ['circular_external_node', /resolved to an external node/],
  ['divide_by_zero', /division by zero: divisor must be non-zero for division or modulo operations/],
  ['fri_error', /FRI operation failed:/],
  ['invalid_horner_point', /Horner evaluation point at memory address/],
  ['merkle_path_length', /Merkle path length \d+ does not match expected depth/],
  ['stack_depth_on_return', /when returning from a call, stack depth must be/],
  ['log_argument_zero', /ilog2 requires a non-zero argument/],
  ['malformed_mast_forest', /MAST forest in host indexed by procedure root/],
  ['merkle_depth_range', /Merkle tree depth must be in the range/],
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
  ['vm_internal', /failed to execute the (?:program|operation) for internal reason:/],
  [
    'package_debug_info',
    /package debug sections are present but are not trusted|package contains multiple '[^'\n]{0,64}' debug sections|failed to decode '[^'\n]{0,64}' debug section:|'[^'\n]{0,64}' debug section has trailing bytes|invalid package debug info(?: value)?:|invalid optional field discriminant for [^\n]{0,120}:/
  ]
];

type OpaqueKind = 'data_store' | 'storage' | 'rpc';

const OPAQUE_KIND_BY_LABEL = new Map<string, OpaqueKind>([
  ['data store error', 'data_store'],
  ['storage error', 'storage'],
  ['RPC error', 'rpc']
]);

interface SafeKernelPart {
  text: string;
  truncatedByLimit: boolean;
  opaqueKind?: OpaqueKind;
}

function kernelSafePart(part: string): SafeKernelPart {
  const truncatedByLimit = part.length > KERNEL_TEXT_LIMIT;
  const clean = part.slice(0, KERNEL_TEXT_LIMIT).replace(ANSI_CSI, '');
  const sharedOpaqueAt = opaqueErrorBoundary(clean);
  const mietteOpaque = MIETTE_OPAQUE_BOUNDARY.exec(clean);
  const opaqueAt = mietteOpaque === null ? sharedOpaqueAt : Math.min(sharedOpaqueAt, mietteOpaque.index);
  const opaqueKind =
    mietteOpaque !== null && mietteOpaque.index <= sharedOpaqueAt
      ? OPAQUE_KIND_BY_LABEL.get(mietteOpaque[1] ?? '')
      : undefined;
  const withoutOpaque = clean.slice(0, opaqueAt + (clean[opaqueAt] === ':' ? 1 : 0));
  const assertionHeader = ASSERTION_MESSAGE_HEADERS.exec(withoutOpaque);
  if (assertionHeader === null) return { text: withoutOpaque, truncatedByLimit, opaqueKind };
  return {
    text: withoutOpaque.slice(0, assertionHeader.index + assertionHeader[0].length),
    truncatedByLimit,
    opaqueKind
  };
}

function unknownReasonFor(
  parts: readonly SafeKernelPart[],
  markerPart: number,
  kernelParts: readonly string[]
): KernelProgramUnknownReason {
  for (let index = parts.length - 1; index >= markerPart; index--) {
    const kind = parts[index]?.opaqueKind;
    if (kind !== undefined) return `truncated_opaque_${kind}`;
  }
  for (let index = markerPart; index < parts.length; index++) {
    if (parts[index]?.truncatedByLimit) return 'truncated_limit';
  }
  if (kernelParts.length === 0 || kernelParts.every(part => /^[:\s]*$/.test(part))) {
    return 'empty_after_marker';
  }
  return 'unmatched_text';
}

const EVENT_PHRASE_PATTERN = /error during processing of event/i;
const MIETTE_CHROME_PATTERN = /[\u00d7\u2502\u2570\u2514\u251c\u2500\u25b6]|`->|\|->|(?:^|[\r\n])\s{0,32}(?:x|\|)\s/;
const ERROR_PREFIX_PATTERN = /(?:^|[\r\n])[:\s]{0,32}(?:Error|Caused by):/i;
const DEBUG_STRUCT_PATTERN = /\b[A-Z][A-Za-z0-9_]{0,63}\s*\{/;

function textShapeFor(kernelParts: readonly string[]): KernelProgramTextShape {
  if (kernelParts.some(part => EVENT_PHRASE_PATTERN.test(part))) return 'has_event_phrase';
  if (kernelParts.some(part => MIETTE_CHROME_PATTERN.test(part))) return 'has_miette_chrome';
  if (kernelParts.some(part => ERROR_PREFIX_PATTERN.test(part))) return 'has_error_prefix';
  if (kernelParts.some(part => DEBUG_STRUCT_PATTERN.test(part))) return 'has_debug_struct';
  return 'plain_other';
}

/**
 * Classifies a `failed to execute transaction kernel program` error into closed subcause and protocol-event enums.
 * Slices each link to `KERNEL_TEXT_LIMIT` before ANSI stripping, opaque-boundary truncation, and assertion-message
 * truncation; ignores killed pipelines; scans deepest kernel parts first; and never returns raw error text.
 */
export function classifyKernelProgramDiagnostics(error: unknown): KernelProgramDiagnostics | undefined {
  try {
    if (isKilledPipeline(error)) return undefined;
    const parts = errorMessageParts(error).map(kernelSafePart);
    let marker: { part: number; end: number } | undefined;
    for (const [index, part] of parts.entries()) {
      for (const match of part.text.matchAll(KERNEL_PROGRAM_MARKER)) {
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
      if (start < part.text.length) {
        kernelParts.push(part.text.slice(start));
      }
    }

    for (let index = kernelParts.length - 1; index >= 0; index--) {
      const part = kernelParts[index];
      if (part === undefined) continue;
      const eventMatch = EVENT_ERROR_PATTERN.exec(part);
      if (eventMatch !== null) {
        const rawEventName = eventMatch[1];
        const kernelProgramEvent: KernelProgramEvent =
          rawEventName !== undefined
            ? (EVENT_SLUG_BY_NAME.get(rawEventName) ?? 'unlisted')
            : eventMatch[0].includes('with ID:')
              ? 'unlisted'
              : 'unavailable';
        for (let innerIndex = kernelParts.length - 1; innerIndex >= index; innerIndex--) {
          const innerPart = kernelParts[innerIndex];
          if (innerPart === undefined) continue;
          for (const [subcause, pattern] of EVENT_SUBCAUSE_TEXT) {
            if (pattern.test(innerPart)) {
              return { kernelProgramSubcause: subcause, kernelProgramEvent };
            }
          }
        }
        return { kernelProgramSubcause: 'event_other', kernelProgramEvent };
      }
      for (const [subcause, pattern] of NON_EVENT_SUBCAUSE_TEXT) {
        if (pattern.test(part)) {
          return { kernelProgramSubcause: subcause, kernelProgramEvent: 'none' };
        }
      }
    }

    const kernelProgramUnknownReason = unknownReasonFor(parts, marker.part, kernelParts);
    return {
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason,
      ...(kernelProgramUnknownReason === 'unmatched_text' ? { kernelProgramTextShape: textShapeFor(kernelParts) } : {})
    };
  } catch {
    return undefined;
  }
}
