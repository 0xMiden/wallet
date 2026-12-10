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
  if (typeof self.__midenSidebarHomeConnect === 'function') {
    self.__midenSidebarHomeConnect(port);
  } else if (
    port.name === 'sidebar-home-read' &&
    chrome.runtime.id &&
    port.sender?.id === chrome.runtime.id &&
    port.sender.url?.split(/[?#]/, 1)[0] === chrome.runtime.getURL('sidepanel.html')
  ) {
    port.postMessage(null);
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
    trimmed.includes('..') ||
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
  var staticAllowed =
    path === '/' ||
    path === '/me' ||
    path === '/receive' ||
    path === '/settings' ||
    path === '/settings/notifications' ||
    path === '/markets' ||
    path === '/markets/spot' ||
    path === '/markets/perps' ||
    path === '/markets/predictions' ||
    path === '/alerts' ||
    path === '/history' ||
    path === '/swap' ||
    path === '/perps' ||
    path === '/predictions';
  var paramAllowed =
    /^\/(?:receive\/near-intents\/[A-Za-z0-9._-]{1,80}|history-details\/[A-Za-z0-9._:-]{1,96}|token-detail\/[A-Za-z0-9._-]{1,80}|perps\/(?:market|position)\/[A-Za-z0-9_-]{1,32}|predictions\/(?:event|position)\/[A-Za-z0-9_-]{1,64})$/.test(
      path
    );
  if (!staticAllowed && !paramAllowed) return fallback;
  if (!query) return path;

  var safeParams = [];
  var pairs = query.split('&');
  for (var i = 0; i < pairs.length; i += 1) {
    var pair = pairs[i];
    var eq = pair.indexOf('=');
    if (eq <= 0 || eq + 1 >= pair.length) continue;
    var k = pair.slice(0, eq);
    var v = pair.slice(eq + 1);
    var valid =
      (k === 'tab' && /^(?:inbox|rules|settings)$/.test(v)) ||
      (k === 'filter' && /^(?:all|unread|urgent|pending|prices|perps|predictions|wallet)$/.test(v)) ||
      (k === 'view' && v === 'list') ||
      (k === 'action' && /^(?:add-margin|close|tpsl|trade)$/.test(v)) ||
      (k === 'side' && /^(?:long|short|yes|no|0|1)$/.test(v)) ||
      (k === 'alertId' && /^[A-Za-z0-9_-]{1,80}$/.test(v)) ||
      (k === 'to' && /^[A-Za-z0-9._-]{1,64}$/.test(v));
    if (valid) safeParams.push(k + '=' + v);
  }
  return safeParams.length > 0 ? path + '?' + safeParams.join('&') : path;
}

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var targetRoute = sanitizeSwAlertRoute(event.notification && event.notification.data && event.notification.data.route);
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
