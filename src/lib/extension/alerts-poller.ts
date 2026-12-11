import browser from 'webextension-polyfill';

import {
  accountRefForPublicKey,
  decryptRemoteAlertPayload,
  isRemoteAlertsEligible,
  isRemoteInboxContinuation,
  normalizeAlertsEndpoint,
  readRemoteInboxPages,
  resolveAlertsApiUrl,
  setAlertsVaultSigner,
  sharedAlertsApiClient,
  type AlertsVaultSigner,
  type RemoteAlertsEligibilityInput
} from 'lib/alerts/api-client';
import { ALERTS_EXTENSION_POLLER_STATE_KEY, ALERT_DEFAULT_SNOOZE_MS } from 'lib/alerts/constants';
import { bindMarginAlertRoute, sanitizeAlertRoute } from 'lib/alerts/deep-link';
import {
  cacheAccountScopeRefs,
  notifyIngestedAlertEvent,
  registerPlatformNotificationSink,
  registerUnreadBadgeUpdater,
  resetOsSnoozeClaimsForTests,
  settlePendingOsSnoozes,
  stageRemoteInboxItem,
  waitForOsSnoozeClaims,
  type PlatformNotificationPayload
} from 'lib/alerts/dispatcher';
import { setPendingAlertDeepLink } from 'lib/alerts/pending-deep-link';
import {
  buildAlertScopeKey,
  ensureAlertsStorageListener,
  flushAlertsPersistence,
  inCurrentAlertsStorageTurn,
  persistAlertsInboxForAcknowledgement,
  selectUnreadAlertCount,
  selectUrgentUnreadCount,
  useAlertsStore,
  type AlertsRemoteSyncState,
  type InboxAckExpectation
} from 'lib/alerts/store';
import { registerAlertsLockListener } from 'lib/miden/back/actions';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';

export const EXTENSION_ALERTS_ALARM_NAME = 'miden-alerts-poll';
const MAX_STORED_TARGETS = 50;
const INBOX_CONTINUATION_KEY = `${ALERTS_EXTENSION_POLLER_STATE_KEY}:inbox`;

export interface StoredNotificationTarget {
  notificationId: string;
  route: string;
  primaryActionRoute?: string;
  ruleId?: string;
  ruleArmRev?: number;
  alertId?: string;
  accountPublicKey?: string;
  network: string;
  createdAt: number;
}

const memoryTargets = new Map<string, StoredNotificationTarget>();
let bridgeRegistered = false;

export function buildExtensionNotificationId(
  payload: Pick<PlatformNotificationPayload, 'alertId' | 'notificationId'>
): string {
  return `miden-alert-${payload.alertId || payload.notificationId}`;
}

async function readPersistedTargets(): Promise<StoredNotificationTarget[]> {
  try {
    const res = await getStorageProvider().get([ALERTS_EXTENSION_POLLER_STATE_KEY]);
    const raw = res?.[ALERTS_EXTENSION_POLLER_STATE_KEY] as { targets?: StoredNotificationTarget[] } | undefined;
    return Array.isArray(raw?.targets) ? raw.targets : [];
  } catch {
    return [];
  }
}

async function mutatePersistedTargets(
  mutator: (current: StoredNotificationTarget[]) => StoredNotificationTarget[],
  canWrite?: () => boolean
): Promise<void> {
  await inCurrentAlertsStorageTurn(async () => {
    const existing = await readPersistedTargets();
    if (canWrite && !canWrite()) return;
    const next = mutator(existing).slice(-MAX_STORED_TARGETS);
    memoryTargets.clear();
    for (const item of next) {
      memoryTargets.set(item.notificationId, item);
    }
    try {
      await getStorageProvider().set({ [ALERTS_EXTENSION_POLLER_STATE_KEY]: { targets: next } });
    } catch {
      // Non-fatal persistence failure
    }
  }).catch(() => {});
}

export async function saveNotificationTarget(
  target: StoredNotificationTarget,
  canWrite?: () => boolean
): Promise<void> {
  await mutatePersistedTargets(existing => {
    const filtered = existing.filter(item => item.notificationId !== target.notificationId);
    filtered.push(target);
    return filtered;
  }, canWrite);
}

export async function loadNotificationTarget(notificationId: string): Promise<StoredNotificationTarget | null> {
  const inMem = memoryTargets.get(notificationId);
  if (inMem) return inMem;
  const persisted = await readPersistedTargets();
  for (const entry of persisted) {
    memoryTargets.set(entry.notificationId, entry);
  }
  return persisted.find(item => item.notificationId === notificationId) ?? null;
}

