// @ts-check
// The sign-in page of the operator dashboard. The Worker serves this file with no session, so it imports nothing.
// After a failed Google sign-in the Worker sends the operator to /admin/signin?error=<code>. This script shows a fixed
// sentence for a known code and ignores all other values: the page never shows text from the URL. Then it removes
// the query from the address bar, so a reload shows the clean page. With JavaScript off, the sign-in link still works.
//
// It also applies the theme that the operator chose on the dashboard (the key `relay-admin-theme` of theme.js). For
// `system` it sets no class: style.css follows `prefers-color-scheme`, also with JavaScript off.

/** The storage key of the theme mode. The same key as theme.js and src/lib/theme.tsx. */
export const THEME_KEY = 'relay-admin-theme';

/**
 * The sentence for the `error` code of the sign-in page, or null for no code or an unknown code.
 * @param {string} search the query of the page URL, with or without the leading `?`
 * @returns {string | null}
 */
export function signInErrorText(search) {
  const code = new URLSearchParams(search).get('error');
  switch (code) {
    case 'domain':
      return 'This Google account is not allowed. Sign in with your team Google account.';
    case 'state':
      return 'The sign-in took too long or did not start here. Try again.';
    case 'denied':
      return 'The sign-in was cancelled.';
    case 'failed':
      return 'Google did not confirm the sign-in. Try again.';
    default:
      return null;
  }
}

/**
 * The class of <html> for a stored theme mode: `light` or `dark` for an explicit mode, null for `system` and for
 * every other value.
 * @param {string | null} stored
 * @returns {'light' | 'dark' | null}
 */
export function themeClass(stored) {
  switch (stored) {
    case 'light':
      return 'light';
    case 'dark':
      return 'dark';
    default:
      return null;
  }
}

function applyTheme() {
  let stored = null;
  try {
    stored = window.localStorage.getItem(THEME_KEY);
  } catch {
    // No storage: the page follows the system.
  }
  const name = themeClass(stored);
  if (name !== null) document.documentElement.classList.add(name);
}

function start() {
  applyTheme();
  const { search, pathname, hash } = window.location;
  if (search === '') return;
  const text = signInErrorText(search);
  const holder = document.getElementById('signin-error');
  if (text !== null && holder) holder.textContent = text;
  window.history.replaceState(null, '', `${pathname}${hash}`);
}

// Node loads this file for the tests, with no document.
if (typeof document !== 'undefined') start();
