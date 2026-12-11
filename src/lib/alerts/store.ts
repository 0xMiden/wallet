import isEqual from 'fast-deep-equal';
import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import { inStorageTurn } from 'lib/miden/front/storage';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { onStorageCleared } from 'lib/storage-cleared';

import {
  ALERTS_STORE_STORAGE_KEY,
  ALERT_DEFAULT_SNOOZE_MS,
  MAX_ALERT_RULES_PER_SCOPE,
  MAX_INBOX_EVENTS_PER_SCOPE,
  createDefaultAlertPreferences,
  detectLocalTimezone
} from './constants';
import { sanitizeAlertRoute } from './deep-link';
import { isValidIanaTimezone } from './quiet-hours';
import type {
  AlertCategory,
  AlertInboxItem,
  AlertPreferences,
  AlertPrivacyMode,
  AlertRule,
  AlertRuleKind,
  AlertRuleParamsByKind,
  AlertRuleStatus,
  AlertSeverity
} from './types';

export interface DedupLedgerEntry {
  timestamp: number;
  severity: AlertSeverity;
  expiresAt?: number;
}

export interface AlertsDeviceRetirement {
  id: string;
  endpoint: string;
  deviceId: string;
  vaultPublicKey: string;
  registrationId?: string | null;
}

export const MAX_ALERTS_DEVICE_RETIREMENTS = 16;

export interface AlertsRemoteSyncState {
  profileRegistered: boolean;
  registeredAccountPublicKey?: string;
  registeredNetwork?: string;
  registeredScopeConfirmed?: boolean;
  registeredVaultPublicKey?: string;
  /** Normalized alerts service that produced `deviceId` and `registrationId`. */
  registeredEndpoint?: string;
  deviceId?: string;
  registrationId?: string | null;
  pendingUnregisterDeviceId?: string;
  retiredDevices?: AlertsDeviceRetirement[];
  pushTokenHash?: string;
  lastSyncedPrivacyMode?: AlertPrivacyMode;
  lastSyncedQuietHoursJson?: string;
  lastSyncedCategoriesJson?: string;
  lastSyncAt?: number;
  lastError?: string | null;
}

interface PersistedAlertsPayload {
  version: 1;
  writerId?: string;
  writeSeq?: number;
  storageEpoch?: string;
  snapshotRevision?: number;
  ruleSequence: number;
  preferences: AlertPreferences;
  rulesByScope: Record<string, AlertRule[]>;
  inboxByScope: Record<string, AlertInboxItem[]>;
  dedupLedger: Record<string, DedupLedgerEntry>;
  rearmState: Record<string, boolean>;
  dismissedMismatchScopes: Record<string, boolean>;
  pendingMismatchAccount?: string | null;
  remoteSyncState: AlertsRemoteSyncState;
  osSnoozeIntents: Record<string, OsSnoozeIntent>;
}

type AlertsData = Omit<
  PersistedAlertsPayload,
  'version' | 'writerId' | 'writeSeq' | 'storageEpoch' | 'snapshotRevision'
> & {
  pendingMismatchAccount: string | null;
};
type AlertsMutation = (state: AlertsData) => Partial<AlertsData> | undefined;
type ObservedRule = Pick<AlertRule, 'id' | 'clientRevision' | 'armRevision' | 'status' | 'triggerCount'>;
type InboxSnoozeEvent = Pick<AlertInboxItem, 'ruleId' | 'ruleArmRev' | 'createdAt'>;
type RuleOutcomePatch = Partial<
  Pick<AlertRule, 'status' | 'triggerCount' | 'lastTriggeredAt' | 'lastEvaluatedAt' | 'lastObservedPrice' | 'updatedAt'>
>;

export interface AddAlertRuleInput<K extends AlertRuleKind = AlertRuleKind> {
  id?: string;
  remoteRuleId?: string;
  kind: K;
  category: AlertCategory;
  network: string;
  accountPublicKey?: string;
  status?: AlertRuleStatus;
  params: AlertRuleParamsByKind[K];
  cooldownSec?: number;
  expiresAt?: number;
}

export interface AlertsStoreState {
  hydrated: boolean;
  ruleSequence: number;
  preferences: AlertPreferences;
  rulesByScope: Record<string, AlertRule[]>;
  inboxByScope: Record<string, AlertInboxItem[]>;
  dedupLedger: Record<string, DedupLedgerEntry>;
  rearmState: Record<string, boolean>;
  dismissedMismatchScopes: Record<string, boolean>;
  pendingMismatchAccount: string | null;
  remoteSyncState: AlertsRemoteSyncState;
  osSnoozeIntents: Record<string, OsSnoozeIntent>;

  hydrate: () => Promise<void>;
  setPreferences: (
    patch: Partial<Omit<AlertPreferences, 'quietHours' | 'categories'>> & {
      quietHours?: Partial<AlertPreferences['quietHours']>;
      categories?: Partial<AlertPreferences['categories']>;
    }
  ) => void;
  setFocusMute: (durationMs: number | null, now?: number) => void;
  addRule: <K extends AlertRuleKind>(input: AddAlertRuleInput<K>, now?: number) => AlertRule;
  upsertRule: (rule: AlertRule) => AlertRule;
  updateRule: (scope: string, ruleId: string, patch: Partial<AlertRule>) => void;
  applyRuleOutcome: (scope: string, observedRule: ObservedRule, patch: RuleOutcomePatch, armed?: boolean) => void;
  toggleRuleStatus: (scope: string, ruleId: string, now?: number) => void;
  unsnoozeRule: (scope: string, ruleId: string, now?: number) => void;
  deleteRule: (scope: string, ruleId: string) => number | undefined;
  snoozeRule: (scope: string, ruleId: string, durationMs?: number, now?: number) => void;
  snoozeInboxRule: (
    scope: string,
    event: InboxSnoozeEvent,
    durationMs?: number,
    options?: { remoteApplied?: boolean }
  ) => void;
  recordInboxItem: (scope: string, item: AlertInboxItem) => void;
  markInboxRead: (scope: string, itemId: string, readAt?: number) => void;
  markAllInboxRead: (scope: string, readAt?: number) => void;
  clearInbox: (scope: string) => void;
  shouldDispatchAndRecord: (
    dedupKey: string,
    severity: AlertSeverity,
    cooldownMs: number,
    bypassCooldown: boolean,
    now?: number
  ) => { allowed: boolean; escalated: boolean };
  setRearmed: (ruleId: string, armed: boolean) => void;
  isRuleArmed: (ruleId: string) => boolean;
  dismissMismatchBanner: (scope: string) => void;
  setPendingMismatchAccount: (accountPublicKey: string | null) => void;
  setRemoteSyncState: (
    patch:
      | Partial<AlertsRemoteSyncState>
      | ((state: AlertsRemoteSyncState) => Partial<AlertsRemoteSyncState> | undefined)
  ) => void;
  reset: () => void;
}

