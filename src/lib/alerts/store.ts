import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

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
}

export interface AlertsRemoteSyncState {
  profileRegistered: boolean;
  registeredAccountPublicKey?: string;
  deviceId?: string;
  pendingUnregisterDeviceId?: string;
  pushTokenHash?: string;
  lastSyncedPrivacyMode?: AlertPrivacyMode;
  lastSyncedQuietHoursJson?: string;
  lastSyncAt?: number;
  lastError?: string | null;
}

interface PersistedAlertsPayload {
  version: 1;
  writerId?: string;
  writeSeq?: number;
  ruleSequence: number;
  preferences: AlertPreferences;
  rulesByScope: Record<string, AlertRule[]>;
  inboxByScope: Record<string, AlertInboxItem[]>;
  dedupLedger: Record<string, DedupLedgerEntry>;
  rearmState: Record<string, boolean>;
  dismissedMismatchScopes: Record<string, boolean>;
  pendingMismatchAccount?: string | null;
  remoteSyncState: AlertsRemoteSyncState;
}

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
  toggleRuleStatus: (scope: string, ruleId: string, now?: number) => void;
  unsnoozeRule: (scope: string, ruleId: string, now?: number) => void;
  deleteRule: (scope: string, ruleId: string) => void;
  snoozeRule: (scope: string, ruleId: string, durationMs?: number, now?: number) => void;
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
  setRemoteSyncState: (patch: Partial<AlertsRemoteSyncState>) => void;
  reset: () => void;
}

const MAX_DEDUP_ENTRIES = 400;
const DEDUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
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

