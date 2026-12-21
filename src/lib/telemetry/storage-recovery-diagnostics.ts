import { captureCrash } from './crash';
import { annotateCrash } from './crash-diagnostics';
import { buildClosedNames, createDiagnosticRateLimiter } from './diagnostic-limit';
import {
  WALLET_STORAGE_FAILURE_REASONS,
  WALLET_STORAGE_RECOVERY_STAGES,
  isWalletStorageFailureReason,
  isWalletStorageRecoveryStage,
  type WalletStorageFailureReason,
  type WalletStorageRecoveryStage
} from './storage-recovery-contract';

export {
  WALLET_STORAGE_FAILURE_REASONS,
  WALLET_STORAGE_RECOVERY_STAGES,
  isWalletStorageFailureReason,
  isWalletStorageRecoveryStage,
  type WalletStorageFailureReason,
  type WalletStorageRecoveryStage
} from './storage-recovery-contract';

const CLOSED_NAMES = buildClosedNames(
  [...WALLET_STORAGE_FAILURE_REASONS, ...WALLET_STORAGE_RECOVERY_STAGES],
  ['Wallet', 'storage', 'unavailable', 'recovery', 'failed', 'retained', 'yes', 'no']
);
const limiter = createDiagnosticRateLimiter();

export function reportWalletStorageUnavailable(reason: WalletStorageFailureReason = 'unknown'): void {
  try {
    const safeReason: WalletStorageFailureReason = isWalletStorageFailureReason(reason) ? reason : 'unknown';
    const key = `unavailable:${safeReason}`;
    if (!limiter.allow(key)) return;
    const report = new Error(`Wallet storage unavailable: ${safeReason}`);
    report.name = 'WalletStorageDiagnostic';
    report.stack = undefined;
    annotateCrash(report, { storageFailureReason: safeReason });
    limiter.record(key);
    captureCrash(report, 'manual', { initializeIfNeeded: true, level: 'warning', closedNames: CLOSED_NAMES });
  } catch {
    // Reporting must never interrupt storage failure handling.
  }
}

export function reportWalletStorageRecoveryFailed(
  stage: WalletStorageRecoveryStage = 'unknown',
  hasRetainedJournal = false
): void {
  try {
    const safeStage: WalletStorageRecoveryStage = isWalletStorageRecoveryStage(stage) ? stage : 'unknown';
    const safeHasJournal = hasRetainedJournal === true;
    const key = `recovery:${safeStage}:${safeHasJournal ? 'yes' : 'no'}`;
    if (!limiter.allow(key)) return;
    const report = new Error(`Wallet storage recovery failed: ${safeStage}; retained ${safeHasJournal ? 'yes' : 'no'}`);
    report.name = 'WalletStorageDiagnostic';
    report.stack = undefined;
    annotateCrash(report, {
      storageRecoveryStage: safeStage,
      storageRecoveryHasJournal: safeHasJournal
    });
    limiter.record(key);
    captureCrash(report, 'manual', { initializeIfNeeded: true, level: 'warning', closedNames: CLOSED_NAMES });
  } catch {
    // Reporting must never interrupt recovery failure handling.
  }
}

export function _resetStorageRecoveryTelemetryForTest(): void {
  limiter.reset();
}
