import isEqual from 'fast-deep-equal';

import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';

import {
  isRemoteAlertsEligible,
  normalizeAlertsEndpoint,
  resolveAlertsApiUrl,
  sharedAlertsApiClient
} from './api-client';
import { ALERT_DEFAULT_SNOOZE_MS, detectLocalTimezone } from './constants';
import { sanitizeAlertRoute } from './deep-link';
import { deterministicNotificationId } from './engine';
import { setPendingAlertDeepLink } from './pending-deep-link';
import { isWithinQuietHours } from './quiet-hours';
import {
  buildAlertScopeKey,
  finishOsSnoozeClaim,
  splitAlertScopeKey,
  syncOsSnoozes,
  useAlertsStore,
  type OsSnoozeEnqueue,
  type OsSnoozeRemoteClaim
} from './store';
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
  e2eeEnvelope?: string;
  originNetwork?: string | null;
  accountRef?: string | null;
  createdAt?: number;
  readAt?: number;
}

export interface LocalAccountScope {
  accountPublicKey: string;
  network: string;
}

export function cacheAccountScopeRefs(
  rulesByScope: Record<string, readonly AlertRule[]>,
  inboxByScope: Record<string, readonly AlertInboxItem[]>,
  active: { accountPublicKey?: string; network: string } | undefined,
  accountRefForPublicKey: (accountPublicKey: string) => string
): Map<string, LocalAccountScope> {
  const cache = new Map<string, LocalAccountScope>();
  const hashed = new Map<string, string>();
  const remember = (accountPublicKey: string | undefined, network: string | undefined) => {
    const account = accountPublicKey?.trim();
    const net = network?.trim();
    if (!account || !net) return;
    let ref = hashed.get(account);
    if (!ref) {
      ref = accountRefForPublicKey(account);
      hashed.set(account, ref);
    }
    cache.set(`${ref}:${net}`, { accountPublicKey: account, network: net });
  };
  for (const rules of Object.values(rulesByScope)) {
    for (const rule of rules) remember(rule.accountPublicKey, rule.network);
  }
  for (const items of Object.values(inboxByScope)) {
    for (const item of items) remember(item.accountPublicKey, item.network);
  }
  if (active) remember(active.accountPublicKey, active.network);
  return cache;
}

function resolveRemoteInboxScope(
  raw: { ruleId?: string; originNetwork?: string | null; accountRef?: string | null },
  rulesByScope: Record<string, readonly AlertRule[]>,
  scopeRefs: ReadonlyMap<string, LocalAccountScope>
): { accountPublicKey?: string; network: string } | null {
  const originNetwork = typeof raw.originNetwork === 'string' ? raw.originNetwork.trim() : undefined;
  if (raw.originNetwork != null && !originNetwork) return null;
  if (raw.accountRef != null) {
    const accountRef = typeof raw.accountRef === 'string' ? raw.accountRef.toLowerCase() : '';
    if (!originNetwork || !/^[0-9a-f]{64}$/.test(accountRef)) return null;
    return scopeRefs.get(`${accountRef}:${originNetwork}`) ?? null;
  }
  const ruleId = typeof raw.ruleId === 'string' ? raw.ruleId.trim() : undefined;
  if (!ruleId) return null;

  let match: { accountPublicKey?: string; network: string } | null = null;
  for (const rules of Object.values(rulesByScope)) {
    for (const rule of rules) {
      if (rule.id !== ruleId && rule.remoteRuleId !== ruleId) continue;
      if (originNetwork && rule.network !== originNetwork) continue;
      if (match) return null;
      match = { accountPublicKey: rule.accountPublicKey, network: rule.network };
    }
  }
  return match;
}

/**
 * Merges a fetched/decrypted remote push inbox item into the local Inbox store,
 * enforcing closed route sanitization and updating unread counters.
 */
function buildIngestedRemoteInboxItem(
  raw: RawRemoteInboxEvent,
  decryptedPayload: Record<string, unknown> | null,
  context: { accountPublicKey?: string; network: string }
): AlertInboxItem {
  const decDetailedTitle =
    typeof decryptedPayload?.detailedTitle === 'string' ? decryptedPayload.detailedTitle : undefined;
  const decDetailedBody =
    typeof decryptedPayload?.detailedBody === 'string' ? decryptedPayload.detailedBody : undefined;
  const decRoute = typeof decryptedPayload?.route === 'string' ? decryptedPayload.route : undefined;
  const rawPrimary = (decryptedPayload?.primaryAction ?? raw.primaryAction) as AlertPrimaryAction | undefined;
  const safeRoute = sanitizeAlertRoute(decRoute ?? raw.route ?? '/alerts');
  return {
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
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    ...(typeof raw.readAt === 'number' ? { readAt: raw.readAt } : {})
  };
}

