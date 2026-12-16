import { getPlain, savePlain } from 'lib/miden/back/safe-storage';

/**
 * The migration of a device wrap to the current format is best-effort and it runs again at each unlock. On a device
 * where it cannot succeed, each run does the same work again and fails again. This budget stops that: one app version
 * makes at most `WRAP_MIGRATION_ATTEMPT_LIMIT` attempts of each kind. A new app version starts a new budget, so a
 * release that repairs a failure can try again.
 *
 * The budget never decides whether a wallet unlocks. It only decides whether a migration is tried.
 */
export const WRAP_MIGRATION_ATTEMPT_LIMIT = 5;

/**
 * `vaultKey`: one attempt for each hardware decrypt that was allowed to replace its wrapper.
 * `hotKeys`: one reserved attempt per rewrap pass, kept only when a key failed.
 */
export type WrapMigrationKind = 'vaultKey' | 'hotKeys';

interface WrapMigrationBudget {
  version: string;
  vaultKey: number;
  hotKeys: number;
}

const WRAP_MIGRATION_BUDGET_STORAGE_KEY = 'wrap_migration_budget_v1';

// Every read and update of the record runs here in turn, so two updates never start from the same count. The vault
// runs in one realm wherever a hardware wrap exists (mobile, desktop), so this queue sees every caller.
let budgetOperation: Promise<void> = Promise.resolve();

function serialized<T>(operation: () => Promise<T>): Promise<T> {
  const result = budgetOperation.then(operation);
  budgetOperation = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function currentVersion(): string {
  return process.env.VERSION ?? '';
}

function countOf(value: number | undefined): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

async function readBudget(): Promise<WrapMigrationBudget> {
  const version = currentVersion();
  const stored = await getPlain<Partial<WrapMigrationBudget>>(WRAP_MIGRATION_BUDGET_STORAGE_KEY);
  if (!stored || stored.version !== version) return { version, vaultKey: 0, hotKeys: 0 };
  return { version, vaultKey: countOf(stored.vaultKey), hotKeys: countOf(stored.hotKeys) };
}

/** True while this app version has an attempt left. A storage failure gives false. Never rejects. */
export async function hasWrapMigrationBudget(kind: WrapMigrationKind): Promise<boolean> {
  try {
    return await serialized(async () => (await readBudget())[kind] < WRAP_MIGRATION_ATTEMPT_LIMIT);
  } catch (error) {
    console.warn('[wrap-migration-budget] could not read the budget:', error);
    return false;
  }
}

/**
 * Takes one attempt. It resolves true only when an attempt was left and the storage recorded that it is taken, so a
 * storage that cannot write never gives an attempt. Never rejects.
 */
export async function spendWrapMigrationAttempt(kind: WrapMigrationKind): Promise<boolean> {
  try {
    return await serialized(async () => {
      const budget = await readBudget();
      if (budget[kind] >= WRAP_MIGRATION_ATTEMPT_LIMIT) return false;
      await savePlain(WRAP_MIGRATION_BUDGET_STORAGE_KEY, { ...budget, [kind]: budget[kind] + 1 });
      return true;
    });
  } catch (error) {
    console.warn('[wrap-migration-budget] could not record an attempt:', error);
    return false;
  }
}

/** Gives back one attempt that did not run. Never rejects. */
export async function refundWrapMigrationAttempt(kind: WrapMigrationKind): Promise<void> {
  try {
    await serialized(async () => {
      const budget = await readBudget();
      if (budget[kind] === 0) return;
      await savePlain(WRAP_MIGRATION_BUDGET_STORAGE_KEY, { ...budget, [kind]: budget[kind] - 1 });
    });
  } catch (error) {
    console.warn('[wrap-migration-budget] could not give back an attempt:', error);
  }
}
