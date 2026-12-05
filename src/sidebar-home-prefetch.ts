import { SIDEBAR_HOME_PORT } from 'lib/extension/sidebar-home-cache';
import { WALLET_AUTOLOCK_TIME } from 'lib/fixed-times';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';

const CLOSURE_STORAGE_KEY = 'last-page-closure-timestamp';

async function measureHomeCache() {
  const stored = await chrome.storage.local.get(CLOSURE_STORAGE_KEY);
  const age = Date.now() - Number(stored[CLOSURE_STORAGE_KEY]);
  if (!Number.isFinite(age) || age < 0 || age >= WALLET_AUTOLOCK_TIME) return;

  markSidebarStartup('home-cache-read-request');
  const port = chrome.runtime.connect({ name: SIDEBAR_HOME_PORT });
  port.onDisconnect.addListener(() => void chrome.runtime.lastError);
  port.onMessage.addListener(model => {
    markSidebarStartup(model ? 'home-cache-hit' : 'home-cache-miss');
    port.disconnect();
  });
  port.postMessage('read');
}

void measureHomeCache().catch(() => markSidebarStartup('home-cache-read-refused'));
