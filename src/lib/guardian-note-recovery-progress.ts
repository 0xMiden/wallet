// Live progress record for the post-seed-recovery pending-note scan.
//
// The SW-side orchestrator (lib/miden/back/guardian-recovery.ts) writes this
// record as it advances through the recovery sources; the home view renders it
// as a non-dismissible prompt card (HomePrompts). Kept in its own
// dependency-light module (only the storage facade) so the service worker can
// import the writers without pulling the react-flavored wallet-prompts module.

import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';

// v2 is keyed BY ACCOUNT. v1 held a single record, which made the checkpoint
// unusable in the case it matters most: seed recovery flags every adopted
// account, so a second account's first progress write erased the first
// account's checkpoint, and that account then restarted from scratch —
// re-draining, re-importing and re-searching — only to be clobbered again on
// the next round. The v1 key is deliberately not migrated: it holds at most one
// in-flight run's position, and starting that one run over is exactly what
// happened on every service-worker restart anyway.
export const GUARDIAN_NOTE_RECOVERY_PROGRESS_STORAGE_KEY = 'guardian_note_recovery_progress_v2';

/**
 * Accounts tracked at once. Entries are removed when their run ends, so the
 * live set is bounded by the number of flagged accounts; this only stops an
 * account deleted mid-deferral from leaving its entry behind forever.
 */
const MAX_TRACKED_ACCOUNTS = 20;

/**
 * A live record ('transport', 'proposals', 'public' or 'history') not refreshed
 * within this window is treated as abandoned. The orchestrator rewrites it on
 * every step, after every backfill chunk (each bounded by a 60s op deadline)
 * and after every proposal-import batch, and the history phase re-writes it
 * on a GUARDIAN_HISTORY_PROGRESS_REFRESH_MS timer while it runs, so a longer
 * gap means the run died with the realm; without this bound its card, being
 * non-dismissible, would stay on screen forever. The terminal 'history-partial' and
 * 'history-failed' records never age out: each is written once, its card is
 * dismissible, and dismissing the card (which clears a 'history-failed' record
 * and hides a 'history-partial' one) or the next run's first write removes it.
 */
export const GUARDIAN_NOTE_RECOVERY_PROGRESS_STALE_MS = 180_000;

export type GuardianNoteRecoveryStep =
  | 'transport'
  | 'proposals'
  | 'public'
  | 'history'
  | 'history-partial'
  | 'history-failed';

export type GuardianNoteRecoveryProgress = {
  accountId: string;
  step: GuardianNoteRecoveryStep;
  operator?: string;
  restored?: number;
  /** Public-backfill bounds; present only during the `public` step. */
  startBlock?: number;
  syncedToBlock?: number;
  latestBlock?: number;
  /** `Date.now()` of the write, used to age out a record whose run died. */
  updatedAt?: number;
  /**
   * Whether the writing pass had seen zero source failures at the time of the
   * write. Only a clean pass's watermark may be resumed from — see
   * `resumePointFor`. Absent means "unknown", which is treated as not clean.
   * On a `history` or `history-partial` step it means the notes pass before
   * the history phase had no source failure, so a retry may resume at history.
   */
  sourcesClean?: boolean;
  /**
   * The Guardian history generation of the run that wrote a `public`,
   * `history` or `history-partial` step. A retry resumes any of them only under
   * the same generation, so a record left by a wallet that was since replaced
   * is not.
   */
  historyGeneration?: string;
  /**
   * Hash of the endpoint a `public`, `history` or `history-partial` checkpoint was written against.
   * Absent on every other step. A retry resumes any of them only when this equals the current endpoint's scope.
   */
  publicScope?: string;
};

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeEntry(value: unknown): GuardianNoteRecoveryProgress | null {
  if (!value || typeof value !== 'object') return null;
  const accountId = Reflect.get(value, 'accountId');
  const step = Reflect.get(value, 'step');
  if (typeof accountId !== 'string' || accountId.length === 0) return null;
  if (!['transport', 'proposals', 'public', 'history', 'history-partial', 'history-failed'].includes(step)) return null;
  const operator = Reflect.get(value, 'operator');
  const historyGeneration = Reflect.get(value, 'historyGeneration');
  const publicScope = Reflect.get(value, 'publicScope');
  const scopesPublic = step === 'public' || step === 'history' || step === 'history-partial';
  return {
    accountId,
    step,
    operator: typeof operator === 'string' ? operator : undefined,
    restored: numberOrUndefined(Reflect.get(value, 'restored')),
    startBlock: numberOrUndefined(Reflect.get(value, 'startBlock')),
    syncedToBlock: numberOrUndefined(Reflect.get(value, 'syncedToBlock')),
    latestBlock: numberOrUndefined(Reflect.get(value, 'latestBlock')),
    updatedAt: numberOrUndefined(Reflect.get(value, 'updatedAt')),
    sourcesClean: Reflect.get(value, 'sourcesClean') === true ? true : undefined,
    historyGeneration: typeof historyGeneration === 'string' ? historyGeneration : undefined,
    publicScope: scopesPublic && typeof publicScope === 'string' && publicScope.length > 0 ? publicScope : undefined
  };
}

/**
 * The whole stored map, dropping anything malformed. Entries filed under a key
 * that disagrees with their own `accountId` are dropped too: the two are the
 * same fact, and a mismatch means the write was not made by this code.
 */
export function normalizeGuardianNoteRecoveryProgressMap(value: unknown): Record<string, GuardianNoteRecoveryProgress> {
  if (!value || typeof value !== 'object') return {};
  const entries: Record<string, GuardianNoteRecoveryProgress> = {};
  for (const [accountId, rawEntry] of Object.entries(value as Record<string, unknown>)) {
    const entry = normalizeEntry(rawEntry);
    if (entry && entry.accountId === accountId) entries[accountId] = entry;
  }
  return entries;
}

