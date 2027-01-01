import { safeOwnDiagnosticData } from './closed-root-diagnostics';
import { captureCrash } from './crash';
import { annotateCrash } from './crash-diagnostics';
import { buildClosedNames, createDiagnosticRateLimiter } from './diagnostic-limit';
import {
  WALLET_STORAGE_FAILURE_REASONS,
  WALLET_STORAGE_RECOVERY_STAGES,
  isWalletStorageFailureKind,
  isWalletStorageFailurePhase,
  isWalletStorageFailureReason,
  isWalletStorageFailureSite,
  isWalletStorageGenerationMismatchKind,
  isWalletStorageRecoveryCause,
  isWalletStorageRecoveryJournalStep,
  isWalletStorageRecoveryStage,
  type WalletStorageFailureReason,
  type WalletStorageRecoveryCause,
  type WalletStorageRecoveryJournalStep,
  type WalletStorageRecoveryStage,
  type WalletStorageUnavailableDetails
} from './storage-recovery-contract';

export {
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
  isWalletStorageRecoveryStage,
  type WalletStorageFailureKind,
  type WalletStorageFailurePhase,
  type WalletStorageFailureReason,
  type WalletStorageFailureSite,
  type WalletStorageGenerationMismatchKind,
  type WalletStorageRecoveryCause,
  type WalletStorageRecoveryJournalStep,
  type WalletStorageRecoveryStage,
  type WalletStorageUnavailableDetails
} from './storage-recovery-contract';

const CLOSED_NAMES = buildClosedNames(
  [...WALLET_STORAGE_FAILURE_REASONS, ...WALLET_STORAGE_RECOVERY_STAGES],
  ['Wallet', 'storage', 'unavailable', 'recovery', 'failed', 'retained', 'yes', 'no']
);
const UNAVAILABLE_DETAIL_KEY_MAP: Readonly<Record<keyof WalletStorageUnavailableDetails, true>> = {
  kind: true,
  phase: true,
  site: true,
  generationMismatchKind: true,
  storageOwner: true,
  storageOperation: true
};

const ALLOWED_UNAVAILABLE_DETAIL_KEYS = new Set<string | symbol>(Object.keys(UNAVAILABLE_DETAIL_KEY_MAP));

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
    if (typeof details === 'object' && details !== null && !Array.isArray(details)) {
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
      if (storageOwner !== undefined) annotation.storageOwner = storageOwner;
      if (storageOperation !== undefined) annotation.storageOperation = storageOperation;
      if (safeReason === 'generation_mismatch') {
        try {
          if (
            Object.prototype.hasOwnProperty.call(details, 'generationMismatchKind') &&
            Reflect.ownKeys(details).every(detailKey => ALLOWED_UNAVAILABLE_DETAIL_KEYS.has(detailKey))
          ) {
            const mismatchKind = safeOwnDiagnosticData(details, 'generationMismatchKind');
            if (mismatchKind !== undefined) {
              annotation.storageGenerationMismatchKind = isWalletStorageGenerationMismatchKind(mismatchKind)
                ? mismatchKind
                : 'unknown';
            }
          }
        } catch {
          // Hostile descriptors or Proxy traps on generationMismatchKind must not drop the rest of the storage diagnostic.
        }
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
  hasRetainedJournal = false,
  cause?: WalletStorageRecoveryCause,
  journalStep?: WalletStorageRecoveryJournalStep
): void {
  try {
    const safeStage: WalletStorageRecoveryStage = isWalletStorageRecoveryStage(stage) ? stage : 'unknown';
    const safeHasJournal = hasRetainedJournal === true;
    const key = `recovery:${safeStage}:${safeHasJournal ? 'yes' : 'no'}`;
    if (!limiter.allow(key)) return;
    const annotation: Record<string, unknown> = {
      storageRecoveryStage: safeStage,
      storageRecoveryHasJournal: safeHasJournal
    };
    if (cause !== undefined) {
      annotation.storageRecoveryCause = isWalletStorageRecoveryCause(cause) ? cause : 'unknown';
    }
    if (safeStage === 'journal_write' && journalStep !== undefined) {
      annotation.storageRecoveryJournalStep = isWalletStorageRecoveryJournalStep(journalStep) ? journalStep : 'unknown';
    }
    const report = new Error(`Wallet storage recovery failed: ${safeStage}; retained ${safeHasJournal ? 'yes' : 'no'}`);
    report.name = 'WalletStorageDiagnostic';
    report.stack = undefined;
    annotateCrash(report, annotation);
    limiter.record(key);
    captureCrash(report, 'manual', { initializeIfNeeded: true, level: 'warning', closedNames: CLOSED_NAMES });
  } catch {
    // Reporting must never interrupt recovery failure handling.
  }
}

export function _resetStorageRecoveryTelemetryForTest(): void {
  limiter.reset();
}
