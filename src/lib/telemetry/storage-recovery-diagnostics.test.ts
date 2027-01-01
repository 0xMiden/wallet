import { captureCrash } from './crash';
import { annotateCrash, snapshotCrashDiagnostics } from './crash-diagnostics';
import {
  WALLET_STORAGE_FAILURE_KINDS,
  WALLET_STORAGE_FAILURE_PHASES,
  WALLET_STORAGE_FAILURE_REASONS,
  WALLET_STORAGE_FAILURE_SITES,
  WALLET_STORAGE_GENERATION_MISMATCH_KINDS,
  WALLET_STORAGE_RECOVERY_CAUSES,
  WALLET_STORAGE_RECOVERY_JOURNAL_STEPS,
  WALLET_STORAGE_RECOVERY_STAGES,
  isWalletStorageFailureKind,
  isWalletStorageFailurePhase,
  isWalletStorageFailureReason,
  isWalletStorageFailureSite,
  isWalletStorageGenerationMismatchKind,
  isWalletStorageRecoveryCause,
  isWalletStorageRecoveryJournalStep,
  isWalletStorageRecoveryStage
} from './storage-recovery-contract';
import {
  _resetStorageRecoveryTelemetryForTest,
  reportWalletStorageRecoveryFailed,
  reportWalletStorageUnavailable
} from './storage-recovery-diagnostics';
import { _resetUserVisibleErrorLimitsForTest, reportUserVisibleError } from './user-visible-error';

