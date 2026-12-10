import { detectLocalTimezone } from './constants';
import { sanitizeAlertRoute } from './deep-link';
import { deterministicNotificationId } from './engine';
import { setPendingAlertDeepLink } from './pending-deep-link';
import { isWithinQuietHours } from './quiet-hours';
import { buildAlertScopeKey, useAlertsStore } from './store';
import type {
  AlertCategory,
  AlertDispatchInput,
  AlertInboxItem,
  AlertPreferences,
  AlertPrimaryAction,
  AlertRule,
  AlertSeverity
} from './types';

export interface PlatformNotificationPayload {
  notificationId: number;
  title: string;
  body: string;
  route: string;
  category: AlertCategory;
  severity: AlertSeverity;
  channelId: string;
  primaryAction?: AlertPrimaryAction;
  alertId: string;
  ruleId?: string;
  ruleArmRev?: number;
  accountPublicKey?: string;
  network: string;
  silent: boolean;
}

export type PlatformNotificationSink = (
  payload: PlatformNotificationPayload,
  canDeliver?: () => boolean
) => Promise<void> | void;

export interface DispatchAlertResult {
  status: 'dispatched' | 'inbox_only_quiet' | 'suppressed_disabled' | 'suppressed_cooldown';
  item?: AlertInboxItem;
  escalated?: boolean;
}

const SENSITIVE_OS_PATTERN =
  /(?:\$\s*\d|\b\d+(?:[.,]\d+)?\s*(?:usd|usdc|usdt|eur|btc|eth|sol)\b|\bbalance\b|\bposition\s+size\b|\bpnl\b|\bliq(?:uidation)?\s*price\b|0x[a-f0-9]{12,}|\b(?:mm|mtst|mdev|mlcl)1[a-z0-9]{10,}\b)/i;

let platformSink: PlatformNotificationSink | null = null;
let runtimeAccountPublicKey: string | null = null;
let runtimeNetwork = 'testnet';
let runtimeLocked = false;
let unreadBadgeUpdater: ((count: number, hasUrgent: boolean) => void) | null = null;

export function registerPlatformNotificationSink(sink: PlatformNotificationSink | null): void {
  platformSink = sink;
}

export function hasRegisteredPlatformSink(): boolean {
  return platformSink !== null;
}

export function registerUnreadBadgeUpdater(updater: ((count: number, hasUrgent: boolean) => void) | null): void {
  unreadBadgeUpdater = updater;
}

export function setAlertsRuntimeContext(context: {
  accountPublicKey?: string | null;
  network?: string;
  locked?: boolean;
}): void {
  if ('accountPublicKey' in context) {
    runtimeAccountPublicKey = context.accountPublicKey ?? null;
  }
  if (typeof context.network === 'string' && context.network.trim()) {
    runtimeNetwork = context.network.trim();
  }
  if (typeof context.locked === 'boolean') {
    runtimeLocked = context.locked;
  }
}

export function getAlertsRuntimeContext(): {
  accountPublicKey: string | null;
  network: string;
  locked: boolean;
} {
  return {
    accountPublicKey: runtimeAccountPublicKey,
    network: runtimeNetwork,
    locked: runtimeLocked
  };
}

export function resolveChannelId(category: AlertCategory, severity: AlertSeverity): string {
  if (category === 'perps') {
    return severity === 'urgent' ? 'miden_perps_urgent' : 'miden_perps_alerts';
  }
  if (category === 'predictions') return 'miden_predictions_alerts';
  if (category === 'prices') return 'miden_price_alerts';
  return 'miden_notes';
}

/**
 * Defense-in-depth copy selector for OS banners / lockscreens:
 * - Default `'private'` mode strictly returns redacted copy.
 * - Even in `'rich'` mode, private position/note alerts OR strings matching financial/address
 *   patterns are downgraded to redacted lockscreen copy.
 */
export function selectOsNotificationCopy(
  input: Pick<
    AlertDispatchInput,
    'redactedTitle' | 'redactedBody' | 'detailedTitle' | 'detailedBody' | 'isPublicMarketAlert'
  >,
  preferences: Pick<AlertPreferences, 'privacyMode'>
): { title: string; body: string } {
  if (preferences.privacyMode !== 'rich' || !input.isPublicMarketAlert) {
    return { title: input.redactedTitle, body: input.redactedBody };
  }
  if (SENSITIVE_OS_PATTERN.test(input.detailedTitle) || SENSITIVE_OS_PATTERN.test(input.detailedBody)) {
    return { title: input.redactedTitle, body: input.redactedBody };
  }
  return { title: input.detailedTitle, body: input.detailedBody };
}

