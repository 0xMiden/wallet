import { captureCrash } from './crash';
import { snapshotCrashDiagnostics } from './crash-diagnostics';
import {
  WALLET_STORAGE_FAILURE_REASONS,
  WALLET_STORAGE_RECOVERY_STAGES,
  isWalletStorageFailureReason,
  isWalletStorageRecoveryStage
} from './storage-recovery-contract';
import {
  _resetStorageRecoveryTelemetryForTest,
  reportWalletStorageRecoveryFailed,
  reportWalletStorageUnavailable
} from './storage-recovery-diagnostics';
import { _resetUserVisibleErrorLimitsForTest, reportUserVisibleError } from './user-visible-error';

let throwNextAnnotation = false;
jest.mock('./crash-diagnostics', () => {
  const actual = jest.requireActual('./crash-diagnostics');
  return {
    ...actual,
    annotateCrash: (...args: unknown[]) => {
      if (throwNextAnnotation) {
        throwNextAnnotation = false;
        throw new Error('annotation boom');
      }
      return actual.annotateCrash(...args);
    }
  };
});
jest.mock('./crash', () => ({ captureCrash: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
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
  it('validates closed failure reasons and recovery stages', () => {
    for (const reason of WALLET_STORAGE_FAILURE_REASONS) {
      expect(isWalletStorageFailureReason(reason)).toBe(true);
    }
    for (const stage of WALLET_STORAGE_RECOVERY_STAGES) {
      expect(isWalletStorageRecoveryStage(stage)).toBe(true);
    }
    expect(isWalletStorageFailureReason('raw QuotaExceededError 0xdeadbeef')).toBe(false);
    expect(isWalletStorageRecoveryStage('https://node.invalid/rpc')).toBe(false);
    expect(isWalletStorageFailureReason({ toString: () => 'unknown' })).toBe(false);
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
