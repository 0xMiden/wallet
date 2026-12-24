import {
  ACCOUNT_COMMITMENT_RELATIONS,
  annotatePreflightSyncError,
  annotateStateConflictReport,
  CONCURRENT_ACTIVE_TX_STATES,
  PREFLIGHT_SYNC_ERROR_CLASSES,
  PREFLIGHT_SYNC_IPC_ERROR_CLASSES,
  RECENT_STATE_CONFLICT_STATES,
  snapshotPreflightSyncError,
  snapshotStateConflictReport,
  STATE_CONFLICT_KINDS,
  TX_GUARDIAN_ACTIONS,
  validatePreflightSyncErrorClass,
  validateStateConflictReportDiagnostics,
  validateStoredPreflightSyncErrorClass
} from './state-conflict-diagnostics';
import { annotateTerminalReport, snapshotTerminalReport } from './terminal-report-diagnostics';

describe('state-conflict-diagnostics', () => {
  it('accepts valid closed state-conflict report tuples and rejects extra keys or unlisted values', () => {
    for (const stateConflictKind of STATE_CONFLICT_KINDS) {
      for (const concurrentActiveTx of CONCURRENT_ACTIVE_TX_STATES) {
        for (const recentStateConflict of RECENT_STATE_CONFLICT_STATES) {
          for (const accountCommitmentRelation of ACCOUNT_COMMITMENT_RELATIONS) {
            for (const securityChange of TX_GUARDIAN_ACTIONS) {
              expect(
                validateStateConflictReportDiagnostics({
                  stateConflictKind,
                  concurrentActiveTx,
                  recentStateConflict,
                  accountCommitmentRelation,
                  securityChange
                })
              ).toEqual({
                stateConflictKind,
                concurrentActiveTx,
                recentStateConflict,
                accountCommitmentRelation,
                securityChange
              });
            }
          }
        }
      }
    }

    expect(validateStateConflictReportDiagnostics({})).toBeUndefined();
    expect(validateStateConflictReportDiagnostics(null)).toBeUndefined();
    expect(validateStateConflictReportDiagnostics([])).toBeUndefined();
    expect(validateStateConflictReportDiagnostics({ stateConflictKind: 'raw 0xabc' })).toBeUndefined();
    expect(validateStateConflictReportDiagnostics({ concurrentActiveTx: 'other_value' })).toBeUndefined();
    expect(validateStateConflictReportDiagnostics({ recentStateConflict: 'yesterday' })).toBeUndefined();
    expect(
      validateStateConflictReportDiagnostics({ accountCommitmentRelation: `0x${'ab'.repeat(32)}` })
    ).toBeUndefined();
    expect(validateStateConflictReportDiagnostics({ securityChange: 'execute' })).toBeUndefined();
    expect(
      validateStateConflictReportDiagnostics({ stateConflictKind: 'account_state', extra: 'nope' })
    ).toBeUndefined();

    const getterObject = {};
    Object.defineProperty(getterObject, 'stateConflictKind', {
      enumerable: true,
      get: () => 'account_state'
    });
    expect(validateStateConflictReportDiagnostics(getterObject)).toBeUndefined();

    const inherited = Object.assign(Object.create({ stateConflictKind: 'account_state' }), {
      concurrentActiveTx: 'none'
    });
    expect(validateStateConflictReportDiagnostics(inherited)).toEqual({ concurrentActiveTx: 'none' });
  });

  it('keeps state-conflict and preflight-sync annotations strictly on the root error', () => {
    const root = new Error('state conflict');
    annotateStateConflictReport(root, {
      stateConflictKind: 'note_nullifier',
      concurrentActiveTx: 'same_note',
      recentStateConflict: 'same_note',
      accountCommitmentRelation: 'local_behind_chain',
      securityChange: 'replace-hot-key'
    });
    expect(snapshotStateConflictReport(root)).toEqual({
      stateConflictKind: 'note_nullifier',
      concurrentActiveTx: 'same_note',
      recentStateConflict: 'same_note',
      accountCommitmentRelation: 'local_behind_chain',
      securityChange: 'replace-hot-key'
    });
    expect(snapshotStateConflictReport(new Error('wrapper', { cause: root }))).toBeUndefined();

    annotateStateConflictReport(root, { stateConflictKind: 'forged' });
    expect(snapshotStateConflictReport(root)).toBeUndefined();

    const syncError = new Error('sync failed');
    annotatePreflightSyncError(syncError, 'wasm_trap');
    expect(snapshotPreflightSyncError(syncError)).toBe('wasm_trap');
    expect(snapshotPreflightSyncError(new Error('wrapper', { cause: syncError }))).toBeUndefined();
    annotatePreflightSyncError(syncError, 'unavailable');
    expect(snapshotPreflightSyncError(syncError)).toBeUndefined();
  });

  it('distinguishes IPC and stored preflight-sync error classes', () => {
    for (const errorClass of PREFLIGHT_SYNC_IPC_ERROR_CLASSES) {
      expect(validatePreflightSyncErrorClass(errorClass)).toBe(errorClass);
      expect(validateStoredPreflightSyncErrorClass(errorClass)).toBe(errorClass);
    }
    expect(validatePreflightSyncErrorClass('unavailable')).toBeUndefined();
    expect(validateStoredPreflightSyncErrorClass('unavailable')).toBe('unavailable');
    expect(PREFLIGHT_SYNC_ERROR_CLASSES).toContain('unavailable');
  });

  it('enforces the terminal-report invariant that preflightSyncErrorClass requires preflightSync === threw', () => {
    const threw = new Error('threw');
    annotateTerminalReport(threw, { preflightSync: 'threw', preflightSyncErrorClass: 'network' });
    expect(snapshotTerminalReport(threw)).toEqual({
      preflightSync: 'threw',
      preflightSyncErrorClass: 'network'
    });

    for (const step of [undefined, 'not_entered', 'entered', 'returned'] as const) {
      const err = new Error(String(step));
      annotateTerminalReport(err, {
        ...(step !== undefined ? { preflightSync: step } : {}),
        preflightSyncErrorClass: 'network'
      });
      expect(snapshotTerminalReport(err)).toEqual(step === undefined ? undefined : { preflightSync: step });
    }
  });
});