function makeInboxId(entityKey: string, nowMs: number): string {
  const rand = Math.random().toString(36).slice(2, 7);
  return `alrt_${deterministicNotificationId(entityKey)}_${nowMs.toString(36)}_${rand}`;
}

export function isOsDeliverySuppressed(
  preferences: AlertPreferences,
  severity: AlertSeverity,
  bypassQuietHours: boolean | undefined,
  nowMs: number
): boolean {
  if (preferences.focusMuteUntilMs !== null && nowMs < preferences.focusMuteUntilMs) {
    const urgentOverride = severity === 'urgent' && (bypassQuietHours || preferences.quietHours.allowUrgent);
    if (!urgentOverride) return true;
  }
  const quiet = {
    ...preferences.quietHours,
    timezone: preferences.quietHours.timezone || detectLocalTimezone()
  };
  if (isWithinQuietHours(quiet, nowMs)) {
    const urgentOverride = severity === 'urgent' && (bypassQuietHours || quiet.allowUrgent);
    if (!urgentOverride) return true;
  }
  return false;
}

function syncUnreadBadge(scope: string): void {
  if (!unreadBadgeUpdater) return;
  const list = useAlertsStore.getState().inboxByScope[scope] ?? [];
  let unread = 0;
  let hasUrgent = false;
  for (const item of list) {
    if (!item.readAt) {
      unread += 1;
      if (item.severity === 'urgent') hasUrgent = true;
    }
  }
  try {
    unreadBadgeUpdater(unread, hasUrgent);
  } catch {
    // Non-fatal UI badge updater failure
  }
}

export async function dispatchAlertEvent(
  input: AlertDispatchInput & { ruleArmRev?: number },
  options?: { nowMs?: number }
): Promise<DispatchAlertResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const store = useAlertsStore.getState();
  const { preferences } = store;

  if (!preferences.enabled || !preferences.categories[input.category]) {
    return { status: 'suppressed_disabled' };
  }

  const cooldownMs = input.cooldownMs ?? 0;
  const dedupResult = store.shouldDispatchAndRecord(
    input.dedupKey,
    input.severity,
    cooldownMs,
    Boolean(input.bypassCooldown),
    nowMs
  );
  if (!dedupResult.allowed) {
    return { status: 'suppressed_cooldown' };
  }

  const accountPublicKey = input.accountPublicKey ?? runtimeAccountPublicKey ?? undefined;
  const network = input.network || runtimeNetwork;
  const scope = buildAlertScopeKey(accountPublicKey, network);
  const notificationId = deterministicNotificationId(input.entityKey);
  const route = sanitizeAlertRoute(input.route);
  const id = makeInboxId(input.entityKey, nowMs);

  const item: AlertInboxItem = {
    id,
    notificationId,
    dedupKey: input.dedupKey,
    ...(input.ruleId ? { ruleId: input.ruleId } : {}),
    ...(input.ruleArmRev === undefined ? {} : { ruleArmRev: input.ruleArmRev }),
    kind: input.kind,
    category: input.category,
    severity: input.severity,
    ...(accountPublicKey ? { accountPublicKey } : {}),
    network,
    redactedTitle: input.redactedTitle,
    redactedBody: input.redactedBody,
    detailedTitle: input.detailedTitle,
    detailedBody: input.detailedBody,
    route,
    ...(input.primaryAction
      ? {
          primaryAction: {
            ...input.primaryAction,
            route: sanitizeAlertRoute(input.primaryAction.route)
          }
        }
      : {}),
    createdAt: nowMs
  };

  store.recordInboxItem(scope, item);
  syncUnreadBadge(scope);

  const suppressed = isOsDeliverySuppressed(
    preferences,
    input.severity,
    input.bypassQuietHours || dedupResult.escalated,
    nowMs
  );
  if (suppressed) {
    return { status: 'inbox_only_quiet', item, escalated: dedupResult.escalated };
  }

  if (platformSink) {
    const osCopy = selectOsNotificationCopy(input, preferences);
    try {
      await platformSink({
        notificationId,
        title: osCopy.title,
        body: osCopy.body,
        route,
        category: input.category,
        severity: input.severity,
        channelId: resolveChannelId(input.category, input.severity),
        primaryAction: item.primaryAction,
        alertId: item.id,
        ...(item.ruleId ? { ruleId: item.ruleId } : {}),
        ...(item.ruleArmRev === undefined ? {} : { ruleArmRev: item.ruleArmRev }),
        accountPublicKey,
        network,
        silent: input.severity === 'silent'
      });
    } catch {
      // Inbox already recorded the event cleanly; OS sink errors must not crash monitors
    }
  }

  return { status: 'dispatched', item, escalated: dedupResult.escalated };
}