const MAX_DEDUP_ENTRIES = 400;
const MAX_PENDING_REMOTE_INBOX_NOTIFICATIONS = 400;
const DEDUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SETTLEMENT_DEDUP_MS = 365 * 24 * 60 * 60 * 1000;
let alertsStorageListenerReady = false;
const alertsStorageWriterId = `writer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
let alertsStorageWriteSeq = 0;
const RULE_REVISION_SLOTS = 2 ** 30;
const ruleRevisionWriterSlot = Math.floor(Math.random() * RULE_REVISION_SLOTS);

function nextRuleRevision(previous: number): number {
  // Distinct writer slots keep edits from the same persisted revision ordered across windows.
  return (Math.floor(previous / RULE_REVISION_SLOTS) + 1) * RULE_REVISION_SLOTS + ruleRevisionWriterSlot;
}

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  silent: 0,
  normal: 1,
  caution: 2,
  urgent: 3
};

export function severityRank(severity: AlertSeverity): number {
  return SEVERITY_RANK[severity] ?? 0;
}

export function buildAlertScopeKey(accountPublicKey: string | null | undefined, network: string): string {
  const safeAccount = accountPublicKey?.trim() || 'anon';
  const safeNetwork = network.trim() || 'testnet';
  return `${safeAccount}:${safeNetwork}`;
}

function defaultRemoteSyncState(): AlertsRemoteSyncState {
  return {
    profileRegistered: false,
    lastError: null
  };
}

function readRegisteredEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return undefined;
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    ) {
      return undefined;
    }
    return url.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

function createInitialData(): AlertsData {
  return {
    ruleSequence: 0,
    preferences: createDefaultAlertPreferences(),
    rulesByScope: {},
    inboxByScope: {},
    dedupLedger: {},
    rearmState: {},
    dismissedMismatchScopes: {},
    pendingMismatchAccount: null,
    remoteSyncState: defaultRemoteSyncState(),
    osSnoozeIntents: {}
  };
}

function generateRuleId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `rule_${crypto.randomUUID()}`;
  }
  return `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function normalizePreferences(raw: unknown): AlertPreferences {
  const defaults = createDefaultAlertPreferences();
  if (!raw || typeof raw !== 'object') return defaults;
  const src = raw as Partial<AlertPreferences>;
  const quiet = src.quietHours;
  const tz = quiet?.timezone && isValidIanaTimezone(quiet.timezone) ? quiet.timezone : detectLocalTimezone();
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : defaults.enabled,
    remotePushOptIn: typeof src.remotePushOptIn === 'boolean' ? src.remotePushOptIn : defaults.remotePushOptIn,
    burnerWatchOptIn: typeof src.burnerWatchOptIn === 'boolean' ? src.burnerWatchOptIn : defaults.burnerWatchOptIn,
    noteTagWakeupOptIn:
      typeof src.noteTagWakeupOptIn === 'boolean' ? src.noteTagWakeupOptIn : defaults.noteTagWakeupOptIn,
    privacyMode: src.privacyMode === 'rich' ? 'rich' : 'private',
    focusMuteUntilMs:
      typeof src.focusMuteUntilMs === 'number' && Number.isFinite(src.focusMuteUntilMs) ? src.focusMuteUntilMs : null,
    quietHours: {
      enabled: typeof quiet?.enabled === 'boolean' ? quiet.enabled : defaults.quietHours.enabled,
      startMin:
        typeof quiet?.startMin === 'number' &&
        Number.isInteger(quiet.startMin) &&
        quiet.startMin >= 0 &&
        quiet.startMin < 1440
          ? quiet.startMin
          : defaults.quietHours.startMin,
      endMin:
        typeof quiet?.endMin === 'number' && Number.isInteger(quiet.endMin) && quiet.endMin >= 0 && quiet.endMin < 1440
          ? quiet.endMin
          : defaults.quietHours.endMin,
      allowUrgent: typeof quiet?.allowUrgent === 'boolean' ? quiet.allowUrgent : defaults.quietHours.allowUrgent,
      timezone: tz
    },
    categories: {
      prices: typeof src.categories?.prices === 'boolean' ? src.categories.prices : defaults.categories.prices,
      perps: typeof src.categories?.perps === 'boolean' ? src.categories.perps : defaults.categories.perps,
      predictions:
        typeof src.categories?.predictions === 'boolean' ? src.categories.predictions : defaults.categories.predictions,
      wallet: typeof src.categories?.wallet === 'boolean' ? src.categories.wallet : defaults.categories.wallet
    }
  };
}

function pruneRulesList(rules: AlertRule[]): AlertRule[] {
  if (rules.length <= MAX_ALERT_RULES_PER_SCOPE) return rules;
  const activeOrPaused: AlertRule[] = [];
  const terminal: AlertRule[] = [];
  for (const rule of rules) {
    if (rule.status === 'active' || rule.status === 'paused') activeOrPaused.push(rule);
    else terminal.push(rule);
  }
  activeOrPaused.sort((a, b) => b.updatedAt - a.updatedAt);
  terminal.sort((a, b) => b.updatedAt - a.updatedAt);
  return [...activeOrPaused, ...terminal].slice(0, MAX_ALERT_RULES_PER_SCOPE);
}

function isLegacySettlementDedupKey(key: string): boolean {
  const prefix = 'predictions_settled:';
  if (key.startsWith(prefix)) return true;
  if (!key.includes(`","${prefix}`)) return false;
  try {
    const decoded: unknown = JSON.parse(key);
    return (
      Array.isArray(decoded) &&
      decoded.length === 2 &&
      typeof decoded[0] === 'string' &&
      typeof decoded[1] === 'string' &&
      decoded[1].startsWith(prefix)
    );
  } catch {
    return false;
  }
}

function pruneDedupLedger(ledger: Record<string, DedupLedgerEntry>, now: number): Record<string, DedupLedgerEntry> {
  const regular: [string, DedupLedgerEntry][] = [];
  const settlements: [string, DedupLedgerEntry][] = [];
  for (const [key, entry] of Object.entries(ledger)) {
    if (!entry || !Number.isFinite(entry.timestamp)) continue;
    const recordedExpiry = entry.expiresAt;
    const hasExpiry = typeof recordedExpiry === 'number' && Number.isFinite(recordedExpiry);
    if (hasExpiry || isLegacySettlementDedupKey(key)) {
      const maxExpiry = entry.timestamp + MAX_SETTLEMENT_DEDUP_MS;
      const expiresAt = hasExpiry ? Math.min(recordedExpiry, maxExpiry) : maxExpiry;
      if (expiresAt >= now) settlements.push([key, { ...entry, expiresAt }]);
    } else if (now - entry.timestamp <= DEDUP_RETENTION_MS) {
      regular.push([key, entry]);
    }
  }

  // Short-lived alert traffic should not evict unexpired settled outcomes.
  const newest = (entries: [string, DedupLedgerEntry][]) =>
    entries.sort((a, b) => b[1].timestamp - a[1].timestamp).slice(0, MAX_DEDUP_ENTRIES);
  return Object.fromEntries([...newest(regular), ...newest(settlements)]);
}

function localDedupDecision(
  previous: DedupLedgerEntry | undefined,
  severity: AlertSeverity,
  cooldownMs: number,
  bypassCooldown: boolean,
  now: number
): { allowed: boolean; escalated: boolean } {
  const insideCooldown =
    previous &&
    (previous.expiresAt === undefined ? now - previous.timestamp < Math.max(0, cooldownMs) : now < previous.expiresAt);
  const rankImproved = previous && severityRank(severity) > severityRank(previous.severity);
  if (insideCooldown && !bypassCooldown && !rankImproved) {
    return { allowed: false, escalated: false };
  }
  return { allowed: true, escalated: Boolean(previous && severity === 'urgent' && previous.severity !== 'urgent') };
}

function sanitizeInboxItem(raw: unknown): AlertInboxItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as AlertInboxItem;
  if (typeof item.id !== 'string' || typeof item.redactedTitle !== 'string' || typeof item.detailedTitle !== 'string') {
    return null;
  }
  return {
    ...item,
    route: sanitizeAlertRoute(item.route),
    ...(item.primaryAction
      ? {
          primaryAction: {
            ...item.primaryAction,
            route: sanitizeAlertRoute(item.primaryAction.route)
          }
        }
      : {})
  };
}

function replaceInboxItem(state: AlertsData, scope: string, item: AlertInboxItem): Pick<AlertsData, 'inboxByScope'> {
  const existing = state.inboxByScope[scope] ?? [];
  const readAt = existing.find(candidate => candidate.id === item.id)?.readAt ?? item.readAt;
  const nextItem = readAt === undefined ? item : { ...item, readAt };
  const nextList = [nextItem, ...existing.filter(candidate => candidate.id !== item.id)]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_INBOX_EVENTS_PER_SCOPE);
  return { inboxByScope: { ...state.inboxByScope, [scope]: nextList } };
}

export interface RemoteInboxEntry {
  scope: string;
  item: AlertInboxItem;
  decrypted: boolean;
}

function mergeRemoteInboxEntry(
  state: AlertsData,
  { scope, item, decrypted }: RemoteInboxEntry
): { item: AlertInboxItem; inserted?: boolean; patch?: Partial<AlertsData> } {
  const existing = state.inboxByScope[scope]?.find(candidate => candidate.id === item.id);
  const verifiedTimeArrived = existing?.remoteEventTimeUnknown && !item.remoteEventTimeUnknown;
  if (existing && !decrypted && !verifiedTimeArrived) return { item: existing };
  const resolved: AlertInboxItem = existing
    ? {
        ...(decrypted ? item : existing),
        createdAt: item.remoteEventTimeUnknown ? existing.createdAt : item.createdAt,
        ...(typeof existing.readAt === 'number' ? { readAt: existing.readAt } : {})
      }
    : item;
  if (existing && (!item.remoteEventTimeUnknown || !existing.remoteEventTimeUnknown)) {
    delete resolved.remoteEventTimeUnknown;
  }
  if (existing && isEqual(existing, resolved)) return { item: existing };

  const inbox = replaceInboxItem(state, scope, resolved);
  if (!inbox.inboxByScope[scope]?.some(candidate => candidate.id === resolved.id)) return { item: resolved };
  const sameRule = !existing?.ruleId || !item.ruleId || existing.ruleId === item.ruleId;
  const sameArm =
    existing?.ruleArmRev === undefined || item.ruleArmRev === undefined || existing.ruleArmRev === item.ruleArmRev;
  const ruleId = item.ruleId ?? existing?.ruleId;
  const armRevision = item.ruleArmRev ?? existing?.ruleArmRev;
  const ruleOutcome =
    (!existing || verifiedTimeArrived) && !item.remoteEventTimeUnknown && sameRule && sameArm
      ? consumeRemoteOneShotArm(state, scope, ruleId, armRevision, item.createdAt)
      : undefined;
  return { item: resolved, inserted: !existing, patch: { ...inbox, ...ruleOutcome } };
}

