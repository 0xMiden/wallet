import { classifyKernelProgramDiagnostics } from './kernel-program-error';
import { WasmClientPoisonedError } from './wasm-client-poison';

describe('classifyKernelProgramDiagnostics', () => {
  it('classifies non-event ExecutionError, AdviceError, MemoryError, and OperationError subcauses', () => {
    const ansi = (body: string) =>
      `failed to execute transaction kernel program:\n  ${String.fromCharCode(0x1b)}[31mx${String.fromCharCode(0x1b)}[0m ${body}`;
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['ace_error', 'failed to execute arithmetic circuit evaluation operation: bad gate'],
      ['advice_map_key_exists', 'value for key 0xabcdef already present in the advice map'],
      ['advice_map_key_missing', 'value for key 0xabcdef not present in the advice map'],
      ['advice_stack_read', 'advice stack read failed'],
      ['advice_size_budget', 'advice provider size budget exceeded: adding 12 bytes'],
      ['deferred_init', 'failed to initialize deferred state with the built-in precompile registry'],
      ['merkle_store', 'failed to lookup value in Merkle store'],
      ['cycle_limit', 'exceeded the allowed number of max cycles 64000'],
      ['deferred_error', 'node failed precompile validation'],
      ['deferred_unsupported', 'operation is not supported by this handler'],
      ['stack_depth_limit', 'operand stack depth 32 exceeds the maximum of 16'],
      ['trace_len_limit', 'trace length exceeded the maximum of 1024 rows'],
      ['prover_memory_limit', 'estimated prover memory of 2048 bytes exceeds the budget of 1024 bytes'],
      ['memory_error', 'memory address cannot exceed 2^32 but was 9999999999'],
      ['circular_external_node', 'external node with mast root 0xabc resolved to an external node'],
      ['divide_by_zero', 'division by zero: divisor must be non-zero for division or modulo operations'],
      ['assertion_with_message', 'assertion failed with error message: private note 0xdeadbeef'],
      ['assertion_code', 'assertion failed with error code: 9876543210'],
      [
        'u32_assertion_with_message',
        'u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error message: secret; invalid values: [1, 2]'
      ],
      [
        'u32_assertion_code',
        'u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error code: 99; invalid values: [1, 2]'
      ],
      ['fri_error', 'FRI operation failed: bad query'],
      ['invalid_horner_point', 'Horner evaluation point at memory address 8 in context 0'],
      ['merkle_path_length', 'Merkle path length 8 does not match expected depth 16'],
      ['stack_depth_on_return', 'when returning from a call, stack depth must be 16, but was 17'],
      ['log_argument_zero', 'ilog2 requires a non-zero argument'],
      ['malformed_mast_forest', 'MAST forest in host indexed by procedure root 0xabc'],
      ['merkle_depth_range', 'Merkle tree depth must be in the range 1..=64, but was 0'],
      ['merkle_path_verify', 'merkle path verification failed for value 0xabc at index 0'],
      ['not_binary_value', 'if statement expected a binary value on top of the stack, but got 2'],
      ['not_u32_values', 'operation expected u32 values, but got values: [9999999999]'],
      ['syscall_not_in_kernel', 'syscall failed: procedure with root 0xabc was not found in the kernel'],
      ['output_stack_overflow', 'stack should have at most 16 elements at the end of program execution, but had 17'],
      ['procedure_not_found', 'procedure with root digest 0xabc could not be found'],
      ['stark_proving_error', 'failed to generate STARK proof: invalid trace'],
      ['host_error', "attempted to add event handler for 'custom::foo' (already registered)"],
      ['vm_internal', 'failed to execute the program for internal reason: internal bug'],
      ['package_debug_info', 'package debug sections are present but are not trusted'],
      ['package_debug_info', "package contains multiple 'debug_info' debug sections"],
      ['package_debug_info', "failed to decode 'debug_info' debug section: unexpected eof"],
      ['package_debug_info', "'debug_info' debug section has trailing bytes"],
      ['package_debug_info', 'invalid package debug info: missing entry'],
      ['package_debug_info', 'invalid package debug info value: bad range'],
      ['package_debug_info', 'invalid optional field discriminant for proc_name: 9']
    ];
    for (const [subcause, body] of cases) {
      expect(classifyKernelProgramDiagnostics(new Error(ansi(body)))).toEqual({
        kernelProgramSubcause: subcause,
        kernelProgramEvent: 'none'
      });
    }
    expect(
      classifyKernelProgramDiagnostics(new Error(ansi('brand new unrecognized vm failure with 0xdeadbeef')))
    ).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'unmatched_text',
      kernelProgramTextShape: 'has_miette_chrome'
    });
    expect(
      classifyKernelProgramDiagnostics(
        new Error('failed to execute transaction kernel program: brand new unrecognized vm failure with 0xdeadbeef')
      )
    ).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'unmatched_text',
      kernelProgramTextShape: 'plain_other'
    });
  });

  it('handles miette unicode continuation prefixes and classifies closed text shapes without leaking raw text', () => {
    const vbar = '\u2502';
    const lbotBox = '\u2514';
    const hbar = '\u2500';
    const rarrow = '\u25b6';
    const lbotRound = '\u2570';
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          `failed to execute transaction kernel program:\n  ${vbar}   error during processing of event 'miden::protocol::auth::request' (ID: 42)\n  ${lbotBox}${hbar}${rarrow} failed to construct transaction summary`
        )
      )
    ).toEqual({
      kernelProgramSubcause: 'event_summary_build',
      kernelProgramEvent: 'signer_request'
    });
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          `failed to execute transaction kernel program:\n  ${lbotRound}${hbar}${rarrow} error during processing of event 'miden::protocol::auth::request' (ID: 42)\n  ${vbar}   failed to construct transaction summary`
        )
      )
    ).toEqual({
      kernelProgramSubcause: 'event_summary_build',
      kernelProgramEvent: 'signer_request'
    });
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          "failed to execute transaction kernel program:\n  Error: error during processing of event 'miden::protocol::auth::request' (ID: 42)\n  Error: failed to construct transaction summary"
        )
      )
    ).toEqual({
      kernelProgramSubcause: 'event_summary_build',
      kernelProgramEvent: 'signer_request'
    });

    const fakeSecret =
      'mtst1qfakeaddr000000000000000000 0x0123456789abcdef0123456789abcdef 4200000 https://example.invalid/note';
    const shapeCases: ReadonlyArray<readonly [string, string]> = [
      ['has_event_phrase', `unexpected wrapper error during processing of event 'fake::event' (ID: 99) ${fakeSecret}`],
      ['has_miette_chrome', `\n  ${vbar}   unrecognized detail ${fakeSecret}`],
      ['has_error_prefix', `Error: unrecognized wrapper ${fakeSecret}`],
      ['has_debug_struct', `CustomVmFailure { detail: "${fakeSecret}" }`],
      ['plain_other', `unrecognized plain message ${fakeSecret}`]
    ];
    for (const [expectedShape, body] of shapeCases) {
      const classified = classifyKernelProgramDiagnostics(
        new Error(`failed to execute transaction kernel program: ${body}`)
      );
      expect(classified).toEqual({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: 'unmatched_text',
        kernelProgramTextShape: expectedShape
      });
      const serialized = JSON.stringify(classified);
      expect(serialized).not.toContain('mtst1qfakeaddr');
      expect(serialized).not.toContain('0x0123456789abcdef');
      expect(serialized).not.toContain('4200000');
      expect(serialized).not.toContain('example.invalid');
      expect(serialized).not.toContain('fake::event');
    }
  });

  it('classifies event errors with closed TransactionEventId slugs, unlisted, and unavailable', () => {
    const eventError = (eventDesc: string, inner: string) =>
      new Error(
        `failed to execute transaction kernel program:\n  x error during processing of event ${eventDesc}\n  \`-> ${inner}`
      );
    expect(
      classifyKernelProgramDiagnostics(
        eventError(
          "'miden::protocol::account::before_foreign_load' (ID: 12345)",
          'failed to get inputs for foreign account 0xabc from data store at reference block 9'
        )
      )
    ).toEqual({
      kernelProgramSubcause: 'event_foreign_account_inputs',
      kernelProgramEvent: 'account_before_foreign_load'
    });
    expect(
      classifyKernelProgramDiagnostics(
        eventError("'miden::protocol::auth::request' (ID: 555)", 'failed to construct transaction summary')
      )
    ).toEqual({
      kernelProgramSubcause: 'event_summary_build',
      kernelProgramEvent: 'signer_request'
    });
    expect(
      classifyKernelProgramDiagnostics(
        eventError("'miden::protocol::note::before_created' (ID: 888)", 'custom unlisted event failure 0xabc')
      )
    ).toEqual({
      kernelProgramSubcause: 'event_other',
      kernelProgramEvent: 'note_before_created'
    });
    expect(classifyKernelProgramDiagnostics(eventError('with ID: 987654321', 'no event handler registered'))).toEqual({
      kernelProgramSubcause: 'event_handler_missing',
      kernelProgramEvent: 'unlisted'
    });
    expect(
      classifyKernelProgramDiagnostics(
        new Error('failed to execute transaction kernel program:\n  x error during processing of event\n  `-> mystery')
      )
    ).toEqual({
      kernelProgramSubcause: 'event_other',
      kernelProgramEvent: 'unavailable'
    });
    expect(
      classifyKernelProgramDiagnostics(eventError("'constructor' (ID: 1)", 'failed to add asset to note'))
    ).toEqual({
      kernelProgramSubcause: 'event_note_asset',
      kernelProgramEvent: 'unlisted'
    });
  });

  it('prevents untrusted assertion text from spoofing markers, events, or earlier VM subcauses', () => {
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          "failed to execute transaction kernel program:\n  x assertion failed with error message: error during processing of event 'miden::protocol::auth::request' (ID: 1)"
        )
      )
    ).toEqual({ kernelProgramSubcause: 'assertion_with_message', kernelProgramEvent: 'none' });
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          'failed to execute transaction kernel program:\n  x assertion failed with error message: value for key 0xabc not present in the advice map'
        )
      )
    ).toEqual({ kernelProgramSubcause: 'assertion_with_message', kernelProgramEvent: 'none' });
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          'failed to execute transaction kernel program:\n  x assertion failed with error message: failed to execute transaction kernel program: division by zero: divisor must be non-zero for division or modulo operations'
        )
      )
    ).toEqual({ kernelProgramSubcause: 'assertion_with_message', kernelProgramEvent: 'none' });
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          "failed to execute transaction kernel program:\n  x u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error message: error during processing of event 'miden::protocol::note::before_created'; invalid values: [1, 2]"
        )
      )
    ).toEqual({ kernelProgramSubcause: 'u32_assertion_with_message', kernelProgramEvent: 'none' });
  });

  it('respects opaqueErrorBoundary, killed pipelines, bounded pre-slice, and deepest cause precedence', () => {
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          'data store error: failed to execute transaction kernel program: division by zero: divisor must be non-zero for division or modulo operations'
        )
      )
    ).toBeUndefined();
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          'failed to execute transaction kernel program:\n  x data store error: division by zero: divisor must be non-zero for division or modulo operations'
        )
      )
    ).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'truncated_opaque_data_store'
    });
    expect(
      classifyKernelProgramDiagnostics(
        new Error('failed to execute transaction kernel program:\n  x storage error: bad')
      )
    ).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'truncated_opaque_storage'
    });
    expect(
      classifyKernelProgramDiagnostics(
        new Error('failed to execute transaction kernel program:\n  x RPC error: data store error: bad')
      )
    ).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'truncated_opaque_rpc'
    });
    expect(classifyKernelProgramDiagnostics(new Error('failed to execute transaction kernel program'))).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'empty_after_marker'
    });
    expect(classifyKernelProgramDiagnostics(new Error('failed to execute transaction kernel program:   \n '))).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'empty_after_marker'
    });
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          'failed to execute transaction: failed to execute transaction kernel program:\n  x assertion failed with error message: data store error: bad balance'
        )
      )
    ).toEqual({ kernelProgramSubcause: 'assertion_with_message', kernelProgramEvent: 'none' });
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          'failed to execute transaction kernel program:\n  x u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error message: storage error: bad balance'
        )
      )
    ).toEqual({ kernelProgramSubcause: 'u32_assertion_with_message', kernelProgramEvent: 'none' });
    expect(
      classifyKernelProgramDiagnostics(
        new Error('failed to execute transaction kernel program:\n  x failed to read from memory: RPC error: bad host')
      )
    ).toEqual({ kernelProgramSubcause: 'memory_error', kernelProgramEvent: 'none' });
    expect(
      classifyKernelProgramDiagnostics(new Error('data store error: assertion failed with error message: bad balance'))
    ).toBeUndefined();
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          "failed to execute transaction kernel program:\n  x error during processing of event 'miden::protocol::account::vault_before_add_asset' (ID: 99)\n  `-> data store error: failed to add asset to note"
        )
      )
    ).toEqual({ kernelProgramSubcause: 'event_other', kernelProgramEvent: 'account_vault_before_add_asset' });

    const oversized = `failed to execute transaction kernel program: ${'a'.repeat(9000)} division by zero: divisor must be non-zero for division or modulo operations`;
    expect(classifyKernelProgramDiagnostics(new Error(oversized))).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'truncated_limit'
    });
    const opaqueBeforeLimit = `failed to execute transaction kernel program: data store error: ${'a'.repeat(9000)}`;
    expect(classifyKernelProgramDiagnostics(new Error(opaqueBeforeLimit))).toEqual({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'truncated_opaque_data_store'
    });

    const killed = new WasmClientPoisonedError(
      'watchdog',
      new Error(
        'failed to execute transaction kernel program: division by zero: divisor must be non-zero for division or modulo operations'
      )
    );
    expect(classifyKernelProgramDiagnostics(killed)).toBeUndefined();

    // Outer cycle_limit (earlier in table) must NOT beat deeper divide_by_zero (later in table).
    const nested = new Error(
      'failed to execute transaction kernel program: exceeded the allowed number of max cycles 64000',
      {
        cause: new Error('division by zero: divisor must be non-zero for division or modulo operations')
      }
    );
    expect(classifyKernelProgramDiagnostics(nested)).toEqual({
      kernelProgramSubcause: 'divide_by_zero',
      kernelProgramEvent: 'none'
    });

    // Deepest kernel marker wins even when outer has a kernel marker with an earlier-table subcause.
    const nestedMarkers = new Error(
      'failed to execute transaction kernel program: exceeded the allowed number of max cycles 64000',
      {
        cause: new Error(
          'failed to execute transaction kernel program: division by zero: divisor must be non-zero for division or modulo operations'
        )
      }
    );
    expect(classifyKernelProgramDiagnostics(nestedMarkers)).toEqual({
      kernelProgramSubcause: 'divide_by_zero',
      kernelProgramEvent: 'none'
    });
  });
});
