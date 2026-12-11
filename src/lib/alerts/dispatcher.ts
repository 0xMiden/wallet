import isEqual from 'fast-deep-equal';

import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { ALERT_DEFAULT_SNOOZE_MS, detectLocalTimezone } from './constants';
import { bindMarginAlertRoute, sanitizeAlertRoute } from './deep-link';
import { deterministicNotificationId } from './engine';
import { setPendingAlertDeepLink } from './pending-deep-link';
import { isWithinQuietHours } from './quiet-hours';
import {
  buildAlertScopeKey,
  claimLocalAlertDelivery,
  finishOsSnoozeClaim,
  inCurrentAlertsStorageTurn,
  persistAlertsInboxForAcknowledgement,
  resolveOsSnoozeTarget,
  splitAlertScopeKey,
  syncOsSnoozes,
  useAlertsStore,
  type LocalAlertRuleOutcome,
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
  kind?: AlertInboxItem['kind'];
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
  status: 'dispatched' | 'inbox_only_quiet' | 'suppressed_disabled' | 'suppressed_cooldown' | 'suppressed_unavailable';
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

export function isOsDeliverySuppressed(preferences: AlertPreferences, severity: AlertSeverity, nowMs: number): boolean {
  if (severity === 'urgent' && preferences.quietHours.allowUrgent) return false;
  if (preferences.focusMuteUntilMs !== null && nowMs < preferences.focusMuteUntilMs) return true;
  return isWithinQuietHours(
    { ...preferences.quietHours, timezone: preferences.quietHours.timezone || detectLocalTimezone() },
    nowMs
  );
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
  options?: {
    nowMs?: number;
    fallbackSink?: PlatformNotificationSink;
    ruleOutcome?: LocalAlertRuleOutcome;
    canDeliver?: () => boolean;
  }
): Promise<DispatchAlertResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const runtime = getAlertsRuntimeContext();
  const canCommit = () =>
    runtime.accountPublicKey === runtimeAccountPublicKey &&
    runtime.network === runtimeNetwork &&
    runtime.locked === runtimeLocked &&
    options?.canDeliver?.() !== false;
  if (!canCommit()) return { status: 'suppressed_unavailable' };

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
    ...(input.burnerAddress ? { burnerAddress: input.burnerAddress } : {}),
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

  const claim = await claimLocalAlertDelivery(scope, item, input.cooldownMs ?? 0, Boolean(input.bypassCooldown), {
    ruleOutcome: options?.ruleOutcome,
    canCommit
  });
  if (claim.status !== 'claimed') return { status: claim.status };

  const isCurrent = () =>
    canCommit() && Boolean(useAlertsStore.getState().inboxByScope[scope]?.some(candidate => candidate.id === item.id));
  const stillStored = await inCurrentAlertsStorageTurn(async () => isCurrent()).catch(() => false);
  if (!stillStored || !isCurrent()) return { status: 'suppressed_unavailable' };

  syncUnreadBadge(scope);
  const { preferences } = useAlertsStore.getState();
  const canDeliver = () => {
    const current = useAlertsStore.getState().preferences;
    return (
      isCurrent() &&
      current.enabled &&
      current.categories[input.category] &&
      !isOsDeliverySuppressed(current, input.severity, nowMs)
    );
  };
  if (!canDeliver()) return { status: 'inbox_only_quiet', item, escalated: claim.escalated };

  const sink = platformSink ?? options?.fallbackSink;
  if (sink) {
    const osCopy = selectOsNotificationCopy(input, preferences);
    try {
      await sink(
        {
          notificationId,
          title: osCopy.title,
          body: osCopy.body,
          route,
          kind: item.kind,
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
        },
        canDeliver
      );
    } catch {
      // Inbox already recorded the event cleanly; OS sink errors must not crash monitors
    }
  }

  return { status: 'dispatched', item, escalated: claim.escalated };
}

/**
 * Fires the OS notification sink for an already-ingested AlertInboxItem (e.g., remote push
 * inbox fetch) without creating a duplicate inbox record or re-running dedup counters.
 */
