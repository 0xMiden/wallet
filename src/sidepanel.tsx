import { Buffer } from 'buffer';
(globalThis as any).Buffer = (globalThis as any).Buffer || Buffer;

/* eslint-disable import/first, import/order -- Buffer polyfill above must run before any module that uses Buffer at import time. */

import './main.css';

import React from 'react';

import { MidenClient } from '@miden-sdk/miden-sdk/lazy';
import { createRoot } from 'react-dom/client';

import App, { preloadAppPresentation } from 'app/App';
import { WindowType } from 'app/env';
import { initTheme } from 'lib/settings/theme';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

markSidebarStartup('entry');
initTheme();

markSidebarStartup('wasm-prewarm-start');
void MidenClient.ready().then(
  () => markSidebarStartup('wasm-prewarm-end'),
  () => markSidebarStartup('wasm-prewarm-failed')
);

// Start the independent presentation work before the lock check finishes, so the first
// wallet render can use it from cache instead of showing the root Suspense fallback.
void Promise.all([import('lib/lock-up/run-checks'), preloadAppPresentation()]).then(() => {
  markSidebarStartup('render-requested');
  const container = document.getElementById('root');
  const root = createRoot(container!);
  root.render(<App env={{ windowType: WindowType.SidePanel }} />);
});