function consumeRemoteOneShotArm(
  state: AlertsData,
  scope: string,
  ruleId: string | undefined,
  armRevision: number | undefined,
  createdAt: number
): Partial<AlertsData> | undefined {
  if (!ruleId) return;
  const rules = state.rulesByScope[scope] ?? [];
  const rule = rules.find(candidate => candidate.id === ruleId || candidate.remoteRuleId === ruleId);
  if (!rule || rule.status !== 'active' || !isThresholdRule(rule) || rule.params?.repeat) return;
  if (armRevision !== undefined && rule.armRevision !== undefined) {
    if (armRevision !== rule.armRevision) return;
  } else if (createdAt <= Math.max(rule.editedAt ?? 0, rule.reactivatedAt ?? 0, rule.lastTriggeredAt ?? 0)) {
    return;
  }
  return {
    rulesByScope: {
      ...state.rulesByScope,
      [scope]: rules.map(candidate =>
        candidate.id === rule.id
          ? {
              ...candidate,
              status: 'triggered',
              lastTriggeredAt: createdAt,
              triggerCount: candidate.triggerCount + 1,
              updatedAt: Math.max(candidate.updatedAt, createdAt)
            }
          : candidate
      )
    },
    rearmState: { ...state.rearmState, [rule.id]: false }
  };
}

export function recordRemoteInboxEntry(entry: RemoteInboxEntry): AlertInboxItem {
  let item = entry.item;
  mutateAlerts(state => {
    const merged = mergeRemoteInboxEntry(state, entry);
    item = merged.item;
    return merged.patch;
  });
  return item;
}

function snapshotForPersist(state: AlertsData, snapshotRevision: number): PersistedAlertsPayload {
  return {
    ...state,
    version: 1,
    writerId: alertsStorageWriterId,
    writeSeq: ++alertsStorageWriteSeq,
    storageEpoch,
    snapshotRevision
  };
}

const pendingMutations: AlertsMutation[] = [];
const pendingRemoteInboxNotifications = new Set<string>();
let persistQueued = false;
let lifecycleEpoch = 0;
let storageEpoch: string | undefined;

function rebaseMutations(data: AlertsData, mutations: readonly AlertsMutation[]): AlertsData {
  return mutations.reduce((state, mutation) => {
    const patch = mutation(state);
    return patch ? { ...state, ...patch } : state;
  }, data);
}

function mutateAlerts(mutation: AlertsMutation): void {
  const patch = mutation(useAlertsStore.getState());
  if (!patch) return;
  pendingMutations.push(mutation);
  useAlertsStore.setState(patch);
  if (persistQueued) return;
  const epochAtSchedule = lifecycleEpoch;
  persistQueued = true;
  void Promise.resolve().then(() => {
    if (epochAtSchedule !== lifecycleEpoch) return;
    persistQueued = false;
    void flushAlertsPersistence();
  });
}

function storedMetadata(raw: unknown): Partial<PersistedAlertsPayload> {
  return raw && typeof raw === 'object' ? (raw as Partial<PersistedAlertsPayload>) : {};
}

function readStorageEpoch(raw: unknown): string | undefined {
  const epoch = storedMetadata(raw).storageEpoch;
  return typeof epoch === 'string' ? epoch : undefined;
}

function clearPendingMutations(): void {
  lifecycleEpoch += 1;
  pendingMutations.length = 0;
  pendingRemoteInboxNotifications.clear();
  persistQueued = false;
}

function normalizeCurrentEpoch(raw: unknown): AlertsData {
  const data = normalizePersistedPayload(raw);
  if (!Object.prototype.hasOwnProperty.call(storedMetadata(raw), 'pendingMismatchAccount')) {
    data.pendingMismatchAccount = useAlertsStore.getState().pendingMismatchAccount;
  }
  return data;
}

function publishRebasedAlerts(data: AlertsData, hydrated: boolean): void {
  const current = useAlertsStore.getState();
  const { retiredDevices } = data.remoteSyncState;
  useAlertsStore.setState({
    ...data,
    hydrated,
    preferences: isEqual(current.preferences, data.preferences) ? current.preferences : data.preferences,
    rulesByScope: isEqual(current.rulesByScope, data.rulesByScope) ? current.rulesByScope : data.rulesByScope,
    inboxByScope: isEqual(current.inboxByScope, data.inboxByScope) ? current.inboxByScope : data.inboxByScope,
    remoteSyncState: {
      ...data.remoteSyncState,
      retiredDevices: isEqual(current.remoteSyncState.retiredDevices, retiredDevices)
        ? current.remoteSyncState.retiredDevices
        : retiredDevices
    }
  });
}

function adoptStoredAlerts(raw: unknown): void {
  const epoch = readStorageEpoch(raw);
  const reset = epoch !== storageEpoch;
  if (reset) clearPendingMutations();
  storageEpoch = epoch;

  const data = reset ? normalizePersistedPayload(raw) : normalizeCurrentEpoch(raw);
  publishRebasedAlerts(rebaseMutations(data, pendingMutations), true);
}

type DurableAlertsSnapshot = Pick<AlertsStoreState, 'rulesByScope' | 'preferences'> & { snapshotRevision: number };

async function writeAlertsSnapshot(
  reserveRevision: boolean,
  applyInTurn?: AlertsMutation
): Promise<DurableAlertsSnapshot | undefined> {
  const started = lifecycleEpoch;
  return inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
    if (started !== lifecycleEpoch || (!reserveRevision && !applyInTurn && pendingMutations.length === 0)) return;
    const storage = getStorageProvider();
    const raw = (await storage.get([ALERTS_STORE_STORAGE_KEY]))?.[ALERTS_STORE_STORAGE_KEY];
    if (started !== lifecycleEpoch) return;
    if (readStorageEpoch(raw) !== storageEpoch) {
      adoptStoredAlerts(raw);
      return;
    }

    const completed = pendingMutations.length;
    const rebased = rebaseMutations(normalizeCurrentEpoch(raw), pendingMutations);
    const patch = applyInTurn?.(rebased);
    if (!reserveRevision && !completed && !patch) return;
    const data = patch ? { ...rebased, ...patch } : rebased;
    const previous = storedMetadata(raw).snapshotRevision;
    const snapshotRevision = Math.max(
      typeof previous === 'number' && Number.isSafeInteger(previous) ? previous + 1 : 1,
      data.ruleSequence
    );
    if (!Number.isSafeInteger(snapshotRevision)) throw new Error('Alert snapshot revision exhausted');
    await storage.set({ [ALERTS_STORE_STORAGE_KEY]: snapshotForPersist(data, snapshotRevision) });
    if (started !== lifecycleEpoch) return;

    pendingMutations.splice(0, completed);
    if (completed > 0 || patch)
      publishRebasedAlerts(rebaseMutations(data, pendingMutations), useAlertsStore.getState().hydrated);
    return { rulesByScope: data.rulesByScope, preferences: data.preferences, snapshotRevision };
  });
}

export function inCurrentAlertsStorageTurn<T>(operation: () => Promise<T>): Promise<T | undefined> {
  const started = lifecycleEpoch;
  return inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
    const raw = (await getStorageProvider().get([ALERTS_STORE_STORAGE_KEY]))?.[ALERTS_STORE_STORAGE_KEY];
    if (started !== lifecycleEpoch || readStorageEpoch(raw) !== storageEpoch) return;
    return operation();
  });
}

export async function flushAlertsPersistence(): Promise<void> {
  await writeAlertsSnapshot(false).catch(() => {});
}

export async function updateDurableAlertsRemoteSyncState(
  update: (current: AlertsRemoteSyncState) => Partial<AlertsRemoteSyncState> | undefined
): Promise<boolean> {
  let applied = false;
  const snapshot = await writeAlertsSnapshot(false, state => {
    const patch = update(state.remoteSyncState);
    if (!patch) return;
    applied = true;
    return { remoteSyncState: { ...state.remoteSyncState, ...patch } };
  });
  return applied && snapshot !== undefined;
}

