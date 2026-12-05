import './main.css';

import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

function waitForCachedPaint() {
  if (
    !document.querySelector('[data-sidebar-cached-home]') ||
    document.hidden ||
    typeof PerformanceObserver === 'undefined' ||
    !PerformanceObserver.supportedEntryTypes.includes('paint') ||
    performance.getEntriesByName('first-contentful-paint', 'paint').length
  ) {
    return;
  }

  return new Promise<void>(resolve => {
    const done = () => {
      observer.disconnect();
      clearTimeout(timeout);
      resolve();
    };
    const observer = new PerformanceObserver(list => {
      if (list.getEntriesByName('first-contentful-paint').length) done();
    });
    // Keep a slow or unreported native paint from blocking interactivity.
    const timeout = window.setTimeout(done, 250);
    observer.observe({ type: 'paint', buffered: true });
  });
}

// The worker must see the previous closure time before the app refreshes it.
void Promise.resolve(window.sidebarHomeReady)
  .then(waitForCachedPaint)
  .then(() => {
    markSidebarStartup('live-app-import');
    return import('./sidepanel');
  });
