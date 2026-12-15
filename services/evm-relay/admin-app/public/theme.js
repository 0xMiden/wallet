// @ts-check
// The theme of the dashboard before the first paint. index.html loads this file as a classic blocking script in
// <head>, because the CSP forbids an inline script. It reads the stored mode (`light`, `dark` or `system`; the default
// is `system`), sets the class `dark` on <html> and sets `color-scheme`. After this, ThemeProvider (src/lib/theme.tsx)
// owns the class. Keep the key and the rules the same as there and as in signin.js.
(function () {
  var mode = 'system';
  try {
    var stored = window.localStorage.getItem('relay-admin-theme');
    if (stored === 'light' || stored === 'dark' || stored === 'system') mode = stored;
  } catch (error) {
    // No storage (a private window, or storage turned off): use the system mode.
  }
  var dark = mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  var root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.style.colorScheme = dark ? 'dark' : 'light';
})();
