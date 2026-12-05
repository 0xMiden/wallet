import './main.css';

import React from 'react';

// Hoist React to global for CJS dependencies that use React.createElement
// without importing it (e.g. react-day-picker, react-qr-code).
(globalThis as any).React = (globalThis as any).React || React;

/* eslint-disable import/first -- React global hoist above must run before any module that touches React.createElement at import time. */
import { Capacitor } from '@capacitor/core';
import { createRoot } from 'react-dom/client';

import App from 'app/App';
import { AppKitProvider } from 'lib/walletconnect/appkit';
import { WindowType } from 'app/env';
import { getMobileIntercomAdapter } from 'lib/intercom/mobile-adapter';
import { installGuardianFetchBoundary } from 'lib/miden/guardian/native-http';
import { initMobileBackHandler } from 'lib/mobile/back-handler';
import { initBackgroundTimeTracking } from 'lib/mobile/background-time';
import { initKeyboardInset } from 'lib/mobile/keyboard-inset';
import { initTheme } from 'lib/settings/theme';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error-contract';

initTheme();
// Must run before the backend starts: guardian fetches CORS-fail in the
// Capacitor WebView, so they're rerouted through native HTTP, each under the
// Guardian request deadline (see module doc).
installGuardianFetchBoundary();

let startupErrorReported = false;

// Show error on screen for debugging
function showError(id: UserErrorId, message: string, error?: unknown) {
  if (!startupErrorReported) {
    startupErrorReported = true;
    reportUserVisibleError(id, 'startup');
  }
  console.error('Mobile app error:', message, error);
  const container = document.getElementById('root');
  if (container) {
    container.innerHTML = `
      <div style="padding: 20px; font-family: monospace; background: #fee; color: #c00;">
        <h3>Mobile App Error</h3>
        <p><strong>${message}</strong></p>
        <pre style="white-space: pre-wrap; word-break: break-word;">${error instanceof Error ? error.stack || error.message : String(error || '')}</pre>
        <hr />
        <p>Platform: ${Capacitor.getPlatform()}</p>
        <p>isNativePlatform: ${Capacitor.isNativePlatform()}</p>
      </div>
    `;
  }
}

// Initialize mobile backend before rendering
async function initMobile() {
  console.log('Mobile app: Starting initialization');
  console.log('Mobile app: Platform =', Capacitor.getPlatform());
  console.log('Mobile app: isNativePlatform =', Capacitor.isNativePlatform());

  try {
    // Initialize the mobile intercom adapter (this starts the backend)
    console.log('Mobile app: Getting mobile adapter');
    const adapter = getMobileIntercomAdapter();

    console.log('Mobile app: Initializing adapter');
    await adapter.init();

    console.log('Mobile app: Initializing back handler');
    await initMobileBackHandler();

    // Record backgrounded (document.hidden) time so the stuck-transaction
    // reaper doesn't count time Android froze the WebView against a delegated
    // prove and reap it as a false REMOTE_PROVER_TIMEOUT on resume (#473).
    initBackgroundTimeTracking();

    await initKeyboardInset();

    console.log('Mobile app: Backend initialized, rendering UI');

    // Render the app
    const container = document.getElementById('root');
    if (!container) {
      showError('raw_startup_root_missing', 'Root container not found');
      return;
    }

    const root = createRoot(container);
    root.render(<App walletConnectProvider={AppKitProvider} env={{ windowType: WindowType.FullPage }} />);

    // Remove the static splash placeholder now that React has mounted.
    // The splash exists in mobile.html so iOS 26+ has something to paint
    // before the WASM-bearing module finishes top-level await — see
    // mobile.html for the full explanation.
    requestAnimationFrame(() => {
      document.getElementById('miden-splash')?.remove();
    });

    console.log('Mobile app: UI rendered');
  } catch (error) {
    showError('raw_startup_init_failed', 'Failed to initialize', error);
    throw error;
  }
}

// Start the mobile app
initMobile().catch(error => {
  showError('raw_startup_init_failed', 'Unhandled initialization error', error);
});
