import { Buffer } from 'buffer';
(globalThis as any).Buffer = (globalThis as any).Buffer || Buffer;

/* eslint-disable import/first, import/order -- Buffer polyfill above must run before any module that uses Buffer at import time. */

import './main.css';
import './i18n';

import React from 'react';

import { createRoot } from 'react-dom/client';

import { preloadAppPresentation } from 'app/a11y/app-presentation';
import { WindowType } from 'app/env';
import { initTheme } from 'lib/settings/theme';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

markSidebarStartup('entry');
initTheme();

// Presentation and the lock check can progress while the application module loads.
void Promise.all([preloadAppPresentation(), import('lib/lock-up/run-checks'), import('app/App')]).then(
  ([, , { default: App }]) => {
    markSidebarStartup('render-requested');
    const container = document.getElementById('root');
    const root = createRoot(container!);
    root.render(<App env={{ windowType: WindowType.SidePanel }} />);
  }
);
