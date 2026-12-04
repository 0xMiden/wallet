document.documentElement.setAttribute('data-sidebar-startup-probe', '');
const frames = [];

function inspect() {
  const visible = selector => document.querySelector(selector)?.checkVisibility({ opacityProperty: true }) ?? false;
  return {
    at: performance.now(),
    hidden: document.hidden,
    rootFallback: visible('.flex.items-center.justify-center.h-screen.bg-app-bg'),
    routeFallback: visible('[data-testid="wallet-route-loading"]'),
    rootEmpty: !document.getElementById('root')?.childElementCount,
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
