import { classifyError } from 'lib/telemetry/classify';
import { captureCrash } from 'lib/telemetry/crash';
import { reportOperation } from 'lib/telemetry/report-operation';
import { HOT_KEY_CODES } from 'lib/telemetry/transaction-failure';

/**
 * Reports of the migration of a device wrap to the current format (see `wrap-migration-budget`).
 *
 * A key that moved is one analytics event per pass that moved one, so a wallet whose keys move across separate passes
 * sends more than one and the count is an upper bound on migrated wallets. An attempt that failed is one analytics
 * event and one crash-report warning. The warning has a fixed text made of closed names only: the caught
 * error is read for its broad category and, for a hot key, for the code of the native plugin, and no part of its
 * message is sent. The migration budget limits the attempts of one app version, so it also limits these reports.
 *
 * No function here throws or rejects: a report must not change the unlock.
 */

export type WrapMigrationKey = 'vault_key' | 'hot_key';

export const WRAP_MIGRATION_STAGES = ['blob_read', 'native_rewrap', 'store_write'] as const;

export type WrapMigrationStage = (typeof WRAP_MIGRATION_STAGES)[number];

const WRAP_MIGRATION_KEYS: readonly WrapMigrationKey[] = ['vault_key', 'hot_key'];

// The closed names of a report and their words must stay as they are when the recovery-phrase scrubber reads the text.
const CLOSED_NAMES: ReadonlySet<string> = new Set(
  [...WRAP_MIGRATION_KEYS, ...WRAP_MIGRATION_STAGES, ...HOT_KEY_CODES, 'other', 'none'].flatMap(value => [
    value,
    ...value.split('_')
  ])
);

/** The code of a native hot-key rejection when it is one of the closed list, else `other`. No cause gives `none`. */
function hotKeyCodeOf(cause: Error | undefined): string {
  if (cause === undefined) return 'none';
  const code = Reflect.get(cause, 'code');
  return typeof code === 'string' && HOT_KEY_CODES.includes(code) ? code : 'other';
}

/** One key kind moved to the current wrap format and its new wrap is stored. */
export function reportWrapMigrated(key: WrapMigrationKey): void {
  try {
    switch (key) {
      case 'vault_key':
        reportOperation({ operation: 'rewrap_vault_key', result: 'completed' });
        return;
      case 'hot_key':
        reportOperation({ operation: 'rewrap_hot_key', result: 'completed' });
        return;
    }
  } catch {
    // A report must not change the unlock.
  }
}

/**
 * One migration attempt failed at `stage`, and the old wrap stays in use. `cause` is the caught error when there is
 * one. A native vault-key failure has none, because the platform reports it as a flag.
 */
export function reportWrapMigrationFailed(key: WrapMigrationKey, stage: WrapMigrationStage, cause?: Error): void {
  try {
    const errorKind = cause === undefined ? 'unknown' : classifyError(cause);
    switch (key) {
      case 'vault_key':
        reportOperation({ operation: 'rewrap_vault_key', result: 'errored', errorKind });
        break;
      case 'hot_key':
        reportOperation({ operation: 'rewrap_hot_key', result: 'errored', errorKind });
        break;
    }

    const report = new Error(
      `Key wrap migration failed: ${key}; stage ${stage}; hot key code ${key === 'hot_key' ? hotKeyCodeOf(cause) : 'none'}`
    );
    report.name = 'WalletKeyWrapMigrationError';
    // A reporter stack identifies this call site, not the failure, and can contain private paths.
    report.stack = undefined;
    captureCrash(report, 'manual', { initializeIfNeeded: true, level: 'warning', closedNames: CLOSED_NAMES });
  } catch {
    // A report must not change the unlock.
  }
}