type LocalAlertClaim =
  | { status: 'claimed'; escalated: boolean }
  | { status: 'suppressed_disabled' | 'suppressed_cooldown' | 'suppressed_unavailable' };

export interface LocalAlertRuleOutcome {
  observed: ObservedRule;
  nextStatus?: AlertRule['status'];
  nextArmed: boolean;
}

export async function claimLocalAlertDelivery(
  scope: string,
  item: AlertInboxItem,
  cooldownMs: number,
  bypassCooldown: boolean,
  options?: { ruleOutcome?: LocalAlertRuleOutcome; canCommit?: () => boolean }
): Promise<LocalAlertClaim> {
  const unavailable: LocalAlertClaim = { status: 'suppressed_unavailable' };
  const clean = sanitizeInboxItem(item);
  if (!clean || !Number.isFinite(clean.createdAt)) return unavailable;

  const result: { claim: LocalAlertClaim } = { claim: unavailable };
  const key = JSON.stringify([scope, clean.dedupKey]);
  try {
    const snapshot = await writeAlertsSnapshot(false, state => {
      if (options?.canCommit?.() === false) return undefined;

      const outcome = options?.ruleOutcome;
      const rules = state.rulesByScope[scope];
      const activeRule = outcome && rules?.find(rule => matchesObservedRule(rule, outcome.observed));
      if (outcome && (!activeRule || activeRule.status !== 'active')) return undefined;
      if (
        activeRule &&
        isThresholdRule(activeRule) &&
        activeRule.params?.repeat &&
        state.rearmState[activeRule.id] === false
      ) {
        return undefined;
      }

      if (!state.preferences.enabled || !state.preferences.categories[clean.category]) {
        result.claim = { status: 'suppressed_disabled' };
        return undefined;
      }
      const previous = state.dedupLedger[key] ?? state.dedupLedger[clean.dedupKey];
      const { allowed, escalated } = localDedupDecision(
        previous,
        clean.severity,
        cooldownMs,
        bypassCooldown,
        clean.createdAt
      );
      if (!allowed) {
        result.claim = { status: 'suppressed_cooldown' };
        return undefined;
      }
      const inbox = replaceInboxItem(state, scope, clean);
      if (!inbox.inboxByScope[scope]?.some(candidate => candidate.id === clean.id)) return undefined;
      const timestamp = Math.max(previous?.timestamp ?? clean.createdAt, clean.createdAt);
      const entry: DedupLedgerEntry = { timestamp, severity: clean.severity };
      if (clean.kind === 'prediction_settled' && Number.isFinite(cooldownMs)) {
        entry.expiresAt = timestamp + Math.min(Math.max(0, cooldownMs), MAX_SETTLEMENT_DEDUP_MS);
      }
      const dedupLedger = pruneDedupLedger({ ...state.dedupLedger, [key]: entry }, clean.createdAt);
      if (!dedupLedger[key]) return undefined;
      result.claim = { status: 'claimed', escalated };
      if (!outcome || !activeRule || !rules) return { ...inbox, dedupLedger };

      // Reserve the alert and consume its rule arm in the same durable write.
      const resolved = {
        ...activeRule,
        ...(outcome.nextStatus ? { status: outcome.nextStatus } : {}),
        updatedAt: Math.max(activeRule.updatedAt, clean.createdAt),
        lastTriggeredAt: Math.max(activeRule.lastTriggeredAt ?? clean.createdAt, clean.createdAt),
        triggerCount: activeRule.triggerCount + 1
      };
      return {
        ...inbox,
        dedupLedger,
        rulesByScope: {
          ...state.rulesByScope,
          [scope]: rules.map(rule => (rule.id === resolved.id ? resolved : rule))
        },
        rearmState: { ...state.rearmState, [resolved.id]: outcome.nextArmed }
      };
    });
    return result.claim.status === 'claimed' && !snapshot ? unavailable : result.claim;
  } catch {
    return unavailable;
  }
}

export interface InboxAckExpectation {
  scope: string;
  expected: AlertInboxItem;
}

function inboxAcknowledgementMatches(stored: AlertInboxItem, expected: AlertInboxItem): boolean {
  return isEqual({ ...stored, readAt: undefined }, { ...expected, readAt: undefined });
}

async function readBackAlertsInbox(
  started: number,
  entries: readonly InboxAckExpectation[],
  canCommit?: () => boolean
): Promise<InboxAckExpectation[]> {
  return inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
    const raw = (await getStorageProvider().get([ALERTS_STORE_STORAGE_KEY]))?.[ALERTS_STORE_STORAGE_KEY];
    if (started !== lifecycleEpoch || readStorageEpoch(raw) !== storageEpoch || canCommit?.() === false) return [];
    const inboxByScope = normalizePersistedPayload(raw).inboxByScope;
    return entries.filter(entry => {
      const stored = inboxByScope[entry.scope]?.find(item => item.id === entry.expected.id);
      return stored && inboxAcknowledgementMatches(stored, entry.expected);
    });
  });
}

export async function persistAlertsInboxForAcknowledgement(entries: readonly InboxAckExpectation[]): Promise<string[]> {
  const started = lifecycleEpoch;
  try {
    await writeAlertsSnapshot(false);
    return (await readBackAlertsInbox(started, entries)).map(({ expected }) => expected.id);
  } catch {
    return [];
  }
}

export async function persistRemoteInboxEntries(
  entries: readonly RemoteInboxEntry[],
  canCommit: () => boolean,
  showNotifications: boolean
): Promise<Array<{ scope: string; item: AlertInboxItem; notify: boolean }>> {
  const started = lifecycleEpoch;
  const mergedEntries = new Map<string, InboxAckExpectation>();
  const insertedKeys = new Set<string>();
  try {
    const snapshot = await writeAlertsSnapshot(false, state => {
      if (!canCommit()) return;
      let next = state;
      let patch: Partial<AlertsData> | undefined;
      for (const entry of entries) {
        const merged = mergeRemoteInboxEntry(next, entry);
        if (merged.patch) {
          next = { ...next, ...merged.patch };
          patch = { ...patch, ...merged.patch };
        }
        const key = JSON.stringify([entry.scope, merged.item.id]);
        mergedEntries.set(key, { scope: entry.scope, expected: merged.item });
        if (merged.inserted) insertedKeys.add(key);
      }
      return patch;
    });
    if (started !== lifecycleEpoch) return [];

    // A storage write can succeed before its readback fails. Keep its first banner eligible for retry.
    if (snapshot && showNotifications) {
      for (const key of insertedKeys) {
        pendingRemoteInboxNotifications.add(key);
        if (pendingRemoteInboxNotifications.size > MAX_PENDING_REMOTE_INBOX_NOTIFICATIONS) {
          pendingRemoteInboxNotifications.delete(pendingRemoteInboxNotifications.values().next().value!);
        }
      }
    }
    const accepted = await readBackAlertsInbox(started, [...mergedEntries.values()], canCommit);
    if (started !== lifecycleEpoch || !canCommit()) return [];
    return accepted.map(({ scope, expected }) => ({
      scope,
      item: expected,
      notify: showNotifications && pendingRemoteInboxNotifications.delete(JSON.stringify([scope, expected.id]))
    }));
  } catch {
    return [];
  }
}

export async function captureDurableAlertsSnapshot(): Promise<DurableAlertsSnapshot> {
  const snapshot = await writeAlertsSnapshot(true);
  if (!snapshot) throw new Error('Alert storage was reset while capturing a snapshot');
  return snapshot;
}

