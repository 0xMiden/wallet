import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';

import {
  annotateKernelProgram,
  classifyKernelProgramDiagnostics,
  isKernelProgramOffscreenMethod,
  KERNEL_PROGRAM_EVENTS,
  KERNEL_PROGRAM_OFFSCREEN_METHODS,
  KERNEL_PROGRAM_SUBCAUSES,
  snapshotKernelProgram,
  validateKernelProgramDiagnostics
} from './kernel-program-diagnostics';

describe('kernel-program-diagnostics', () => {
  it('enforces strict closed-enum and cross-field validation invariants', () => {
    const eventSubcauses = KERNEL_PROGRAM_SUBCAUSES.filter(subcause => subcause.startsWith('event_'));
    const nonEventSubcauses = KERNEL_PROGRAM_SUBCAUSES.filter(subcause => !subcause.startsWith('event_'));
    expect(eventSubcauses.length).toBeGreaterThan(0);
    expect(nonEventSubcauses.length).toBeGreaterThan(0);

    for (const subcause of nonEventSubcauses) {
      expect(validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: 'none' })).toEqual(
        { kernelProgramSubcause: subcause, kernelProgramEvent: 'none' }
      );
      expect(
        validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: 'signer_request' })
      ).toBeUndefined();
      expect(
        validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: 'unavailable' })
      ).toBeUndefined();
    }

    for (const subcause of eventSubcauses) {
      expect(
        validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: 'none' })
      ).toBeUndefined();
      for (const event of KERNEL_PROGRAM_EVENTS.filter(item => item !== 'none')) {
        expect(
          validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: event })
        ).toEqual({ kernelProgramSubcause: subcause, kernelProgramEvent: event });
      }
    }

    expect(validateKernelProgramDiagnostics(null)).toBeUndefined();
    expect(validateKernelProgramDiagnostics([])).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'divide_by_zero',
        kernelProgramEvent: 'none',
        extra: 'nope'
      })
    ).toBeUndefined();

    const getterObject = { kernelProgramEvent: 'none' };
    Object.defineProperty(getterObject, 'kernelProgramSubcause', {
      enumerable: true,
      get: () => 'divide_by_zero'
    });
    expect(validateKernelProgramDiagnostics(getterObject)).toBeUndefined();

    const inherited = Object.assign(Object.create({ kernelProgramSubcause: 'divide_by_zero' }), {
      kernelProgramEvent: 'none'
    });
    expect(validateKernelProgramDiagnostics(inherited)).toBeUndefined();
  });

  it('recognizes only the real transaction-execution offscreen methods', () => {
    for (const method of KERNEL_PROGRAM_OFFSCREEN_METHODS) {
      expect(isKernelProgramOffscreenMethod(method)).toBe(true);
    }
    for (const method of ['getAccount', 'syncState', 'dryRunTransaction', 'buildPswapConsumeRequest', undefined, 42]) {
      expect(isKernelProgramOffscreenMethod(method)).toBe(false);
    }
  });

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
      ['unknown', 'brand new unrecognized vm failure with 0xdeadbeef']
    ];
    for (const [subcause, body] of cases) {
      expect(classifyKernelProgramDiagnostics(new Error(ansi(body)))).toEqual({
        kernelProgramSubcause: subcause,
        kernelProgramEvent: 'none'
      });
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

  it('respects opaqueErrorBoundary, killed pipelines, deepest kernel marker, and root-only storage', () => {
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
    ).toEqual({ kernelProgramSubcause: 'unknown', kernelProgramEvent: 'none' });
    expect(
      classifyKernelProgramDiagnostics(
        new Error(
          "failed to execute transaction kernel program:\n  x error during processing of event 'miden::protocol::account::vault_before_add_asset' (ID: 99)\n  `-> data store error: failed to add asset to note"
        )
      )
    ).toEqual({ kernelProgramSubcause: 'event_other', kernelProgramEvent: 'account_vault_before_add_asset' });

    const killed = new WasmClientPoisonedError(
      'watchdog',
      new Error(
        'failed to execute transaction kernel program: division by zero: divisor must be non-zero for division or modulo operations'
      )
    );
    expect(classifyKernelProgramDiagnostics(killed)).toBeUndefined();

    const nested = new Error(
      'failed to execute transaction kernel program: division by zero: divisor must be non-zero for division or modulo operations',
      {
        cause: new Error(
          'failed to execute transaction kernel program: operand stack depth 32 exceeds the maximum of 16'
        )
      }
    );
    expect(classifyKernelProgramDiagnostics(nested)).toEqual({
      kernelProgramSubcause: 'stack_depth_limit',
      kernelProgramEvent: 'none'
    });

    const root = new Error('kernel error');
    annotateKernelProgram(root, { kernelProgramSubcause: 'cycle_limit', kernelProgramEvent: 'none' });
    expect(snapshotKernelProgram(root)).toEqual({ kernelProgramSubcause: 'cycle_limit', kernelProgramEvent: 'none' });
    expect(snapshotKernelProgram(new Error('wrapper', { cause: root }))).toBeUndefined();
    annotateKernelProgram(root, { kernelProgramSubcause: 'cycle_limit', kernelProgramEvent: 'signer_request' });
    expect(snapshotKernelProgram(root)).toBeUndefined();
  });
});
