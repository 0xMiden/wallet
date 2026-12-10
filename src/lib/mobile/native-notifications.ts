import { LocalNotifications } from '@capacitor/local-notifications';

import { InAppBrowser } from '@miden/dapp-browser';
import { ACTIVITY_PENDING_PATH } from 'app/pages/activity-paths';
import { getMessage } from 'lib/i18n/core';
import { hapticSuccess } from 'lib/mobile/haptics';
import { isAndroid, isMobile } from 'lib/platform';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

// Notification ID for note received - using a fixed ID so new notes replace old notification
const NOTE_RECEIVED_NOTIFICATION_ID = 1001;
// Perps alert notifications occupy 2001+ and use Android VISIBILITY_PRIVATE lockscreen redaction.
export const PERPS_NOTIFICATION_ID_BASE = 2001;
export const PERPS_CHANNEL_ID = 'miden_perps_alerts';
// Predictions alert notifications occupy 3001+ and use Android VISIBILITY_PRIVATE lockscreen redaction.
export const PREDICTIONS_NOTIFICATION_ID_BASE = 3001;
export const PREDICTIONS_CHANNEL_ID = 'miden_predictions_alerts';
// Seasonal Rewards notifications occupy 4001+ and use Android VISIBILITY_PRIVATE lockscreen redaction.
export const REWARDS_NOTIFICATION_ID_BASE = 4001;
export const REWARDS_CHANNEL_ID = 'miden_rewards_alerts';

let incomingNoteTapHandler: (() => boolean) | undefined;

export function registerIncomingNoteTapHandler(handler: () => boolean): () => void {
  incomingNoteTapHandler = handler;
  return () => {
    if (incomingNoteTapHandler === handler) incomingNoteTapHandler = undefined;
  };
}

// Android notification channel for high-priority notifications (heads-up display)
const NOTE_CHANNEL_ID = 'miden_notes';

// Android importance levels (from NotificationManager)
// 4 = IMPORTANCE_HIGH - shows everywhere, makes noise, peeks (heads-up)
// 5 = IMPORTANCE_MAX - same as HIGH but also uses full-screen intent
const IMPORTANCE_HIGH = 4;

function resolveNotificationCopy(key: string, fallback: string): string {
  const translated = getMessage(key);
  return translated && translated !== key ? translated : fallback;
}

/**
 * Create Android notification channel with high importance for heads-up notifications.
 * Must be called before scheduling notifications on Android.
 */
async function createNotificationChannel(): Promise<void> {
  if (!isAndroid()) return;

  try {
    await LocalNotifications.createChannel({
      id: NOTE_CHANNEL_ID,
      name: 'Notes',
      description: 'Notifications for received notes',
      importance: IMPORTANCE_HIGH, // Required for heads-up display
      visibility: 1, // Public
      vibration: true,
      sound: 'default'
    });
    await LocalNotifications.createChannel({
      id: PERPS_CHANNEL_ID,
      name: resolveNotificationCopy('perpsNotificationChannelName', 'Perps Alerts'),
      description: resolveNotificationCopy(
        'perpsNotificationChannelDescription',
        'Privacy-preserving margin and order execution alerts'
      ),
      importance: IMPORTANCE_HIGH,
      visibility: 0, // VISIBILITY_PRIVATE: redact sensitive details on lockscreen
      vibration: true,
      sound: 'default'
    });
    await LocalNotifications.createChannel({
      id: PREDICTIONS_CHANNEL_ID,
      name: resolveNotificationCopy('predictionsNotificationChannelName', 'Prediction Alerts'),
      description: resolveNotificationCopy(
        'predictionsNotificationChannelDescription',
        'Privacy-preserving outcome settlement and order alerts'
      ),
      importance: IMPORTANCE_HIGH,
      visibility: 0, // VISIBILITY_PRIVATE: redact sensitive details on lockscreen
      vibration: true,
      sound: 'default'
    });
    await LocalNotifications.createChannel({
      id: REWARDS_CHANNEL_ID,
      name: resolveNotificationCopy('rewardsNotificationChannelName', 'Seasonal Rewards'),
      description: resolveNotificationCopy(
        'rewardsNotificationChannelDescription',
        'Privacy-preserving seasonal tier, streak, and recap alerts'
      ),
      importance: IMPORTANCE_HIGH,
      visibility: 0, // VISIBILITY_PRIVATE: redact details on lockscreen
      vibration: true,
      sound: 'default'
    });
  } /* c8 ignore next 2 -- Capacitor plugin error, mobile-only */ catch (error) {
    console.error('[NativeNotifications] Error creating channel:', error);
  }
}

/**
 * Request permission for local notifications.
 * Should be called early in app lifecycle.
 */
export async function requestNotificationPermission(): Promise<boolean> {
  if (!isMobile()) return false;

  try {
    const permission = await LocalNotifications.checkPermissions();
    if (permission.display === 'granted') {
      return true;
    }

    const request = await LocalNotifications.requestPermissions();
    return request.display === 'granted';
  } catch (error) {
    console.error('[NativeNotifications] Error requesting permission:', error);
    return false;
  }
}

/**
 * Show a native notification for receiving a note.
 * This appears above native webviews and other overlays.
 */
export async function showNoteReceivedNotification(title: string, body: string): Promise<void> {
  if (!isMobile()) return;

  try {
    // Trigger haptic feedback
    hapticSuccess();

    // Cancel any existing note notification first (to reset/replace it)
    await LocalNotifications.cancel({ notifications: [{ id: NOTE_RECEIVED_NOTIFICATION_ID }] });

    await LocalNotifications.schedule({
      notifications: [
        {
          id: NOTE_RECEIVED_NOTIFICATION_ID,
          title,
          body,
          // Show immediately
          schedule: { at: new Date(Date.now() + 100) },
          // Auto-dismiss after 15 seconds
          autoCancel: true,
          // Android: use high-importance channel for heads-up display
          channelId: NOTE_CHANNEL_ID,
          // Extra data for handling tap
          extra: {
            type: 'note_received',
            navigateTo: ACTIVITY_PENDING_PATH
          }
        }
      ]
    });
  } catch (error) {
    console.error('[NativeNotifications] Error showing notification:', error);
  }
}

