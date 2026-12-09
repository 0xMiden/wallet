import i18next from 'i18next';

/**
 * Resolves localized alert copy when i18next is initialized in the UI context, falling back
 * deterministically to the supplied English copy in headless background/worker tests.
 */
export function tAlert(key: string, fallback: string, vars?: Record<string, string | number>): string {
  try {
    if (i18next.isInitialized && i18next.exists(key)) {
      return i18next.t(key, { ...vars, defaultValue: fallback });
    }
  } catch {
    // Fall through to English fallback in non-UI workers
  }
  return fallback;
}
