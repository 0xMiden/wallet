import { getCurrentLocale } from './core';

/**
 * The app language as a BCP 47 tag for `Intl` and `toLocale*String` (`en_GB` -> `en-GB`). Without
 * one they format in the device's language, which is not the app's once another is picked in Settings.
 */
export function appIntlLocale(): string {
  return getCurrentLocale().replace(/_/g, '-');
}
