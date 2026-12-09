import 'lib/extension/toolbar-action';

import './xhr-shim';

import browser, { tabs, runtime } from 'webextension-polyfill';

import { ACTIVITY_PENDING_PATH } from 'app/pages/activity-paths';
import { ensurePlatformUnlockStartup } from 'lib/extension/platform-unlock-startup';
import { start } from 'lib/miden/back/main';
import { doSync, setupSyncManager } from 'lib/miden/back/sync-manager';
import { setupTransactionProcessor } from 'lib/miden/back/transaction-processor';
import { failInterruptedTransactions } from 'lib/miden/transaction';
import { registerChromeUpdateListener } from 'lib/update/chrome';

// NOTE: onInstalled and other synchronous MV3 listeners are registered in
// background-entry.ts (the actual SW entry point) before this module loads.

if (process.env.TARGET_BROWSER === 'chrome') registerChromeUpdateListener();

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
    .then(() => failInterruptedTransactions())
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
  }
  // 'miden-tx-processor' and 'miden-guardian-wait-keepalive' are keepalives only: no action needed
});

// Chain sync manager + transaction processor setup after start() to ensure Actions.init() completes first
start()
  .then(() => {
    setupSyncManager();
    setupTransactionProcessor();
  })
  .catch(err => console.warn('[Background] Startup remains blocked:', err));

if (process.env.TARGET_BROWSER === 'safari') {
  browser.browserAction.onClicked.addListener(() => {
    openFullPage();
  });
}

browser.notifications.onClicked.addListener(notificationId => {
  browser.notifications
    .clear(notificationId)
    .catch((err: Error) => console.warn('[Background] Could not clear the notification:', err));
  const targetPath = notificationId.startsWith('rewards-')
    ? '/rewards'
    : notificationId.startsWith('predictions-')
      ? '/predictions'
      : notificationId.startsWith('perps-')
        ? '/perps'
        : ACTIVITY_PENDING_PATH;
  // Deep-link note alerts to Activity pending filter (#467), Perps alerts to /perps, Predictions alerts to /predictions, and Rewards alerts to /rewards.
  tabs
    .create({ url: runtime.getURL(`fullpage.html#${targetPath}`) })
    .catch((err: Error) => console.warn('[Background] Could not open the Activity tab:', err));
});

function openFullPage() {
  tabs
    .create({
      url: runtime.getURL('fullpage.html')
    })
    .catch((err: Error) => console.warn('[Background] Could not open the full page:', err));
}