export function getSyncMemoryNotificationTarget(notificationId: string): StoredNotificationTarget | null {
  return memoryTargets.get(notificationId) ?? null;
}

export async function clearNotificationTarget(notificationId: string): Promise<void> {
  memoryTargets.delete(notificationId);
  await mutatePersistedTargets(existing => existing.filter(item => item.notificationId !== notificationId));
}

export function updateExtensionToolbarBadge(unreadCount: number, hasUrgent: boolean): void {
  const badgeApi = (
    globalThis as {
      chrome?: {
        action?: {
          setBadgeText?: (d: { text: string }) => Promise<void> | void;
          setBadgeBackgroundColor?: (d: { color: string }) => Promise<void> | void;
          setBadgeTextColor?: (d: { color: string }) => Promise<void> | void;
        };
        browserAction?: {
          setBadgeText?: (d: { text: string }) => void;
          setBadgeBackgroundColor?: (d: { color: string }) => void;
        };
      };
    }
  ).chrome;
  const action = badgeApi?.action ?? badgeApi?.browserAction;
  if (!action?.setBadgeText) return;
  const text = unreadCount > 0 ? (unreadCount > 99 ? '99+' : String(unreadCount)) : '';
  try {
    void action.setBadgeText({ text });
    void action.setBadgeBackgroundColor?.({ color: hasUrgent ? '#DC2626' : '#F59E0B' });
    if (badgeApi?.action?.setBadgeTextColor) {
      void badgeApi.action.setBadgeTextColor({ color: '#FFFFFF' });
    }
  } catch {
    // Ignore unsupported badge calls in tests/older runtimes
  }
}

export async function syncExtensionBadgeFromStore(accountPublicKey?: string): Promise<void> {
  const store = useAlertsStore.getState();
  if (!store.hydrated) {
    await store.hydrate();
  }
  const latest = useAlertsStore.getState();
  const network = getEffectiveNetworkName();
  const activeAccount =
    accountPublicKey ??
    (latest.preferences.remotePushOptIn && latest.remoteSyncState.profileRegistered
      ? latest.remoteSyncState.registeredAccountPublicKey
      : undefined);
  if (activeAccount) {
    const scope = buildAlertScopeKey(activeAccount, network);
    updateExtensionToolbarBadge(selectUnreadAlertCount(latest, scope), selectUrgentUnreadCount(latest, scope) > 0);
    return;
  }

  const networkSuffix = `:${network}`;
  const scopes = Object.keys(latest.inboxByScope).filter(scope => scope.endsWith(networkSuffix));
  const unreadCount = scopes.reduce((total, scope) => total + selectUnreadAlertCount(latest, scope), 0);
  const hasUrgent = scopes.some(scope => selectUrgentUnreadCount(latest, scope) > 0);
  updateExtensionToolbarBadge(unreadCount, hasUrgent);
}

async function createChromeOrBrowserNotification(
  api: { chrome?: typeof chrome },
  notificationId: string,
  options: chrome.notifications.NotificationCreateOptions
): Promise<void> {
  const chromeNotif = api.chrome?.notifications;
  if (chromeNotif?.create) {
    await new Promise<void>((resolve, reject) => {
      chromeNotif.create(notificationId, options, () => {
        const lastError = (globalThis as { chrome?: { runtime?: { lastError?: { message?: string } } } }).chrome
          ?.runtime?.lastError;
        if (lastError) {
          reject(new Error(lastError.message || 'chrome.notifications.create failed'));
          return;
        }
        resolve();
      });
    });
    return;
  }

  const browserNotif = browser.notifications as unknown as
    | { create?: (id: string, opts: unknown) => Promise<string> }
    | undefined;
  if (browserNotif?.create) {
    await browserNotif.create(notificationId, options);
  }
}

