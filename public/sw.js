/* eslint-disable */

// Register listeners synchronously; their storage work waits for reset readiness.
self.__midenPlatformStartupReady =
  self.__midenPlatformStartupReady ||
  new Promise(function (resolve, reject) {
    self.__midenPlatformStartupResolve = resolve;
    self.__midenPlatformStartupReject = reject;
  });
self.__midenPlatformStartupReady.catch(function () {});

function afterPlatformStartup(callback) {
  return self.__midenPlatformStartupReady
    .then(function () {
      if (typeof self.__midenEnsurePlatformStartup !== 'function') throw new Error('Startup is unavailable');
      return self.__midenEnsurePlatformStartup();
    })
    .then(callback);
}

chrome.runtime.onInstalled.addListener(function (details) {
  if (details.reason === 'install') {
    afterPlatformStartup(function () {
      return chrome.storage.local.set({ fresh_install: true }).then(function () {
        return chrome.tabs.create({ url: chrome.runtime.getURL('fullpage.html') });
      });
    }).catch(function (error) {
      console.warn('Install remains blocked by startup', error);
    });
  }
});

chrome.runtime.onConnect.addListener(function (port) {
  if (port.name === 'Popup Connection') {
    port.onDisconnect.addListener(function () {
      afterPlatformStartup(function () {
        return chrome.storage.local.set({ 'last-page-closure-timestamp': Date.now().toString() });
      }).catch(function (error) {
        console.warn('Closure persistence remains blocked by startup', error);
      });
    });
  }
});

chrome.runtime.onMessage.addListener(function () {
  console.debug('Ping worker');
});
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  event.waitUntil(
    afterPlatformStartup(function () {
      return self.clients.openWindow(chrome.runtime.getURL('fullpage.html#/receive'));
    })
  );
});

const sidebarNavigationClients = new Set();
const pendingMockHome = new Map();
self.addEventListener('message', event => {
  if (event.data !== 'sidebar-navigation-probe' || !sidebarNavigationClients.delete(event.source?.id)) return;
  const grant = pendingMockHome.get(event.source.id);
  pendingMockHome.delete(event.source.id);
  event.source.postMessage('sidebar-navigation-client-matched');
  if (grant) {
    event.source.postMessage(grant() ? 'mock-sidebar-home-reveal' : 'mock-sidebar-home-refuse');
  }
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname !== '/sidepanel.html' || request.mode !== 'navigate') return;
  if (event.resultingClientId) {
    sidebarNavigationClients.add(event.resultingClientId);
    setTimeout(() => {
      sidebarNavigationClients.delete(event.resultingClientId);
      pendingMockHome.delete(event.resultingClientId);
    }, 1000);
  }
  event.respondWith((async () => {
    const [response, readSnapshot] = await Promise.all([
      fetch(request),
      event.resultingClientId ? self.__midenReadMockSidebarNavigation?.() : undefined
    ]);
    if (!response.ok || typeof self.__midenReadMockSidebarNavigation !== 'function') return response;
    const html = await response.text();
    const prepared = readSnapshot?.();
    const model = prepared?.model;
    const marker = model ? ' data-sidebar-navigation-fresh' : '';
    let document = html.replace('<html', '<html data-sidebar-navigation-intercepted' + marker);
    if (model) {
      const json = JSON.stringify(model).replace(/</g, '\\u003c');
      document = document.replace('<head>', () => '<head><script type="application/json" id="mock-sidebar-navigation-home">' + json + '</script>');
      if (url.search === '?toolbar-video-only') {
        pendingMockHome.set(event.resultingClientId, prepared.stillCurrent);
        document = document.replace(
          '<div id="root"',
          () => '<main class="h-full bg-app-bg font-inter" hidden inert data-sidebar-cached-home data-sidebar-navigation-home>' +
            prepared.markup + '</main><div id="root"'
        );
      }
    }
    return new Response(document, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  })());
});

// Load the Vite-built background bundle as an ESM module.
import('./background.js').catch(function (error) {
  if (typeof self.__midenPlatformStartupReject === 'function') self.__midenPlatformStartupReject(error);
  console.error('Background initialization failed', error);
});
