// Global polyfills for extension pages.
// Must be loaded before any module scripts.
// External file (not inline) to comply with extension CSP.
window.process = window.process || { env: {}, browser: true };
window.global = window.global || window;
// No Buffer stub here. Each page entry (popup, fullpage, sidepanel, options, confirm) installs the real
// `buffer` polyfill with `globalThis.Buffer = globalThis.Buffer || Buffer`, so a stub set here is never
// replaced. The old stub's `from()` ignored the encoding argument and turned a string into an EMPTY
// Uint8Array. `uint8arrays` prefers `globalThis.Buffer.from(string, 'utf-8')` when a global Buffer exists,
// so the WalletConnect relay JWT got an empty payload and the relay closed the socket with code 3000
// ("JWT validation error: EOF while parsing a value"). A bare `Buffer.from(x, 'base64')` returned the
// same empty array (see exportAccountFile in lib/store/index.ts).

// Pre-React theme bootstrap. Reads the same localStorage key the React
// `applyTheme` helper writes (`theme_setting` / 'light' | 'dark' | 'system')
// and applies `.dark` + the dark background on <html> before first paint —
// so reopening the popup or side panel in dark mode doesn't flash the
// browser's default white before React mounts and runs initTheme().
// Lives in globals.js (external) because MV3 CSP forbids inline scripts.
(function () {
  try {
    var s = localStorage.getItem('theme_setting') || 'system';
    var dark =
      s === 'dark' ||
      (s === 'system' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (dark) {
      document.documentElement.classList.add('dark');
      document.documentElement.style.backgroundColor = '#191919';
    } else if (s === 'light') {
      document.documentElement.style.backgroundColor = '#FFFFFF';
    }
  } catch (e) {}
})();


// Ask the worker for the sidebar snapshot while the page's styles and modules load.
if (location.pathname === '/sidepanel.html' && (!location.hash || location.hash === '#/') && window.chrome?.runtime?.id) {
  window.sidebarHomeRequest = new Promise(resolve => {
    if (document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
      performance.mark('sidebar-startup:home-cache-read-request');
    }
    const port = chrome.runtime.connect({ name: 'sidebar-home-read' });
    const response = { port, model: null };
    const finish = model => {
      response.model = model;
      clearTimeout(timeout);
      resolve(response);
    };
    const timeout = window.setTimeout(() => {
      finish(null);
      port.disconnect();
    }, 100);
    let firstReply = true;
    port.onMessage.addListener(model => {
      if (firstReply && document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
        performance.mark('sidebar-startup:home-cache-reply');
      }
      firstReply = false;
      finish(model);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      finish(null);
    });
  });
}

{
  const sidebarEntry = document.currentScript?.dataset.sidebarEntry;
  if (sidebarEntry) {
    const loadEntry = () => {
      if (document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
        performance.mark('sidebar-startup:sidebar-entry-after-load');
      }
      void import(sidebarEntry);
    };
    const waitForPaint = () => {
      if (
        !window.sidebarHomeReady ||
        !document.querySelector('[data-sidebar-cached-home]') ||
        typeof PerformanceObserver === 'undefined' ||
        !PerformanceObserver.supportedEntryTypes.includes('paint') ||
        performance.getEntriesByName('first-contentful-paint', 'paint').length
      ) {
        loadEntry();
        return;
      }
      let timeout;
      const finish = () => {
        observer.disconnect();
        clearTimeout(timeout);
        document.removeEventListener('visibilitychange', startTimeout);
        loadEntry();
      };
      const startTimeout = () => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', startTimeout);
        clearTimeout(timeout);
        timeout = window.setTimeout(finish, 250);
      };
      const observer = new PerformanceObserver(list => {
        if (list.getEntriesByName('first-contentful-paint').length) finish();
      });
      observer.observe({ type: 'paint', buffered: true });
      // Native Chrome can start the document before attaching its visible view.
      timeout = window.setTimeout(finish, 400);
      document.addEventListener('visibilitychange', startTimeout);
      startTimeout();
    };
    window.addEventListener(
      'load',
      () => window.setTimeout(() => Promise.resolve(window.sidebarHomeReady).then(waitForPaint), 0),
      { once: true }
    );
  }
}