export async function showExtensionRichAlertNotification(
  payload: PlatformNotificationPayload,
  canDeliver?: () => boolean
): Promise<string | null> {
  if (payload.silent || (canDeliver && !canDeliver())) return null;
  const notificationId = buildExtensionNotificationId(payload);
  await saveNotificationTarget(
    {
      notificationId,
      route: sanitizeAlertRoute(payload.route),
      ...(payload.primaryAction?.route ? { primaryActionRoute: sanitizeAlertRoute(payload.primaryAction.route) } : {}),
      ...(payload.ruleId ? { ruleId: payload.ruleId } : {}),
      ...(payload.ruleArmRev === undefined ? {} : { ruleArmRev: payload.ruleArmRev }),
      alertId: payload.alertId,
      accountPublicKey: payload.accountPublicKey,
      network: payload.network,
      createdAt: Date.now()
    },
    canDeliver
  );
  if (canDeliver && !canDeliver()) {
    await clearNotificationTarget(notificationId);
    return null;
  }

  const api = globalThis as { chrome?: typeof chrome };
  const iconUrl =
    typeof browser.runtime?.getURL === 'function'
      ? browser.runtime.getURL('misc/logo-white-bg-128.png')
      : 'misc/logo-white-bg-128.png';

  const buttons =
    process.env.TARGET_BROWSER !== 'firefox' && process.env.TARGET_BROWSER !== 'safari'
      ? [{ title: payload.primaryAction?.fallbackLabel || 'Open' }, { title: 'Snooze 24h' }]
      : undefined;

  const options: chrome.notifications.NotificationCreateOptions = {
    type: 'basic',
    iconUrl,
    title: payload.title,
    message: payload.body,
    priority: payload.severity === 'urgent' ? 2 : 1,
    requireInteraction: payload.severity === 'urgent',
    ...(buttons ? { buttons } : {})
  };

  try {
    await createChromeOrBrowserNotification(api, notificationId, options);
  } catch {
    const minimal: chrome.notifications.NotificationCreateOptions = {
      type: 'basic',
      iconUrl,
      title: payload.title,
      message: payload.body
    };
    try {
      if (canDeliver && !canDeliver()) return null;
      await createChromeOrBrowserNotification(api, notificationId, minimal);
    } catch {
      // Non-fatal browser notification error
    }
  }
  return notificationId;
}

export function registerExtensionAlertsBridge(): void {
  if (bridgeRegistered) return;
  bridgeRegistered = true;
  registerAlertsLockListener(() => {
    memoryTargets.clear();
    sharedAlertsApiClient.clearSession();
  });
  registerUnreadBadgeUpdater((count, urgent) => updateExtensionToolbarBadge(count, urgent));
  registerPlatformNotificationSink(async (payload, canDeliver) => {
    await showExtensionRichAlertNotification(payload, canDeliver);
  });
}

/** Creates an AlertsVaultSigner backed directly by background Actions (MV3 service-worker realm). */
export function createBackgroundActionsAlertsVaultSigner(): AlertsVaultSigner {
  return {
    async getPublicKey() {
      const { getAlertsPublicKey } = await import('lib/miden/back/actions');
      return getAlertsPublicKey();
    },
    async signLogin(message: string) {
      const { signAlertsLogin } = await import('lib/miden/back/actions');
      return signAlertsLogin(message);
    },
    async getE2eePublicKey() {
      const { getAlertsE2eePublicKey } = await import('lib/miden/back/actions');
      return getAlertsE2eePublicKey();
    },
    async decryptEnvelope(envelopeB64Url, context) {
      const { decryptAlertEnvelope } = await import('lib/miden/back/actions');
      return decryptAlertEnvelope(envelopeB64Url, context);
    }
  };
}

/** Installs the direct Actions signer for MV3 service-worker background callers. */
export function installExtensionBackgroundAlertsSigner(): void {
  setAlertsVaultSigner(createBackgroundActionsAlertsVaultSigner());
}

export async function setupExtensionAlertsPoller(): Promise<void> {
  installExtensionBackgroundAlertsSigner();
  registerExtensionAlertsBridge();
  await syncExtensionBadgeFromStore();
  try {
    const existing = await browser.alarms?.get?.(EXTENSION_ALERTS_ALARM_NAME);
    if (!existing && browser.alarms?.create) {
      browser.alarms.create(EXTENSION_ALERTS_ALARM_NAME, { periodInMinutes: 1 });
    }
  } catch {
    // Alarms unavailable in stripped test environments
  }
}

function refreshBadgeForScope(scope: string): void {
  const latest = useAlertsStore.getState();
  updateExtensionToolbarBadge(selectUnreadAlertCount(latest, scope), selectUrgentUnreadCount(latest, scope) > 0);
}