export async function notifyIngestedAlertEvent(
  item: AlertInboxItem,
  options?: { isPublicMarketAlert?: boolean; nowMs?: number; canDeliver?: () => boolean }
): Promise<DispatchAlertResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const store = useAlertsStore.getState();
  const { preferences } = store;

  if (!preferences.enabled || !preferences.categories[item.category]) {
    return { status: 'suppressed_disabled', item };
  }

  const suppressed = isOsDeliverySuppressed(preferences, item.severity, nowMs);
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
        kind: item.kind,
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
        const canDeliver = () => {
          const { preferences: live } = useAlertsStore.getState();
          return (
            options.canDeliver?.() === true &&
            live.enabled &&
            live.categories[item.category] &&
            !isOsDeliverySuppressed(live, item.severity, options.nowMs ?? Date.now())
          );
        };
        if (canDeliver()) await platformSink(payload, canDeliver);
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
  const safeRoute = bindMarginAlertRoute(params.route, params.alertId);
  const store = useAlertsStore.getState();
  if (params.alertId && !store.hydrated) await store.hydrate();
  const locked = params.isLocked ?? runtimeLocked;
  const scope = params.alertId ? resolveOsSnoozeTarget(params.alertId).scope : undefined;
  const originAccount = scope ? splitAlertScopeKey(scope).accountPublicKey : undefined;
  const accountPublicKey = params.accountPublicKey ?? (originAccount === 'anon' ? undefined : originAccount);

  if (params.alertId && scope) {
    useAlertsStore.getState().markInboxRead(scope, params.alertId);
    syncUnreadBadge(buildAlertScopeKey(runtimeAccountPublicKey, runtimeNetwork));
  }

  if (locked) {
    await setPendingAlertDeepLink({
      route: safeRoute,
      ...(accountPublicKey ? { accountPublicKey } : {}),
      ...(params.alertId ? { alertId: params.alertId } : {})
    });
    return { destination: safeRoute, deferredUntilUnlock: true };
  }

  if (safeRoute !== '/' && params.onNavigate) {
    if (accountPublicKey && runtimeAccountPublicKey && accountPublicKey !== runtimeAccountPublicKey) {
      useAlertsStore.getState().setPendingMismatchAccount(accountPublicKey);
    }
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
  const decBurner = typeof decryptedPayload?.burnerAddress === 'string' ? decryptedPayload.burnerAddress : undefined;
  const rawPrimary = (decryptedPayload?.primaryAction ?? raw.primaryAction) as AlertPrimaryAction | undefined;
  const safeRoute = sanitizeAlertRoute(decRoute ?? raw.route ?? '/alerts');
  return {
    id: raw.id,
    notificationId: deterministicNotificationId(`remote:${raw.id}`),
    dedupKey: `remote:${raw.id}`,
    ...(raw.ruleId ? { ruleId: raw.ruleId } : {}),
    ...(decBurner ? { burnerAddress: decBurner } : {}),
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
    ...(typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt > 0
      ? { createdAt: raw.createdAt }
      : { createdAt: Date.now(), remoteEventTimeUnknown: true as const }),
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
    const verifiedTimeArrived = existing.remoteEventTimeUnknown && !item.remoteEventTimeUnknown;
    if (!decryptedPayload && !verifiedTimeArrived) {
      void settlePendingOsSnoozes();
      return existing;
    }
    const next: AlertInboxItem = {
      ...(decryptedPayload ? item : existing),
      createdAt: item.remoteEventTimeUnknown ? existing.createdAt : item.createdAt,
      ...(typeof existing.readAt === 'number' ? { readAt: existing.readAt } : {})
    };
    if (!item.remoteEventTimeUnknown || !existing.remoteEventTimeUnknown) delete next.remoteEventTimeUnknown;
    const unchanged = isEqual(existing, next);
    if (!unchanged) {
      useAlertsStore.getState().recordInboxItem(scope, next);
      syncUnreadBadge(scope);
    }
    void settlePendingOsSnoozes();
    return unchanged ? existing : next;
  }

  reconcileRemoteOneShotFire(scope, item, raw.createdAt);
  useAlertsStore.getState().recordInboxItem(scope, item);
  syncUnreadBadge(scope);
  void settlePendingOsSnoozes();
  return item;
}

export interface StagedRemoteInboxItem {
  scope: string;
  item: AlertInboxItem;
  notify: boolean;
}

export function stageRemoteInboxItem(
  raw: RawRemoteInboxEvent,
  decryptedPayload: Record<string, unknown> | null,
  scopeRefs: ReadonlyMap<string, LocalAccountScope>
): StagedRemoteInboxItem | null {
  if (raw.e2eeEnvelope && !decryptedPayload) return null;
  const rulesByScope = useAlertsStore.getState().rulesByScope;
  const target = resolveRemoteInboxScope(raw, rulesByScope, scopeRefs);
  if (!target) return null;
  const scope = buildAlertScopeKey(target.accountPublicKey, target.network);
  const existed = (useAlertsStore.getState().inboxByScope[scope] ?? []).some(item => item.id === raw.id);
  const item = ingestRemoteInboxItem(raw, decryptedPayload, target);
  return { scope, item, notify: !existed };
}