function normalizePersistedPayload(raw: unknown): AlertsData {
  const defaults = createInitialData();
  if (!raw || typeof raw !== 'object') return defaults;
  const data = raw as Partial<PersistedAlertsPayload>;

  const rulesByScope: Record<string, AlertRule[]> = {};
  if (data.rulesByScope && typeof data.rulesByScope === 'object') {
    for (const [scope, list] of Object.entries(data.rulesByScope)) {
      if (Array.isArray(list)) {
        rulesByScope[scope] = pruneRulesList(
          list
            .filter((r): r is AlertRule => Boolean(r && typeof r === 'object' && r.id))
            .map(rule => {
              const revision = rule.clientRevision;
              return rule.armRevision === undefined &&
                typeof revision === 'number' &&
                Number.isSafeInteger(revision) &&
                revision > 0
                ? { ...rule, armRevision: revision }
                : rule;
            })
        );
      }
    }
  }

  const inboxByScope: Record<string, AlertInboxItem[]> = {};
  if (data.inboxByScope && typeof data.inboxByScope === 'object') {
    for (const [scope, list] of Object.entries(data.inboxByScope)) {
      if (Array.isArray(list)) {
        inboxByScope[scope] = list
          .map(sanitizeInboxItem)
          .filter((item): item is AlertInboxItem => item !== null)
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, MAX_INBOX_EVENTS_PER_SCOPE);
      }
    }
  }

  const dedupLedger =
    data.dedupLedger && typeof data.dedupLedger === 'object' ? pruneDedupLedger(data.dedupLedger, Date.now()) : {};

  const rearmState: Record<string, boolean> = {};
  if (data.rearmState && typeof data.rearmState === 'object') {
    for (const [key, val] of Object.entries(data.rearmState)) {
      if (typeof val === 'boolean') rearmState[key] = val;
    }
  }

  const dismissedMismatchScopes: Record<string, boolean> = {};
  if (data.dismissedMismatchScopes && typeof data.dismissedMismatchScopes === 'object') {
    for (const [key, val] of Object.entries(data.dismissedMismatchScopes)) {
      if (typeof val === 'boolean') dismissedMismatchScopes[key] = val;
    }
  }

  const registeredEndpoint =
    data.remoteSyncState && typeof data.remoteSyncState === 'object'
      ? readRegisteredEndpoint(data.remoteSyncState.registeredEndpoint)
      : undefined;
  const retiredDevices: AlertsDeviceRetirement[] = [];
  if (Array.isArray(data.remoteSyncState?.retiredDevices)) {
    for (const record of data.remoteSyncState.retiredDevices) {
      if (!record || typeof record !== 'object') continue;
      const endpoint = readRegisteredEndpoint(record.endpoint);
      if (
        !endpoint ||
        typeof record.id !== 'string' ||
        typeof record.deviceId !== 'string' ||
        typeof record.vaultPublicKey !== 'string'
      ) {
        continue;
      }
      retiredDevices.push({
        id: record.id,
        endpoint,
        deviceId: record.deviceId,
        vaultPublicKey: record.vaultPublicKey,
        ...(typeof record.registrationId === 'string' || record.registrationId === null
          ? { registrationId: record.registrationId }
          : {})
      });
    }
  }
  const remoteSyncState: AlertsRemoteSyncState =
    data.remoteSyncState && typeof data.remoteSyncState === 'object'
      ? {
          profileRegistered: Boolean(data.remoteSyncState.profileRegistered),
          ...(typeof data.remoteSyncState.registeredAccountPublicKey === 'string'
            ? { registeredAccountPublicKey: data.remoteSyncState.registeredAccountPublicKey }
            : {}),
          ...(typeof data.remoteSyncState.registeredNetwork === 'string'
            ? { registeredNetwork: data.remoteSyncState.registeredNetwork }
            : {}),
          ...(data.remoteSyncState.registeredScopeConfirmed === true ? { registeredScopeConfirmed: true } : {}),
          ...(typeof data.remoteSyncState.registeredVaultPublicKey === 'string'
            ? { registeredVaultPublicKey: data.remoteSyncState.registeredVaultPublicKey }
            : {}),
          ...(registeredEndpoint ? { registeredEndpoint } : {}),
          ...(typeof data.remoteSyncState.deviceId === 'string' ? { deviceId: data.remoteSyncState.deviceId } : {}),
          ...(typeof data.remoteSyncState.registrationId === 'string' || data.remoteSyncState.registrationId === null
            ? { registrationId: data.remoteSyncState.registrationId }
            : {}),
          ...(typeof data.remoteSyncState.pendingUnregisterDeviceId === 'string'
            ? { pendingUnregisterDeviceId: data.remoteSyncState.pendingUnregisterDeviceId }
            : {}),
          ...(retiredDevices.length ? { retiredDevices } : {}),
          ...(typeof data.remoteSyncState.pushTokenHash === 'string'
            ? { pushTokenHash: data.remoteSyncState.pushTokenHash }
            : {}),
          ...(data.remoteSyncState.lastSyncedPrivacyMode === 'private' ||
          data.remoteSyncState.lastSyncedPrivacyMode === 'rich'
            ? { lastSyncedPrivacyMode: data.remoteSyncState.lastSyncedPrivacyMode }
            : {}),
          ...(typeof data.remoteSyncState.lastSyncedQuietHoursJson === 'string'
            ? { lastSyncedQuietHoursJson: data.remoteSyncState.lastSyncedQuietHoursJson }
            : {}),
          ...(typeof data.remoteSyncState.lastSyncedCategoriesJson === 'string'
            ? { lastSyncedCategoriesJson: data.remoteSyncState.lastSyncedCategoriesJson }
            : {}),
          ...(typeof data.remoteSyncState.lastSyncAt === 'number'
            ? { lastSyncAt: data.remoteSyncState.lastSyncAt }
            : {}),
          lastError: typeof data.remoteSyncState.lastError === 'string' ? data.remoteSyncState.lastError : null
        }
      : defaultRemoteSyncState();

  let ruleSequence =
    typeof data.ruleSequence === 'number' && Number.isSafeInteger(data.ruleSequence)
      ? Math.max(0, data.ruleSequence)
      : 0;
  for (const list of Object.values(rulesByScope)) {
    for (const { clientRevision } of list) {
      if (typeof clientRevision === 'number' && Number.isSafeInteger(clientRevision)) {
        ruleSequence = Math.max(ruleSequence, clientRevision);
      }
    }
  }

  return {
    ruleSequence,
    preferences: normalizePreferences(data.preferences),
    rulesByScope,
    inboxByScope,
    dedupLedger,
    rearmState,
    dismissedMismatchScopes,
    pendingMismatchAccount:
      typeof data.pendingMismatchAccount === 'string' && data.pendingMismatchAccount.trim()
        ? data.pendingMismatchAccount.trim()
        : null,
    remoteSyncState,
    osSnoozeIntents: normalizeOsSnoozeIntents(data.osSnoozeIntents, Date.now())
  };
}

function isThresholdRule(
  rule: AlertRule
): rule is Extract<AlertRule, { kind: 'spot_price_target' | 'perps_price_target' | 'prediction_odds_target' }> {
  return (
    rule.kind === 'spot_price_target' || rule.kind === 'perps_price_target' || rule.kind === 'prediction_odds_target'
  );
}

function matchesObservedRule(rule: AlertRule, observed: ObservedRule): boolean {
  return (
    rule.id === observed.id &&
    rule.clientRevision === observed.clientRevision &&
    rule.armRevision === observed.armRevision &&
    rule.status === observed.status &&
    (!isThresholdRule(rule) || !rule.params?.repeat || rule.triggerCount === observed.triggerCount)
  );
}

function matchInboxSnoozeRule(state: AlertsData, scope: string, event: InboxSnoozeEvent): AlertRule | undefined {
  if (!event.ruleId) return;
  const rule = state.rulesByScope[scope]?.find(item => item.id === event.ruleId || item.remoteRuleId === event.ruleId);
  if (!rule || rule.status === 'paused') return;
  if (event.ruleArmRev !== undefined) return rule.armRevision === event.ruleArmRev ? rule : undefined;
  return event.createdAt >= Math.max(rule.editedAt ?? rule.createdAt, rule.reactivatedAt ?? 0) ? rule : undefined;
}

export function findInboxSnoozeRule(scope: string, event: InboxSnoozeEvent): AlertRule | undefined {
  return matchInboxSnoozeRule(useAlertsStore.getState(), scope, event);
}

/** An OS Snooze held until the named inbox event is actually stored. */
export interface OsSnoozeIntent {
  eventId: string;
  scope?: string;
  ruleId?: string;
  tappedAt: number;
  claimToken?: string;
  claimUntil?: number;
  settled?: true;
}

export interface OsSnoozeEnqueue {
  eventId: string;
  scope?: string;
  ruleId?: string;
  tappedAt?: number;
}

export interface OsSnoozeRemoteClaim {
  eventId: string;
  scope: string;
  ruleId: string;
  ruleArmRev: number;
  tappedAt: number;
  claimToken: string;
  claimUntil: number;
}

export type OsSnoozeClaimOutcome = 'applied' | 'stale' | 'retry';

const OS_SNOOZE_CLAIM_LEASE_MS = 2 * 60 * 1000;

export function splitAlertScopeKey(scope: string): { accountPublicKey: string; network: string } {
  const sep = scope.lastIndexOf(':');
  if (sep <= 0) return { accountPublicKey: 'anon', network: scope || 'testnet' };
  return { accountPublicKey: scope.slice(0, sep), network: scope.slice(sep + 1) };
}

function osSnoozeRemainingMs(tappedAt: number, now: number): number {
  return tappedAt + ALERT_DEFAULT_SNOOZE_MS - now;
}