export async function resolveExtensionAlertClickRoute(notificationId: string): Promise<string> {
  const target = await loadNotificationTarget(notificationId);
  await clearNotificationTarget(notificationId);
  if (target) {
    const store = useAlertsStore.getState();
    if (!store.hydrated) {
      await store.hydrate();
    }
    const safeRoute = bindMarginAlertRoute(target.route, target.alertId);
    const scope = buildAlertScopeKey(target.accountPublicKey, target.network);
    if (target.alertId) {
      useAlertsStore.getState().markInboxRead(scope, target.alertId);
      await flushAlertsPersistence();
      refreshBadgeForScope(scope);
    }
    if (safeRoute !== '/') {
      await setPendingAlertDeepLink({
        route: safeRoute,
        accountPublicKey: target.accountPublicKey,
        alertId: target.alertId
      });
    }
    return safeRoute;
  }
  return '/alerts';
}

export async function handleExtensionNotificationButtonClick(
  notificationId: string,
  buttonIndex: number
): Promise<string | null> {
  const tappedAt = Date.now();
  const target = await loadNotificationTarget(notificationId);
  try {
    await browser.notifications?.clear?.(notificationId);
  } catch {
    // Ignore clear error
  }
  await clearNotificationTarget(notificationId);
  if (!target) return null;

  const store = useAlertsStore.getState();
  if (!store.hydrated) {
    await store.hydrate();
  }
  const scope = buildAlertScopeKey(target.accountPublicKey, target.network);

  if (buttonIndex === 1) {
    if (target.alertId) {
      await settlePendingOsSnoozes({
        eventId: target.alertId,
        tappedAt,
        ...(target.accountPublicKey ? { scope } : {}),
        ...(target.ruleId ? { ruleId: target.ruleId } : {})
      });
    } else if (target.ruleId) {
      useAlertsStore.getState().snoozeRule(scope, target.ruleId, ALERT_DEFAULT_SNOOZE_MS);
    }
    if (target.alertId) {
      useAlertsStore.getState().markInboxRead(scope, target.alertId);
    }
    await flushAlertsPersistence();
    refreshBadgeForScope(scope);
    return null;
  }

  if (target.alertId) {
    useAlertsStore.getState().markInboxRead(scope, target.alertId);
    await flushAlertsPersistence();
    refreshBadgeForScope(scope);
  }
  const safeRoute = bindMarginAlertRoute(target.primaryActionRoute ?? target.route, target.alertId);
  if (safeRoute !== '/') {
    await setPendingAlertDeepLink({
      route: safeRoute,
      accountPublicKey: target.accountPublicKey,
      alertId: target.alertId
    });
  }
  return safeRoute;
}

const activeInboxPolls = new Map<string, Promise<{ fetched: number }>>();

function extensionPollOrigin(): string {
  const endpoint = resolveAlertsApiUrl(getBridgeConfigSnapshot(), detectPerpsPlatform());
  return endpoint ? normalizeAlertsEndpoint(endpoint) : '';
}

export async function handleExtensionAlertsAlarm(): Promise<{ fetched: number }> {
  installExtensionBackgroundAlertsSigner();
  registerExtensionAlertsBridge();
  ensureAlertsStorageListener();
  const store = useAlertsStore.getState();
  if (!store.hydrated) {
    await store.hydrate();
  }
  const latestStore = useAlertsStore.getState();
  const registration = latestStore.remoteSyncState;
  const network = getEffectiveNetworkName();
  const baseContext = {
    remoteConfig: getBridgeConfigSnapshot(),
    preferences: latestStore.preferences,
    platform: detectPerpsPlatform()
  };
  const endpoint = resolveAlertsApiUrl(baseContext.remoteConfig, baseContext.platform);
  if (!registration.profileRegistered || !registration.deviceId || !endpoint) return { fetched: 0 };
  const origin = normalizeAlertsEndpoint(endpoint);
  if (registration.registeredEndpoint !== origin) return { fetched: 0 };
  const key = JSON.stringify([
    origin,
    registration.deviceId,
    registration.registrationId,
    registration.registeredAccountPublicKey,
    network
  ]);
  const current = activeInboxPolls.get(key);
  if (current) return current;
  const poll = pollExtensionAlertsInbox(registration, network, origin, key, baseContext).finally(() => {
    if (activeInboxPolls.get(key) === poll) activeInboxPolls.delete(key);
  });
  activeInboxPolls.set(key, poll);
  return poll;
}

