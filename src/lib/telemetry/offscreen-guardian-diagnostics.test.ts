import {
  OFFSCREEN_GUARDIAN_ERROR_CLASSES,
  OFFSCREEN_GUARDIAN_PASSES,
  OFFSCREEN_GUARDIAN_SIGN_REASONS,
  OFFSCREEN_GUARDIAN_SUBSTEPS,
  annotateOffscreenGuardian,
  buildOffscreenGuardianDiagnostics,
  classifyOffscreenGuardianErrorClass,
  markOffscreenSignFailure,
  markSubmitGateRefusal,
  snapshotOffscreenGuardian,
  toOffscreenSignFailureReason,
  validateOffscreenGuardianDiagnostics
} from './offscreen-guardian-diagnostics';

describe('offscreen guardian diagnostics', () => {
  it('requires closed own data and stays root-only without following causes', () => {
    const payload = {
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'offscreen_sign_failed',
      offscreenGuardianSignReason: 'internal'
    } as const;
    const error = new Error('mtst1qprivate0000000000 0xabcdef1234567890 amount=4200');
    annotateOffscreenGuardian(error, payload);
    expect(snapshotOffscreenGuardian(error)).toEqual(payload);
    expect(snapshotOffscreenGuardian(new Error('wrapper', { cause: error }))).toBeUndefined();
    expect(snapshotOffscreenGuardian(Object.assign(new Error('forged'), payload))).toBeUndefined();

    for (const invalid of [
      {},
      { ...payload, extra: 'private' },
      Object.create(payload),
      { ...payload, offscreenGuardianSubstep: 'private-canary' },
      { ...payload, offscreenGuardianPass: 'second' },
      { ...payload, offscreenGuardianErrorClass: 'CustomError' },
      { ...payload, offscreenGuardianSignReason: 'vault_closed' },
      { ...payload, offscreenGuardianSubstep: 'prove_local' },
      { ...payload, offscreenGuardianSignReason: 'none' },
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor: () => {
            throw new Error('private');
          }
        }
      )
    ]) {
      expect(validateOffscreenGuardianDiagnostics(invalid)).toBeUndefined();
      annotateOffscreenGuardian(error, invalid);
      expect(snapshotOffscreenGuardian(error)).toBeUndefined();
      annotateOffscreenGuardian(error, payload);
    }

    const getter = jest.fn();
    const hostile = Object.defineProperty({}, 'offscreenGuardianSubstep', { get: getter });
    expect(validateOffscreenGuardianDiagnostics(hostile)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    expect(() => annotateOffscreenGuardian('primitive', payload)).not.toThrow();
  });

  it('validates all closed enum combinations for execute_request and non-sign substeps', () => {
    for (const substep of OFFSCREEN_GUARDIAN_SUBSTEPS) {
      for (const pass of OFFSCREEN_GUARDIAN_PASSES) {
        expect(
          validateOffscreenGuardianDiagnostics({
            offscreenGuardianSubstep: substep,
            offscreenGuardianPass: pass,
            offscreenGuardianErrorClass: 'error',
            offscreenGuardianSignReason: 'none'
          })
        ).toEqual({
          offscreenGuardianSubstep: substep,
          offscreenGuardianPass: pass,
          offscreenGuardianErrorClass: 'error',
          offscreenGuardianSignReason: 'none'
        });
      }
    }
    for (const errorClass of OFFSCREEN_GUARDIAN_ERROR_CLASSES) {
      const signReason = errorClass === 'offscreen_sign_failed' ? 'locked' : 'none';
      expect(
        validateOffscreenGuardianDiagnostics({
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: errorClass,
          offscreenGuardianSignReason: signReason
        })
      ).toEqual({
        offscreenGuardianSubstep: 'execute_request',
        offscreenGuardianPass: 'initial',
        offscreenGuardianErrorClass: errorClass,
        offscreenGuardianSignReason: signReason
      });
    }
    for (const reason of OFFSCREEN_GUARDIAN_SIGN_REASONS) {
      expect(
        validateOffscreenGuardianDiagnostics({
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'reexecution',
          offscreenGuardianErrorClass: reason === 'none' ? 'error' : 'offscreen_sign_failed',
          offscreenGuardianSignReason: reason
        })
      ).toBeDefined();
    }
  });

  it('classifies native, typed, marked, and primitive errors without reading error messages', () => {
    const poisonedText = 'mtst1qsecret 0xdeadbeefdeadbeef 9999999 offscreen sign failed submit gate refused';
    expect(classifyOffscreenGuardianErrorClass(new TypeError(poisonedText))).toBe('type_error');
    expect(classifyOffscreenGuardianErrorClass(new RangeError(poisonedText))).toBe('range_error');
    expect(classifyOffscreenGuardianErrorClass(new ReferenceError(poisonedText))).toBe('reference_error');
    expect(classifyOffscreenGuardianErrorClass(new SyntaxError(poisonedText))).toBe('syntax_error');
    expect(classifyOffscreenGuardianErrorClass(new WebAssembly.RuntimeError(poisonedText))).toBe('wasm_runtime_error');
    expect(
      classifyOffscreenGuardianErrorClass(Object.assign(new Error(poisonedText), { name: 'ProveWorkerError' }))
    ).toBe('prove_worker_error');
    expect(
      classifyOffscreenGuardianErrorClass(
        Object.assign(new Error(poisonedText), { name: 'IgnoredInputNotesFeeUnknownError' })
      )
    ).toBe('ignored_input_notes_fee_unknown');
    expect(
      classifyOffscreenGuardianErrorClass(
        Object.assign(new Error(poisonedText), { name: 'EmptyIgnoredInputNotesError' })
      )
    ).toBe('empty_ignored_input_notes');
    expect(
      classifyOffscreenGuardianErrorClass(
        Object.assign(new Error(poisonedText), { name: 'BoundBlockNotDeclaredError' })
      )
    ).toBe('bound_block_not_declared');
    expect(
      classifyOffscreenGuardianErrorClass(
        Object.assign(new Error(poisonedText), { name: 'ChainBehindBoundBlockError' })
      )
    ).toBe('chain_behind_bound_block');
    expect(classifyOffscreenGuardianErrorClass(new Error(poisonedText))).toBe('error');
    expect(classifyOffscreenGuardianErrorClass(poisonedText)).toBe('string');
    expect(classifyOffscreenGuardianErrorClass(42)).toBe('non_error');
    expect(classifyOffscreenGuardianErrorClass(undefined)).toBe('unavailable');
    expect(classifyOffscreenGuardianErrorClass(null)).toBe('unavailable');

    const signErr = new Error(poisonedText);
    expect(buildOffscreenGuardianDiagnostics(new Error(poisonedText), 'execute_request', 'initial')).toEqual({
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'error',
      offscreenGuardianSignReason: 'none'
    });
    markOffscreenSignFailure(signErr, toOffscreenSignFailureReason('unknown_reason'));
    expect(classifyOffscreenGuardianErrorClass(signErr)).toBe('offscreen_sign_failed');
    expect(buildOffscreenGuardianDiagnostics(signErr, 'execute_request', 'initial', 'rejected')).toEqual({
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'offscreen_sign_failed',
      offscreenGuardianSignReason: 'other'
    });
    expect(buildOffscreenGuardianDiagnostics(signErr, 'prove_local', 'initial')).toEqual({
      offscreenGuardianSubstep: 'prove_local',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'error',
      offscreenGuardianSignReason: 'none'
    });

    const sdkWrapped = new Error(`wrapper ${poisonedText}`);
    expect(buildOffscreenGuardianDiagnostics(sdkWrapped, 'execute_request', 'reexecution', 'rejected')).toEqual({
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'reexecution',
      offscreenGuardianErrorClass: 'error',
      offscreenGuardianSignReason: 'rejected'
    });

    const gateErr = new Error(poisonedText);
    expect(classifyOffscreenGuardianErrorClass(gateErr)).toBe('error');
    markSubmitGateRefusal(gateErr);
    expect(classifyOffscreenGuardianErrorClass(gateErr)).toBe('submit_gate_refused');
  });
});
