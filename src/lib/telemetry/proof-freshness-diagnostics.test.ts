import {
  annotateProofFreshnessUnknown,
  annotateStaleProof,
  PROOF_FRESHNESS_ATTEMPTS,
  PROOF_FRESHNESS_ELAPSED_BUCKETS,
  PROOF_FRESHNESS_ERROR_CLASSES,
  PROOF_FRESHNESS_PHASES,
  PROOF_FRESHNESS_REASONS,
  PROOF_FRESHNESS_REEXECUTIONS,
  PROOF_FRESHNESS_TIMEOUT_PATHS,
  PROOF_FRESHNESS_UNSETTLED_TIP_READS,
  snapshotProofFreshnessUnknown,
  snapshotStaleProof,
  STALE_PROOF_PACES,
  STALE_PROOF_PHASES,
  STALE_PROOF_REASONS,
  STALE_PROOF_REEXECUTIONS,
  validateProofFreshnessUnknownDiagnostics,
  validateStaleProofDiagnostics
} from './proof-freshness-diagnostics';

describe('proof-freshness-diagnostics', () => {
  it('exposes the expected closed enums without sensitive words', () => {
    expect(PROOF_FRESHNESS_REASONS).toEqual(['timeout_silent', 'timeout_after_error', 'rejected']);
    expect(PROOF_FRESHNESS_PHASES).toEqual(['before_gate', 'after_gate']);
    expect(PROOF_FRESHNESS_ATTEMPTS).toEqual(['1', '2']);
    expect(PROOF_FRESHNESS_ERROR_CLASSES).toEqual([
      'none',
      'unsettled_read_cap',
      'timeout',
      'network',
      'grpc',
      'wasm_trap',
      'other'
    ]);
    expect(PROOF_FRESHNESS_TIMEOUT_PATHS).toEqual(['timer_fired', 'late_resolve']);
    expect(PROOF_FRESHNESS_ELAPSED_BUCKETS).toEqual(['3_to_5s', '5_to_15s', 'over_15s']);
    expect(PROOF_FRESHNESS_REEXECUTIONS).toEqual(['0', '1', '2']);
    expect(PROOF_FRESHNESS_UNSETTLED_TIP_READS).toEqual(['0', '1', '2', '3']);
    expect(STALE_PROOF_REASONS).toEqual(['max_reexecutions', 'budget_exceeded', 'retract_failed']);
    expect(STALE_PROOF_PHASES).toEqual(['before_gate', 'after_gate']);
    expect(STALE_PROOF_REEXECUTIONS).toEqual(['0', '1', '2']);
    expect(STALE_PROOF_PACES).toEqual(['under_16s', '16_to_48s', 'over_48s']);

    const sensitive = /auth|token|secret|password|passwd|pwd|credential|api_?key|private_?key|bearer|session/i;
    const allTokens = [
      'proofFreshnessReason',
      'proofFreshnessPhase',
      'proofFreshnessAttempts',
      'proofFreshnessErrorClass',
      'proofFreshnessTimeoutPath',
      'proofFreshnessElapsedBucket',
      'proofFreshnessReexecution',
      'proofFreshnessUnsettledTipReads',
      'staleProofReason',
      'staleProofPhase',
      'staleProofReexecutions',
      'staleProofPace',
      ...PROOF_FRESHNESS_REASONS,
      ...PROOF_FRESHNESS_PHASES,
      ...PROOF_FRESHNESS_ATTEMPTS,
      ...PROOF_FRESHNESS_ERROR_CLASSES,
      ...PROOF_FRESHNESS_TIMEOUT_PATHS,
      ...PROOF_FRESHNESS_ELAPSED_BUCKETS,
      ...PROOF_FRESHNESS_REEXECUTIONS,
      ...PROOF_FRESHNESS_UNSETTLED_TIP_READS,
      ...STALE_PROOF_REASONS,
      ...STALE_PROOF_PHASES,
      ...STALE_PROOF_REEXECUTIONS,
      ...STALE_PROOF_PACES
    ];
    expect(allTokens.filter(token => sensitive.test(token))).toEqual([]);
  });

  it('validates proof_freshness_unknown diagnostics strictly and enforces silent/none consistency', () => {
    const silent = {
      proofFreshnessReason: 'timeout_silent',
      proofFreshnessPhase: 'before_gate',
      proofFreshnessAttempts: '1',
      proofFreshnessErrorClass: 'none'
    };
    const rejected = {
      proofFreshnessReason: 'rejected',
      proofFreshnessPhase: 'after_gate',
      proofFreshnessAttempts: '2',
      proofFreshnessErrorClass: 'unsettled_read_cap'
    };
    const silentWithDetails = {
      ...silent,
      proofFreshnessTimeoutPath: 'timer_fired',
      proofFreshnessElapsedBucket: '5_to_15s',
      proofFreshnessReexecution: '1',
      proofFreshnessUnsettledTipReads: '2'
    };
    const silentWithoutUnsettled = {
      ...silent,
      proofFreshnessTimeoutPath: 'late_resolve',
      proofFreshnessElapsedBucket: '3_to_5s',
      proofFreshnessReexecution: '0'
    };
    expect(validateProofFreshnessUnknownDiagnostics(silent)).toEqual(silent);
    expect(validateProofFreshnessUnknownDiagnostics(silentWithDetails)).toEqual(silentWithDetails);
    expect(validateProofFreshnessUnknownDiagnostics(silentWithoutUnsettled)).toEqual(silentWithoutUnsettled);
    expect(validateProofFreshnessUnknownDiagnostics(rejected)).toEqual(rejected);

    // Silent detail fields rejected on non-silent reasons, partial sets, invalid values, explicit undefined, or getters.
    expect(
      validateProofFreshnessUnknownDiagnostics({
        ...rejected,
        proofFreshnessTimeoutPath: 'timer_fired',
        proofFreshnessElapsedBucket: '3_to_5s',
        proofFreshnessReexecution: '0'
      })
    ).toBeUndefined();
    expect(
      validateProofFreshnessUnknownDiagnostics({ ...silent, proofFreshnessTimeoutPath: 'timer_fired' })
    ).toBeUndefined();
    expect(
      validateProofFreshnessUnknownDiagnostics({ ...silent, proofFreshnessUnsettledTipReads: '0' })
    ).toBeUndefined();
    expect(
      validateProofFreshnessUnknownDiagnostics({
        ...silentWithoutUnsettled,
        proofFreshnessUnsettledTipReads: undefined
      })
    ).toBeUndefined();
    expect(
      validateProofFreshnessUnknownDiagnostics({ ...silentWithDetails, proofFreshnessUnsettledTipReads: '4' })
    ).toBeUndefined();
    expect(
      validateProofFreshnessUnknownDiagnostics({ ...silentWithDetails, proofFreshnessElapsedBucket: 'under_3s' })
    ).toBeUndefined();
    const withSilentGetter = { ...silentWithoutUnsettled };
    Object.defineProperty(withSilentGetter, 'proofFreshnessTimeoutPath', {
      enumerable: true,
      get: () => 'timer_fired'
    });
    expect(validateProofFreshnessUnknownDiagnostics(withSilentGetter)).toBeUndefined();

    // Incoherent combinations rejected.
    expect(
      validateProofFreshnessUnknownDiagnostics({ ...silent, proofFreshnessErrorClass: 'network' })
    ).toBeUndefined();
    expect(validateProofFreshnessUnknownDiagnostics({ ...silent, proofFreshnessAttempts: '2' })).toBeUndefined();
    expect(validateProofFreshnessUnknownDiagnostics({ ...rejected, proofFreshnessErrorClass: 'none' })).toBeUndefined();
    expect(validateProofFreshnessUnknownDiagnostics({ ...rejected, proofFreshnessAttempts: '1' })).toBeUndefined();
    expect(
      validateProofFreshnessUnknownDiagnostics({
        ...rejected,
        proofFreshnessReason: 'timeout_after_error',
        proofFreshnessAttempts: '1'
      })
    ).toEqual({ ...rejected, proofFreshnessReason: 'timeout_after_error', proofFreshnessAttempts: '1' });
    expect(
      validateProofFreshnessUnknownDiagnostics({
        ...rejected,
        proofFreshnessReason: 'timeout_after_error',
        proofFreshnessAttempts: '2'
      })
    ).toEqual({ ...rejected, proofFreshnessReason: 'timeout_after_error', proofFreshnessAttempts: '2' });

    // Unknown values, missing keys, extra keys, symbol keys, arrays, accessors rejected.
    expect(validateProofFreshnessUnknownDiagnostics(null)).toBeUndefined();
    expect(validateProofFreshnessUnknownDiagnostics([])).toBeUndefined();
    expect(validateProofFreshnessUnknownDiagnostics({ ...silent, extra: 'x' })).toBeUndefined();
    expect(validateProofFreshnessUnknownDiagnostics({ ...silent, [Symbol('s')]: 1 })).toBeUndefined();
    expect(validateProofFreshnessUnknownDiagnostics({ ...silent, proofFreshnessReason: 'other' })).toBeUndefined();
    expect(validateProofFreshnessUnknownDiagnostics({ ...silent, proofFreshnessAttempts: 1 })).toBeUndefined();
    const withGetter = { ...silent };
    Object.defineProperty(withGetter, 'proofFreshnessPhase', { enumerable: true, get: () => 'before_gate' });
    expect(validateProofFreshnessUnknownDiagnostics(withGetter)).toBeUndefined();
  });

  it('validates stale_proof diagnostics strictly', () => {
    const valid = {
      staleProofReason: 'retract_failed',
      staleProofPhase: 'after_gate',
      staleProofReexecutions: '1',
      staleProofPace: '16_to_48s'
    };
    expect(validateStaleProofDiagnostics(valid)).toEqual(valid);
    expect(
      validateStaleProofDiagnostics({
        ...valid,
        staleProofReason: 'max_reexecutions',
        staleProofReexecutions: '2'
      })
    ).toEqual({ ...valid, staleProofReason: 'max_reexecutions', staleProofReexecutions: '2' });
    expect(
      validateStaleProofDiagnostics({
        ...valid,
        staleProofReason: 'budget_exceeded',
        staleProofPhase: 'before_gate',
        staleProofReexecutions: '0'
      })
    ).toEqual({
      ...valid,
      staleProofReason: 'budget_exceeded',
      staleProofPhase: 'before_gate',
      staleProofReexecutions: '0'
    });
    expect(
      validateStaleProofDiagnostics({
        ...valid,
        staleProofReason: 'budget_exceeded',
        staleProofReexecutions: '1'
      })
    ).toEqual({ ...valid, staleProofReason: 'budget_exceeded', staleProofReexecutions: '1' });
    expect(validateStaleProofDiagnostics({ ...valid, staleProofPhase: 'before_gate' })).toBeUndefined();
    expect(validateStaleProofDiagnostics({ ...valid, staleProofReexecutions: '2' })).toBeUndefined();
    expect(
      validateStaleProofDiagnostics({ ...valid, staleProofReason: 'max_reexecutions', staleProofReexecutions: '0' })
    ).toBeUndefined();
    expect(
      validateStaleProofDiagnostics({ ...valid, staleProofReason: 'max_reexecutions', staleProofReexecutions: '1' })
    ).toBeUndefined();
    expect(
      validateStaleProofDiagnostics({ ...valid, staleProofReason: 'budget_exceeded', staleProofReexecutions: '2' })
    ).toBeUndefined();
    expect(validateStaleProofDiagnostics(null)).toBeUndefined();
    expect(validateStaleProofDiagnostics([])).toBeUndefined();
    expect(validateStaleProofDiagnostics({ ...valid, extra: 'x' })).toBeUndefined();
    expect(validateStaleProofDiagnostics({ ...valid, staleProofReason: 'budget_exhausted' })).toBeUndefined();
    expect(validateStaleProofDiagnostics({ ...valid, staleProofReexecutions: 1 })).toBeUndefined();
    const withGetter = { ...valid };
    Object.defineProperty(withGetter, 'staleProofPace', { enumerable: true, get: () => 'under_16s' });
    expect(validateStaleProofDiagnostics(withGetter)).toBeUndefined();
  });

  it('stores diagnostics per root error without leaking across cause chains and clears on invalid updates', () => {
    const root = new Error('raw message 0xdeadbeef');
    const wrapper = new Error('wrapper', { cause: root });
    const unknownDiag = {
      proofFreshnessReason: 'rejected',
      proofFreshnessPhase: 'before_gate',
      proofFreshnessAttempts: '2',
      proofFreshnessErrorClass: 'grpc'
    } as const;
    const staleDiag = {
      staleProofReason: 'max_reexecutions',
      staleProofPhase: 'before_gate',
      staleProofReexecutions: '2',
      staleProofPace: 'over_48s'
    } as const;

    annotateProofFreshnessUnknown(root, unknownDiag);
    annotateStaleProof(root, staleDiag);
    expect(snapshotProofFreshnessUnknown(root)).toEqual(unknownDiag);
    expect(snapshotStaleProof(root)).toEqual(staleDiag);
    expect(snapshotProofFreshnessUnknown(wrapper)).toBeUndefined();
    expect(snapshotStaleProof(wrapper)).toBeUndefined();

    annotateProofFreshnessUnknown(root, undefined);
    annotateStaleProof(root, { staleProofReason: 'bad' });
    expect(snapshotProofFreshnessUnknown(root)).toBeUndefined();
    expect(snapshotStaleProof(root)).toBeUndefined();
  });
});