export function ingestRemoteInboxItem(
  raw: RawRemoteInboxEvent,
  decryptedPayload: Record<string, unknown> | null,
  context: { accountPublicKey?: string; network: string }
): AlertInboxItem {
  const scope = buildAlertScopeKey(context.accountPublicKey, context.network);
  const item = buildIngestedRemoteInboxItem(raw, decryptedPayload, context);
  const existing = (useAlertsStore.getState().inboxByScope[scope] ?? []).find(candidate => candidate.id === item.id);
  if (existing) {
    if (!decryptedPayload) {
      settlePendingOsSnoozes();
      return existing;
    }
    const next: AlertInboxItem = {
      ...item,
      ...(Number.isFinite(raw.createdAt) ? {} : { createdAt: existing.createdAt }),
      ...(typeof existing.readAt === 'number' ? { readAt: existing.readAt } : {})
    };
    if (isEqual(existing, next)) {
      settlePendingOsSnoozes();
      return existing;
    }
    useAlertsStore.getState().recordInboxItem(scope, next);
    syncUnreadBadge(scope);
    settlePendingOsSnoozes();
    return next;
  }

  reconcileRemoteOneShotFire(scope, item, raw.createdAt);
  useAlertsStore.getState().recordInboxItem(scope, item);
  syncUnreadBadge(scope);
  settlePendingOsSnoozes();
  return item;
}

export function stageRemoteInboxItem(
  raw: RawRemoteInboxEvent,
  decryptedPayload: Record<string, unknown> | null,
  scopeRefs: ReadonlyMap<string, LocalAccountScope>
): { scope: string; item: AlertInboxItem; notify: boolean } | null {
  if (raw.e2eeEnvelope && !decryptedPayload) return null;
  const rulesByScope = useAlertsStore.getState().rulesByScope;
  const target = resolveRemoteInboxScope(raw, rulesByScope, scopeRefs);
  if (!target) return null;
  const scope = buildAlertScopeKey(target.accountPublicKey, target.network);
  const existed = (useAlertsStore.getState().inboxByScope[scope] ?? []).some(item => item.id === raw.id);
  const item = ingestRemoteInboxItem(raw, decryptedPayload, target);
  return { scope, item, notify: !existed };
}

