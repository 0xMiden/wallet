import { captureCrash } from './crash';
import { annotateCrash } from './crash-diagnostics';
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

const CLOSED_NAMES: ReadonlySet<string> = new Set([
  'Wallet',
  'storage',
  'unavailable',
  'recovery',
  'failed',
  'retained',
  'yes',
  'no',
  ...[...WALLET_STORAGE_FAILURE_REASONS, ...WALLET_STORAGE_RECOVERY_STAGES].flatMap(value => [
    value,
    ...value.split('_')
  ])
]);

const KEY_INTERVAL_MS = 60_000;
const REALM_WINDOW_MS = 600_000;
const REALM_LIMIT = 30;
const lastSentByKey = new Map<string, number>();
let sentAt: number[] = [];

function admit(key: string): boolean {
  const now = performance.now();
  const lastSent = lastSentByKey.get(key);
  if (lastSent !== undefined && now - lastSent < KEY_INTERVAL_MS) return false;
  sentAt = sentAt.filter(time => now - time < REALM_WINDOW_MS);
  if (sentAt.length >= REALM_LIMIT) return false;
  lastSentByKey.set(key, now);
  sentAt.push(now);
  return true;
}

export function reportWalletStorageUnavailable(reason: WalletStorageFailureReason = 'unknown'): void {
  try {
    const safeReason: WalletStorageFailureReason = isWalletStorageFailureReason(reason) ? reason : 'unknown';
    if (!admit(`unavailable:${safeReason}`)) return;
    const report = new Error(`Wallet storage unavailable: ${safeReason}`);
    report.name = 'WalletStorageDiagnostic';
    report.stack = undefined;
    annotateCrash(report, { storageFailureReason: safeReason });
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
    if (!admit(`recovery:${safeStage}:${safeHasJournal ? 'yes' : 'no'}`)) return;
    const report = new Error(`Wallet storage recovery failed: ${safeStage}; retained ${safeHasJournal ? 'yes' : 'no'}`);
    report.name = 'WalletStorageDiagnostic';
    report.stack = undefined;
    annotateCrash(report, {
      storageRecoveryStage: safeStage,
      storageRecoveryHasJournal: safeHasJournal
    });
    captureCrash(report, 'manual', { initializeIfNeeded: true, level: 'warning', closedNames: CLOSED_NAMES });
  } catch {
    // Reporting must never interrupt recovery failure handling.
  }
}

export function _resetStorageRecoveryTelemetryForTest(): void {
  lastSentByKey.clear();
  sentAt = [];
}
