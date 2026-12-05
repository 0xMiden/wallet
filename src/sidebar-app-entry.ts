import './main.css';

import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

// The worker must see the previous closure time before the app refreshes it.
void Promise.resolve(window.sidebarHomeReady)
  .then(() => {
    markSidebarStartup('live-app-import');
    return import('./sidepanel');
  });