export async function persistRemoteInboxPage(
  staged: readonly StagedRemoteInboxItem[],
  canDeliver: () => boolean,
  showNotifications = true
): Promise<string[]> {
  const persisted = await persistAlertsInboxForAcknowledgement(
    staged.map(({ scope, item }) => ({ scope, expected: item }))
  );
  if (showNotifications) {
    const visible = new Set(persisted);
    for (const { item, notify } of staged) {
      if (!canDeliver()) break;
      if (!notify || !visible.delete(item.id)) continue;
      await notifyIngestedAlertEvent(item, {
        isPublicMarketAlert: item.category === 'prices' || item.kind === 'prediction_odds',
        canDeliver
      });
    }
  }
  return persisted;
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
const MIN_REMOTE_SNOOZE_MS = 60_000;
type OsSnoozeApi = typeof import('./api-client');

function remoteSnoozeReady(scope: string, api: OsSnoozeApi): boolean {
  const { accountPublicKey, network } = splitAlertScopeKey(scope);
  if (accountPublicKey === 'anon' || runtimeLocked) return false;
  if (runtimeAccountPublicKey && runtimeAccountPublicKey !== accountPublicKey) return false;
  const { preferences, remoteSyncState } = useAlertsStore.getState();
  const platform = detectPerpsPlatform();
  const remoteConfig = getBridgeConfigSnapshot();
  const endpoint = api.resolveAlertsApiUrl(remoteConfig, platform);
  return Boolean(
    endpoint &&
    api.isRemoteAlertsEligible({ remoteConfig, preferences, platform }) &&
    remoteSyncState.profileRegistered &&
    remoteSyncState.deviceId &&
    remoteSyncState.registrationId &&
    remoteSyncState.registeredEndpoint === api.normalizeAlertsEndpoint(endpoint) &&
    remoteSyncState.registeredAccountPublicKey === accountPublicKey &&
    getEffectiveNetworkName() === network
  );
}

async function executeOsSnoozeClaim(claim: OsSnoozeRemoteClaim, api: OsSnoozeApi): Promise<void> {
  const durationRemaining = () => claim.tappedAt + ALERT_DEFAULT_SNOOZE_MS - Date.now();
  const owner = useAlertsStore.getState().remoteSyncState;
  const isCurrentWalletScope = () => {
    const { inboxByScope, osSnoozeIntents, remoteSyncState } = useAlertsStore.getState();
    const observed = inboxByScope[claim.scope]?.find(item => item.id === claim.eventId);
    return (
      durationRemaining() >= MIN_REMOTE_SNOOZE_MS &&
      Date.now() < claim.claimUntil &&
      osSnoozeIntents[claim.eventId]?.claimToken === claim.claimToken &&
      remoteSyncState.deviceId === owner.deviceId &&
      remoteSyncState.registrationId === owner.registrationId &&
      remoteSyncState.registeredEndpoint === owner.registeredEndpoint &&
      remoteSnoozeReady(claim.scope, api) &&
      observed?.ruleId === claim.ruleId &&
      observed.ruleArmRev === claim.ruleArmRev &&
      !observed.remoteEventTimeUnknown
    );
  };

  if (durationRemaining() < MIN_REMOTE_SNOOZE_MS) {
    await finishOsSnoozeClaim(claim.eventId, claim.claimToken, 'stale');
    return;
  }
  let disposition: 'retry' | 'stale' | 'applied' = 'retry';
  try {
    if (isCurrentWalletScope()) {
      const result = await api.sharedAlertsApiClient.snoozeRuleOutcome(
        {
          remoteConfig: getBridgeConfigSnapshot(),
          preferences: useAlertsStore.getState().preferences,
          platform: detectPerpsPlatform(),
          resolveCurrentPreferences: () => useAlertsStore.getState().preferences,
          resolveCurrentRemoteConfig: getBridgeConfigSnapshot,
          isCurrentWalletScope
        },
        claim.ruleId,
        durationRemaining(),
        undefined,
        claim.ruleArmRev
      );
      if (result === 'applied') disposition = 'applied';
      if (result === 'rejected') disposition = 'stale';
    }
  } catch {
    // The alarm can reclaim this intent before the original deadline.
  }
  await finishOsSnoozeClaim(claim.eventId, claim.claimToken, disposition);
}

export async function settlePendingOsSnoozes(enqueue?: OsSnoozeEnqueue): Promise<void> {
  const api = await import('./api-client').catch(() => null);
  const claims = await syncOsSnoozes(enqueue, Date.now(), scope => api !== null && remoteSnoozeReady(scope, api));
  if (!api) return;
  for (const claim of claims) {
    const task = executeOsSnoozeClaim(claim, api).finally(() => {
      osSnoozeInflight.delete(claim.claimToken);
    });
    osSnoozeInflight.set(claim.claimToken, task);
  }
}

export async function waitForOsSnoozeClaims(): Promise<void> {
  await Promise.all([...osSnoozeInflight.values()]);
}

export function resetOsSnoozeClaimsForTests(): void {
  osSnoozeInflight.clear();
}
