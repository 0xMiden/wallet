import semver from 'semver';

const E2E_UPDATE_STORAGE_KEY = '__miden_e2e_update__';

/** Bridge and storage responses are untrusted input: every adapter re-checks them. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Exactly `major.minor.patch`, as every platform's version is compared with semver. */
export const isStrictVersion = (value: unknown): value is string =>
  typeof value === 'string' && semver.valid(value) === value;

export function getE2EUpdateInjection(): NonNullable<typeof window.__MIDEN_E2E_UPDATE__> | null {
  if (process.env.MIDEN_E2E_TEST !== 'true' || typeof window === 'undefined') return null;
  if (window.__MIDEN_E2E_UPDATE__) return window.__MIDEN_E2E_UPDATE__;
  try {
    const value = window.sessionStorage.getItem(E2E_UPDATE_STORAGE_KEY);
    return value ? (JSON.parse(value) as NonNullable<typeof window.__MIDEN_E2E_UPDATE__>) : null;
  } catch {
    return null;
  }
}