function withoutOsSnoozeIntent(
  intents: Record<string, OsSnoozeIntent>,
  eventId: string
): Record<string, OsSnoozeIntent> {
  if (!intents[eventId]) return intents;
  const next = { ...intents };
  delete next[eventId];
  return next;
}

function normalizeOsSnoozeIntents(raw: unknown, now: number): Record<string, OsSnoozeIntent> {
  if (!raw || typeof raw !== 'object') return {};
  const intents: Record<string, OsSnoozeIntent> = Object.create(null);
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const intent = value as Partial<OsSnoozeIntent>;
    const eventId = typeof intent.eventId === 'string' && intent.eventId.trim() ? intent.eventId.trim() : key.trim();
    const tappedAt = intent.tappedAt;
    if (!eventId || typeof tappedAt !== 'number' || !Number.isFinite(tappedAt) || tappedAt <= 0) continue;
    if (osSnoozeRemainingMs(tappedAt, now) <= 0) continue;
    const scope = typeof intent.scope === 'string' && intent.scope.trim() ? intent.scope : undefined;
    const ruleId = typeof intent.ruleId === 'string' && intent.ruleId.trim() ? intent.ruleId : undefined;
    const claimToken = typeof intent.claimToken === 'string' && intent.claimToken ? intent.claimToken : undefined;
    const claimUntil =
      typeof intent.claimUntil === 'number' && Number.isFinite(intent.claimUntil) ? intent.claimUntil : undefined;
    intents[eventId] = {
      eventId,
      tappedAt,
      ...(scope ? { scope } : {}),
      ...(ruleId ? { ruleId } : {}),
      ...(intent.settled === true ? { settled: true as const } : {}),
      ...(claimToken && claimUntil !== undefined && claimUntil > now ? { claimToken, claimUntil } : {})
    };
  }
  return intents;
}

function locateOsSnoozeInbox(
  state: AlertsData,
  eventId: string,
  scope: string | undefined
): { scope: string; item: AlertInboxItem } | null {
  if (scope) {
    const item = state.inboxByScope[scope]?.find(entry => entry.id === eventId);
    return item ? { scope, item } : null;
  }
  const hits: Array<{ scope: string; item: AlertInboxItem }> = [];
  for (const [key, list] of Object.entries(state.inboxByScope)) {
    const item = list.find(entry => entry.id === eventId);
    if (!item) continue;
    hits.push({ scope: key, item });
    if (hits.length > 1) return null;
  }
  return hits[0] ?? null;
}

function osSnoozeRuleIdsConflict(state: AlertsData, scope: string, left?: string, right?: string): boolean {
  if (!left || !right || left === right) return false;
  return !(state.rulesByScope[scope] ?? []).some(
    rule => (rule.id === left || rule.remoteRuleId === left) && (rule.id === right || rule.remoteRuleId === right)
  );
}

function osSnoozeLocalRule(state: AlertsData, scope: string, ruleId: string | undefined): boolean {
  if (!ruleId) return false;
  return (state.rulesByScope[scope] ?? []).some(rule => rule.id === ruleId || rule.remoteRuleId === ruleId);
}

function withInboxSnooze(
  state: AlertsData,
  scope: string,
  event: InboxSnoozeEvent,
  durationMs: number,
  now: number
): Partial<AlertsData> | undefined {
  if (!event.ruleId || !(event.createdAt > 0) || !(durationMs > 0)) return;
  const rules = state.rulesByScope[scope];
  const current = matchInboxSnoozeRule(state, scope, event);
  if (!rules || !current) return;
  const revision = nextRuleRevision(state.ruleSequence);
  const patch = {
    snoozedUntilMs: now + durationMs,
    updatedAt: now,
    clientRevision: revision,
    editedAt: now,
    armRevision: current.armRevision ?? revision
  };
  return {
    ...replaceScopedRules(
      state,
      scope,
      rules.map(rule => (rule.id === current.id ? { ...rule, ...patch } : rule))
    ),
    ruleSequence: Math.max(state.ruleSequence, revision)
  };
}

function enqueueOsSnooze(state: AlertsData, enqueue: OsSnoozeEnqueue, now: number): AlertsData {
  const eventId = enqueue.eventId.trim();
  if (!eventId) return state;
  const tappedAt = typeof enqueue.tappedAt === 'number' && enqueue.tappedAt > 0 ? enqueue.tappedAt : now;
  const existing = Object.hasOwn(state.osSnoozeIntents, eventId) ? state.osSnoozeIntents[eventId] : undefined;
  if (existing && osSnoozeRemainingMs(existing.tappedAt, now) > 0) {
    const scope = existing.scope ?? enqueue.scope;
    const ruleId = existing.ruleId ?? enqueue.ruleId;
    if (scope === existing.scope && ruleId === existing.ruleId) return state;
    return {
      ...state,
      osSnoozeIntents: {
        ...state.osSnoozeIntents,
        [eventId]: {
          ...existing,
          ...(scope ? { scope } : {}),
          ...(ruleId ? { ruleId } : {})
        }
      }
    };
  }
  const scope = enqueue.scope;
  const ruleId = enqueue.ruleId;
  return {
    ...state,
    osSnoozeIntents: {
      ...state.osSnoozeIntents,
      [eventId]: { eventId, tappedAt, ...(scope ? { scope } : {}), ...(ruleId ? { ruleId } : {}) }
    }
  };
}

function stepOsSnooze(
  state: AlertsData,
  intent: OsSnoozeIntent,
  now: number,
  canClaimRemote: (scope: string) => boolean
): { intents: Record<string, OsSnoozeIntent>; patch?: Partial<AlertsData>; claim?: OsSnoozeRemoteClaim } | undefined {
  if (osSnoozeRemainingMs(intent.tappedAt, now) <= 0) {
    return { intents: withoutOsSnoozeIntent(state.osSnoozeIntents, intent.eventId) };
  }
  if (intent.settled || (intent.claimToken && intent.claimUntil !== undefined && intent.claimUntil > now)) return;
  const located = locateOsSnoozeInbox(state, intent.eventId, intent.scope);
  if (!located) return;
  const { scope, item } = located;
  if (osSnoozeRuleIdsConflict(state, scope, intent.ruleId, item.ruleId)) {
    return { intents: withoutOsSnoozeIntent(state.osSnoozeIntents, intent.eventId) };
  }
  const ruleId = item.ruleId ?? intent.ruleId;
  if (!ruleId || !Number.isFinite(item.createdAt) || item.createdAt <= 0 || item.remoteEventTimeUnknown) return;
  const event: InboxSnoozeEvent = { ruleId, ruleArmRev: item.ruleArmRev, createdAt: item.createdAt };
  if (osSnoozeLocalRule(state, scope, ruleId) || osSnoozeLocalRule(state, scope, intent.ruleId)) {
    const snoozed = withInboxSnooze(state, scope, event, osSnoozeRemainingMs(intent.tappedAt, now), now);
    if (!snoozed) return { intents: withoutOsSnoozeIntent(state.osSnoozeIntents, intent.eventId) };
    return {
      intents: { ...state.osSnoozeIntents, [intent.eventId]: { ...intent, scope, ruleId, settled: true } },
      patch: snoozed
    };
  }
  const arm = item.ruleArmRev;
  if (typeof arm !== 'number' || !Number.isSafeInteger(arm) || arm < 1 || !canClaimRemote(scope)) return;
  const claimToken = crypto.randomUUID();
  const claimUntil = now + OS_SNOOZE_CLAIM_LEASE_MS;
  return {
    intents: {
      ...state.osSnoozeIntents,
      [intent.eventId]: { ...intent, scope, ruleId, claimToken, claimUntil }
    },
    claim: {
      eventId: intent.eventId,
      scope,
      ruleId,
      ruleArmRev: arm,
      tappedAt: intent.tappedAt,
      claimToken,
      claimUntil
    }
  };
}

function planOsSnoozes(
  state: AlertsData,
  now: number,
  canClaimRemote: (scope: string) => boolean
): { patch?: Partial<AlertsData>; claims: OsSnoozeRemoteClaim[] } {
  let next = state;
  const claims: OsSnoozeRemoteClaim[] = [];
  for (const intent of Object.values(next.osSnoozeIntents)) {
    const current = next.osSnoozeIntents[intent.eventId];
    if (!current) continue;
    const step = stepOsSnooze(next, current, now, canClaimRemote);
    if (!step) continue;
    if (step.claim) claims.push(step.claim);
    next = { ...next, ...step.patch, osSnoozeIntents: step.intents };
  }
  if (
    next.osSnoozeIntents === state.osSnoozeIntents &&
    next.rulesByScope === state.rulesByScope &&
    next.ruleSequence === state.ruleSequence
  ) {
    return { claims: [] };
  }
  return {
    claims,
    patch: {
      osSnoozeIntents: next.osSnoozeIntents,
      rulesByScope: next.rulesByScope,
      rearmState: next.rearmState,
      ruleSequence: next.ruleSequence
    }
  };
}

