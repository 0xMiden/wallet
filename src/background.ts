import 'lib/extension/toolbar-action';

import './xhr-shim';

import browser, { tabs, runtime } from 'webextension-polyfill';

import { ACTIVITY_PENDING_PATH } from 'app/pages/activity-paths';
import {
  EXTENSION_ALERTS_ALARM_NAME,
  getSyncMemoryNotificationTarget,
  handleExtensionAlertsAlarm,
  handleExtensionNotificationButtonClick,
  installExtensionBackgroundAlertsSigner,
  resolveExtensionAlertClickRoute,
  setupExtensionAlertsPoller,
  syncExtensionBadgeFromStore
} from 'lib/extension/alerts-poller';
import { ensurePlatformUnlockStartup } from 'lib/extension/platform-unlock-startup';
import { isRewardsUiEnabled } from 'lib/feature-flags';
import { start } from 'lib/miden/back/main';
import { shieldBackRouter } from 'lib/miden/back/shield-router';
import { isBurnerShieldEnabled } from 'lib/remote-config/values';
import { doSync, setupSyncManager } from 'lib/miden/back/sync-manager';
import { setupTransactionProcessor } from 'lib/miden/back/transaction-processor';
import { failInterruptedTransactions } from 'lib/miden/transaction';
import { registerChromeUpdateListener } from 'lib/update/chrome';

// NOTE: onInstalled and other synchronous MV3 listeners are registered in
// background-entry.ts (the actual SW entry point) before this module loads.

if (process.env.TARGET_BROWSER === 'chrome') registerChromeUpdateListener();
installExtensionBackgroundAlertsSigner();

// A real browser/profile cold-start (NOT an SW idle-wake) means any transaction
// an earlier browser session left in `GeneratingTransaction` was orphaned when
// the browser closed: the tab/SW driving it is gone and nothing will resume it.
// The sweep fails those and spares this realm's rows by id
// (`markStartedInThisRealm`; the startup kick can start one first) and rows
// another realm of this session started by a stamp from `SESSION_STARTED_AT`
// to `MAX_WAIT_BEFORE_CANCEL` past the sweep's clock (see
// `failInterruptedTransactions` in transaction/cancel.ts). Failing them
// immediately means a send interrupted mid-prove doesn't sit on "Sending" for
// up to 30 min waiting on the age-based reaper (issue #282). Registered
// synchronously at the top level so it survives MV3 SW eviction.
runtime.onStartup.addListener(() => {
  ensurePlatformUnlockStartup()
    .then(async () => {
      await failInterruptedTransactions();
      await syncExtensionBadgeFromStore();
    })
    .catch(err => console.warn('[Background] Interrupted-transaction sweep error:', err));
});

// IMPORTANT: Chrome MV3 requires event listeners to be registered synchronously
// at the top level. Listeners inside async .then() callbacks miss events that
// woke the SW. The alarm can fire before start() completes; runSync() in the
// SyncManager uses a lazy getVault() accessor that awaits the vault module's
// init factory, so the cold-start race documented in #212 is handled there.
browser.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'miden-sync') {
    ensurePlatformUnlockStartup()
      .then(() => doSync())
      .catch(err => console.warn('[SyncManager] Alarm sync error:', err));
  } else if (alarm.name === EXTENSION_ALERTS_ALARM_NAME) {
    backgroundStartup
      .then(() => handleExtensionAlertsAlarm())
      .catch(err => console.warn('[AlertsPoller] Alarm poll error:', err));
  }
  // 'miden-tx-processor' and 'miden-guardian-wait-keepalive' are keepalives only: no action needed
});

// Active-tab tracking for Burner Shield indicator without requiring `"tabs"` manifest permission.
browser.tabs?.onActivated?.addListener?.(info => {
  if (!isBurnerShieldEnabled()) return;
  if (typeof info?.tabId === 'number') {
    shieldBackRouter.onTabActivated(info.tabId);
  }
});
browser.tabs?.onRemoved?.addListener?.(tabId => {
  if (!isBurnerShieldEnabled()) return;
  if (typeof tabId === 'number') {
    shieldBackRouter.onTabRemoved(tabId);
  }
});

// Alerts polling and the background processors both need the hydrated configuration.
const backgroundStartup = start();
backgroundStartup
  .then(() => {
    setupSyncManager();
    setupTransactionProcessor();
    void setupExtensionAlertsPoller();
  })
  .catch(err => console.warn('[Background] Startup remains blocked:', err));

if (process.env.TARGET_BROWSER === 'safari') {
  browser.browserAction.onClicked.addListener(() => {
    openFullPage();
  });
}

async function openOrFocusFullPageRoute(route: string): Promise<void> {
  const normalized = route.startsWith('/') ? route : `/${route}`;
  const targetUrl = runtime.getURL(`fullpage.html#${normalized}`);
  const fullpageBase = runtime.getURL('fullpage.html');
  try {
    if (typeof tabs.query === 'function' && typeof tabs.update === 'function') {
      const existingTabs = await tabs.query({ url: `${fullpageBase}*` });
      const existing = existingTabs.find(tab => typeof tab.id === 'number');
      if (existing?.id !== undefined) {
        await tabs.update(existing.id, { url: targetUrl, active: true });
        if (typeof existing.windowId === 'number') {
          await browser.windows?.update?.(existing.windowId, { focused: true }).catch(() => {});
        }
        return;
      }
    }
  } catch {
    // Fall through to opening a new tab when query/update is unavailable
  }
  await tabs.create({ url: targetUrl });
}

browser.notifications.onClicked.addListener(notificationId => {
  browser.notifications
    .clear(notificationId)
    .catch((err: Error) => console.warn('[Background] Could not clear the notification:', err));
  const cachedTarget = getSyncMemoryNotificationTarget(notificationId);
  if (cachedTarget || notificationId.startsWith('miden-alert-')) {
    ensurePlatformUnlockStartup()
      .then(() => resolveExtensionAlertClickRoute(notificationId))
      .then(route => openOrFocusFullPageRoute(route))
      .catch(err => console.warn('[Background] Alert click startup error:', err));
    return;
  }
  const rewardsTargetPath = isRewardsUiEnabled() ? '/rewards' : '/me';
  const targetPath = notificationId.startsWith('rewards-')
    ? rewardsTargetPath
    : notificationId.startsWith('predictions-')
      ? '/predictions'
      : notificationId.startsWith('perps-')
        ? '/perps'
        : ACTIVITY_PENDING_PATH;
  // Deep-link note alerts to Activity pending filter (#467), Perps alerts to /perps, Predictions alerts to /predictions, and Rewards alerts to /rewards.
  openOrFocusFullPageRoute(targetPath).catch((err: Error) =>
    console.warn('[Background] Could not open the Activity tab:', err)
  );
});

// Guarded for Firefox / Safari MV2 where notifications.onButtonClicked may be undefined.
browser.notifications.onButtonClicked?.addListener?.((notificationId, buttonIndex) => {
  ensurePlatformUnlockStartup()
    .then(() => handleExtensionNotificationButtonClick(notificationId, buttonIndex))
    .then(route => {
      if (route) {
        return openOrFocusFullPageRoute(route);
      }
      return undefined;
    })
    .catch(err => console.warn('[Background] Alert action startup error:', err));
});

function openFullPage() {
  tabs
    .create({
      url: runtime.getURL('fullpage.html')
    })
    .catch((err: Error) => console.warn('[Background] Could not open the full page:', err));
}
