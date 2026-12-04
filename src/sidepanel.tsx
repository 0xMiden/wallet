import { Buffer } from 'buffer';
(globalThis as any).Buffer = (globalThis as any).Buffer || Buffer;

/* eslint-disable import/first, import/order -- Buffer polyfill above must run before any module that uses Buffer at import time. */

import './main.css';

import React from 'react';

import { createRoot } from 'react-dom/client';

import { WindowType } from 'app/env';
import { initTheme } from 'lib/settings/theme';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

markSidebarStartup('entry');
initTheme();

// Start the independent presentation work before the lock check finishes, so the first
// wallet render can use it from cache instead of showing the root Suspense fallback.
const app = import('app/App').then(async ({ default: App, preloadAppPresentation }) => {
  markSidebarStartup('app-module-ready');
  await preloadAppPresentation();
  return App;
});
void Promise.all([import('lib/lock-up/run-checks'), app]).then(([, App]) => {
  markSidebarStartup('render-requested');
  const container = document.getElementById('root');
  const root = createRoot(container!);
  root.render(<App env={{ windowType: WindowType.SidePanel }} />);
});
