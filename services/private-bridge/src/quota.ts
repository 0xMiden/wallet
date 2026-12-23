// The one limit for all callers. The rate limits of Cloudflare count per location, so the Releaser counts here: there is
// one Releaser, and each new release goes through it.

/**
 * The most new releases in one window. The Releaser runs one operation at a time, and a release takes about 10 seconds
 * of it. A due release that nobody funded takes about 35 short tries in 30 minutes, so the limit also bounds that work.
 */
export const MAX_NEW_RELEASES = 20;
export const QUOTA_WINDOW_MS = 10 * 60_000;

export interface Quota {
  readonly since: number;
  readonly count: number;
}

export interface QuotaStore {
  read(): Quota | null;
  write(quota: Quota): void;
}

/** The quota after one more release. Null when the window is full. */
export function takeQuota(quota: Quota | null, now: number): Quota | null {
  if (quota === null || now >= quota.since + QUOTA_WINDOW_MS) return { since: now, count: 1 };
  return quota.count >= MAX_NEW_RELEASES ? null : { ...quota, count: quota.count + 1 };
}