/**
 * Fires the OS notification sink for an already-ingested AlertInboxItem (e.g., remote push
 * inbox fetch) without creating a duplicate inbox record or re-running dedup counters.
 */
export async function notifyIngestedAlertEvent(
  item: AlertInboxItem,
  options?: { isPublicMarketAlert?: boolean; bypassQuietHours?: boolean; nowMs?: number; canDeliver?: () => boolean }
): Promise<DispatchAlertResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const store = useAlertsStore.getState();
  const { preferences } = store;

  if (!preferences.enabled || !preferences.categories[item.category]) {
    return { status: 'suppressed_disabled', item };
  }

  const suppressed = isOsDeliverySuppressed(preferences, item.severity, Boolean(options?.bypassQuietHours), nowMs);
  if (suppressed) {
    return { status: 'inbox_only_quiet', item };
  }

  if (platformSink) {
    const osCopy = selectOsNotificationCopy(
      {
        redactedTitle: item.redactedTitle,
        redactedBody: item.redactedBody,
        detailedTitle: item.detailedTitle,
        detailedBody: item.detailedBody,
        isPublicMarketAlert: options?.isPublicMarketAlert
      },
      preferences
    );
    try {
      const payload: PlatformNotificationPayload = {
        notificationId: item.notificationId,
        title: osCopy.title,
        body: osCopy.body,
        route: sanitizeAlertRoute(item.route),
        category: item.category,
        severity: item.severity,
        channelId: resolveChannelId(item.category, item.severity),
        primaryAction: item.primaryAction,
        alertId: item.id,
        ...(item.ruleId ? { ruleId: item.ruleId } : {}),
        ...(item.ruleArmRev === undefined ? {} : { ruleArmRev: item.ruleArmRev }),
        accountPublicKey: item.accountPublicKey,
        network: item.network,
        silent: item.severity === 'silent'
      };
      if (options?.canDeliver) {
        if (options.canDeliver()) await platformSink(payload, options.canDeliver);
      } else {
        await platformSink(payload);
      }
    } catch {
      // Inbox item is already persisted; OS sink failures are non-fatal
    }
  }

  return { status: 'dispatched', item };
}

/**
 * Handles notification taps / actionable button presses consistently across Cold-Start, Locked,
 * and Unlocked states on Extension, Desktop, iOS, and Android.
 */
export async function handleAlertNotificationTap(params: {
  route: unknown;
  accountPublicKey?: string;
  alertId?: string;
  isLocked?: boolean;
  onNavigate?: (route: string) => void;
}): Promise<{ destination: string; deferredUntilUnlock: boolean }> {
  const safeRoute = sanitizeAlertRoute(params.route);
  const locked = params.isLocked ?? runtimeLocked;
  const scope = buildAlertScopeKey(params.accountPublicKey ?? runtimeAccountPublicKey, runtimeNetwork);

  if (params.alertId) {
    useAlertsStore.getState().markInboxRead(scope, params.alertId);
    syncUnreadBadge(scope);
  }

  if (locked) {
    await setPendingAlertDeepLink({
      route: safeRoute,
      ...(params.accountPublicKey ? { accountPublicKey: params.accountPublicKey } : {}),
      ...(params.alertId ? { alertId: params.alertId } : {})
    });
    return { destination: safeRoute, deferredUntilUnlock: true };
  }

  if (safeRoute !== '/' && params.onNavigate) {
    params.onNavigate(safeRoute);
  }
  return { destination: safeRoute, deferredUntilUnlock: false };
}

export interface RawRemoteInboxEvent {
  id: string;
  ruleId?: string;
  ruleArmRev?: number;
  kind: AlertInboxItem['kind'];
  category: AlertInboxItem['category'];
  severity: AlertInboxItem['severity'];
  redactedTitle: string;
  redactedBody: string;
  detailedTitle?: string;
  detailedBody?: string;
  route?: string;
  primaryAction?: AlertPrimaryAction;
  createdAt?: number;
  readAt?: number;
}