/**
 * Dismiss the "note received / click to claim" notification.
 *
 * Called once the wallet auto-consumes the note (#459): the claim prompt is then
 * stale — tapping it would open to "nothing to claim" — so it should be removed.
 */
export async function clearNoteReceivedNotification(): Promise<void> {
  if (!isMobile()) return;

  try {
    await LocalNotifications.cancel({ notifications: [{ id: NOTE_RECEIVED_NOTIFICATION_ID }] });
  } catch (error) {
    console.error('[NativeNotifications] Error clearing notification:', error);
  }
}

export async function showPerpsAlertNotification(
  idOffset: number,
  title: string,
  body: string,
  route = '/perps'
): Promise<void> {
  if (!isMobile()) return;
  const safeRoute = route.startsWith('/perps') ? route : '/perps';
  const id = PERPS_NOTIFICATION_ID_BASE + Math.max(0, Math.trunc(idOffset));
  try {
    await LocalNotifications.schedule({
      notifications: [
        {
          id,
          title,
          body,
          schedule: { at: new Date(Date.now() + 100) },
          autoCancel: true,
          channelId: PERPS_CHANNEL_ID,
          extra: {
            type: 'perps_alert',
            navigateTo: safeRoute
          }
        }
      ]
    });
  } catch (error) {
    console.error('[NativeNotifications] Error showing Perps alert:', error);
  }
}

export async function showPredictionsAlertNotification(
  idOffset: number,
  title: string,
  body: string,
  route = '/predictions'
): Promise<void> {
  if (!isMobile()) return;
  const safeRoute = route.startsWith('/predictions') ? route : '/predictions';
  const id = PREDICTIONS_NOTIFICATION_ID_BASE + Math.max(0, Math.trunc(idOffset));
  try {
    await LocalNotifications.schedule({
      notifications: [
        {
          id,
          title,
          body,
          schedule: { at: new Date(Date.now() + 100) },
          autoCancel: true,
          channelId: PREDICTIONS_CHANNEL_ID,
          extra: {
            type: 'predictions_alert',
            navigateTo: safeRoute
          }
        }
      ]
    });
  } catch (error) {
    console.error('[NativeNotifications] Error showing Predictions alert:', error);
  }
}

/**
 * Schedules a privacy-redacted Seasonal Rewards local notification on iOS/Android.
 */
export async function showRewardsAlertNotification(
  idOffset: number,
  title: string,
  body: string,
  route = '/rewards'
): Promise<boolean> {
  if (!isMobile()) return false;
  const safeRoute = route.startsWith('/rewards') ? route : '/rewards';
  const clampedOffset = Math.min(999, Math.max(0, Math.trunc(idOffset)));
  const id = REWARDS_NOTIFICATION_ID_BASE + clampedOffset;
  try {
    await LocalNotifications.schedule({
      notifications: [
        {
          id,
          title,
          body,
          schedule: { at: new Date(Date.now() + 100) },
          autoCancel: true,
          channelId: REWARDS_CHANNEL_ID,
          extra: {
            type: 'rewards_alert',
            navigateTo: safeRoute
          }
        }
      ]
    });
    return true;
  } catch (error) {
    console.error('[NativeNotifications] Error showing Rewards alert:', error);
    return false;
  }
}

/**
 * Set up listener for notification taps.
 * When user taps the notification, close any open webview and navigate to the specified route.
 */
export async function setupNotificationTapListener(): Promise<void> {
  if (!isMobile()) return;

  try {
    await LocalNotifications.addListener('localNotificationActionPerformed', async action => {
      console.log('[NativeNotifications] Notification tapped:', action);

      const extra = action.notification.extra;
      if (extra?.type === 'note_received' && incomingNoteTapHandler?.() === true) return;
      if (extra?.navigateTo) {
        // Close any open dApp browser webviews so the user lands on the
        // intended route without an obscuring webview.
        //
        // PR-4 chunk 9: prefer closeAll() over the legacy single-instance
        // close() so multi-instance dApps (each with their own UUID id)
        // are also torn down. The legacy default slot is included in
        // closeAll, so legacy callers (faucet-webview) still close
        // correctly.
        const isDappBrowserOpen = useWalletStore.getState().isDappBrowserOpen;
        if (isDappBrowserOpen) {
          try {
            await InAppBrowser.closeAll();
            // Store state will be updated by closeEvent listeners.
          } /* c8 ignore next 2 -- InAppBrowser plugin error, mobile-only */ catch (e) {
            console.warn('[NativeNotifications] Error closing InAppBrowser:', e);
          }
        }

        // A notification keeps the path of the build that posted it, so a received transfer goes
        // where today's build sends it.
        const to = extra.type === 'note_received' ? ACTIVITY_PENDING_PATH : extra.navigateTo;

        // Small delay to ensure app is ready after closing webview
        setTimeout(() => {
          navigate(to);
        }, 200);
      }
    });
  } catch (error) {
    console.error('[NativeNotifications] Error setting up tap listener:', error);
  }
}

/**
 * Initialize native notifications - request permission and set up listeners.
 * Call this once when the app starts.
 */
export async function initNativeNotifications(): Promise<void> {
  if (!isMobile()) return;

  await requestNotificationPermission();
  await createNotificationChannel();
  await setupNotificationTapListener();
}
