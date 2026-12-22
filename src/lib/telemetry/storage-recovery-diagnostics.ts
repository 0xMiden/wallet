import { captureCrash } from './crash';
import { annotateCrash } from './crash-diagnostics';
import { buildClosedNames, createDiagnosticRateLimiter } from './diagnostic-limit';
import {
  WALLET_STORAGE_FAILURE_KINDS,
  WALLET_STORAGE_FAILURE_PHASES,
  WALLET_STORAGE_FAILURE_REASONS,
  WALLET_STORAGE_FAILURE_SITES,
  WALLET_STORAGE_RECOVERY_STAGES,
  isCompatibleStoragePair,
  isStorageOperation,
  isStorageOwner,
  isWalletStorageFailureKind,
  isWalletStorageFailurePhase,
  isWalletStorageFailureReason,
  isWalletStorageFailureSite,
  isWalletStorageRecoveryStage,
  type WalletStorageFailureReason,
  type WalletStorageRecoveryStage,
  type WalletStorageUnavailableDetails
} from './storage-recovery-contract';

export {
  WALLET_STORAGE_FAILURE_KINDS,
  WALLET_STORAGE_FAILURE_PHASES,
  WALLET_STORAGE_FAILURE_REASONS,
  WALLET_STORAGE_FAILURE_SITES,
  WALLET_STORAGE_RECOVERY_STAGES,
  isWalletStorageFailureKind,
  isWalletStorageFailurePhase,
  isWalletStorageFailureReason,
  isWalletStorageFailureSite,
  isWalletStorageRecoveryStage,
  type WalletStorageFailureKind,
  type WalletStorageFailurePhase,
  type WalletStorageFailureReason,
  type WalletStorageFailureSite,
  type WalletStorageRecoveryStage,
  type WalletStorageUnavailableDetails
} from './storage-recovery-contract';

const CLOSED_NAMES = buildClosedNames(
  [
    ...WALLET_STORAGE_FAILURE_REASONS,
    ...WALLET_STORAGE_FAILURE_KINDS,
    ...WALLET_STORAGE_FAILURE_PHASES,
    ...WALLET_STORAGE_FAILURE_SITES,
    ...WALLET_STORAGE_RECOVERY_STAGES
  ],
  ['Wallet', 'storage', 'unavailable', 'recovery', 'failed', 'retained', 'yes', 'no']
);
const limiter = createDiagnosticRateLimiter();

export function reportWalletStorageUnavailable(
  reason: WalletStorageFailureReason = 'unknown',
  details?: WalletStorageUnavailableDetails
): void {
  try {
    const safeReason: WalletStorageFailureReason = isWalletStorageFailureReason(reason) ? reason : 'unknown';
    const key = `unavailable:${safeReason}`;
    if (!limiter.allow(key)) return;
    const annotation: Record<string, unknown> = { storageFailureReason: safeReason };
    if (typeof details === 'object' && details !== null) {
      const { kind, phase, site, storageOwner, storageOperation } = details;
      if (kind !== undefined) {
        annotation.storageFailureKind = isWalletStorageFailureKind(kind) ? kind : 'unknown';
      }
      if (phase !== undefined) {
        annotation.storageFailurePhase = isWalletStorageFailurePhase(phase) ? phase : 'unknown';
      }
      if (site !== undefined) {
        annotation.storageFailureSite = isWalletStorageFailureSite(site) ? site : 'unknown';
      }
      if (
        isStorageOwner(storageOwner) &&
        isStorageOperation(storageOperation) &&
        isCompatibleStoragePair(storageOwner, storageOperation)
      ) {
        annotation.storageOwner = storageOwner;
        annotation.storageOperation = storageOperation;
      }
    }
    const report = new Error(`Wallet storage unavailable: ${safeReason}`);
    report.name = 'WalletStorageDiagnostic';
    report.stack = undefined;
    annotateCrash(report, annotation);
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