let throwNextAnnotation = false;
const capturedAnnotations: Array<Record<string, unknown>> = [];
jest.mock('./crash-diagnostics', () => {
  const actual = jest.requireActual('./crash-diagnostics');
  return {
    ...actual,
    annotateCrash: (...args: unknown[]) => {
      if (throwNextAnnotation) {
        throwNextAnnotation = false;
        throw new Error('annotation boom');
      }
      if (typeof args[1] === 'object' && args[1] !== null) {
        capturedAnnotations.push(args[1] as Record<string, unknown>);
      }
      return actual.annotateCrash(...args);
    }
  };
});
jest.mock('./crash', () => ({ captureCrash: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  capturedAnnotations.length = 0;
  throwNextAnnotation = false;
  jest.useFakeTimers();
  jest.setSystemTime(0);
  _resetStorageRecoveryTelemetryForTest();
  _resetUserVisibleErrorLimitsForTest();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('storage-recovery diagnostics', () => {
  it('validates closed failure reasons, kinds, phases, sites and recovery stages', () => {
    for (const reason of WALLET_STORAGE_FAILURE_REASONS) {
      expect(isWalletStorageFailureReason(reason)).toBe(true);
    }
    for (const kind of WALLET_STORAGE_FAILURE_KINDS) {
      expect(isWalletStorageFailureKind(kind)).toBe(true);
    }
    for (const phase of WALLET_STORAGE_FAILURE_PHASES) {
      expect(isWalletStorageFailurePhase(phase)).toBe(true);
    }
    for (const site of WALLET_STORAGE_FAILURE_SITES) {
      expect(isWalletStorageFailureSite(site)).toBe(true);
    }
    for (const kind of WALLET_STORAGE_GENERATION_MISMATCH_KINDS) {
      expect(isWalletStorageGenerationMismatchKind(kind)).toBe(true);
    }
    for (const stage of WALLET_STORAGE_RECOVERY_STAGES) {
      expect(isWalletStorageRecoveryStage(stage)).toBe(true);
    }
    for (const cause of WALLET_STORAGE_RECOVERY_CAUSES) {
      expect(isWalletStorageRecoveryCause(cause)).toBe(true);
    }
    for (const step of WALLET_STORAGE_RECOVERY_JOURNAL_STEPS) {
      expect(isWalletStorageRecoveryJournalStep(step)).toBe(true);
    }
    expect(isWalletStorageFailureReason('raw QuotaExceededError 0xdeadbeef')).toBe(false);
    expect(isWalletStorageFailureKind('QuotaExceededError')).toBe(false);
    expect(isWalletStorageFailurePhase('tx_write mtst1abc')).toBe(false);
    expect(isWalletStorageFailureSite('src/lib/miden/repo.ts:715')).toBe(false);
    expect(isWalletStorageGenerationMismatchKind('gen-uuid-0xdeadbeef')).toBe(false);
    expect(isWalletStorageRecoveryStage('https://node.invalid/rpc')).toBe(false);
    expect(isWalletStorageRecoveryCause('guardian_http_500 mtst1abc')).toBe(false);
    expect(isWalletStorageRecoveryJournalStep('retain_storage_write')).toBe(false);
    expect(isWalletStorageFailureReason({ toString: () => 'unknown' })).toBe(false);
    expect(isWalletStorageFailureKind({ toString: () => 'quota' })).toBe(false);
    expect(isWalletStorageFailurePhase({ toString: () => 'read' })).toBe(false);
    expect(isWalletStorageFailureSite({ toString: () => 'dexie_open' })).toBe(false);
    expect(isWalletStorageGenerationMismatchKind({ toString: () => 'stored_missing' })).toBe(false);
    expect(isWalletStorageRecoveryCause({ toString: () => 'guardian_denied' })).toBe(false);
    expect(isWalletStorageRecoveryJournalStep({ toString: () => 'serialize' })).toBe(false);
  });

  it('reports storage-unavailable events with closed details and preserves grouping message', () => {
    reportWalletStorageUnavailable('sdk_indexeddb_failure', {
      kind: 'quota',
      phase: 'write',
      site: 'sdk_on_failure'
    });
    reportWalletStorageUnavailable('dexie_storage_error', {
      kind: 'io',
      site: 'dexie_middleware',
      storageOwner: 'wallet_transactions',
      storageOperation: 'mutate'
    });
    expect(captureCrash).toHaveBeenCalledTimes(2);
    const [sdkError] = jest.mocked(captureCrash).mock.calls[0]!;
    const [dexieError] = jest.mocked(captureCrash).mock.calls[1]!;
    expect((sdkError as Error).message).toBe('Wallet storage unavailable: sdk_indexeddb_failure');
    expect(snapshotCrashDiagnostics(sdkError)).toEqual({
      storageFailureReason: 'sdk_indexeddb_failure',
      storageFailureKind: 'quota',
      storageFailurePhase: 'write',
      storageFailureSite: 'sdk_on_failure'
    });
    expect((dexieError as Error).message).toBe('Wallet storage unavailable: dexie_storage_error');
    expect(snapshotCrashDiagnostics(dexieError)).toEqual({
      storageFailureReason: 'dexie_storage_error',
      storageFailureKind: 'io',
      storageFailureSite: 'dexie_middleware',
      storageOwner: 'wallet_transactions',
      storageOperation: 'mutate'
    });
  });

  it('normalizes invalid detail values, drops incompatible owner/op pairs, and reads each detail once', () => {
    let kindReads = 0;
    const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
    const rawDigest = '0x' + 'ab'.repeat(32);
    const hostileDetails = {
      get kind() {
        kindReads++;
        return `${rawAccount} 1234567890` as never;
      },
      phase: `/Users/alice/${rawDigest}` as never,
      site: 'dexie_storage_error_raw' as never,
      storageOwner: 'wallet_database' as const,
      storageOperation: 'get' as const
    };
    reportWalletStorageUnavailable('dexie_storage_error', hostileDetails);
    expect(captureCrash).toHaveBeenCalledTimes(1);
    expect(kindReads).toBe(1);
    const [error] = jest.mocked(captureCrash).mock.calls[0]!;
    const snapshot = snapshotCrashDiagnostics(error);
    expect(snapshot).toEqual({
      storageFailureReason: 'dexie_storage_error',
      storageFailureKind: 'unknown',
      storageFailurePhase: 'unknown',
      storageFailureSite: 'unknown'
    });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(rawAccount);
    expect(serialized).not.toContain(rawDigest);
    expect(serialized).not.toContain('1234567890');
    expect(serialized).not.toContain('/Users/alice');
  });

  it('keeps the rate-limit key scoped to storageFailureReason even when details differ', () => {
    reportWalletStorageUnavailable('sdk_indexeddb_failure', { kind: 'quota', phase: 'write', site: 'sdk_on_failure' });
    reportWalletStorageUnavailable('sdk_indexeddb_failure', { kind: 'io', phase: 'read', site: 'sync_notes_read' });
    expect(captureCrash).toHaveBeenCalledTimes(1);
  });

  it('passes only message-template tokens in closedNames and excludes tag-only detail values', () => {
    reportWalletStorageUnavailable('sdk_indexeddb_failure', {
      kind: 'quota',
      phase: 'write',
      site: 'sdk_on_failure'
    });
    const options = jest.mocked(captureCrash).mock.calls[0]?.[2];
    expect(options?.closedNames).toBeInstanceOf(Set);
    const closedNames = options?.closedNames as ReadonlySet<string>;
    expect(closedNames.has('generation_mismatch')).toBe(true);
    expect(closedNames.has('account_verify')).toBe(true);
    expect(closedNames.has('quota')).toBe(false);
    expect(closedNames.has('io')).toBe(false);
    expect(closedNames.has('commit')).toBe(false);
    expect(closedNames.has('sdk_on_failure')).toBe(false);
    expect(closedNames.has('dexie_middleware')).toBe(false);
    expect(closedNames.has('dexie_open')).toBe(false);
    expect(closedNames.has('dexie_generation')).toBe(false);
    expect(closedNames.has('capture_generation_check')).toBe(false);
    expect(closedNames.has('retain_generation_check')).toBe(false);
    expect(closedNames.has('stored_missing')).toBe(false);
    expect(closedNames.has('stored_diverged')).toBe(false);
    expect(closedNames.has('journal_changed_during_retain')).toBe(false);
  });

  it('validates generationMismatchKind only on generation_mismatch without unknown keys or accessors', () => {
    const rawGen = '9f1c2b3a-4d5e-6f70-8192-a3b4c5d6e7f8';
    const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
    const getter = jest.fn(() => 'stored_missing');

    reportWalletStorageUnavailable('generation_mismatch', {
      site: 'capture_generation_check',
      generationMismatchKind: 'stored_missing'
    });
    expect(snapshotCrashDiagnostics(jest.mocked(captureCrash).mock.calls[0]![0])).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check',
      storageGenerationMismatchKind: 'stored_missing'
    });

    jest.advanceTimersByTime(60_000);
    reportWalletStorageUnavailable('generation_mismatch', {
      site: 'retain_generation_check',
      generationMismatchKind: `${rawGen} ${rawAccount}` as never
    });
    const invalidSnapshot = snapshotCrashDiagnostics(jest.mocked(captureCrash).mock.calls[1]![0]);
    expect(invalidSnapshot).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'retain_generation_check',
      storageGenerationMismatchKind: 'unknown'
    });
    expect(JSON.stringify(invalidSnapshot)).not.toContain(rawGen);
    expect(JSON.stringify(invalidSnapshot)).not.toContain(rawAccount);

    jest.advanceTimersByTime(60_000);
    reportWalletStorageUnavailable('generation_mismatch', {
      site: 'capture_generation_check',
      generationMismatchKind: 'stored_diverged',
      raw: rawGen
    } as never);
    expect(snapshotCrashDiagnostics(jest.mocked(captureCrash).mock.calls[2]![0])).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check'
    });

    jest.advanceTimersByTime(60_000);
    const accessorDetails = Object.defineProperty({ site: 'capture_generation_check' }, 'generationMismatchKind', {
      enumerable: true,
      get: getter
    });
    reportWalletStorageUnavailable('generation_mismatch', accessorDetails as never);
    expect(getter).not.toHaveBeenCalled();
    expect(snapshotCrashDiagnostics(jest.mocked(captureCrash).mock.calls[3]![0])).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check'
    });

    jest.advanceTimersByTime(60_000);
    const inheritedDetails = Object.assign(Object.create({ generationMismatchKind: 'stored_missing' }), {
      site: 'capture_generation_check'
    });
    reportWalletStorageUnavailable('generation_mismatch', inheritedDetails);
    expect(snapshotCrashDiagnostics(jest.mocked(captureCrash).mock.calls[4]![0])).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check'
    });

    jest.advanceTimersByTime(60_000);
    capturedAnnotations.length = 0;
    reportWalletStorageUnavailable('dexie_storage_error', {
      site: 'dexie_open',
      generationMismatchKind: 'stored_missing'
    });
    expect(capturedAnnotations[0]).not.toHaveProperty('storageGenerationMismatchKind');
    expect(snapshotCrashDiagnostics(jest.mocked(captureCrash).mock.calls[5]![0])).toEqual({
      storageFailureReason: 'dexie_storage_error',
      storageFailureSite: 'dexie_open'
    });

    // Round-trip reason toggle must not resurrect stale storageGenerationMismatchKind.
    const err = new Error('diagnostic');
    annotateCrash(err, {
      storageFailureReason: 'generation_mismatch',
      storageGenerationMismatchKind: 'stored_diverged'
    });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageGenerationMismatchKind: 'stored_diverged'
    });
    annotateCrash(err, { storageFailureReason: 'dexie_storage_error' });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageFailureReason: 'dexie_storage_error'
    });
    annotateCrash(err, { storageFailureReason: 'generation_mismatch' });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageFailureReason: 'generation_mismatch'
    });

    // Standalone invalid/accessor overwrite and site change clear stale storageGenerationMismatchKind.
    annotateCrash(err, {
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check',
      storageGenerationMismatchKind: 'stored_diverged'
    });
    annotateCrash(err, {
      storageGenerationMismatchKind: 'invalid' as never
    });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check'
    });
    annotateCrash(err, {
      storageFailureReason: 'generation_mismatch',
      storageGenerationMismatchKind: 'stored_diverged'
    });
    const sameReasonGetter = jest.fn(() => 'stored_missing');
    annotateCrash(
      err,
      Object.defineProperty({}, 'storageGenerationMismatchKind', {
        enumerable: true,
        get: sameReasonGetter
      })
    );
    expect(sameReasonGetter).not.toHaveBeenCalled();
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check'
    });
    annotateCrash(err, {
      storageFailureReason: 'generation_mismatch',
      storageGenerationMismatchKind: 'stored_diverged'
    });
    annotateCrash(err, {
      storageFailureSite: 'retain_generation_check'
    });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'retain_generation_check'
    });

    const cause = new Error('inner');
    annotateCrash(cause, {
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check',
      storageGenerationMismatchKind: 'stored_missing'
    });
    const reasonWrapper = new Error('outer-reason', { cause });
    annotateCrash(reasonWrapper, { storageFailureReason: 'journal_read_failed' });
    expect(snapshotCrashDiagnostics(reasonWrapper)).toEqual({
      storageFailureReason: 'journal_read_failed',
      storageFailureSite: 'capture_generation_check'
    });
    const sameReasonWrapper = new Error('outer-same-reason', { cause });
    annotateCrash(sameReasonWrapper, { storageFailureReason: 'generation_mismatch' });
    expect(snapshotCrashDiagnostics(sameReasonWrapper)).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check'
    });
    const siteWrapper = new Error('outer-site', { cause });
    annotateCrash(siteWrapper, { storageFailureSite: 'dexie_open' });
    expect(snapshotCrashDiagnostics(siteWrapper)).toEqual({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'dexie_open'
    });

    const mismatchErr = new Error('accessor');
    const crashGetter = jest.fn(() => 'stored_missing');
    annotateCrash(
      mismatchErr,
      Object.defineProperty({ storageFailureReason: 'generation_mismatch' }, 'storageGenerationMismatchKind', {
        enumerable: true,
        get: crashGetter
      })
    );
    expect(crashGetter).not.toHaveBeenCalled();
    expect(snapshotCrashDiagnostics(mismatchErr)).toEqual({
      storageFailureReason: 'generation_mismatch'
    });
  });

  it('reports storage-unavailable events with closed reason and no stack or cause', () => {
    reportWalletStorageUnavailable('generation_mismatch');
    expect(captureCrash).toHaveBeenCalledTimes(1);
    const [error, source, options] = jest.mocked(captureCrash).mock.calls[0]!;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('Expected diagnostic Error');
    expect(error.name).toBe('WalletStorageDiagnostic');
    expect(error.message).toBe('Wallet storage unavailable: generation_mismatch');
    expect(error.stack).toBeUndefined();
    expect(error.cause).toBeUndefined();
    expect(source).toBe('manual');
    expect(options).toMatchObject({ initializeIfNeeded: true, level: 'warning' });
    expect(snapshotCrashDiagnostics(error)).toEqual({ storageFailureReason: 'generation_mismatch' });
  });

  it('normalizes invalid runtime reason and stage values to unknown', () => {
    Reflect.apply(reportWalletStorageUnavailable, undefined, ['0xabc123 secret error text']);
    Reflect.apply(reportWalletStorageRecoveryFailed, undefined, ['mtst1badstage', true]);
    expect(captureCrash).toHaveBeenCalledTimes(2);
    const [unavailableError] = jest.mocked(captureCrash).mock.calls[0]!;
    const [recoveryError] = jest.mocked(captureCrash).mock.calls[1]!;
    expect((unavailableError as Error).message).toBe('Wallet storage unavailable: unknown');
    expect(snapshotCrashDiagnostics(unavailableError)).toEqual({ storageFailureReason: 'unknown' });
    expect((recoveryError as Error).message).toBe('Wallet storage recovery failed: unknown; retained yes');
    expect(snapshotCrashDiagnostics(recoveryError)).toEqual({
      storageRecoveryStage: 'unknown',
      storageRecoveryHasJournal: true
    });
  });

  it('reports rebuild failures with closed stage and boolean hasRetainedJournal only', () => {
    reportWalletStorageRecoveryFailed('account_verify', false);
    expect(captureCrash).toHaveBeenCalledTimes(1);
    const [error] = jest.mocked(captureCrash).mock.calls[0]!;
    if (!(error instanceof Error)) throw new Error('Expected diagnostic Error');
    expect(error.name).toBe('WalletStorageDiagnostic');
    expect(error.message).toBe('Wallet storage recovery failed: account_verify; retained no');
    expect(error.stack).toBeUndefined();
    expect(error.cause).toBeUndefined();
    expect(snapshotCrashDiagnostics(error)).toEqual({
      storageRecoveryStage: 'account_verify',
      storageRecoveryHasJournal: false
    });
  });

  it('attaches optional closed storageRecoveryCause without changing message, rate limit, or closedNames', () => {
    reportWalletStorageRecoveryFailed('account_fetch', false, 'guardian_denied');
    reportWalletStorageRecoveryFailed('account_fetch', false, 'rpc_timeout');
    expect(captureCrash).toHaveBeenCalledTimes(1);
    const [error, , options] = jest.mocked(captureCrash).mock.calls[0]!;
    if (!(error instanceof Error)) throw new Error('Expected diagnostic Error');
    expect(error.message).toBe('Wallet storage recovery failed: account_fetch; retained no');
    expect(error.stack).toBeUndefined();
    expect(error.cause).toBeUndefined();
    expect(snapshotCrashDiagnostics(error)).toEqual({
      storageRecoveryStage: 'account_fetch',
      storageRecoveryHasJournal: false,
      storageRecoveryCause: 'guardian_denied'
    });
    const closedNames = options?.closedNames as ReadonlySet<string>;
    expect(closedNames.has('account_fetch')).toBe(true);
    expect(closedNames.has('guardian_denied')).toBe(false);
    expect(closedNames.has('no_guardian_key')).toBe(false);
    expect(closedNames.has('rpc_timeout')).toBe(false);

    jest.advanceTimersByTime(60_000);
    const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
    reportWalletStorageRecoveryFailed('account_fetch', false, `${rawAccount} 0xdeadbeef` as never);
    expect(captureCrash).toHaveBeenCalledTimes(2);
    const [hostileError] = jest.mocked(captureCrash).mock.calls[1]!;
    expect(snapshotCrashDiagnostics(hostileError)).toEqual({
      storageRecoveryStage: 'account_fetch',
      storageRecoveryHasJournal: false,
      storageRecoveryCause: 'unknown'
    });
    expect(JSON.stringify(snapshotCrashDiagnostics(hostileError))).not.toContain(rawAccount);
  });

  it('attaches closed storageRecoveryJournalStep only on journal_write and clears stale values', () => {
    reportWalletStorageRecoveryFailed('journal_write', false, 'storage_error', 'serialize');
    reportWalletStorageRecoveryFailed('journal_write', false, 'storage_error', 'journal_encrypt');
    expect(captureCrash).toHaveBeenCalledTimes(1);
    const [error, , options] = jest.mocked(captureCrash).mock.calls[0]!;
    if (!(error instanceof Error)) throw new Error('Expected diagnostic Error');
    expect(error.message).toBe('Wallet storage recovery failed: journal_write; retained no');
    expect(snapshotCrashDiagnostics(error)).toEqual({
      storageRecoveryStage: 'journal_write',
      storageRecoveryHasJournal: false,
      storageRecoveryCause: 'storage_error',
      storageRecoveryJournalStep: 'serialize'
    });
    const closedNames = options?.closedNames as ReadonlySet<string>;
    expect(closedNames.has('journal_write')).toBe(true);
    for (const step of [
      'journal_lock',
      'network_changed',
      'dexie_read',
      'serialize',
      'note_parse',
      'journal_capacity',
      'journal_validate',
      'journal_encrypt',
      'storage_write',
      'readback_mismatch'
    ]) {
      expect(closedNames.has(step)).toBe(false);
    }

    jest.advanceTimersByTime(60_000);
    const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
    reportWalletStorageRecoveryFailed('journal_write', true, 'unknown', `${rawAccount} 2048bytes` as never);
    expect(captureCrash).toHaveBeenCalledTimes(2);
    const [hostileError] = jest.mocked(captureCrash).mock.calls[1]!;
    expect(snapshotCrashDiagnostics(hostileError)).toEqual({
      storageRecoveryStage: 'journal_write',
      storageRecoveryHasJournal: true,
      storageRecoveryCause: 'unknown',
      storageRecoveryJournalStep: 'unknown'
    });
    expect(JSON.stringify(snapshotCrashDiagnostics(hostileError))).not.toContain(rawAccount);
    expect(JSON.stringify(snapshotCrashDiagnostics(hostileError))).not.toContain('2048bytes');

    capturedAnnotations.length = 0;
    reportWalletStorageRecoveryFailed('account_verify', false, 'storage_error', 'serialize');
    expect(captureCrash).toHaveBeenCalledTimes(3);
    expect(capturedAnnotations[0]).not.toHaveProperty('storageRecoveryJournalStep');
    expect(snapshotCrashDiagnostics(jest.mocked(captureCrash).mock.calls[2]![0])).toEqual({
      storageRecoveryStage: 'account_verify',
      storageRecoveryHasJournal: false,
      storageRecoveryCause: 'storage_error'
    });

    // Unrelated annotation keeps step; stage toggle, same-stage, invalid, and accessor overwrites clear it.
    const err = new Error('diagnostic');
    annotateCrash(err, {
      storageRecoveryStage: 'journal_write',
      storageRecoveryJournalStep: 'storage_write'
    });
    annotateCrash(err, { storageRecoveryCause: 'storage_error' });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageRecoveryStage: 'journal_write',
      storageRecoveryJournalStep: 'storage_write',
      storageRecoveryCause: 'storage_error'
    });
    annotateCrash(err, { storageRecoveryStage: 'account_verify' });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageRecoveryStage: 'account_verify',
      storageRecoveryCause: 'storage_error'
    });
    annotateCrash(err, { storageRecoveryStage: 'journal_write' });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageRecoveryStage: 'journal_write',
      storageRecoveryCause: 'storage_error'
    });

    annotateCrash(err, {
      storageRecoveryStage: 'journal_write',
      storageRecoveryJournalStep: 'note_parse'
    });
    annotateCrash(err, { storageRecoveryStage: 'journal_write' });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageRecoveryStage: 'journal_write',
      storageRecoveryCause: 'storage_error'
    });

    annotateCrash(err, {
      storageRecoveryStage: 'journal_write',
      storageRecoveryJournalStep: 'journal_capacity'
    });
    annotateCrash(err, { storageRecoveryStage: 'invalid_stage' as never });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageRecoveryStage: 'journal_write',
      storageRecoveryCause: 'storage_error'
    });

    annotateCrash(err, {
      storageRecoveryStage: 'journal_write',
      storageRecoveryJournalStep: 'journal_validate'
    });
    annotateCrash(err, { storageRecoveryJournalStep: 'invalid_step' as never });
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageRecoveryStage: 'journal_write',
      storageRecoveryCause: 'storage_error'
    });

    annotateCrash(err, {
      storageRecoveryStage: 'journal_write',
      storageRecoveryJournalStep: 'dexie_read'
    });
    const getter = jest.fn(() => 'serialize');
    annotateCrash(
      err,
      Object.defineProperty({}, 'storageRecoveryJournalStep', {
        enumerable: true,
        get: getter
      })
    );
    expect(getter).not.toHaveBeenCalled();
    expect(snapshotCrashDiagnostics(err)).toEqual({
      storageRecoveryStage: 'journal_write',
      storageRecoveryCause: 'storage_error'
    });

    const accessorErr = new Error('accessor');
    const stepGetter = jest.fn(() => 'serialize');
    annotateCrash(
      accessorErr,
      Object.defineProperty({ storageRecoveryStage: 'journal_write' }, 'storageRecoveryJournalStep', {
        enumerable: true,
        get: stepGetter
      })
    );
    expect(stepGetter).not.toHaveBeenCalled();
    expect(snapshotCrashDiagnostics(accessorErr)).toEqual({
      storageRecoveryStage: 'journal_write'
    });

    // Cause-chain wrappers that supply storageRecoveryStage clear inherited step.
    const cause = new Error('inner');
    annotateCrash(cause, {
      storageRecoveryStage: 'journal_write',
      storageRecoveryJournalStep: 'readback_mismatch'
    });
    const diffStageWrapper = new Error('outer-diff', { cause });
    annotateCrash(diffStageWrapper, { storageRecoveryStage: 'clear_failure' });
    expect(snapshotCrashDiagnostics(diffStageWrapper)).toEqual({
      storageRecoveryStage: 'clear_failure'
    });
    const sameStageWrapper = new Error('outer-same', { cause });
    annotateCrash(sameStageWrapper, { storageRecoveryStage: 'journal_write' });
    expect(snapshotCrashDiagnostics(sameStageWrapper)).toEqual({
      storageRecoveryStage: 'journal_write'
    });
  });

  it('rate-limits duplicate events per key to once per minute', () => {
    reportWalletStorageUnavailable('journal_read_failed');
    reportWalletStorageUnavailable('journal_read_failed');
    reportWalletStorageUnavailable('journal_write_failed');
    expect(captureCrash).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(60_000);
    reportWalletStorageUnavailable('journal_read_failed');
    expect(captureCrash).toHaveBeenCalledTimes(3);
  });

  it('caps total storage diagnostic reports at 30 per 10 minutes in a realm', () => {
    for (let minute = 0; minute < 5; minute++) {
      if (minute > 0) jest.advanceTimersByTime(60_000);
      for (const reason of WALLET_STORAGE_FAILURE_REASONS) {
        reportWalletStorageUnavailable(reason);
      }
    }
    expect(captureCrash).toHaveBeenCalledTimes(30);
    jest.advanceTimersByTime(600_000);
    reportWalletStorageUnavailable('unknown');
    expect(captureCrash).toHaveBeenCalledTimes(31);
  });

  it('does not consume a rate-limit slot when annotation throws and keeps reporter budgets independent', () => {
    throwNextAnnotation = true;
    reportWalletStorageUnavailable('journal_read_failed');
    expect(captureCrash).not.toHaveBeenCalled();

    reportWalletStorageUnavailable('journal_read_failed');
    expect(captureCrash).toHaveBeenCalledTimes(1);

    for (let minute = 0; minute < 5; minute++) {
      if (minute > 0) jest.advanceTimersByTime(60_000);
      for (const reason of WALLET_STORAGE_FAILURE_REASONS) {
        reportWalletStorageUnavailable(reason);
      }
    }
    expect(captureCrash).toHaveBeenCalledTimes(30);

    reportUserVisibleError('storageRecoveryFailed', 'status_screen');
    expect(captureCrash).toHaveBeenCalledTimes(31);
  });
});
