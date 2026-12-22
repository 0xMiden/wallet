document.documentElement.setAttribute('data-sidebar-startup-probe', '');
const holdLock = location.search === '?toolbar-hold-lock';
let releaseLock;
if (holdLock || location.search === '?toolbar-delayed-refresh') {
  const requestType = holdLock ? 'LOCK_REQUEST' : 'GET_STATE_REQUEST';
  const responseType = holdLock ? 'LOCK_RESPONSE' : 'GET_STATE_RESPONSE';
  const phase = holdLock ? 'lock' : 'state';
  const responseMark = holdLock ? 'lock-acknowledged' : 'state-received';
  const connect = chrome.runtime.connect.bind(chrome.runtime);
  chrome.runtime.connect = (...args) => {
    const port = connect(...args);
    if (port.name !== 'INTERCOM') return port;
    const delayedRequests = new Set();
    port.onMessage.addListener(message => {
      if (message?.type === 'INTERCOM_RESPONSE' && message.data?.type === responseType && delayedRequests.delete(message.reqId)) {
        performance.mark(`sidebar-startup:toolbar-${responseMark}`);
      }
    });
    const post = port.postMessage.bind(port);
    port.postMessage = message => {
      if (message?.type !== 'INTERCOM_REQUEST' || message.data?.type !== requestType) {
        return post(message);
      }
      performance.mark(`sidebar-startup:toolbar-${phase}-held`);
      const forward = () => {
        delayedRequests.add(message.reqId);
        performance.mark(`sidebar-startup:toolbar-${phase}-forwarded`);
        post(message);
      };
      if (holdLock) releaseLock = forward;
      else setTimeout(forward, 500);
    };
    return port;
  };
}
const frames = [];
const renderTiming = [];
for (const type of ['longtask', 'long-animation-frame']) {
  if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      renderTiming.push({
        type,
        startTime: entry.startTime,
        duration: entry.duration,
        renderStart: entry.renderStart,
        styleAndLayoutStart: entry.styleAndLayoutStart,
        blockingDuration: entry.blockingDuration,
        scripts: entry.scripts?.map(script => ({
          file: script.sourceURL?.split('/').pop(),
          startTime: script.startTime,
          duration: script.duration,
          forcedStyleAndLayoutDuration: script.forcedStyleAndLayoutDuration
        }))
      });
    }
  }).observe({ type, buffered: true });
}
const homeLayout = new Map();
const homeRegions = {
  actions: '[data-home-actions]',
  balance: '[data-testid="balance-card-footer"]',
  move: '[data-testid="home-move-actions"]',
  assets: '[data-testid="asset-list"]',
  navigation: '[data-tabbar-footer]'
};

function inspect() {
  const visible = selector => document.querySelector(selector)?.checkVisibility({ opacityProperty: true }) ?? false;
  const copyAddress = '[data-testid="balance-card-copy-address"]';
  const currency = '[data-testid="balance-card-currency"]';
  const cachedHome = visible('[data-sidebar-cached-home]');
  const fullHome = visible('[data-home-actions]') && visible('[data-testid="asset-list"]') &&
    visible('[data-testid="home-move-actions"]');
  const viewport = document.documentElement.clientWidth;
  const layoutKey = `${cachedHome}:${viewport}`;
  if (fullHome && !homeLayout.has(layoutKey)) {
    homeLayout.set(layoutKey, Object.fromEntries(Object.entries(homeRegions).flatMap(([region, selector]) => {
      const element = document.querySelector(selector);
      if (!element) return [];
      const { x, y, width, height } = element.getBoundingClientRect();
      return [[region, [x, y, width, height].map(Math.round)]];
    })));
  }
  return {
    cachedHome,
    fullHome,
    viewport,
    layout: fullHome ? homeLayout.get(layoutKey) : null,
    account: visible(copyAddress) ? document.querySelector(copyAddress)?.textContent?.trim() : null,
    balance: visible(currency) ? document.querySelector(currency)?.parentElement?.textContent?.trim() : null,
    at: performance.now(),
    hidden: document.hidden,
    rootFallback: visible('.flex.items-center.justify-center.h-screen.bg-app-bg'),
    routeFallback: visible('[data-testid="wallet-route-loading"]'),
    rootEmpty: !document.getElementById('root')?.childElementCount && !cachedHome,
    documentBackground: getComputedStyle(document.documentElement).backgroundColor,
    bodyBackground: document.body ? getComputedStyle(document.body).backgroundColor : null,
    logos: Array.from(
      (cachedHome ? document.querySelector('[data-sidebar-cached-home]') : document.getElementById('root'))?.querySelectorAll(
        '[data-testid="asset-list"] img, [data-testid="home-watchlist-strip"] img'
      ) ?? []
    ).map(img => {
      const src = img.getAttribute('src') || '';
      const lowerSrc = src.toLowerCase();
      const isRemote = lowerSrc.startsWith('https://') || lowerSrc.startsWith('http://') || src.startsWith('//');
      let isDefaultSvg = false;
      if (src && !isRemote && !lowerSrc.startsWith('data:')) {
        try {
          const parsed = new URL(src, location.href);
          isDefaultSvg = parsed.origin === location.origin && parsed.pathname.endsWith('/default.svg');
        } catch {
          isDefaultSvg = false;
        }
      }
      const srcKind = !src
        ? 'missing'
        : lowerSrc.startsWith('data:image/png;base64,')
          ? 'png-data-url'
          : isRemote
            ? 'remote-https'
            : isDefaultSvg
              ? 'default-svg'
              : 'other';
      return {
        group: img.closest('[data-testid="home-watchlist-strip"]') ? 'watchlist' : 'asset',
        srcKind,
        visible: img.checkVisibility({ opacityProperty: true }),
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        decoding: img.getAttribute('decoding') || ''
      };
    }),
    unlock: visible('#unlock-password, [data-testid="unlock-passcode"]'),
    wallet: visible('[data-testid="explore-page"], [data-testid="command-dashboard"]')
  };
}

function sample() {
  frames.push(inspect());
  if (frames.length > 1800) frames.shift();
  requestAnimationFrame(sample);
}

function readTiming() {
  const [navigation] = performance.getEntriesByType('navigation');
  return {
    renderTiming,
    navigation: navigation && {
      responseEnd: navigation.responseEnd,
      domContentLoadedEventEnd: navigation.domContentLoadedEventEnd,
      loadEventEnd: navigation.loadEventEnd
    },
    paints: performance.getEntriesByType('paint').map(({ name, startTime }) => ({ name, startTime })),
    marks: performance
      .getEntriesByType('mark')
      .filter(({ name }) => name.startsWith('sidebar-startup:'))
      .map(({ name, startTime }) => ({ name, startTime })),
    resources: performance.getEntriesByType('resource').flatMap(({ name, startTime, responseEnd }) => {
      const type = name.startsWith('chrome-extension:') && /\.(js|css|wasm)$/.exec(name)?.[1];
      return type ? [{ type, startTime, responseEnd }] : [];
    })
  };
}

window.__sidebarReopenProbe = {
  read: () => ({ timeOrigin: performance.timeOrigin, current: inspect(), frames, timing: readTiming() }),
  releaseLock: () => {
    if (!releaseLock) throw new Error('No sidebar lock request is held');
    const forward = releaseLock;
    releaseLock = undefined;
    forward();
  }
};
requestAnimationFrame(sample);
