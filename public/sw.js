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
  if (port.name !== 'sidebar-home-read' && port.name !== 'sidebar-home') return;
  function disconnectPort() {
    try {
      port.disconnect?.();
    } catch {
      // Ignore already-closed ports.
    }
  }
  if (typeof self.__midenSidebarHomeConnect === 'function') {
    try {
      Promise.resolve(self.__midenSidebarHomeConnect(port)).catch(function () {});
    } catch {
      // Ignore closed-port errors from synchronous connect handlers.
    }
  } else if (
    chrome.runtime.id &&
    port.sender?.id === chrome.runtime.id &&
    port.sender.url?.split(/[?#]/, 1)[0] === chrome.runtime.getURL('sidepanel.html')
  ) {
    if (port.name === 'sidebar-home-read') {
      try {
        port.postMessage(null);
      } catch {
        disconnectPort();
      }
    } else {
      disconnectPort();
    }
  }
});

chrome.runtime.onMessage.addListener(function () {
  console.debug('Ping worker');
});
function sanitizeSwAlertRoute(raw) {
  var fallback = '/alerts';
  if (typeof raw !== 'string') return fallback;
  var trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    trimmed.includes('#') ||
    trimmed.includes('%') ||
    /[\x00-\x1f\x7f\s]/.test(trimmed)
  ) {
    return fallback;
  }
  var qIdx = trimmed.indexOf('?');
  var path = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  var query = qIdx >= 0 ? trimmed.slice(qIdx + 1) : '';
  if (path.includes('..') || query.includes('://')) return fallback;
  var staticAllowed = [
    '/me', '/receive', '/settings', '/settings/notifications', '/markets', '/markets/spot',
    '/markets/perps', '/markets/predictions', '/alerts', '/history', '/swap', '/perps', '/predictions'
  ].includes(path);
  var segs = path.split('/').filter(Boolean);
  if (path !== '/' + segs.join('/')) return fallback;
  var route = staticAllowed ? path : null;
  if (!route && segs.length === 3 && segs[0] === 'receive' && segs[1] === 'near-intents' && /^[A-Za-z0-9._-]{1,80}$/.test(segs[2])) route = 'near-intent';
  if (!route && segs.length === 3 && segs[0] === 'earn' && segs[1] === 'borrow' && /^[A-Za-z0-9._-]{1,90}:[0-9]{1,5}$/.test(segs[2])) route = 'loan';
  if (!route && segs.length === 2 && segs[0] === 'history-details' && /^[A-Za-z0-9._:-]{1,96}$/.test(segs[1])) route = 'history-detail';
  if (!route && segs.length === 2 && segs[0] === 'token-detail' && /^[A-Za-z0-9._-]{1,80}$/.test(segs[1])) route = 'token-detail';
  if (!route && segs.length === 3 && segs[0] === 'perps' && segs[1] === 'market' && /^[A-Za-z0-9_-]{1,32}$/.test(segs[2])) route = 'perps-market';
  if (!route && segs.length === 3 && segs[0] === 'perps' && segs[1] === 'position' && /^[A-Za-z0-9_-]{1,32}$/.test(segs[2])) route = 'perps-position';
  if (!route && segs.length === 3 && segs[0] === 'predictions' && segs[1] === 'event' && /^(?:0|[1-9][0-9]{0,9})$/.test(segs[2])) route = 'prediction-event';
  if (!route && segs.length === 3 && segs[0] === 'predictions' && segs[1] === 'position' && /^(?:0|[1-9][0-9]{0,9})$/.test(segs[2])) route = 'prediction-position';
  if (!route) return fallback;
  function allowed(key, value) {
    var alertId = /^[A-Za-z0-9_-]{1,80}$/;
    if (route === '/alerts') return (key === 'tab' && /^(?:inbox|rules|settings)$/.test(value)) || (key === 'filter' && /^(?:all|urgent|prices|perps|predictions|wallet)$/.test(value));
    if (route === '/history') return (key === 'filter' && value === 'pending') || (key === 'view' && value === 'list') || (key === 'alertId' && alertId.test(value));
    if (route === 'token-detail') return (key === 'action' && value === 'trade') || (key === 'alertId' && alertId.test(value));
    if (route === '/swap') return (key === 'to' && /^[A-Za-z0-9._-]{1,80}$/.test(value)) || (key === 'alertId' && alertId.test(value));
    if (route === 'perps-market') return (key === 'action' && value === 'trade') || (key === 'side' && /^(?:long|short)$/.test(value)) || (key === 'alertId' && alertId.test(value));
    if (route === 'perps-position') return (key === 'action' && /^(?:add-margin|close|tpsl)$/.test(value)) || (key === 'alertId' && alertId.test(value));
    if (route === 'prediction-event') return (key === 'action' && value === 'trade') || (key === 'side' && /^(?:0|1)$/.test(value)) || (key === 'alertId' && alertId.test(value));
    if (route === 'prediction-position') return key === 'alertId' && alertId.test(value);
    return false;
  }
  var safeValues = new Map();
  var pairs = query.split('&');
  for (var i = 0; i < pairs.length; i += 1) {
    var eq = pairs[i].indexOf('=');
    if (eq <= 0) continue;
    var key = pairs[i].slice(0, eq);
    var value = pairs[i].slice(eq + 1);
    if (!safeValues.has(key) && allowed(key, value)) safeValues.set(key, value);
  }
  var safeParams = ['tab', 'filter', 'view', 'action', 'side', 'to', 'alertId']
    .filter(function (key) { return safeValues.has(key); })
    .map(function (key) { return key + '=' + safeValues.get(key); });
  return safeParams.length > 0 ? path + '?' + safeParams.join('&') : path;
}

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var route = event.notification.data?.route;
  var targetRoute = route === undefined ? '/receive' : sanitizeSwAlertRoute(route);
  var fullpagePrefix = chrome.runtime.getURL('fullpage.html');
  var targetUrl = fullpagePrefix + '#' + targetRoute;
  event.waitUntil(
    afterPlatformStartup(function () {
      return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (windowClients) {
        for (var i = 0; i < windowClients.length; i += 1) {
          var client = windowClients[i];
          if (client && typeof client.url === 'string' && client.url.indexOf(fullpagePrefix) === 0) {
            return Promise.resolve(typeof client.navigate === 'function' ? client.navigate(targetUrl) : client).then(
              function (navigated) {
                var focusTarget = navigated || client;
                return typeof focusTarget.focus === 'function' ? focusTarget.focus() : focusTarget;
              }
            );
          }
        }
        return self.clients.openWindow(targetUrl);
      });
    })
  );
});

// Load the Vite-built background bundle as an ESM module.
import('./background.js').catch(function (error) {
  if (typeof self.__midenPlatformStartupReject === 'function') self.__midenPlatformStartupReject(error);
  console.error('Background initialization failed', error);
});
