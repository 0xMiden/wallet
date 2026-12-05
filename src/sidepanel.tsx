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

// Compile the local SDK once the lock check completes. The provider still owns
// endpoint selection, readiness and startup errors.
const lockChecked = import('lib/lock-up/run-checks');
const sdk = import('lib/miden-chain/constants');
void Promise.all([lockChecked, sdk])
  .then(async ([, { ensureSdkWasmReady }]) => {
    markSidebarStartup('wasm-prewarm-start');
    await ensureSdkWasmReady();
    markSidebarStartup('wasm-prewarm-end');
  })
  .catch(() => {
    markSidebarStartup('wasm-prewarm-failed');
  });

void Promise.all([preloadAppPresentation(), lockChecked, import('app/App')]).then(
  ([, , { default: App }]) => {
    markSidebarStartup('render-requested');
    const container = document.getElementById('root');
    const root = createRoot(container!);
    root.render(<App env={{ windowType: WindowType.SidePanel }} />);
  }
);
