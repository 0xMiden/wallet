import { SubmitCrossingUnrecordedError } from 'lib/miden/sdk/sdk-error-code';

import {
  OFFSCREEN_GUARDIAN_ERROR_CLASSES,
  OFFSCREEN_GUARDIAN_PASSES,
  OFFSCREEN_GUARDIAN_SIGN_REASONS,
  OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS,
  OFFSCREEN_GUARDIAN_SUBSTEPS,
  annotateOffscreenGuardian,
  buildOffscreenGuardianDiagnostics,
  classifyOffscreenGuardianErrorClass,
  markOffscreenSignFailure,
  markSubmitGateRecordFailure,
  markSubmitGateRefusal,
  readOffscreenSubmitGateReason,
  readSubmitGateRecordFailureReason,
  snapshotOffscreenGuardian,
  toOffscreenSignFailureReason,
  toOffscreenSubmitGateFailureReason,
  validateOffscreenGuardianDiagnostics
} from './offscreen-guardian-diagnostics';

describe('offscreen guardian diagnostics', () => {
  it('requires closed own data and stays root-only without following causes', () => {
    const payload = {
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'offscreen_sign_failed',
      offscreenGuardianSignReason: 'internal',
      offscreenGuardianSubmitGateReason: 'none'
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
      { ...payload, offscreenGuardianSubmitGateReason: 'already_settled' },
      {
        ...payload,
        offscreenGuardianSubstep: 'submit_gate',
        offscreenGuardianErrorClass: 'submit_gate_refused',
        offscreenGuardianSignReason: 'none',
        offscreenGuardianSubmitGateReason: 'none'
      },
      {
        ...payload,
        offscreenGuardianSubstep: 'submit_gate',
        offscreenGuardianErrorClass: 'submit_gate_refused',
        offscreenGuardianSignReason: 'none',
        offscreenGuardianSubmitGateReason: 'private-canary'
      },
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
            offscreenGuardianSignReason: 'none',
            offscreenGuardianSubmitGateReason: 'none'
          })
        ).toEqual({
          offscreenGuardianSubstep: substep,
          offscreenGuardianPass: pass,
          offscreenGuardianErrorClass: 'error',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: 'none'
        });
      }
    }
    for (const errorClass of OFFSCREEN_GUARDIAN_ERROR_CLASSES) {
      const signReason = errorClass === 'offscreen_sign_failed' ? 'locked' : 'none';
      const submitGateReason = errorClass === 'submit_gate_refused' ? 'already_settled' : 'none';
      expect(
        validateOffscreenGuardianDiagnostics({
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: errorClass,
          offscreenGuardianSignReason: signReason,
          offscreenGuardianSubmitGateReason: submitGateReason
        })
      ).toEqual({
        offscreenGuardianSubstep: 'execute_request',
        offscreenGuardianPass: 'initial',
        offscreenGuardianErrorClass: errorClass,
        offscreenGuardianSignReason: signReason,
        offscreenGuardianSubmitGateReason: submitGateReason
      });
    }
    for (const reason of OFFSCREEN_GUARDIAN_SIGN_REASONS) {
      expect(
        validateOffscreenGuardianDiagnostics({
          offscreenGuardianSubstep: 'execute_request',
          offscreenGuardianPass: 'reexecution',
          offscreenGuardianErrorClass: reason === 'none' ? 'error' : 'offscreen_sign_failed',
          offscreenGuardianSignReason: reason,
          offscreenGuardianSubmitGateReason: 'none'
        })
      ).toBeDefined();
    }
    for (const reason of OFFSCREEN_GUARDIAN_SUBMIT_GATE_REASONS) {
      expect(
        validateOffscreenGuardianDiagnostics({
          offscreenGuardianSubstep: 'submit_gate',
          offscreenGuardianPass: 'initial',
          offscreenGuardianErrorClass: reason === 'none' ? 'error' : 'submit_gate_refused',
          offscreenGuardianSignReason: 'none',
          offscreenGuardianSubmitGateReason: reason
        })
      ).toBeDefined();
      if (reason === 'none') continue;
      const err = new Error('retain sub-reason');
      markSubmitGateRecordFailure(err, reason);
      markSubmitGateRecordFailure(err, 'retain_failed');
      expect(readSubmitGateRecordFailureReason(err)).toBe(reason);
      const gateErr = new Error('gate refusal');
      markSubmitGateRefusal(gateErr, toOffscreenSubmitGateFailureReason(reason));
      expect(buildOffscreenGuardianDiagnostics(gateErr, 'submit_gate', 'initial')).toEqual({
        offscreenGuardianSubstep: 'submit_gate',
        offscreenGuardianPass: 'initial',
        offscreenGuardianErrorClass: 'submit_gate_refused',
        offscreenGuardianSignReason: 'none',
        offscreenGuardianSubmitGateReason: reason
      });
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
      offscreenGuardianSignReason: 'none',
      offscreenGuardianSubmitGateReason: 'none'
    });
    markOffscreenSignFailure(signErr, toOffscreenSignFailureReason('unknown_reason'));
    expect(classifyOffscreenGuardianErrorClass(signErr)).toBe('offscreen_sign_failed');
    expect(buildOffscreenGuardianDiagnostics(signErr, 'execute_request', 'initial', 'rejected')).toEqual({
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'offscreen_sign_failed',
      offscreenGuardianSignReason: 'other',
      offscreenGuardianSubmitGateReason: 'none'
    });
    expect(buildOffscreenGuardianDiagnostics(signErr, 'prove_local', 'initial')).toEqual({
      offscreenGuardianSubstep: 'prove_local',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'error',
      offscreenGuardianSignReason: 'none',
      offscreenGuardianSubmitGateReason: 'none'
    });

    const sdkWrapped = new Error(`wrapper ${poisonedText}`);
    expect(buildOffscreenGuardianDiagnostics(sdkWrapped, 'execute_request', 'reexecution', 'rejected')).toEqual({
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'reexecution',
      offscreenGuardianErrorClass: 'error',
      offscreenGuardianSignReason: 'rejected',
      offscreenGuardianSubmitGateReason: 'none'
    });

    const gateErr = new Error(poisonedText);
    expect(classifyOffscreenGuardianErrorClass(gateErr)).toBe('error');
    expect(readOffscreenSubmitGateReason(gateErr)).toBe('none');
    expect(readOffscreenSubmitGateReason('primitive')).toBe('none');
    markSubmitGateRefusal(gateErr);
    expect(classifyOffscreenGuardianErrorClass(gateErr)).toBe('submit_gate_refused');
    expect(readOffscreenSubmitGateReason(gateErr)).toBe('other');
    expect(buildOffscreenGuardianDiagnostics(gateErr, 'submit_gate', 'initial')).toEqual({
      offscreenGuardianSubstep: 'submit_gate',
      offscreenGuardianPass: 'initial',
      offscreenGuardianErrorClass: 'submit_gate_refused',
      offscreenGuardianSignReason: 'none',
      offscreenGuardianSubmitGateReason: 'other'
    });

    const specificGateErr = new Error(poisonedText);
    markSubmitGateRefusal(specificGateErr, toOffscreenSubmitGateFailureReason('retain_row_unmarked'));
    expect(buildOffscreenGuardianDiagnostics(specificGateErr, 'submit_gate', 'reexecution')).toEqual({
      offscreenGuardianSubstep: 'submit_gate',
      offscreenGuardianPass: 'reexecution',
      offscreenGuardianErrorClass: 'submit_gate_refused',
      offscreenGuardianSignReason: 'none',
      offscreenGuardianSubmitGateReason: 'retain_row_unmarked'
    });
    markSubmitGateRefusal(specificGateErr, toOffscreenSubmitGateFailureReason('none'));
    expect(readOffscreenSubmitGateReason(specificGateErr)).toBe('other');
    expect(toOffscreenSubmitGateFailureReason('unknown_reason')).toBe('other');
    expect(() => markSubmitGateRefusal(null, 'no_response')).not.toThrow();
  });

  it('tracks submit-gate record failure reasons safely across causes without overwriting inner tags', () => {
    expect(readSubmitGateRecordFailureReason(undefined)).toBe('record_failed');
    expect(readSubmitGateRecordFailureReason('plain string')).toBe('record_failed');
    expect(readSubmitGateRecordFailureReason(new Error('untagged'))).toBe('record_failed');

    const inner = new Error('inner');
    markSubmitGateRecordFailure(inner, 'retain_row_unmarked');
    const outer = new Error('outer', { cause: inner });
    markSubmitGateRecordFailure(outer, 'retain_failed');
    expect(readSubmitGateRecordFailureReason(inner)).toBe('retain_row_unmarked');
    expect(readSubmitGateRecordFailureReason(outer)).toBe('retain_row_unmarked');

    const cycleA: { cause?: unknown } = {};
    const cycleB: { cause?: unknown } = { cause: cycleA };
    cycleA.cause = cycleB;
    expect(readSubmitGateRecordFailureReason(cycleA)).toBe('record_failed');
    markSubmitGateRecordFailure(cycleA, 'wallet_locked');
    expect(readSubmitGateRecordFailureReason(cycleB)).toBe('wallet_locked');

    const hostile = Object.defineProperty({}, 'cause', {
      get() {
        throw new Error('hostile cause');
      }
    });
    expect(readSubmitGateRecordFailureReason(hostile)).toBe('record_failed');
    expect(() => markSubmitGateRecordFailure(null, 'crossing_write_failed')).not.toThrow();

    const deepTail = {};
    markSubmitGateRecordFailure(deepTail, 'wallet_locked');
    let withinDepth: { cause?: unknown } = deepTail;
    for (let i = 0; i < 15; i++) withinDepth = { cause: withinDepth };
    expect(readSubmitGateRecordFailureReason(withinDepth)).toBe('wallet_locked');
    const pastDepth: { cause?: unknown } = { cause: withinDepth };
    expect(readSubmitGateRecordFailureReason(pastDepth)).toBe('record_failed');

    const taggedRoot = new Error('root');
    markSubmitGateRecordFailure(taggedRoot, 'storage_unavailable');
    markSubmitGateRecordFailure(taggedRoot, 'retain_failed');
    expect(readSubmitGateRecordFailureReason(taggedRoot)).toBe('storage_unavailable');

    const untaggedCause = new Error('untagged cause');
    const withReasonField = new SubmitCrossingUnrecordedError('op-reason', untaggedCause, 'storage_unavailable');
    expect(withReasonField.reason).toBe('storage_unavailable');
    expect(readSubmitGateRecordFailureReason(withReasonField)).toBe('storage_unavailable');
    expect(readSubmitGateRecordFailureReason(untaggedCause)).toBe('record_failed');

    const withoutReasonField = new SubmitCrossingUnrecordedError('op-no-reason', new Error('raw'));
    expect(withoutReasonField.reason).toBeUndefined();
    expect(readSubmitGateRecordFailureReason(withoutReasonField)).toBe('record_failed');

    const taggedPrecedence = new SubmitCrossingUnrecordedError('op-precedence', new Error('raw'));
    markSubmitGateRecordFailure(taggedPrecedence, 'wallet_locked');
    Object.defineProperty(taggedPrecedence, 'reason', { value: 'storage_unavailable' });
    expect(readSubmitGateRecordFailureReason(taggedPrecedence)).toBe('wallet_locked');
  });
});
