import './main.css';

import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

function activateFullStylesheet() {
  if (typeof document === 'undefined') return;
  const fullCss = document.querySelector<HTMLLinkElement>('link[data-sidebar-full-css]');
  if (fullCss && fullCss.media !== 'all') {
    fullCss.media = 'all';
  }
}

// The worker must see the previous closure time before the app refreshes it.
void Promise.resolve(window.sidebarHomeReady).then(() => {
  activateFullStylesheet();
  markSidebarStartup('live-app-import');
  return import('./sidepanel');
});
