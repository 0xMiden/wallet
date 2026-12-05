document.documentElement.setAttribute('data-sidebar-startup-probe', '');
const frames = [];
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
    bodyBackground: document.body ? getComputedStyle(document.body).backgroundColor : null,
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
  read: () => ({ timeOrigin: performance.timeOrigin, current: inspect(), frames, timing: readTiming() })
};
requestAnimationFrame(sample);
