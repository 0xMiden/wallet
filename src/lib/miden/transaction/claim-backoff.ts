/**
 * The wait between unattended claims of one note. The policy is in the note above the re-export of these constants in
 * `initiate.ts`. This module has no imports, so a display module can read the schedule without the claim queue.
 */

/** The wait after the first failed claim of a note: 15 minutes. */
export const RETRY_COOLDOWN_SEC = 15 * 60;

/** The longest wait between unattended claims of a note: 24 hours. */
export const MAX_RETRY_BACKOFF_SEC = 24 * 60 * 60;

/**
 * The idle time that an unattended claim waits after the `failureCount`-th failed claim of a note. The wait doubles
 * with each failure (15 min, 30 min, 1 h, ...) and stops at `MAX_RETRY_BACKOFF_SEC`. A count below 1 reads as 1.
 */
export function unattendedClaimBackoffSec(failureCount: number): number {
  const failures = Math.max(1, Math.floor(failureCount));
  return Math.min(RETRY_COOLDOWN_SEC * 2 ** (failures - 1), MAX_RETRY_BACKOFF_SEC);
}
