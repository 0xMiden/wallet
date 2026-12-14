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
import { isDesktop } from 'lib/platform';
import { navigate } from 'lib/woozie';

export type DesktopNotificationPermission = 'granted' | 'denied' | 'prompt' | 'unsupported';

export interface DesktopNavigatePayload {
  route?: string;
  alertId?: string;
  ruleId?: string;
  category?: string;
}

export interface DesktopSnoozePayload {
  alertId?: string;
  ruleId?: string;
  category?: string;
}

let bridgeInitialized = false;
const activeUnlistens: Array<() => void> = [];

function findInboxMatch(alertId?: string) {
  if (!alertId) return null;
  const entries = Object.entries(useAlertsStore.getState().inboxByScope);
  for (const [scopeKey, list] of entries) {
    const item = list.find(entry => entry.id === alertId);
    if (item) {
      return { scopeKey, ruleId: item.ruleId, ruleArmRev: item.ruleArmRev, createdAt: item.createdAt };
    }
  }
  return null;
}

function findRuleScope(ruleId: string): string | null {
  const entries = Object.entries(useAlertsStore.getState().rulesByScope);
  for (const [scopeKey, rules] of entries) {
    if (rules.some(rule => rule.id === ruleId)) {
      return scopeKey;
    }
  }
  return null;
}
export async function getDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  if (!isDesktop()) return 'denied';
  return 'unsupported';
}

export async function requestDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  if (!isDesktop()) return 'denied';
  return 'unsupported';
}

export async function showDesktopAlertNotification(
  payload: PlatformNotificationPayload,
  canDeliver?: () => boolean
): Promise<void> {
  if (!isDesktop() || payload.silent) return;
  const { invoke } = await import('@tauri-apps/api/core');
  if (canDeliver?.() === false) return;
  await invoke('alerts_show_notification', {
    payload: {
      notificationId: payload.notificationId,
      title: payload.title,
      body: payload.body,
      route: sanitizeAlertRoute(payload.route),
      primaryRoute: payload.primaryAction?.route ? sanitizeAlertRoute(payload.primaryAction.route) : undefined,
      primaryLabel: payload.primaryAction?.fallbackLabel,
      alertId: payload.alertId,
      ruleId: payload.ruleId ?? findInboxMatch(payload.alertId)?.ruleId,
      category: payload.category,
      severity: payload.severity,
      silent: payload.silent
    }
  });
}

export async function setDesktopAlertsBadge(count: number): Promise<void> {
  if (!isDesktop()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('alerts_set_badge', { count: Math.max(0, Math.trunc(count)) });
  } catch {
    // Non-fatal badge failure on unsupported desktop DEs
  }
}

export async function handleDesktopNavigateEvent(event: DesktopNavigatePayload | undefined): Promise<void> {
  const safeRoute = sanitizeAlertRoute(event?.route ?? '/alerts');
  await handleAlertNotificationTap({
    route: safeRoute,
    alertId: event?.alertId,
    onNavigate: dest => navigate(dest)
  });
}

export async function handleDesktopSnoozeEvent(event: DesktopSnoozePayload | undefined): Promise<void> {
  const tappedAt = Date.now();
  if (!event) return;
  const store = useAlertsStore.getState();
  if (!store.hydrated) {
    await store.hydrate();
  }
  if (event.alertId) {
    const target = resolveOsSnoozeTarget(event.alertId, event.ruleId);
    const ruleId = target.ruleId ?? event.ruleId;
    await settlePendingOsSnoozes({
      eventId: event.alertId,
      tappedAt,
      ...(target.scope ? { scope: target.scope } : {}),
      ...(ruleId ? { ruleId } : {})
    });
    return;
  }
  if (!event.ruleId) return;
  const fallbackNetwork = getAlertsRuntimeContext().network || 'mainnet';
  const scope = findRuleScope(event.ruleId) ?? buildAlertScopeKey(null, fallbackNetwork);
  useAlertsStore.getState().snoozeRule(scope, event.ruleId, ALERT_DEFAULT_SNOOZE_MS);
}

export async function initDesktopAlertsBridge(): Promise<void> {
  if (!isDesktop()) return;
  if (bridgeInitialized) return;
  bridgeInitialized = true;

  registerUnreadBadgeUpdater(count => {
    void setDesktopAlertsBadge(count);
  });
  registerPlatformNotificationSink(showDesktopAlertNotification);

  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlistenNavigate = await listen<DesktopNavigatePayload>('alerts:navigate', evt => {
      void handleDesktopNavigateEvent(evt.payload);
    });
    const unlistenSnooze = await listen<DesktopSnoozePayload>('alerts:snooze', evt => {
      void handleDesktopSnoozeEvent(evt.payload);
    });
    activeUnlistens.push(unlistenNavigate, unlistenSnooze);
  } catch (err) {
    console.warn('[DesktopNotifications] Failed to attach Tauri alert listeners:', err);
  }
}

export function resetDesktopAlertsBridgeForTests(): void {
  bridgeInitialized = false;
  while (activeUnlistens.length > 0) {
    const unlisten = activeUnlistens.pop();
    try {
      unlisten?.();
    } catch {
      // Ignore unlisten error
    }
  }
}