export async function syncOsSnoozes(
  enqueue?: OsSnoozeEnqueue,
  now = Date.now(),
  canClaimRemote: (scope: string) => boolean = () => true
): Promise<OsSnoozeRemoteClaim[]> {
  if (enqueue?.eventId) {
    mutateAlerts(state => {
      const next = enqueueOsSnooze(state, enqueue, now);
      return next === state ? undefined : { osSnoozeIntents: next.osSnoozeIntents };
    });
  }
  let claims: OsSnoozeRemoteClaim[] = [];
  const persisted = await writeAlertsSnapshot(false, state => {
    const planned = planOsSnoozes(state, now, canClaimRemote);
    claims = planned.claims;
    return planned.patch;
  }).catch(() => undefined);
  return persisted ? claims : [];
}

export async function finishOsSnoozeClaim(
  eventId: string,
  token: string,
  outcome: OsSnoozeClaimOutcome,
  now = Date.now()
): Promise<void> {
  await writeAlertsSnapshot(false, state => {
    const current = state.osSnoozeIntents[eventId];
    if (!current || current.claimToken !== token) return;
    const next = { ...state.osSnoozeIntents };
    if (osSnoozeRemainingMs(current.tappedAt, now) <= 0) {
      delete next[eventId];
    } else {
      next[eventId] = {
        ...current,
        claimToken: undefined,
        claimUntil: undefined,
        ...(outcome === 'retry' ? {} : { settled: true })
      };
    }
    return { osSnoozeIntents: next };
  }).catch(() => undefined);
}

/** Scope known from one local rule, otherwise the single inbox row for this event. */
export function resolveOsSnoozeTarget(alertId: string, explicitRuleId?: string): { scope?: string; ruleId?: string } {
  const state = useAlertsStore.getState();
  if (explicitRuleId) {
    const scopes = Object.entries(state.rulesByScope).filter(([, rules]) =>
      rules.some(rule => rule.id === explicitRuleId)
    );
    if (scopes.length === 1) return { scope: scopes[0]?.[0], ruleId: explicitRuleId };
  }
  const hits: Array<{ scope: string; ruleId?: string }> = [];
  for (const [scope, list] of Object.entries(state.inboxByScope)) {
    const item = list.find(entry => entry.id === alertId);
    if (item) hits.push({ scope, ruleId: explicitRuleId ?? item.ruleId });
  }
  if (hits.length === 1) return { scope: hits[0]?.scope, ruleId: hits[0]?.ruleId };
  return { ruleId: explicitRuleId };
}

function replaceScopedRules(state: AlertsData, scope: string, rules: AlertRule[]) {
  const nextRules = pruneRulesList(rules);
  const kept = new Set(nextRules.map(rule => rule.id));
  const rearmState = { ...state.rearmState };
  for (const rule of state.rulesByScope[scope] ?? []) {
    if (!kept.has(rule.id)) delete rearmState[rule.id];
  }
  return { rulesByScope: { ...state.rulesByScope, [scope]: nextRules }, rearmState };
}