/** One account's entry out of a raw stored map. */
export function normalizeGuardianNoteRecoveryProgress(
  value: unknown,
  accountId: string
): GuardianNoteRecoveryProgress | null {
  return normalizeGuardianNoteRecoveryProgressMap(value)[accountId] ?? null;
}

/**
 * True when the record is old enough that its writer must be gone. Every
 * writer stamps `updatedAt`, so a record without one cannot be from a live run
 * and is stale by definition — treating it as fresh instead would leave a
 * permanent non-dismissible card with nothing able to clear it.
 * Only a live step ages out; a terminal record stays until its card is dismissed or the next run replaces it.
 */
export function isGuardianNoteRecoveryProgressStale(
  progress: GuardianNoteRecoveryProgress,
  now: number = Date.now()
): boolean {
  if (progress.updatedAt === undefined) return true;
  if (progress.step === 'history-partial' || progress.step === 'history-failed') return false;
  return now - progress.updatedAt > GUARDIAN_NOTE_RECOVERY_PROGRESS_STALE_MS;
}

async function fetchMap(): Promise<Record<string, GuardianNoteRecoveryProgress>> {
  return normalizeGuardianNoteRecoveryProgressMap(await fetchFromStorage(GUARDIAN_NOTE_RECOVERY_PROGRESS_STORAGE_KEY));
}

export async function fetchGuardianNoteRecoveryProgress(
  accountId: string
): Promise<GuardianNoteRecoveryProgress | null> {
  return (await fetchMap())[accountId] ?? null;
}

/**
 * Best-effort: a progress write must never fail the recovery it narrates.
 *
 * A read-modify-write of the map, which is safe because recoveries are
 * serialized (`recoveryQueue`) and this is the only writer.
 */
export async function reportGuardianNoteRecoveryProgress(progress: GuardianNoteRecoveryProgress): Promise<void> {
  try {
    const entries = await fetchMap();
    entries[progress.accountId] = { ...progress, updatedAt: Date.now() };
    await putToStorage(GUARDIAN_NOTE_RECOVERY_PROGRESS_STORAGE_KEY, evictOldest(entries, progress.accountId));
  } catch (error) {
    console.warn('[GuardianRecovery] Failed to persist recovery progress:', error);
  }
}

/**
 * Trims to `MAX_TRACKED_ACCOUNTS`, oldest first and never the account being
 * written. Not staleness-based: an entry is a checkpoint as well as a card, and
 * a checkpoint is still valid long after the card should have stopped showing.
 */
function evictOldest(
  entries: Record<string, GuardianNoteRecoveryProgress>,
  keep: string
): Record<string, GuardianNoteRecoveryProgress> {
  const accountIds = Object.keys(entries);
  if (accountIds.length <= MAX_TRACKED_ACCOUNTS) return entries;
  const evictable = accountIds
    .filter(accountId => accountId !== keep)
    .sort((a, b) => (entries[a]!.updatedAt ?? 0) - (entries[b]!.updatedAt ?? 0));
  for (const accountId of evictable.slice(0, accountIds.length - MAX_TRACKED_ACCOUNTS)) {
    delete entries[accountId];
  }
  return entries;
}

/**
 * Per-account dismissals of a finished card, each the `updatedAt` of the record
 * it hid. A `history-partial` record is also the checkpoint a retry resumes
 * from, so dismissing its card must not delete it; the card returns when a
 * later write gives the record a new `updatedAt`.
 */
export const GUARDIAN_NOTE_RECOVERY_DISMISSED_STORAGE_KEY = 'guardian_note_recovery_dismissed_v1';

async function fetchDismissals(): Promise<Record<string, number>> {
  const value: unknown = await fetchFromStorage(GUARDIAN_NOTE_RECOVERY_DISMISSED_STORAGE_KEY);
  const dismissals: Record<string, number> = {};
  if (!value || typeof value !== 'object') return dismissals;
  for (const [accountId, updatedAt] of Object.entries(value)) {
    const valid = numberOrUndefined(updatedAt);
    if (valid !== undefined) dismissals[accountId] = valid;
  }
  return dismissals;
}

/** The `updatedAt` of the record whose card this account dismissed, or null. */
export async function fetchGuardianNoteRecoveryDismissal(accountId: string): Promise<number | null> {
  return (await fetchDismissals())[accountId] ?? null;
}

/** Best-effort, like the progress writes: a failed write leaves the card to show again. */
export async function dismissGuardianNoteRecoveryProgress(accountId: string, updatedAt: number): Promise<void> {
  try {
    const dismissals = await fetchDismissals();
    dismissals[accountId] = updatedAt;
    await putToStorage(GUARDIAN_NOTE_RECOVERY_DISMISSED_STORAGE_KEY, dismissals);
  } catch (error) {
    console.warn('[GuardianRecovery] Failed to persist a recovery card dismissal:', error);
  }
}

/** Drop one account's record, leaving every other account's untouched. */
export async function clearGuardianNoteRecoveryProgress(accountId: string): Promise<void> {
  try {
    const entries = await fetchMap();
    if (!(accountId in entries)) return;
    delete entries[accountId];
    await putToStorage(GUARDIAN_NOTE_RECOVERY_PROGRESS_STORAGE_KEY, Object.keys(entries).length === 0 ? null : entries);
  } catch (error) {
    console.warn('[GuardianRecovery] Failed to clear recovery progress:', error);
  }
}