async function pollExtensionAlertsInbox(
  registration: AlertsRemoteSyncState,
  network: string,
  capturedEndpoint: string,
  binding: string,
  baseContext: RemoteAlertsEligibilityInput
): Promise<{ fetched: number }> {
  const { registeredAccountPublicKey: accountPublicKey, deviceId, registrationId } = registration;
  let fetched = 0;

  try {
    const allowsInbox = () => {
      const current = useAlertsStore.getState();
      const recorded = current.remoteSyncState.registeredEndpoint;
      return (
        extensionPollOrigin() === capturedEndpoint &&
        recorded === capturedEndpoint &&
        current.remoteSyncState.profileRegistered &&
        current.remoteSyncState.registeredAccountPublicKey === accountPublicKey &&
        current.remoteSyncState.deviceId === deviceId &&
        current.remoteSyncState.registrationId === registrationId &&
        getEffectiveNetworkName() === network &&
        isRemoteAlertsEligible({
          ...baseContext,
          remoteConfig: getBridgeConfigSnapshot(),
          preferences: current.preferences
        })
      );
    };
    const context = {
      ...baseContext,
      resolveCurrentPreferences: () => {
        const preferences = useAlertsStore.getState().preferences;
        return allowsInbox() ? preferences : { ...preferences, remotePushOptIn: false };
      }
    };
    if (!allowsInbox()) return { fetched: 0 };

    const storage = getStorageProvider();
    const storedData = await storage.get([INBOX_CONTINUATION_KEY]).catch(() => undefined);
    const stored = storedData?.[INBOX_CONTINUATION_KEY] as { binding?: unknown; continuation?: unknown } | undefined;
    const continuation =
      stored?.binding === binding && isRemoteInboxContinuation(stored.continuation) ? stored.continuation : undefined;
    if (!allowsInbox()) return { fetched: 0 };

    const next = await readRemoteInboxPages(
      before => sharedAlertsApiClient.fetchInbox(context, undefined, before),
      continuation,
      allowsInbox,
      async res => {
        if (res.items.length === 0) return;
        const { profileId } = res;
        const inboxState = useAlertsStore.getState();
        const active = { accountPublicKey, network };
        const scopeRefs = cacheAccountScopeRefs(
          inboxState.rulesByScope,
          inboxState.inboxByScope,
          active,
          accountRefForPublicKey
        );
        const accepted: InboxAckExpectation[] = [];

        for (const rawItem of res.items) {
          let decrypted: Record<string, unknown> | null = null;
          if (rawItem.e2eeEnvelope && profileId && deviceId) {
            decrypted = await decryptRemoteAlertPayload(rawItem.e2eeEnvelope, {
              profileId,
              deviceId,
              eventId: rawItem.id
            });
          }
          if (!allowsInbox()) break;
          const staged = stageRemoteInboxItem(rawItem, decrypted, scopeRefs);
          if (!staged) continue;
          if (staged.notify) {
            await notifyIngestedAlertEvent(staged.item, {
              isPublicMarketAlert: rawItem.category === 'prices' || rawItem.kind === 'prediction_odds',
              canDeliver: allowsInbox
            });
          }
          accepted.push({ scope: staged.scope, expected: staged.item });
        }

        if (accepted.length > 0 && allowsInbox()) {
          const persistedIds = await persistAlertsInboxForAcknowledgement(accepted);
          if (persistedIds.length && allowsInbox()) {
            await sharedAlertsApiClient.ackInbox(context, persistedIds);
          }
          fetched += persistedIds.length;
        }
      }
    );
    if (allowsInbox() && (next || stored !== undefined)) {
      await inCurrentAlertsStorageTurn(async () => {
        if (!allowsInbox()) return;
        if (next) {
          await storage.set({ [INBOX_CONTINUATION_KEY]: { binding, continuation: next } });
        } else {
          await storage.remove([INBOX_CONTINUATION_KEY]);
        }
      }).catch(() => {});
    }
    if (allowsInbox()) await settlePendingOsSnoozes();
    await waitForOsSnoozeClaims();
    return { fetched };
  } catch {
    await waitForOsSnoozeClaims();
    return { fetched };
  }
}

export function resetExtensionAlertsForTests(): void {
  memoryTargets.clear();
  activeInboxPolls.clear();
  bridgeRegistered = false;
  setAlertsVaultSigner(null);
  resetOsSnoozeClaimsForTests();
}