export const useAlertsStore = create<AlertsStoreState>()(
  subscribeWithSelector((set, get) => ({
    hydrated: false,
    ...createInitialData(),

    async hydrate() {
      ensureAlertsStorageListener();
      const started = lifecycleEpoch;
      try {
        await inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
          const stored = await getStorageProvider().get([ALERTS_STORE_STORAGE_KEY]);
          if (started === lifecycleEpoch) adoptStoredAlerts(stored?.[ALERTS_STORE_STORAGE_KEY]);
        });
      } catch {
        if (started === lifecycleEpoch) set({ hydrated: true });
      }
    },

    setPreferences(patch) {
      mutateAlerts(state => {
        const nextPrefs = normalizePreferences({
          ...state.preferences,
          ...patch,
          quietHours: {
            ...state.preferences.quietHours,
            ...(patch.quietHours ?? {})
          },
          categories: {
            ...state.preferences.categories,
            ...(patch.categories ?? {})
          }
        });
        return { preferences: nextPrefs };
      });
    },

    setFocusMute(durationMs, now = Date.now()) {
      mutateAlerts(state => ({
        preferences: {
          ...state.preferences,
          focusMuteUntilMs: durationMs === null ? null : now + Math.max(0, durationMs)
        }
      }));
    },

    addRule(input, now = Date.now()) {
      const rule: AlertRule = {
        id: input.id ?? generateRuleId(),
        ...(input.remoteRuleId ? { remoteRuleId: input.remoteRuleId } : {}),
        kind: input.kind,
        category: input.category,
        network: input.network,
        ...(input.accountPublicKey ? { accountPublicKey: input.accountPublicKey } : {}),
        status: input.status ?? 'active',
        params: input.params,
        cooldownSec: input.cooldownSec ?? 300,
        ...(typeof input.expiresAt === 'number' ? { expiresAt: input.expiresAt } : {}),
        triggerCount: 0,
        createdAt: now,
        updatedAt: now
      } as AlertRule;
      return get().upsertRule(rule);
    },

    upsertRule(rule) {
      const scope = buildAlertScopeKey(rule.accountPublicKey, rule.network);
      const replacing = get().rulesByScope[scope]?.some(item => item.id === rule.id);
      const ruleSequence = nextRuleRevision(get().ruleSequence);
      const revisedRule = {
        ...rule,
        clientRevision: ruleSequence,
        armRevision: ruleSequence,
        editedAt: rule.updatedAt
      };
      mutateAlerts(state => {
        const existing = state.rulesByScope[scope] ?? [];
        const current = existing.find(item => item.id === rule.id);
        if ((!current && replacing) || (current?.clientRevision ?? 0) >= ruleSequence) return;
        const next = replaceScopedRules(state, scope, [revisedRule, ...existing.filter(item => item.id !== rule.id)]);
        if (next.rulesByScope[scope]?.some(item => item.id === rule.id))
          next.rearmState[rule.id] = rule.status === 'active';
        return {
          ...next,
          ruleSequence: Math.max(state.ruleSequence, ruleSequence)
        };
      });
      return revisedRule;
    },

    updateRule(scope, ruleId, patch) {
      const observed = get().rulesByScope[scope]?.find(rule => rule.id === ruleId);
      if (!observed) return;
      const updatedAt = patch.updatedAt ?? Date.now();
      const newArm = patch.params !== undefined || (patch.status === 'active' && observed.status !== 'active');
      const edited =
        newArm ||
        (patch.status !== undefined && patch.status !== observed.status) ||
        ('snoozedUntilMs' in patch && patch.snoozedUntilMs !== observed.snoozedUntilMs) ||
        ('expiresAt' in patch && patch.expiresAt !== observed.expiresAt) ||
        (patch.cooldownSec !== undefined && patch.cooldownSec !== observed.cooldownSec);
      const revision = edited ? nextRuleRevision(get().ruleSequence) : undefined;

      mutateAlerts(state => {
        const existing = state.rulesByScope[scope];
        const current = existing?.find(rule => rule.id === ruleId);
        if (!existing || !current) return;
        if (
          revision === undefined ? !matchesObservedRule(current, observed) : (current.clientRevision ?? 0) >= revision
        )
          return;
        const updated = {
          ...current,
          ...patch,
          ...(revision === undefined ? {} : { clientRevision: revision, editedAt: updatedAt }),
          ...(revision !== undefined && (newArm || current.armRevision === undefined) ? { armRevision: revision } : {}),
          updatedAt
        } as AlertRule;
        const next = replaceScopedRules(
          state,
          scope,
          existing.map(rule => (rule.id === ruleId ? updated : rule))
        );
        if (newArm) next.rearmState[ruleId] = updated.status === 'active';
        return { ...next, ruleSequence: Math.max(state.ruleSequence, revision ?? 0) };
      });
    },

    applyRuleOutcome(scope, observed, patch, armed) {
      mutateAlerts(state => {
        const existing = state.rulesByScope[scope];
        if (!existing?.some(rule => matchesObservedRule(rule, observed))) return;
        return {
          rulesByScope: {
            ...state.rulesByScope,
            [scope]: existing.map(rule => (rule.id === observed.id ? { ...rule, ...patch } : rule))
          },
          ...(armed === undefined ? {} : { rearmState: { ...state.rearmState, [observed.id]: armed } })
        };
      });
    },

    toggleRuleStatus(scope, ruleId, now = Date.now()) {
      const existing = get().rulesByScope[scope]?.find(rule => rule.id === ruleId);
      if (!existing) return;
      const nextStatus: AlertRuleStatus = existing.status === 'active' ? 'paused' : 'active';
      const reactivatedAt =
        nextStatus === 'active'
          ? Math.max(1, now, typeof existing.reactivatedAt === 'number' ? existing.reactivatedAt + 1 : 0)
          : existing.reactivatedAt;
      get().updateRule(scope, ruleId, {
        status: nextStatus,
        snoozedUntilMs: nextStatus === 'active' ? undefined : existing.snoozedUntilMs,
        ...(reactivatedAt !== undefined ? { reactivatedAt } : {}),
        updatedAt: now
      });
    },

    unsnoozeRule(scope, ruleId, now = Date.now()) {
      const existing = get().rulesByScope[scope]?.find(rule => rule.id === ruleId);
      if (!existing) return;
      get().updateRule(scope, ruleId, { snoozedUntilMs: undefined, updatedAt: now });
    },

    deleteRule(scope, ruleId) {
      if (!get().rulesByScope[scope]?.some(rule => rule.id === ruleId)) return;
      const revision = nextRuleRevision(get().ruleSequence);
      mutateAlerts(state => {
        const existing = state.rulesByScope[scope];
        const current = existing?.find(rule => rule.id === ruleId);
        if (!existing || !current || (current.clientRevision ?? 0) >= revision) return;
        return {
          ...replaceScopedRules(
            state,
            scope,
            existing.filter(rule => rule.id !== ruleId)
          ),
          ruleSequence: Math.max(state.ruleSequence, revision)
        };
      });
      return revision;
    },

    snoozeRule(scope, ruleId, durationMs = ALERT_DEFAULT_SNOOZE_MS, now = Date.now()) {
      get().updateRule(scope, ruleId, {
        snoozedUntilMs: now + Math.max(0, durationMs),
        updatedAt: now
      });
    },

    snoozeInboxRule(scope, event, durationMs = ALERT_DEFAULT_SNOOZE_MS, { remoteApplied = false } = {}) {
      const observed = findInboxSnoozeRule(scope, event);
      if (!observed) return;
      const now = Date.now();
      const snoozedUntilMs = now + Math.max(0, durationMs);
      const revision = remoteApplied ? undefined : nextRuleRevision(get().ruleSequence);
      mutateAlerts(state => {
        const rules = state.rulesByScope[scope];
        const current = matchInboxSnoozeRule(state, scope, event);
        if (!rules || !current || !matchesObservedRule(current, observed)) return;
        const patch = {
          snoozedUntilMs,
          updatedAt: now,
          ...(revision === undefined
            ? {}
            : { clientRevision: revision, editedAt: now, armRevision: current.armRevision ?? revision })
        };
        return {
          ...replaceScopedRules(
            state,
            scope,
            rules.map(rule => (rule.id === current.id ? { ...rule, ...patch } : rule))
          ),
          ruleSequence: Math.max(state.ruleSequence, revision ?? 0)
        };
      });
    },

    recordInboxItem(scope, item) {
      const clean = sanitizeInboxItem(item);
      if (!clean) return;
      mutateAlerts(state => replaceInboxItem(state, scope, clean));
    },

    markInboxRead(scope, itemId, readAt = Date.now()) {
      mutateAlerts(state => {
        const existing = state.inboxByScope[scope];
        if (!existing) return;
        let changed = false;
        const nextList = existing.map(item => {
          if (item.id === itemId && !item.readAt) {
            changed = true;
            return { ...item, readAt };
          }
          return item;
        });
        if (!changed) return;
        return {
          inboxByScope: { ...state.inboxByScope, [scope]: nextList }
        };
      });
    },

    markAllInboxRead(scope, readAt = Date.now()) {
      const visibleIds = new Set(get().inboxByScope[scope]?.map(item => item.id));
      if (visibleIds.size === 0) return;
      mutateAlerts(state => {
        const existing = state.inboxByScope[scope];
        if (!existing) return;
        let changed = false;
        const nextList = existing.map(item => {
          if (visibleIds.has(item.id) && !item.readAt) {
            changed = true;
            return { ...item, readAt };
          }
          return item;
        });
        if (!changed) return;
        return {
          inboxByScope: { ...state.inboxByScope, [scope]: nextList }
        };
      });
    },

    clearInbox(scope) {
      const visibleIds = new Set(get().inboxByScope[scope]?.map(item => item.id));
      if (visibleIds.size === 0) return;
      mutateAlerts(state => {
        const existing = state.inboxByScope[scope];
        if (!existing) return;
        const nextList = existing.filter(item => !visibleIds.has(item.id));
        if (nextList.length === existing.length) return;
        return { inboxByScope: { ...state.inboxByScope, [scope]: nextList } };
      });
    },

    shouldDispatchAndRecord(dedupKey, severity, cooldownMs, bypassCooldown, now = Date.now()) {
      const decision = localDedupDecision(get().dedupLedger[dedupKey], severity, cooldownMs, bypassCooldown, now);
      if (!decision.allowed) return decision;

      mutateAlerts(data => {
        if ((data.dedupLedger[dedupKey]?.timestamp ?? 0) > now) return;
        return {
          dedupLedger: pruneDedupLedger({ ...data.dedupLedger, [dedupKey]: { timestamp: now, severity } }, now)
        };
      });
      return decision;
    },

    setRearmed(ruleId, armed) {
      const observed = Object.values(get().rulesByScope)
        .flat()
        .find(rule => rule.id === ruleId);
      if (!observed) return;
      mutateAlerts(state => {
        const current = Object.values(state.rulesByScope)
          .flat()
          .find(rule => rule.id === ruleId);
        if (!current || !matchesObservedRule(current, observed) || state.rearmState[ruleId] === armed) return;
        return { rearmState: { ...state.rearmState, [ruleId]: armed } };
      });
    },

    isRuleArmed(ruleId) {
      const val = get().rearmState[ruleId];
      return val === undefined ? true : val;
    },

    dismissMismatchBanner(scope) {
      mutateAlerts(state => ({
        dismissedMismatchScopes: { ...state.dismissedMismatchScopes, [scope]: true },
        pendingMismatchAccount: null
      }));
    },

    setPendingMismatchAccount(pendingMismatchAccount) {
      mutateAlerts(() => ({ pendingMismatchAccount }));
    },

    setRemoteSyncState(patch) {
      mutateAlerts(state => {
        const next = typeof patch === 'function' ? patch(state.remoteSyncState) : patch;
        return next ? { remoteSyncState: { ...state.remoteSyncState, ...next } } : undefined;
      });
    },

    reset() {
      clearPendingMutations();
      storageEpoch = undefined;
      set({ hydrated: true, ...createInitialData() });
    }
  }))
);

export function selectUnreadAlertCount(state: AlertsStoreState, scope: string): number {
  const list = state.inboxByScope[scope];
  if (!list || list.length === 0) return 0;
  let count = 0;
  for (const item of list) {
    if (!item.readAt) count += 1;
  }
  return count;
}

export function selectUrgentUnreadCount(state: AlertsStoreState, scope: string): number {
  const list = state.inboxByScope[scope];
  if (!list || list.length === 0) return 0;
  let count = 0;
  for (const item of list) {
    if (!item.readAt && item.severity === 'urgent') count += 1;
  }
  return count;
}

export function ensureAlertsStorageListener(): void {
  if (alertsStorageListenerReady) return;
  alertsStorageListenerReady = true;
  try {
    const extStorage = (
      globalThis as {
        chrome?: {
          storage?: {
            onChanged?: { addListener?: (fn: (changes: Record<string, unknown>, area: string) => void) => void };
          };
        };
      }
    ).chrome?.storage?.onChanged;
    extStorage?.addListener?.((changes, area) => {
      if (area === 'local' && ALERTS_STORE_STORAGE_KEY in changes) {
        const value = changes[ALERTS_STORE_STORAGE_KEY] as { newValue?: PersistedAlertsPayload } | undefined;
        const payload = value?.newValue;
        if (
          payload?.writerId === alertsStorageWriterId &&
          typeof payload.writeSeq === 'number' &&
          payload.writeSeq <= alertsStorageWriteSeq
        ) {
          return;
        }
        void useAlertsStore.getState().hydrate();
      }
    });
  } catch {
    // Non-extension context
  }
}

onStorageCleared(() => {
  useAlertsStore.getState().reset();
  void useAlertsStore.getState().hydrate();
});