function createInitialData(): Omit<PersistedAlertsPayload, 'version'> {
  return {
    ruleSequence: 0,
    preferences: createDefaultAlertPreferences(),
    rulesByScope: {},
    inboxByScope: {},
    dedupLedger: {},
    rearmState: {},
    dismissedMismatchScopes: {},
    remoteSyncState: defaultRemoteSyncState()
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

function pruneDedupLedger(ledger: Record<string, DedupLedgerEntry>, now: number): Record<string, DedupLedgerEntry> {
  const entries = Object.entries(ledger).filter(([, entry]) => {
    return entry && Number.isFinite(entry.timestamp) && now - entry.timestamp <= DEDUP_RETENTION_MS;
  });
  entries.sort((a, b) => b[1].timestamp - a[1].timestamp);
  return Object.fromEntries(entries.slice(0, MAX_DEDUP_ENTRIES));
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

function snapshotForPersist(state: AlertsStoreState): PersistedAlertsPayload {
  return {
    version: 1,
    writerId: alertsStorageWriterId,
    writeSeq: ++alertsStorageWriteSeq,
    ruleSequence: state.ruleSequence,
    preferences: state.preferences,
    rulesByScope: state.rulesByScope,
    inboxByScope: state.inboxByScope,
    dedupLedger: state.dedupLedger,
    rearmState: state.rearmState,
    dismissedMismatchScopes: state.dismissedMismatchScopes,
    pendingMismatchAccount: state.pendingMismatchAccount,
    remoteSyncState: state.remoteSyncState
  };
}

let persistQueued = false;
let lifecycleEpoch = 0;

function persistSoon(readState: () => AlertsStoreState): void {
  const epochAtSchedule = lifecycleEpoch;
  if (persistQueued) return;
  persistQueued = true;
  void Promise.resolve().then(() => {
    persistQueued = false;
    if (epochAtSchedule !== lifecycleEpoch) {
      // hydrate() or reset() intervened before the queued write ran
      return;
    }
    const payload = snapshotForPersist(readState());
    void getStorageProvider()
      .set({ [ALERTS_STORE_STORAGE_KEY]: payload })
      .catch(() => {});
  });
}

export function flushAlertsPersistence(): Promise<void> {
  persistQueued = false;
  return getStorageProvider()
    .set({ [ALERTS_STORE_STORAGE_KEY]: snapshotForPersist(useAlertsStore.getState()) })
    .catch(() => {});
}

function normalizePersistedPayload(raw: unknown): ReturnType<typeof createInitialData> {
  const defaults = createInitialData();
  if (!raw || typeof raw !== 'object') return defaults;
  const data = raw as Partial<PersistedAlertsPayload>;

  const rulesByScope: Record<string, AlertRule[]> = {};
  if (data.rulesByScope && typeof data.rulesByScope === 'object') {
    for (const [scope, list] of Object.entries(data.rulesByScope)) {
      if (Array.isArray(list)) {
        rulesByScope[scope] = pruneRulesList(
          list.filter((r): r is AlertRule => Boolean(r && typeof r === 'object' && r.id))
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

  const remoteSyncState: AlertsRemoteSyncState =
    data.remoteSyncState && typeof data.remoteSyncState === 'object'
      ? {
          profileRegistered: Boolean(data.remoteSyncState.profileRegistered),
          ...(typeof data.remoteSyncState.registeredAccountPublicKey === 'string'
            ? { registeredAccountPublicKey: data.remoteSyncState.registeredAccountPublicKey }
            : {}),
          ...(typeof data.remoteSyncState.deviceId === 'string' ? { deviceId: data.remoteSyncState.deviceId } : {}),
          ...(typeof data.remoteSyncState.pendingUnregisterDeviceId === 'string'
            ? { pendingUnregisterDeviceId: data.remoteSyncState.pendingUnregisterDeviceId }
            : {}),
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
    remoteSyncState
  };
}

export const useAlertsStore = create<AlertsStoreState>()(
  subscribeWithSelector((set, get) => ({
    hydrated: false,
    ...createInitialData(),
    pendingMismatchAccount: null,

    async hydrate() {
      const epochAtStart = ++lifecycleEpoch;
      persistQueued = false;
      try {
        const stored = await getStorageProvider().get([ALERTS_STORE_STORAGE_KEY]);
        if (epochAtStart !== lifecycleEpoch) return;
        const rawStored = stored?.[ALERTS_STORE_STORAGE_KEY];
        const normalized = normalizePersistedPayload(rawStored);
        const hasExplicitPendingMismatch = Boolean(
          rawStored &&
          typeof rawStored === 'object' &&
          Object.prototype.hasOwnProperty.call(rawStored, 'pendingMismatchAccount')
        );
        let retainedNewerRule = false;
        set(state => {
          for (const [scope, storedRules] of Object.entries(normalized.rulesByScope)) {
            const localRules = new Map(state.rulesByScope[scope]?.map(rule => [rule.id, rule]));
            normalized.rulesByScope[scope] = storedRules.map(rule => {
              const local = localRules.get(rule.id);
              if (local && (local.clientRevision ?? 0) > (rule.clientRevision ?? 0)) {
                retainedNewerRule = true;
                const localArmed = state.rearmState[rule.id];
                if (localArmed === undefined) delete normalized.rearmState[rule.id];
                else normalized.rearmState[rule.id] = localArmed;
                return local;
              }
              return rule;
            });
          }
          return {
            ...normalized,
            ruleSequence: Math.max(state.ruleSequence, normalized.ruleSequence),
            pendingMismatchAccount: hasExplicitPendingMismatch
              ? normalized.pendingMismatchAccount
              : state.pendingMismatchAccount,
            hydrated: true
          };
        });
        if (retainedNewerRule) persistSoon(get);
      } catch {
        if (epochAtStart === lifecycleEpoch) {
          set({ hydrated: true });
        }
      }
    },

    setPreferences(patch) {
      set(state => {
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
      persistSoon(get);
    },

    setFocusMute(durationMs, now = Date.now()) {
      set(state => ({
        preferences: {
          ...state.preferences,
          focusMuteUntilMs: durationMs === null ? null : now + Math.max(0, durationMs)
        }
      }));
      persistSoon(get);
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
      const ruleSequence = nextRuleRevision(get().ruleSequence);
      const revisedRule = {
        ...rule,
        clientRevision: ruleSequence,
        armRevision: ruleSequence,
        editedAt: rule.updatedAt
      };
      set(state => {
        const existing = state.rulesByScope[scope] ?? [];
        const filtered = existing.filter(item => item.id !== rule.id);
        const nextRules = pruneRulesList([revisedRule, ...filtered]);
        const nextRearm = { ...state.rearmState };
        if (nextRearm[rule.id] === undefined) {
          nextRearm[rule.id] = rule.status === 'active';
        }
        return {
          ruleSequence,
          rulesByScope: { ...state.rulesByScope, [scope]: nextRules },
          rearmState: nextRearm
        };
      });
      persistSoon(get);
      return revisedRule;
    },

    updateRule(scope, ruleId, patch) {
      set(state => {
        const existing = state.rulesByScope[scope];
        if (!existing) return state;
        let ruleSequence = state.ruleSequence;
        const nextRules = existing.map(rule => {
          if (rule.id !== ruleId) return rule;
          const updatedAt = patch.updatedAt ?? Date.now();
          const newArm = patch.params !== undefined || (patch.status === 'active' && rule.status !== 'active');
          const edited =
            newArm ||
            (patch.status !== undefined && patch.status !== rule.status) ||
            ('snoozedUntilMs' in patch && patch.snoozedUntilMs !== rule.snoozedUntilMs) ||
            ('expiresAt' in patch && patch.expiresAt !== rule.expiresAt) ||
            (patch.cooldownSec !== undefined && patch.cooldownSec !== rule.cooldownSec);
          if (edited) ruleSequence = nextRuleRevision(ruleSequence);
          return {
            ...rule,
            ...patch,
            ...(edited ? { clientRevision: ruleSequence, editedAt: updatedAt } : {}),
            ...(newArm ? { armRevision: ruleSequence } : {}),
            updatedAt
          } as AlertRule;
        });
        return {
          ruleSequence,
          rulesByScope: { ...state.rulesByScope, [scope]: pruneRulesList(nextRules) }
        };
      });
      persistSoon(get);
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
      if (nextStatus === 'active') {
        get().setRearmed(ruleId, true);
      }
    },

    unsnoozeRule(scope, ruleId, now = Date.now()) {
      const existing = get().rulesByScope[scope]?.find(rule => rule.id === ruleId);
      if (!existing) return;
      get().updateRule(scope, ruleId, { snoozedUntilMs: undefined, updatedAt: now });
    },

    deleteRule(scope, ruleId) {
      set(state => {
        const existing = state.rulesByScope[scope];
        if (!existing) return state;
        const nextRules = existing.filter(rule => rule.id !== ruleId);
        const { [ruleId]: _removed, ...restRearm } = state.rearmState;
        return {
          rulesByScope: { ...state.rulesByScope, [scope]: nextRules },
          rearmState: restRearm
        };
      });
      persistSoon(get);
    },

    snoozeRule(scope, ruleId, durationMs = ALERT_DEFAULT_SNOOZE_MS, now = Date.now()) {
      get().updateRule(scope, ruleId, {
        snoozedUntilMs: now + Math.max(0, durationMs),
        updatedAt: now
      });
    },

    recordInboxItem(scope, item) {
      const clean = sanitizeInboxItem(item);
      if (!clean) return;
      set(state => {
        const existing = state.inboxByScope[scope] ?? [];
        const deduped = existing.filter(candidate => candidate.id !== clean.id);
        const nextList = [clean, ...deduped]
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, MAX_INBOX_EVENTS_PER_SCOPE);
        return {
          inboxByScope: { ...state.inboxByScope, [scope]: nextList }
        };
      });
      persistSoon(get);
    },

    markInboxRead(scope, itemId, readAt = Date.now()) {
      set(state => {
        const existing = state.inboxByScope[scope];
        if (!existing) return state;
        let changed = false;
        const nextList = existing.map(item => {
          if (item.id === itemId && !item.readAt) {
            changed = true;
            return { ...item, readAt };
          }
          return item;
        });
        if (!changed) return state;
        return {
          inboxByScope: { ...state.inboxByScope, [scope]: nextList }
        };
      });
      persistSoon(get);
    },

    markAllInboxRead(scope, readAt = Date.now()) {
      set(state => {
        const existing = state.inboxByScope[scope];
        if (!existing) return state;
        let changed = false;
        const nextList = existing.map(item => {
          if (!item.readAt) {
            changed = true;
            return { ...item, readAt };
          }
          return item;
        });
        if (!changed) return state;
        return {
          inboxByScope: { ...state.inboxByScope, [scope]: nextList }
        };
      });
      persistSoon(get);
    },

    clearInbox(scope) {
      set(state => {
        if (!(scope in state.inboxByScope)) return state;
        return {
          inboxByScope: { ...state.inboxByScope, [scope]: [] }
        };
      });
      persistSoon(get);
    },

    shouldDispatchAndRecord(dedupKey, severity, cooldownMs, bypassCooldown, now = Date.now()) {
      const state = get();
      const prev = state.dedupLedger[dedupKey];
      const insideCooldown = Boolean(prev && now - prev.timestamp < Math.max(0, cooldownMs));
      const rankImproved = Boolean(prev && severityRank(severity) > severityRank(prev.severity));
      const escalated = Boolean(prev && severity === 'urgent' && prev.severity !== 'urgent');

      if (insideCooldown && !bypassCooldown && !rankImproved) {
        return { allowed: false, escalated: false };
      }

      const pruned = pruneDedupLedger(
        {
          ...state.dedupLedger,
          [dedupKey]: { timestamp: now, severity }
        },
        now
      );
      set({ dedupLedger: pruned });
      persistSoon(get);
      return { allowed: true, escalated };
    },

    setRearmed(ruleId, armed) {
      set(state => ({
        rearmState: { ...state.rearmState, [ruleId]: armed }
      }));
      persistSoon(get);
    },

    isRuleArmed(ruleId) {
      const val = get().rearmState[ruleId];
      return val === undefined ? true : val;
    },

    dismissMismatchBanner(scope) {
      set(state => ({
        dismissedMismatchScopes: { ...state.dismissedMismatchScopes, [scope]: true },
        pendingMismatchAccount: null
      }));
      persistSoon(get);
    },

    setPendingMismatchAccount(pendingMismatchAccount) {
      set({ pendingMismatchAccount });
      persistSoon(get);
    },

    setRemoteSyncState(patch) {
      set(state => ({
        remoteSyncState: { ...state.remoteSyncState, ...patch }
      }));
      persistSoon(get);
    },

    reset() {
      persistQueued = false;
      lifecycleEpoch += 1;
      set({ hydrated: true, pendingMismatchAccount: null, ...createInitialData() });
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

onStorageCleared(() => useAlertsStore.getState().reset());
