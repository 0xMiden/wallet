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
      if (document.documentElement.hasAttribute('data-sidebar-navigation-intercepted')) {
        performance.mark('sidebar-startup:worker-served-sidebar-document');
        if (document.documentElement.hasAttribute('data-sidebar-navigation-fresh')) {
          performance.mark('sidebar-startup:worker-validated-sidebar-navigation');
        }
        const controller = navigator.serviceWorker.controller;
        if (location.search === '?toolbar-video-only') {
          window.mockSidebarHomeRevealed = new Promise(resolveReveal => {
            const receive = event => {
              if (event.source !== controller) return;
              if (event.data === 'sidebar-navigation-client-matched') {
                performance.mark('sidebar-startup:worker-matched-sidebar-client');
              }
              if (event.data === 'mock-sidebar-home-reveal' || event.data === 'mock-sidebar-home-refuse') {
                settle(event.data === 'mock-sidebar-home-reveal');
              }
            };
            const settle = allowed => {
              clearTimeout(revealTimeout);
              navigator.serviceWorker.removeEventListener('message', receive);
              resolveReveal(allowed);
            };
            const revealTimeout = window.setTimeout(() => settle(false), 200);
            navigator.serviceWorker.addEventListener('message', receive);
          });
        }
        controller?.postMessage('sidebar-navigation-probe');
      }
    }
    const port = chrome.runtime.connect({ name: 'sidebar-home-read' });
    let confirm;
    const confirmed = new Promise(resolveConfirmed => { confirm = resolveConfirmed; });
    const response = { port, model: null, confirmed };
    const finish = model => {
      response.model = model;
      clearTimeout(timeout);
      confirm();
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
    const earlyModel = document.getElementById('mock-sidebar-navigation-home');
    if (earlyModel) {
      response.model = JSON.parse(earlyModel.textContent);
      earlyModel.remove();
      if (document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
        performance.mark('sidebar-startup:worker-delivered-mock-sidebar-model');
      }
      resolve(response);
    }
  });
}

{
  const sidebarEntry = document.currentScript?.dataset.sidebarEntry;
  if (sidebarEntry) {
    // Let the native Chrome view finish its initial document load before fetching the live app.
    window.addEventListener(
      'load',
      () => {
        window.setTimeout(() => {
          if (document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
            performance.mark('sidebar-startup:sidebar-entry-after-load');
          }
          void import(sidebarEntry);
        }, 0);
      },
      { once: true }
    );
  }
}
