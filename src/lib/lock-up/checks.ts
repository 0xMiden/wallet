import browser from 'webextension-polyfill';

import { CHECK_PAGES_EXIST, WALLET_AUTOLOCK_TIME, WALLET_LAST_PAGE_CLOSURE_KEY } from 'lib/fixed-times';
import { hasExtensionRuntime, reloadInPlace } from 'lib/platform';

import { getIsLockUpEnabled } from './index';
import { requestLock } from './lock-request';

const isSinglePageOpened = () => getOpenedMidenPagesN() === 1;

const needsLocking = async () => {
  if (!getIsLockUpEnabled() || !isSinglePageOpened()) return false;
  // This check is the wallet's only idle lock, so a closure time it cannot read counts as expired.
  const lastClosedTime = await getLastClosedTimeOrNow().catch(err => {
    console.warn('[lock-up] Could not read the closure time; locking:', err);
    return -Infinity;
  });
  return Date.now() - lastClosedTime >= WALLET_AUTOLOCK_TIME;
};

/**
 * If this page needs to auto-lock, wait for the worker to confirm it before rendering or refreshing the closure
 * timestamp. A failed lock request retries while the extension runtime is live.
 */
export async function runLockUpChecks(): Promise<void> {
  // An extension reload or update orphans this page: every extension API throws from then on, and only a reload
  // brings it back as a page of the extension that replaced it (#1592, #1593). Start-up, the port and the timer can
  // each be the first to see it, so the page reloads once.
  let reloaded = false;
  const reloadIfOrphaned = (): boolean => {
    if (hasExtensionRuntime()) return false;
    if (!reloaded) {
      reloaded = true;
      reloadInPlace();
    }
    return true;
  };

  try {
    await startLockUpChecks(reloadIfOrphaned);
  } catch (error) {
    if (reloadIfOrphaned()) return;
    throw error;
  }
}

async function startLockUpChecks(reloadIfOrphaned: () => boolean): Promise<void> {
  if (await needsLocking()) {
    while (!reloadIfOrphaned()) {
      try {
        await requestLock();
        break;
      } catch (error) {
        console.warn('[lock-up] Auto-lock request failed:', error);
        await new Promise(resolve => setTimeout(resolve, CHECK_PAGES_EXIST));
      }
    }
    if (reloadIfOrphaned()) return;
  }

  // Establish background connection. sw.js will update timestamp on close
  const popupPort = chrome.runtime.connect({ name: 'Popup Connection' });
  // Read the error on disconnect. Without a listener that touches it, a connect
  // that finds no receiving end (service worker still starting, or the context
  // orphaned by an extension reload) leaves `runtime.lastError` unread, and
  // Chrome logs "Unchecked runtime.lastError: Could not establish connection".
  // This port is fire-and-forget by design - the service worker only uses its
  // disconnect to timestamp closure - so there is nothing to retry here.
  popupPort.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    // A service-worker restart disconnects it too, with the runtime still live.
    reloadIfOrphaned();
  });

  // Set immediately, and then every x seconds
  if (getOpenedMidenPagesN() > 0) {
    await updateClosureTimestamp();
  }
  const interval = setInterval(async () => {
    let openPages: number;
    try {
      openPages = getOpenedMidenPagesN();
    } catch {
      clearInterval(interval);
      reloadIfOrphaned();
      return;
    }
    if (openPages > 0) {
      try {
        // Waking the service worker is best-effort. Unguarded, a reject here
        // (worker still starting, or context orphaned by a reload) became an
        // uncaught rejection every 10s for the life of the page - and skipped
        // the timestamp update below, which is the part that actually matters.
        await browser.runtime.sendMessage('wakeup');
      } catch {
        // fall through to the timestamp update
      }
      await updateClosureTimestamp();
    }
  }, CHECK_PAGES_EXIST);
}

function getOpenedMidenPagesN() {
  // The offscreen prover can outlive every visible wallet page.
  return browser.extension.getViews().filter(view => view.location.pathname !== '/offscreen.html').length;
}

async function getLastClosedTimeOrNow(): Promise<number> {
  const stored: unknown = (await browser.storage.local.get(WALLET_LAST_PAGE_CLOSURE_KEY))[WALLET_LAST_PAGE_CLOSURE_KEY];
  // A missing key is a fresh install, which never locks.
  if (stored === undefined || stored === null) return Date.now();
  const lastClosedTime = Number(stored);
  if (!Number.isFinite(lastClosedTime)) {
    console.warn('[lock-up] The closure time is not a number; locking:', stored);
    return -Infinity;
  }
  return lastClosedTime;
}

async function updateClosureTimestamp() {
  try {
    await browser.storage.local.set({ [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString() });
  } catch {
    // the next tick writes it again
  }
}