/**
 * Merges a fetched/decrypted remote push inbox item into the local Inbox store,
 * enforcing closed route sanitization and updating unread counters.
 */
export function ingestRemoteInboxItem(
  raw: RawRemoteInboxEvent,
  decryptedPayload: Record<string, unknown> | null,
  context: { accountPublicKey?: string; network: string }
): AlertInboxItem {
  const scope = buildAlertScopeKey(context.accountPublicKey, context.network);
  const decDetailedTitle =
    typeof decryptedPayload?.detailedTitle === 'string' ? decryptedPayload.detailedTitle : undefined;
  const decDetailedBody =
    typeof decryptedPayload?.detailedBody === 'string' ? decryptedPayload.detailedBody : undefined;
  const decRoute = typeof decryptedPayload?.route === 'string' ? decryptedPayload.route : undefined;
  const rawPrimary = (decryptedPayload?.primaryAction ?? raw.primaryAction) as AlertPrimaryAction | undefined;

  const safeRoute = sanitizeAlertRoute(decRoute ?? raw.route ?? '/alerts');
  const item: AlertInboxItem = {
    id: raw.id,
    notificationId: deterministicNotificationId(`remote:${raw.id}`),
    dedupKey: `remote:${raw.id}`,
    ...(raw.ruleId ? { ruleId: raw.ruleId } : {}),
    ...(typeof raw.ruleArmRev === 'number' ? { ruleArmRev: raw.ruleArmRev } : {}),
    kind: raw.kind,
    category: raw.category,
    severity: raw.severity,
    ...(context.accountPublicKey ? { accountPublicKey: context.accountPublicKey } : {}),
    network: context.network,
    redactedTitle: raw.redactedTitle || 'Bread Alert',
    redactedBody: raw.redactedBody || 'New alert available.',
    detailedTitle: decDetailedTitle ?? raw.detailedTitle ?? raw.redactedTitle ?? 'Bread Alert',
    detailedBody: decDetailedBody ?? raw.detailedBody ?? raw.redactedBody ?? 'New alert available.',
    route: safeRoute,
    ...(rawPrimary && typeof rawPrimary.id === 'string'
      ? {
          primaryAction: {
            ...rawPrimary,
            route: sanitizeAlertRoute(rawPrimary.route)
          }
        }
      : {}),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    ...(typeof raw.readAt === 'number' ? { readAt: raw.readAt } : {})
  };

  reconcileRemoteOneShotFire(scope, item);
  useAlertsStore.getState().recordInboxItem(scope, item);
  syncUnreadBadge(scope);
  return item;
}

function isOneShotThresholdRule(rule: AlertRule): boolean {
  if (
    rule.kind !== 'spot_price_target' &&
    rule.kind !== 'perps_price_target' &&
    rule.kind !== 'prediction_odds_target'
  ) {
    return false;
  }
  return !Boolean(rule.params.repeat);
}

function reconcileRemoteOneShotFire(scope: string, item: AlertInboxItem): void {
  if (!item.ruleId) return;
  const store = useAlertsStore.getState();
  const alreadyIngested = (store.inboxByScope[scope] ?? []).some(existing => existing.id === item.id);
  if (alreadyIngested) return;
  const matchedRule = (store.rulesByScope[scope] ?? []).find(
    rule => rule.id === item.ruleId || rule.remoteRuleId === item.ruleId
  );
  if (!matchedRule || matchedRule.status !== 'active' || !isOneShotThresholdRule(matchedRule)) {
    return;
  }
  if (item.ruleArmRev !== undefined && matchedRule.armRevision !== undefined) {
    if (item.ruleArmRev !== matchedRule.armRevision) return;
  } else {
    if (typeof matchedRule.reactivatedAt === 'number' && item.createdAt <= matchedRule.reactivatedAt) return;
    if (typeof matchedRule.lastTriggeredAt === 'number' && item.createdAt <= matchedRule.lastTriggeredAt) return;
  }
  store.applyRuleOutcome(
    scope,
    matchedRule,
    {
      status: 'triggered',
      lastTriggeredAt: item.createdAt,
      triggerCount: matchedRule.triggerCount + 1,
      updatedAt: Math.max(matchedRule.updatedAt, item.createdAt)
    },
    false
  );
}