function legacyOneShotFireIsCurrent(rule: AlertRule, createdAt: number | undefined): boolean {
  return (
    typeof createdAt === 'number' &&
    Number.isFinite(createdAt) &&
    createdAt > Math.max(rule.editedAt ?? 0, rule.reactivatedAt ?? 0, rule.lastTriggeredAt ?? 0)
  );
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

function reconcileRemoteOneShotFire(scope: string, item: AlertInboxItem, eventCreatedAt: number | undefined): void {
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
  } else if (!legacyOneShotFireIsCurrent(matchedRule, eventCreatedAt)) {
    return;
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

const osSnoozeInflight = new Map<string, Promise<void>>();

function remoteSnoozeReady(scope: string): boolean {
  const { accountPublicKey, network } = splitAlertScopeKey(scope);
  if (!accountPublicKey || accountPublicKey === 'anon') return false;
  const state = useAlertsStore.getState();
  const sync = state.remoteSyncState;
  const platform = detectPerpsPlatform();
  const endpoint = resolveAlertsApiUrl(getBridgeConfigSnapshot(), platform);
  if (
    !endpoint ||
    !isRemoteAlertsEligible({
      remoteConfig: getBridgeConfigSnapshot(),
      preferences: state.preferences,
      platform
    })
  ) {
    return false;
  }
  const origin = normalizeAlertsEndpoint(endpoint);
  return (
    sync.profileRegistered === true &&
    typeof sync.deviceId === 'string' &&
    sync.deviceId.length > 0 &&
    typeof sync.registrationId === 'string' &&
    sync.registrationId.length > 0 &&
    sync.registeredEndpoint === origin &&
    sync.registeredAccountPublicKey === accountPublicKey &&
    getEffectiveNetworkName() === network
  );
}

function observeOsSnoozeClaim(claim: OsSnoozeRemoteClaim): 'ok' | 'missing' | 'conflict' {
  const item = useAlertsStore.getState().inboxByScope[claim.scope]?.find(entry => entry.id === claim.eventId);
  if (!item) return 'missing';
  if (item.ruleId !== claim.ruleId || item.ruleArmRev !== claim.ruleArmRev || !(item.createdAt > 0)) return 'conflict';
  return 'ok';
}

function finishObservedClaim(claim: OsSnoozeRemoteClaim, outcome: 'applied' | 'stale' | 'retry'): void {
  const remaining = claim.tappedAt + ALERT_DEFAULT_SNOOZE_MS - Date.now();
  finishOsSnoozeClaim(claim.eventId, claim.claimToken, remaining <= 0 && outcome === 'retry' ? 'stale' : outcome);
}

async function executeOsSnoozeClaim(claim: OsSnoozeRemoteClaim): Promise<void> {
  if (claim.tappedAt + ALERT_DEFAULT_SNOOZE_MS - Date.now() <= 0) {
    finishOsSnoozeClaim(claim.eventId, claim.claimToken, 'stale');
    return;
  }
  if (!remoteSnoozeReady(claim.scope)) {
    finishObservedClaim(claim, 'retry');
    return;
  }
  const seen = observeOsSnoozeClaim(claim);
  if (seen === 'missing') {
    finishObservedClaim(claim, 'retry');
    return;
  }
  if (seen === 'conflict') {
    finishOsSnoozeClaim(claim.eventId, claim.claimToken, 'stale');
    return;
  }
  const durationMs = claim.tappedAt + ALERT_DEFAULT_SNOOZE_MS - Date.now();
  if (durationMs <= 0) {
    finishOsSnoozeClaim(claim.eventId, claim.claimToken, 'stale');
    return;
  }
  try {
    const applied = await sharedAlertsApiClient.snoozeRule(
      {
        remoteConfig: getBridgeConfigSnapshot(),
        preferences: useAlertsStore.getState().preferences,
        platform: detectPerpsPlatform(),
        resolveCurrentPreferences: () => useAlertsStore.getState().preferences,
        resolveCurrentRemoteConfig: () => getBridgeConfigSnapshot()
      },
      claim.ruleId,
      durationMs,
      undefined,
      claim.ruleArmRev
    );
    if (applied) {
      const after = observeOsSnoozeClaim(claim);
      finishOsSnoozeClaim(claim.eventId, claim.claimToken, after === 'conflict' ? 'stale' : 'applied');
      return;
    }
    if (!remoteSnoozeReady(claim.scope) || observeOsSnoozeClaim(claim) === 'missing') {
      finishObservedClaim(claim, 'retry');
      return;
    }
    finishOsSnoozeClaim(claim.eventId, claim.claimToken, 'stale');
  } catch {
    finishObservedClaim(claim, 'retry');
  }
}

function beginOsSnoozeClaims(claims: readonly OsSnoozeRemoteClaim[]): void {
  for (const claim of claims) {
    if (osSnoozeInflight.has(claim.eventId)) continue;
    const sentinel = Promise.resolve();
    osSnoozeInflight.set(claim.eventId, sentinel);
    const task = executeOsSnoozeClaim(claim).finally(() => {
      if (osSnoozeInflight.get(claim.eventId) === task) osSnoozeInflight.delete(claim.eventId);
    });
    if (osSnoozeInflight.get(claim.eventId) === sentinel) osSnoozeInflight.set(claim.eventId, task);
  }
}

/** Records an OS Snooze and starts any claim that the stored event can already satisfy. */
export function performOsSnoozeAction(enqueue: OsSnoozeEnqueue): void {
  beginOsSnoozeClaims(syncOsSnoozes(enqueue));
}

export function settlePendingOsSnoozes(): void {
  beginOsSnoozeClaims(syncOsSnoozes());
}

export function waitForOsSnoozeClaims(): Promise<void> {
  return Promise.all([...osSnoozeInflight.values()]).then(() => undefined);
}

export function resetOsSnoozeClaimsForTests(): void {
  osSnoozeInflight.clear();
}
