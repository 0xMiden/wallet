import { Capacitor, type PluginListenerHandle, registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';

import { InAppBrowser } from '@miden/dapp-browser';
import { ACTIVITY_PENDING_PATH } from 'app/pages/activity-paths';
import { ALERT_DEFAULT_SNOOZE_MS } from 'lib/alerts/constants';
import { sanitizeAlertRoute } from 'lib/alerts/deep-link';
import {
  getAlertsRuntimeContext,
  handleAlertNotificationTap,
  settlePendingOsSnoozes,
  registerPlatformNotificationSink,
  registerUnreadBadgeUpdater,
  type PlatformNotificationPayload
} from 'lib/alerts/dispatcher';
import { buildAlertScopeKey, resolveOsSnoozeTarget, useAlertsStore } from 'lib/alerts/store';
import { isRewardsUiEnabled } from 'lib/feature-flags';
import { getMessage } from 'lib/i18n/core';
import { hapticSuccess } from 'lib/mobile/haptics';
import { isAndroid, isIOS, isMobile } from 'lib/platform';
import { useWalletStore } from 'lib/store';
import { isRecord } from 'lib/update/guards';
import { navigate } from 'lib/woozie';

// Notification ID for note received - using a fixed ID so new notes replace old notification
const NOTE_RECEIVED_NOTIFICATION_ID = 1001;
// Android notification channels (all VISIBILITY_PRIVATE for lockscreen financial redaction)
export const NOTE_CHANNEL_ID = 'miden_notes';
export const PRICE_CHANNEL_ID = 'miden_price_alerts';
export const PERPS_NOTIFICATION_ID_BASE = 2001;
export const PERPS_CHANNEL_ID = 'miden_perps_alerts';
export const PERPS_URGENT_CHANNEL_ID = 'miden_perps_urgent';
export const PREDICTIONS_NOTIFICATION_ID_BASE = 3001;
export const PREDICTIONS_CHANNEL_ID = 'miden_predictions_alerts';
// Seasonal Rewards notifications occupy 4001+ and use Android VISIBILITY_PRIVATE lockscreen redaction.
export const REWARDS_NOTIFICATION_ID_BASE = 4001;
export const REWARDS_CHANNEL_ID = 'miden_rewards_alerts';
const CAPACITOR_ALERT_TYPES = new Set([
  'prices_alert',
  'perps_alert',
  'predictions_alert',
  'rewards_alert',
  'wallet_alert'
]);

// Android importance levels (from NotificationManager): 4 = IMPORTANCE_HIGH
const IMPORTANCE_HIGH = 4;

export interface PushAlertsNativeAction {
  type: 'navigate' | 'snooze';
  route: string;
  alertId?: string;
  ruleId?: string;
  category?: string;
  notificationId?: string;
  tappedAtMs?: number;
}

export interface PushAlertsTokenResult {
  token: string | null;
  supported: boolean;
  reason?: string;
}

export interface PushAlertsPluginContract {
  checkPermissions(): Promise<{ display: 'granted' | 'denied' | 'prompt' }>;
  requestPermissions(): Promise<{ display: 'granted' | 'denied' | 'prompt' }>;
  registerForPush(): Promise<PushAlertsTokenResult>;
  showLocalAlert(options: {
    notificationId: number;
    title: string;
    body: string;
    route: string;
    primaryRoute?: string;
    primaryLabel?: string;
    channelId: string;
    severity?: string;
    alertId?: string;
    ruleId?: string;
    category?: string;
    kind?: PlatformNotificationPayload['kind'];
    silent?: boolean;
  }): Promise<{ shown: boolean; identifier?: string; failure?: 'post_failed' }>;
  setBadgeCount(options: { count: number }): Promise<{ count: number }>;
  consumePendingAction(): Promise<{ actions: PushAlertsNativeAction[] }>;
  clearDeliveredAlerts(options: { forWalletReset: boolean }): Promise<void>;
  addListener(
    eventName: 'alertAction',
    listener: (event: PushAlertsNativeAction) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'pushTokenRefresh',
    listener: (event: { token: string; platform: string }) => void
  ): Promise<PluginListenerHandle>;
}

const PushAlertsPlugin = registerPlugin<PushAlertsPluginContract>('PushAlerts');

function getAvailablePushAlerts(): PushAlertsPluginContract | null {
  try {
    if (typeof Capacitor?.isPluginAvailable === 'function' && Capacitor.isPluginAvailable('PushAlerts')) {
      return PushAlertsPlugin;
    }
  } catch {
    // Fallback when Capacitor runtime is stripped in unit tests
  }
  return null;
}

let incomingNoteTapHandler: (() => boolean) | undefined;
let mobileNavigationReady = false;
let readyWaiters: Array<() => void> = [];
let listenerSetupInFlight: Promise<void> | null = null;
let localTapListenerRegistered = false;
let pushActionListenerHandle: PluginListenerHandle | null = null;
let pushTokenListenerHandle: PluginListenerHandle | null = null;
let pendingActionsDrained = false;
let latestMobilePushToken: string | null = null;
const pushTokenRefreshListeners = new Set<(token: string) => void>();
let bridgeRegistered = false;

function recordMobilePushToken(rawToken: unknown): string | null {
  if (typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  latestMobilePushToken = trimmed;
  for (const listener of Array.from(pushTokenRefreshListeners)) {
    try {
      listener(trimmed);
    } catch {
      // Ignore individual push token subscriber failures
    }
  }
  return trimmed;
}

export function getCachedMobilePushToken(): string | null {
  return latestMobilePushToken;
}

export function subscribeMobilePushTokenRefresh(listener: (token: string) => void): () => void {
  pushTokenRefreshListeners.add(listener);
  return () => {
    pushTokenRefreshListeners.delete(listener);
  };
}

export function registerIncomingNoteTapHandler(handler: () => boolean): () => void {
  incomingNoteTapHandler = handler;
  return () => {
    if (incomingNoteTapHandler === handler) incomingNoteTapHandler = undefined;
  };
}

export function markMobileNavigationReady(): void {
  mobileNavigationReady = true;
  const callbacks = readyWaiters;
  readyWaiters = [];
  for (const cb of callbacks) {
    try {
      cb();
    } catch {
      // Ignore individual navigation callback failures
    }
  }
}

export function resetMobileNavigationReadyForTests(): void {
  mobileNavigationReady = false;
  readyWaiters = [];
  bridgeRegistered = false;
  listenerSetupInFlight = null;
  localTapListenerRegistered = false;
  pushActionListenerHandle = null;
  pushTokenListenerHandle = null;
  pendingActionsDrained = false;
  latestMobilePushToken = null;
  pushTokenRefreshListeners.clear();
}

function runWhenMobileNavigationReady(callback: () => void, fallbackDelayMs = 200): void {
  if (mobileNavigationReady) {
    callback();
    return;
  }
  let settled = false;
  const runOnce = () => {
    if (settled) return;
    settled = true;
    callback();
  };
  readyWaiters.push(runOnce);
  setTimeout(runOnce, fallbackDelayMs);
}

function resolveNotificationCopy(key: string, fallback: string): string {
  const translated = getMessage(key);
  return translated && translated !== key ? translated : fallback;
}

function findRuleScopeAndId(alertId?: string, explicitRuleId?: string) {
  const state = useAlertsStore.getState();
  if (alertId) {
    for (const [scopeKey, list] of Object.entries(state.inboxByScope)) {
      const hit = list.find(entry => entry.id === alertId);
      if (hit) {
        return { scope: scopeKey, ruleId: explicitRuleId ?? hit.ruleId, inboxItem: hit };
      }
    }
  }
  if (explicitRuleId) {
    for (const [scopeKey, rules] of Object.entries(state.rulesByScope)) {
      if (rules.some(rule => rule.id === explicitRuleId)) {
        return { scope: scopeKey, ruleId: explicitRuleId };
      }
    }
  }
  return { scope: buildAlertScopeKey(null, getAlertsRuntimeContext().network || 'mainnet'), ruleId: explicitRuleId };
}

/**
 * Create Android notification channels with high importance and VISIBILITY_PRIVATE
 * so sensitive wallet/financial copy stays redacted on the lockscreen.
 */
async function createNotificationChannel(): Promise<void> {
  if (!isAndroid()) return;

  try {
    await LocalNotifications.createChannel({
      id: NOTE_CHANNEL_ID,
      name: 'Notes',
      description: 'Notifications for received notes',
      importance: IMPORTANCE_HIGH,
      visibility: 0, // VISIBILITY_PRIVATE: redact note details on lockscreen
      vibration: true,
      sound: 'default'
    });
    await LocalNotifications.createChannel({
      id: PRICE_CHANNEL_ID,
      name: resolveNotificationCopy('priceNotificationChannelName', 'Price Alerts'),
      description: resolveNotificationCopy(
        'priceNotificationChannelDescription',
        'Token price threshold and movement alerts'
      ),
      importance: IMPORTANCE_HIGH,
      visibility: 0,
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
      visibility: 0,
      vibration: true,
      sound: 'default'
    });
    await LocalNotifications.createChannel({
      id: PERPS_URGENT_CHANNEL_ID,
      name: resolveNotificationCopy('perpsUrgentNotificationChannelName', 'Urgent Position Alerts'),
      description: resolveNotificationCopy(
        'perpsUrgentNotificationChannelDescription',
        'Urgent margin health and liquidation proximity alerts'
      ),
      importance: IMPORTANCE_HIGH,
      visibility: 0,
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
      visibility: 0,
      vibration: true,
      sound: 'default'
    });
    if (isRewardsUiEnabled()) {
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
    }
  } /* c8 ignore next 2 -- Capacitor plugin error, mobile-only */ catch (error) {
    console.error('[NativeNotifications] Error creating channel:', error);
  }
}

/**
 * Request notification permission explicitly from user-triggered settings / alert setup flows.
 */
export async function requestNotificationPermission(): Promise<boolean> {
  if (!isMobile()) return false;

  try {
    const pushAlerts = getAvailablePushAlerts();
    if (pushAlerts) {
      const checked = await pushAlerts.checkPermissions();
      if (checked.display === 'granted') return true;
      const req = await pushAlerts.requestPermissions();
      return req.display === 'granted';
    }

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

export async function registerForMobilePushToken(): Promise<PushAlertsTokenResult> {
  if (!isMobile()) {
    return { token: null, supported: false, reason: 'Not running on mobile' };
  }
  const pushAlerts = getAvailablePushAlerts();
  if (!pushAlerts) {
    return { token: null, supported: false, reason: 'PushAlerts native plugin unavailable' };
  }
  try {
    const result = await pushAlerts.registerForPush();
    if (result?.token) {
      recordMobilePushToken(result.token);
    }
    return result;
  } catch (error) {
    return {
      token: null,
      supported: false,
      reason: error instanceof Error ? error.message : 'Push token registration failed'
    };
  }
}

export async function setMobileAlertsBadge(count: number): Promise<void> {
  if (!isMobile()) return;
  const pushAlerts = getAvailablePushAlerts();
  if (!pushAlerts) return;
  try {
    await pushAlerts.setBadgeCount({ count: Math.max(0, Math.trunc(count)) });
  } catch {
    // Non-fatal badge failure
  }
}

async function clearScheduledAndroidFallbackAlerts(): Promise<void> {
  const { notifications } = await LocalNotifications.getPending();
  const alerts = notifications.filter(
    ({ extra }) => isRecord(extra) && typeof extra.type === 'string' && CAPACITOR_ALERT_TYPES.has(extra.type)
  );
  if (alerts.length) await LocalNotifications.cancel({ notifications: alerts.map(({ id }) => ({ id })) });
}

export async function clearMobileAlertsForWalletReset(): Promise<boolean> {
  if (!isMobile()) return true;
  const pushAlerts = getAvailablePushAlerts();
  const results = await Promise.allSettled([
    Promise.resolve().then(() => pushAlerts?.clearDeliveredAlerts({ forWalletReset: true })),
    isAndroid() ? clearScheduledAndroidFallbackAlerts() : undefined
  ]);
  return pushAlerts !== null && results.every(result => result.status === 'fulfilled');
}

export async function showMobileAlertNotification(
  payload: PlatformNotificationPayload,
  canDeliver?: () => boolean
): Promise<void> {
  if (!isMobile() || payload.silent || canDeliver?.() === false) return;
  const safeRoute = sanitizeAlertRoute(payload.route);
  const safePrimaryRoute = payload.primaryAction?.route ? sanitizeAlertRoute(payload.primaryAction.route) : safeRoute;
  const ruleMatch = findRuleScopeAndId(payload.alertId);

  const pushAlerts = getAvailablePushAlerts();
  if (pushAlerts) {
    try {
      const result = await pushAlerts.showLocalAlert({
        notificationId: payload.notificationId,
        title: payload.title,
        body: payload.body,
        route: safeRoute,
        primaryRoute: safePrimaryRoute,
        primaryLabel: payload.primaryAction?.fallbackLabel,
        channelId: payload.channelId,
        severity: payload.severity,
        alertId: payload.alertId,
        ruleId: payload.ruleId ?? ruleMatch.ruleId,
        category: payload.category,
        kind: payload.kind,
        silent: payload.silent
      });
      if (result?.failure === 'post_failed') {
        console.warn('[NativeNotifications] Android notification posting failed');
      }
      return;
    } catch (error) {
      console.warn('[NativeNotifications] PushAlerts.showLocalAlert failed, falling back:', error);
    }
  }

  if (canDeliver?.() === false) return;
  try {
    await LocalNotifications.schedule({
      notifications: [
        {
          id: payload.notificationId,
          title: payload.title,
          body: payload.body,
          schedule: { at: new Date(Date.now() + 100) },
          autoCancel: true,
          channelId: payload.channelId,
          extra: {
            type: `${payload.category}_alert`,
            alertId: payload.alertId,
            ...((payload.ruleId ?? ruleMatch.ruleId) ? { ruleId: payload.ruleId ?? ruleMatch.ruleId } : {}),
            navigateTo: safeRoute
          }
        }
      ]
    });
  } catch (error) {
    console.error('[NativeNotifications] Error showing mobile alert notification:', error);
  }
}

/**
 * Show a native notification for receiving a note.
 * This appears above native webviews and other overlays.
 */
export async function showNoteReceivedNotification(title: string, body: string): Promise<void> {
  if (!isMobile()) return;

  try {
    hapticSuccess();
    await LocalNotifications.cancel({ notifications: [{ id: NOTE_RECEIVED_NOTIFICATION_ID }] });

    await LocalNotifications.schedule({
      notifications: [
        {
          id: NOTE_RECEIVED_NOTIFICATION_ID,
          title,
          body,
          schedule: { at: new Date(Date.now() + 100) },
          autoCancel: true,
          channelId: NOTE_CHANNEL_ID,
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
  const sanitized = sanitizeAlertRoute(route);
  const safeRoute = route.startsWith('/perps') && sanitized.startsWith('/perps') ? sanitized : '/perps';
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
  const sanitized = sanitizeAlertRoute(route);
  const safeRoute =
    route.startsWith('/predictions') && sanitized.startsWith('/predictions') ? sanitized : '/predictions';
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

const REWARDS_NOTIFICATION_ROUTES = new Set([
  '/rewards',
  '/rewards/overview',
  '/rewards/quests',
  '/rewards/tiers',
  '/rewards/badges'
]);

function sanitizeRewardsNotificationRoute(route: unknown): string {
  const safe = typeof route === 'string' && REWARDS_NOTIFICATION_ROUTES.has(route) ? route : '/rewards';
  if (!isRewardsUiEnabled()) {
    return safe === '/rewards/badges' ? '/me/badges' : '/me';
  }
  return safe;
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
  if (!isMobile() || !isRewardsUiEnabled()) return false;
  const safeRoute = sanitizeRewardsNotificationRoute(route);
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

async function closeDappBrowserIfOpen(): Promise<void> {
  const isDappBrowserOpen = useWalletStore.getState().isDappBrowserOpen;
  if (!isDappBrowserOpen) return;
  try {
    await InAppBrowser.closeAll();
  } /* c8 ignore next 2 -- InAppBrowser plugin error, mobile-only */ catch (e) {
    console.warn('[NativeNotifications] Error closing InAppBrowser:', e);
  }
}

export async function handlePushAlertsActionEvent(event: PushAlertsNativeAction): Promise<void> {
  if (isIOS() && event.type === 'navigate' && event.category === 'rewards_alert') {
    await closeDappBrowserIfOpen();
    const route = sanitizeRewardsNotificationRoute(event.route);
    runWhenMobileNavigationReady(() => navigate(route));
    return;
  }

  const receivedAt = Date.now();
  const store = useAlertsStore.getState();
  if (!store.hydrated) {
    await store.hydrate();
  }
  if (event.type === 'snooze') {
    const { tappedAtMs } = event;
    const nativeTap =
      tappedAtMs !== undefined && Number.isSafeInteger(tappedAtMs) && tappedAtMs > 0
        ? Math.min(tappedAtMs, receivedAt)
        : undefined;
    if (event.alertId) {
      const target = resolveOsSnoozeTarget(event.alertId, event.ruleId);
      const ruleId = target.ruleId ?? event.ruleId;
      await settlePendingOsSnoozes({
        eventId: event.alertId,
        tappedAt: nativeTap ?? receivedAt,
        ...(target.scope ? { scope: target.scope } : {}),
        ...(ruleId ? { ruleId } : {})
      });
      return;
    }
    const match = findRuleScopeAndId(undefined, event.ruleId);
    const now = Date.now();
    const remainingMs = (nativeTap ?? now) + ALERT_DEFAULT_SNOOZE_MS - now;
    if (match.ruleId && remainingMs > 0) {
      useAlertsStore.getState().snoozeRule(match.scope, match.ruleId, remainingMs, now);
    }
    return;
  }

  await closeDappBrowserIfOpen();
  const safeRoute = sanitizeAlertRoute(event.route);
  runWhenMobileNavigationReady(() => {
    void handleAlertNotificationTap({
      route: safeRoute,
      alertId: event.alertId,
      onNavigate: dest => navigate(dest)
    });
  });
}

/**
 * Set up listeners for notification taps and native PushAlerts actions.
 */
export function setupNotificationTapListener(): Promise<void> {
  if (!isMobile()) return Promise.resolve();

  listenerSetupInFlight ??= Promise.resolve()
    .then(attachNotificationListeners)
    .finally(() => {
      listenerSetupInFlight = null;
    });
  return listenerSetupInFlight;
}

async function attachNotificationListeners(): Promise<void> {
  if (!localTapListenerRegistered) {
    try {
      await LocalNotifications.addListener('localNotificationActionPerformed', async action => {
        console.log('[NativeNotifications] Notification tapped:', action);

        const extra = action.notification.extra as { type?: string; navigateTo?: string; alertId?: string } | undefined;
        if (extra?.type === 'note_received' && incomingNoteTapHandler?.() === true) return;
        if (extra?.navigateTo) {
          if (extra.type !== 'note_received' && typeof extra.alertId === 'string' && extra.alertId) {
            await handlePushAlertsActionEvent({ type: 'navigate', route: extra.navigateTo, alertId: extra.alertId });
            return;
          }
          await closeDappBrowserIfOpen();

          const rawTarget = extra.type === 'note_received' ? ACTIVITY_PENDING_PATH : extra.navigateTo;
          const safeTarget =
            extra.type === 'rewards_alert'
              ? sanitizeRewardsNotificationRoute(rawTarget)
              : sanitizeAlertRoute(rawTarget);

          runWhenMobileNavigationReady(() => {
            navigate(safeTarget);
          });
        }
      });
      localTapListenerRegistered = true;
    } catch (error) {
      console.error('[NativeNotifications] Error setting up tap listener:', error);
    }
  }

  const pushAlerts = getAvailablePushAlerts();
  if (!pushAlerts) return;

  try {
    if (!pushActionListenerHandle) {
      pushActionListenerHandle = await pushAlerts.addListener('alertAction', event => {
        void handlePushAlertsActionEvent(event);
      });
    }
    if (!pendingActionsDrained) {
      const pending = await pushAlerts.consumePendingAction();
      pendingActionsDrained = true;
      for (const action of pending.actions ?? []) {
        await handlePushAlertsActionEvent(action);
      }
    }
  } catch (error) {
    console.warn('[NativeNotifications] Error setting up PushAlerts action listener:', error);
  }

  if (!pushTokenListenerHandle) {
    try {
      pushTokenListenerHandle = await pushAlerts.addListener('pushTokenRefresh', event => {
        recordMobilePushToken(event?.token);
      });
    } catch (error) {
      console.warn('[NativeNotifications] Error setting up PushAlerts token listener:', error);
    }
  }
}

export function registerMobileAlertsBridge(): void {
  if (!isMobile() || bridgeRegistered) return;
  bridgeRegistered = true;
  registerUnreadBadgeUpdater(count => {
    void setMobileAlertsBadge(count);
  });
  registerPlatformNotificationSink(showMobileAlertNotification);
}

/**
 * Initialize native notifications without prompting at boot:
 * registers the alerts sink, creates private notification channels, and attaches tap listeners.
 */
export async function initNativeNotifications(): Promise<void> {
  if (!isMobile()) return;

  registerMobileAlertsBridge();
  await createNotificationChannel();
  await setupNotificationTapListener();
}
