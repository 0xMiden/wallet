import { SharedEarnLocks } from 'lib/epoch/testing/earn-locks';
import { inStorageTurn } from 'lib/miden/front/storage';

import { ALERTS_STORE_STORAGE_KEY, MAX_ALERT_RULES_PER_SCOPE, MAX_INBOX_EVENTS_PER_SCOPE } from './constants';
import {
  buildAlertScopeKey,
  captureDurableAlertsSnapshot,
  claimLocalAlertDelivery,
  ensureAlertsStorageListener,
  finishOsSnoozeClaim,
  flushAlertsPersistence,
  inCurrentAlertsStorageTurn,
  persistAlertsInboxForAcknowledgement,
  persistRemoteInboxEntries,
  recordRemoteInboxEntry,
  selectUnreadAlertCount,
  selectUrgentUnreadCount,
  severityRank,
  splitAlertScopeKey,
  syncOsSnoozes,
  type AddAlertRuleInput,
  useAlertsStore
} from './store';
import type { AlertInboxItem } from './types';

const mockStorage = new Map<string, unknown>();
let mockStorageWriteFails = false;

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => Object.fromEntries(keys.map(k => [k, mockStorage.get(k)])),
    set: async (items: Record<string, unknown>) => {
      if (mockStorageWriteFails) throw new Error('Alerts storage unavailable');
      for (const [k, v] of Object.entries(items)) mockStorage.set(k, v);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) mockStorage.delete(k);
    }
  })
}));

describe('alerts persisted store', () => {
  beforeEach(() => {
    mockStorage.clear();
    mockStorageWriteFails = false;
    useAlertsStore.getState().reset();
  });

  async function storeWatchEvent() {
    const eventId = 'watch-snooze';
    const scope = buildAlertScopeKey('pk_watch_snooze', 'mainnet');
    const ruleId = 'watch_remote';
    const now = Date.now();
    useAlertsStore.getState().recordInboxItem(scope, {
      id: eventId,
      notificationId: 901,
      dedupKey: eventId,
      accountPublicKey: 'pk_watch_snooze',
      network: 'mainnet',
      ruleId,
      ruleArmRev: 9,
      kind: 'perps_fill',
      category: 'perps',
      severity: 'normal',
      redactedTitle: 'Bread',
      redactedBody: 'Open Bread',
      detailedTitle: 'Order filled',
      detailedBody: 'Review activity',
      route: '/alerts',
      createdAt: now - 1000
    });
    await flushAlertsPersistence();
    return { now, eventId, scope, ruleId };
  }

  const localAlert = {
    entityKey: 'spot:BTC',
    dedupKey: 'spot:BTC:threshold',
    kind: 'price_target',
    category: 'prices',
    severity: 'normal',
    network: 'mainnet',
    accountPublicKey: 'pk_local_claim',
    cooldownMs: 60_000,
    redactedTitle: 'Price alert',
    redactedBody: 'Open Wallet',
    detailedTitle: 'BTC crossed the target',
    detailedBody: 'Review the alert',
    route: '/alerts'
  } as const;
  const localAlertScope = buildAlertScopeKey(localAlert.accountPublicKey, localAlert.network);

  function durableLocalAlert() {
    const stored = mockStorage.get(ALERTS_STORE_STORAGE_KEY) as Partial<ReturnType<typeof useAlertsStore.getState>>;
    return {
      inbox: stored?.inboxByScope?.[localAlertScope] ?? [],
      ledger: Object.values(stored?.dedupLedger ?? {})
    };
  }

  async function withLocalClaimLock(test: () => Promise<void>): Promise<void> {
    const initialLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: new SharedEarnLocks() });
    try {
      await test();
    } finally {
      if (initialLocks) Object.defineProperty(navigator, 'locks', initialLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  }

  it('R5 local delivery claim reserves one durable inbox row across two extension windows', async () => {
    const popup = jest.requireActual<typeof import('./dispatcher')>('./dispatcher');
    const observed: ReturnType<typeof durableLocalAlert>[] = [];
    const sink = jest.fn(() => {
      observed.push(durableLocalAlert());
    });
    popup.registerPlatformNotificationSink(sink);
    try {
      await withLocalClaimLock(async () => {
        await useAlertsStore.getState().hydrate();
        await jest.isolateModulesAsync(async () => {
          const panelStore = jest.requireActual<typeof import('./store')>('./store');
          const panel = jest.requireActual<typeof import('./dispatcher')>('./dispatcher');
          await panelStore.useAlertsStore.getState().hydrate();
          panel.registerPlatformNotificationSink(sink);
          const nowMs = Date.now();
          const { claims } = await inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => ({
            claims: [popup.dispatchAlertEvent(localAlert, { nowMs }), panel.dispatchAlertEvent(localAlert, { nowMs })]
          }));

          const results = await Promise.all(claims);
          await Promise.all([flushAlertsPersistence(), panelStore.flushAlertsPersistence()]);
          expect(results.filter(result => result.status === 'dispatched').length).toBe(1);
          expect(results.filter(result => result.status === 'suppressed_cooldown').length).toBe(1);
          expect(sink).toHaveBeenCalledTimes(1);
          const accepted = results.find(result => result.status === 'dispatched')?.item;
          expect(durableLocalAlert()).toEqual({
            inbox: [accepted],
            ledger: [{ timestamp: nowMs, severity: 'normal' }]
          });
          expect(observed).toEqual([durableLocalAlert()]);
        });
      });
    } finally {
      popup.registerPlatformNotificationSink(null);
    }
  });

  it.each(['disarmed', 'rearmed'] as const)(
    'rejects a stale repeating threshold evaluation when the durable rule is %s',
    async phase => {
      const dispatcher = jest.requireActual<typeof import('./dispatcher')>('./dispatcher');
      const now = Date.now();
      const scope = localAlertScope;
      const store = useAlertsStore.getState();
      const rule = store.addRule(
        {
          kind: 'spot_price_target',
          category: 'prices',
          network: localAlert.network,
          accountPublicKey: localAlert.accountPublicKey,
          params: { symbol: 'BTC', direction: 'above', targetPrice: '100000', repeat: true }
        },
        now
      );
      await flushAlertsPersistence();

      const event = { ...localAlert, ruleId: rule.id, ruleArmRev: rule.armRevision };
      const trigger = (observed: typeof rule, nowMs: number) =>
        dispatcher.dispatchAlertEvent(event, { nowMs, ruleOutcome: { observed, nextArmed: false } });
      await expect(trigger(rule, now + 1)).resolves.toMatchObject({ status: 'dispatched' });
      expect(store.isRuleArmed(rule.id)).toBe(false);

      if (phase === 'rearmed') {
        store.setRearmed(rule.id, true);
        await flushAlertsPersistence();
      }
      const afterCooldown = now + localAlert.cooldownMs + 2;
      const stale = await trigger(rule, afterCooldown);
      expect({ status: stale.status, inbox: durableLocalAlert().inbox.length }).toEqual({
        status: 'suppressed_unavailable',
        inbox: 1
      });

      if (phase === 'disarmed') {
        store.setRearmed(rule.id, true);
        await flushAlertsPersistence();
      }
      const current = useAlertsStore.getState().rulesByScope[scope]![0]!;
      await expect(trigger(current, afterCooldown + 1)).resolves.toMatchObject({ status: 'dispatched' });
      expect(durableLocalAlert().inbox).toHaveLength(2);
    }
  );

  it('R5 local delivery claim suppresses a failed write and permits an exact retry', async () => {
    const dispatcher = jest.requireActual<typeof import('./dispatcher')>('./dispatcher');
    await useAlertsStore.getState().hydrate();
    const sink = jest.fn();
    dispatcher.registerPlatformNotificationSink(sink);
    const nowMs = Date.now();
    try {
      mockStorageWriteFails = true;
      const failed = await dispatcher.dispatchAlertEvent(localAlert, { nowMs });
      await flushAlertsPersistence();
      expect(sink.mock.calls.length).toBe(0);
      expect(failed.item).toBeUndefined();
      expect(durableLocalAlert()).toEqual({ inbox: [], ledger: [] });

      mockStorageWriteFails = false;
      const retried = await dispatcher.dispatchAlertEvent(localAlert, { nowMs });
      expect(retried.status).toBe('dispatched');
      expect(sink).toHaveBeenCalledTimes(1);
      expect(durableLocalAlert()).toEqual({
        inbox: [retried.item],
        ledger: [{ timestamp: nowMs, severity: 'normal' }]
      });
    } finally {
      mockStorageWriteFails = false;
      dispatcher.registerPlatformNotificationSink(null);
    }
  });

  it('R5 local delivery claim discards a queued dispatch when the store is reset', async () => {
    const dispatcher = jest.requireActual<typeof import('./dispatcher')>('./dispatcher');
    const sink = jest.fn();
    dispatcher.registerPlatformNotificationSink(sink);
    try {
      await withLocalClaimLock(async () => {
        await useAlertsStore.getState().hydrate();
        const resetMarker = { version: 1, storageEpoch: 'local-delivery-reset', pendingMismatchAccount: null };
        const { claim } = await inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
          const claim = dispatcher.dispatchAlertEvent(localAlert);
          mockStorage.set(ALERTS_STORE_STORAGE_KEY, resetMarker);
          return { claim };
        });
        const result = await claim;
        await flushAlertsPersistence();

        expect(sink.mock.calls.length).toBe(0);
        expect(result.item).toBeUndefined();
        expect(mockStorage.get(ALERTS_STORE_STORAGE_KEY)).toEqual(resetMarker);
        expect(durableLocalAlert()).toEqual({ inbox: [], ledger: [] });
      });
    } finally {
      dispatcher.registerPlatformNotificationSink(null);
    }
  });

  it('R5 local delivery claim uses only one platform or fallback sink after persistence', async () => {
    const dispatcher = jest.requireActual<typeof import('./dispatcher')>('./dispatcher');
    await useAlertsStore.getState().hydrate();
    const observed: number[] = [];
    const fallbackSink = jest.fn(() => {
      observed.push(durableLocalAlert().inbox.length);
    });
    const platformSink = jest.fn();
    try {
      const options = { fallbackSink, nowMs: Date.now() };
      const first = await dispatcher.dispatchAlertEvent(localAlert, options);
      expect(first.status).toBe('dispatched');
      expect(observed).toEqual([1]);

      dispatcher.registerPlatformNotificationSink(platformSink);
      const second = await dispatcher.dispatchAlertEvent(
        { ...localAlert, dedupKey: 'spot:BTC:second-threshold' },
        options
      );
      expect(second.status).toBe('dispatched');
      expect(fallbackSink).toHaveBeenCalledTimes(1);
      expect(platformSink).toHaveBeenCalledTimes(1);
    } finally {
      dispatcher.registerPlatformNotificationSink(null);
    }
  });

  it('returns no Watch snooze claim when durable claim storage fails', async () => {
    const { now, ...target } = await storeWatchEvent();
    mockStorageWriteFails = true;
    try {
      expect(await syncOsSnoozes(target, now)).toEqual([]);
    } finally {
      mockStorageWriteFails = false;
    }
  });

  it('rechecks Watch snooze ownership in storage and fences an expired claim', async () => {
    const { now, ...target } = await storeWatchEvent();
    const first = await syncOsSnoozes(target, now);
    expect(first).toHaveLength(1);
    await flushAlertsPersistence();

    useAlertsStore.setState({ osSnoozeIntents: {} });
    expect(await syncOsSnoozes(target, now + 1000)).toEqual([]);

    const afterLease = now + 3 * 60_000;
    const second = await syncOsSnoozes(undefined, afterLease);
    expect(second).toHaveLength(1);
    expect(second[0]!.claimToken).not.toBe(first[0]!.claimToken);
    await finishOsSnoozeClaim(target.eventId, first[0]!.claimToken, 'applied', afterLease);
    expect(useAlertsStore.getState().osSnoozeIntents[target.eventId]?.claimToken).toBe(second[0]!.claimToken);
  });

  it('restores the endpoint and category preferences acknowledged for a device registration', async () => {
    const lastSyncedCategoriesJson = JSON.stringify({
      ...useAlertsStore.getState().preferences.categories,
      prices: false
    });
    useAlertsStore.getState().setRemoteSyncState({
      profileRegistered: true,
      deviceId: 'dev_bound',
      registrationId: 'reg_bound',
      registeredEndpoint: 'https://alerts.example/push/',
      lastSyncedCategoriesJson
    });
    await flushAlertsPersistence();
    useAlertsStore.getState().reset();
    await useAlertsStore.getState().hydrate();
    expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
      registeredEndpoint: 'https://alerts.example/push',
      lastSyncedCategoriesJson
    });
  });

  it.each(['https://user:pass@alerts.example/secret', 'http://alerts.example/push'])(
    'drops an unsafe persisted registration endpoint %s',
    async registeredEndpoint => {
      mockStorage.set(ALERTS_STORE_STORAGE_KEY, {
        version: 1,
        remoteSyncState: {
          profileRegistered: true,
          deviceId: 'dev_legacy',
          registeredEndpoint
        }
      });
      await useAlertsStore.getState().hydrate();
      expect(useAlertsStore.getState().remoteSyncState.profileRegistered).toBe(true);
      expect(useAlertsStore.getState().remoteSyncState.registeredEndpoint).toBeUndefined();
    }
  );

  it('restores the pending deletion for an opted-out device after restart', async () => {
    const deviceId = 'dev_pending_cleanup';
    useAlertsStore.getState().setRemoteSyncState({ deviceId, pendingUnregisterDeviceId: deviceId });
    await flushAlertsPersistence();
    useAlertsStore.getState().reset();
    await useAlertsStore.getState().hydrate();
    expect(useAlertsStore.getState().remoteSyncState).toMatchObject({
      profileRegistered: false,
      deviceId,
      pendingUnregisterDeviceId: deviceId
    });
  });

  it('advances rule and arm revisions across restart and clock rollback', async () => {
    const scope = buildAlertScopeKey('pk_revision', 'mainnet');
    const added = useAlertsStore.getState().addRule(
      {
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_revision',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
      },
      20_000
    );
    useAlertsStore.getState().toggleRuleStatus(scope, added.id, 21_000);
    const paused = useAlertsStore.getState().rulesByScope[scope]![0]!;
    expect(paused.clientRevision).toBeGreaterThan(added.clientRevision!);
    expect(paused.armRevision).toBe(added.armRevision);

    await flushAlertsPersistence();
    useAlertsStore.getState().reset();
    await useAlertsStore.getState().hydrate();
    useAlertsStore.getState().toggleRuleStatus(scope, added.id, 10_000);

    const rearmed = useAlertsStore.getState().rulesByScope[scope]![0]!;
    expect(rearmed.status).toBe('active');
    expect(rearmed.clientRevision).toBeGreaterThan(paused.clientRevision!);
    expect(rearmed.armRevision).toBe(rearmed.clientRevision);
    expect(rearmed.editedAt).toBe(10_000);
  });

  it('gives concurrent popup and side-panel edits distinct arm revisions', async () => {
    const scope = buildAlertScopeKey('pk_revision', 'mainnet');
    const initial = useAlertsStore.getState().addRule({
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_revision',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
    });
    await flushAlertsPersistence();
    let panelStore!: typeof import('./store');
    jest.isolateModules(() => {
      panelStore = jest.requireActual<typeof import('./store')>('./store');
    });
    const sidePanel = panelStore.useAlertsStore;
    await sidePanel.getState().hydrate();

    useAlertsStore.getState().updateRule(scope, initial.id, {
      params: { symbol: 'BTC', direction: 'above', targetPrice: '110000' },
      updatedAt: 20_000
    });
    sidePanel.getState().updateRule(scope, initial.id, {
      params: { symbol: 'BTC', direction: 'above', targetPrice: '120000' },
      updatedAt: 20_000
    });

    const popupRule = useAlertsStore.getState().rulesByScope[scope]![0]!;
    const panelRule = sidePanel.getState().rulesByScope[scope]![0]!;
    expect(popupRule.clientRevision).not.toBe(panelRule.clientRevision);
    expect(popupRule.armRevision).not.toBe(panelRule.armRevision);

    const newerIsPopup = popupRule.clientRevision! > panelRule.clientRevision!;
    const newerStore = newerIsPopup ? useAlertsStore : sidePanel;
    const olderStore = newerIsPopup ? sidePanel : useAlertsStore;
    const flushOlder = newerIsPopup ? panelStore.flushAlertsPersistence : flushAlertsPersistence;
    olderStore.getState().setRearmed(initial.id, false);
    await flushOlder();
    await newerStore.getState().hydrate();
    expect(newerStore.getState().rulesByScope[scope]![0]).toMatchObject({
      params: newerIsPopup ? popupRule.params : panelRule.params,
      armRevision: Math.max(popupRule.armRevision!, panelRule.armRevision!)
    });
    expect(newerStore.getState().isRuleArmed(initial.id)).toBe(true);
  });

  it('preserves rule membership when a stale window saves an unrelated preference', async () => {
    const scope = buildAlertScopeKey('pk_membership', 'mainnet');
    const input: AddAlertRuleInput<'spot_price_target'> = {
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_membership',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
    };
    useAlertsStore.getState().addRule({ ...input, id: 'removed_rule' });
    await flushAlertsPersistence();

    await jest.isolateModulesAsync(async () => {
      const staleWindow = jest.requireActual<typeof import('./store')>('./store');
      await staleWindow.useAlertsStore.getState().hydrate();

      useAlertsStore.getState().deleteRule(scope, 'removed_rule');
      useAlertsStore.getState().addRule({ ...input, id: 'added_rule' });
      await flushAlertsPersistence();

      staleWindow.useAlertsStore.getState().setPreferences({ privacyMode: 'rich' });
      await staleWindow.flushAlertsPersistence();
    });

    await jest.isolateModulesAsync(async () => {
      const freshWindow = jest.requireActual<typeof import('./store')>('./store');
      await freshWindow.useAlertsStore.getState().hydrate();
      const persisted = freshWindow.useAlertsStore.getState();
      expect(persisted.preferences.privacyMode).toBe('rich');
      expect(persisted.rulesByScope[scope]?.map(rule => rule.id)).toEqual(['added_rule']);
    });
  });

  it('drops queued edits from before an alerts storage reset', async () => {
    const accountPublicKey = 'pk_reset';
    const scope = buildAlertScopeKey(accountPublicKey, 'mainnet');
    await useAlertsStore.getState().hydrate();
    useAlertsStore.getState().addRule({
      id: 'pre_reset_rule',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey,
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
    });

    const resetMarker = { version: 1, storageEpoch: 'reset', pendingMismatchAccount: null };
    mockStorage.set(ALERTS_STORE_STORAGE_KEY, resetMarker);
    await flushAlertsPersistence();

    expect(mockStorage.get(ALERTS_STORE_STORAGE_KEY)).toEqual(resetMarker);
    expect(useAlertsStore.getState().rulesByScope[scope]).toBeUndefined();
  });

  it('preserves the current mismatch when saving over a legacy payload that omits it', async () => {
    useAlertsStore.getState().setPendingMismatchAccount('pk_keep_mismatch');
    await flushAlertsPersistence();
    const payload = mockStorage.get(ALERTS_STORE_STORAGE_KEY) as Record<string, unknown>;
    const { pendingMismatchAccount, ...legacyPayload } = payload;
    expect(pendingMismatchAccount).toBe('pk_keep_mismatch');
    mockStorage.set(ALERTS_STORE_STORAGE_KEY, legacyPayload);

    useAlertsStore.getState().setPreferences({ privacyMode: 'rich' });
    await flushAlertsPersistence();

    expect(mockStorage.get(ALERTS_STORE_STORAGE_KEY)).toMatchObject({ preferences: { privacyMode: 'rich' } });
    expect(useAlertsStore.getState().pendingMismatchAccount).toBe('pk_keep_mismatch');
  });

  it.each(['mark all read', 'clear'] as const)('keeps sibling arrivals unread after %s', async action => {
    const accountPublicKey = 'pk_inbox';
    const scope = buildAlertScopeKey(accountPublicKey, 'mainnet');
    const observed: AlertInboxItem = {
      id: 'observed',
      notificationId: 1,
      dedupKey: 'observed',
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      network: 'mainnet',
      accountPublicKey,
      redactedTitle: 'Wallet alert',
      redactedBody: 'Price alert',
      detailedTitle: 'Price target',
      detailedBody: 'Target reached',
      route: '/',
      createdAt: 1000
    };
    const arrived: AlertInboxItem = {
      ...observed,
      id: 'arrived',
      notificationId: 2,
      dedupKey: 'arrived',
      createdAt: 3000
    };
    useAlertsStore.getState().recordInboxItem(scope, observed);
    await flushAlertsPersistence();

    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: new SharedEarnLocks() });
    try {
      await jest.isolateModulesAsync(async () => {
        const sibling = jest.requireActual<typeof import('./store')>('./store');
        await sibling.useAlertsStore.getState().hydrate();

        const { siblingWrite, actionWrite } = await inStorageTurn(ALERTS_STORE_STORAGE_KEY, async () => {
          const inbox = useAlertsStore.getState();
          expect(inbox.inboxByScope[scope]).toEqual([observed]);
          if (action === 'clear') inbox.clearInbox(scope);
          else inbox.markAllInboxRead(scope, 2000);

          sibling.useAlertsStore.getState().recordInboxItem(scope, arrived);
          return { siblingWrite: sibling.flushAlertsPersistence(), actionWrite: flushAlertsPersistence() };
        });
        await Promise.all([siblingWrite, actionWrite]);
        await sibling.useAlertsStore.getState().hydrate();

        expect(sibling.useAlertsStore.getState().inboxByScope[scope]).toEqual(
          action === 'clear' ? [arrived] : [arrived, { ...observed, readAt: 2000 }]
        );
      });
    } finally {
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('assigns a usable arm to a legacy rule when snoozing it', async () => {
    const accountPublicKey = 'pk_legacy';
    const scope = buildAlertScopeKey(accountPublicKey, 'mainnet');
    mockStorage.set(ALERTS_STORE_STORAGE_KEY, {
      version: 1,
      rulesByScope: {
        [scope]: [
          {
            id: 'legacy_rule',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            accountPublicKey,
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' },
            cooldownSec: 300,
            triggerCount: 0,
            createdAt: 1000,
            updatedAt: 1000
          }
        ]
      }
    });
    await useAlertsStore.getState().hydrate();

    useAlertsStore.getState().snoozeRule(scope, 'legacy_rule', 60_000, 2000);

    const snoozed = useAlertsStore.getState().rulesByScope[scope]?.[0];
    expect(snoozed).toMatchObject({
      status: 'active',
      snoozedUntilMs: 62_000,
      clientRevision: expect.any(Number),
      armRevision: expect.any(Number)
    });
    expect(snoozed?.armRevision).toBeGreaterThan(0);
  });

  it('isolates rules and inbox items per (account, network) scope and enforces 50-rule / 100-inbox caps', async () => {
    const scopeA = buildAlertScopeKey('pk_a', 'testnet');
    const scopeB = buildAlertScopeKey('pk_b', 'testnet');
    expect(buildAlertScopeKey(null, '')).toBe('anon:testnet');

    const store = useAlertsStore.getState();
    for (let i = 0; i < MAX_ALERT_RULES_PER_SCOPE + 5; i += 1) {
      store.addRule(
        {
          id: `r_${i}`,
          kind: 'spot_price_target',
          category: 'prices',
          network: 'testnet',
          accountPublicKey: 'pk_a',
          status: i < 3 ? 'triggered' : 'active',
          params: { symbol: 'MIDEN', direction: 'above', targetPrice: String(1 + i * 0.1) }
        },
        1000 + i
      );
    }

    expect(useAlertsStore.getState().rulesByScope[scopeA]).toHaveLength(MAX_ALERT_RULES_PER_SCOPE);
    expect(useAlertsStore.getState().rulesByScope[scopeB]).toBeUndefined();

    // Terminal rules get pruned before newer active ones
    const survivingIds = new Set(useAlertsStore.getState().rulesByScope[scopeA]!.map(r => r.id));
    expect(survivingIds.has('r_0')).toBe(false);
    expect(survivingIds.has(`r_${MAX_ALERT_RULES_PER_SCOPE + 4}`)).toBe(true);

    for (let i = 0; i < MAX_INBOX_EVENTS_PER_SCOPE + 4; i += 1) {
      store.recordInboxItem(scopeA, {
        id: `evt_${i}`,
        notificationId: 1000 + i,
        dedupKey: `d_${i}`,
        kind: i === MAX_INBOX_EVENTS_PER_SCOPE + 3 ? 'liquidation_urgent' : 'price_target',
        category: i === MAX_INBOX_EVENTS_PER_SCOPE + 3 ? 'perps' : 'prices',
        severity: i === MAX_INBOX_EVENTS_PER_SCOPE + 3 ? 'urgent' : 'normal',
        network: 'testnet',
        accountPublicKey: 'pk_a',
        redactedTitle: 'Bread Alert',
        redactedBody: 'Safe body',
        detailedTitle: 'Detailed',
        detailedBody: 'Detailed body',
        route: '/markets/spot',
        createdAt: 2000 + i
      });
    }

    expect(useAlertsStore.getState().inboxByScope[scopeA]).toHaveLength(MAX_INBOX_EVENTS_PER_SCOPE);
    expect(selectUnreadAlertCount(useAlertsStore.getState(), scopeA)).toBe(MAX_INBOX_EVENTS_PER_SCOPE);
    expect(selectUrgentUnreadCount(useAlertsStore.getState(), scopeA)).toBe(1);

    await flushAlertsPersistence();
    useAlertsStore.getState().reset();
    await useAlertsStore.getState().hydrate();
    expect(useAlertsStore.getState().rulesByScope[scopeA]).toHaveLength(MAX_ALERT_RULES_PER_SCOPE);

    // Calling reset() before microtask flush aborts queued stale write cleanly
    useAlertsStore.getState().addRule({
      id: 'transient_rule',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'testnet',
      accountPublicKey: 'pk_a',
      params: { symbol: 'MIDEN', direction: 'above', targetPrice: '99' }
    });
    useAlertsStore.getState().reset();
    await new Promise(r => setTimeout(r, 0));
    await useAlertsStore.getState().hydrate();
    const afterReset = useAlertsStore.getState().rulesByScope[scopeA] ?? [];
    expect(afterReset.some(r => r.id === 'transient_rule')).toBe(false);
  });

  it('reactivates triggered rules and clears snooze in 1 tap', () => {
    const scope = buildAlertScopeKey('pk_one', 'testnet');
    const oneShot = useAlertsStore.getState().addRule({
      kind: 'spot_price_target',
      category: 'prices',
      network: 'testnet',
      accountPublicKey: 'pk_one',
      status: 'triggered',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
    });
    useAlertsStore.getState().snoozeRule(scope, oneShot.id, 60_000, 1000);
    expect(useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === oneShot.id)?.snoozedUntilMs).toBe(61_000);
    useAlertsStore.getState().toggleRuleStatus(scope, oneShot.id, 2000);
    expect(useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === oneShot.id)?.status).toBe('active');
    expect(
      useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === oneShot.id)?.snoozedUntilMs
    ).toBeUndefined();

    useAlertsStore.getState().snoozeRule(scope, oneShot.id, 60_000, 3000);
    useAlertsStore.getState().unsnoozeRule(scope, oneShot.id, 4000);
    expect(
      useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === oneShot.id)?.snoozedUntilMs
    ).toBeUndefined();
  });

  it('enforces cooldown deduplication while allowing caution -> urgent escalation and rule lifecycle updates', () => {
    const store = useAlertsStore.getState();
    const scope = buildAlertScopeKey('pk_a', 'mainnet');

    expect(store.shouldDispatchAndRecord('k1', 'caution', 60_000, false, 10_000)).toEqual({
      allowed: true,
      escalated: false
    });
    expect(store.shouldDispatchAndRecord('k1', 'caution', 60_000, false, 20_000)).toEqual({
      allowed: false,
      escalated: false
    });
    // Escalation bypasses cooldown!
    expect(store.shouldDispatchAndRecord('k1', 'urgent', 60_000, false, 25_000)).toEqual({
      allowed: true,
      escalated: true
    });

    const rule = store.addRule({
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_a',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
    });
    store.toggleRuleStatus(scope, rule.id, 100);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]!.status).toBe('paused');
    store.toggleRuleStatus(scope, rule.id, 200);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]!.status).toBe('active');

    store.snoozeRule(scope, rule.id, 3_600_000, 1000);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]!.snoozedUntilMs).toBe(3_601_000);

    store.setFocusMute(60_000, 5000);
    expect(useAlertsStore.getState().preferences.focusMuteUntilMs).toBe(65_000);
    store.setPreferences({ remotePushOptIn: true, privacyMode: 'rich', categories: { perps: false } });
    expect(useAlertsStore.getState().preferences.privacyMode).toBe('rich');
    expect(useAlertsStore.getState().preferences.categories.perps).toBe(false);

    store.markAllInboxRead(scope);
    store.dismissMismatchBanner(scope);
    expect(useAlertsStore.getState().dismissedMismatchScopes[scope]).toBe(true);
    store.deleteRule(scope, rule.id);
    expect(useAlertsStore.getState().rulesByScope[scope]).toHaveLength(0);

    ensureAlertsStorageListener();
  });

  it('normalizes partial/corrupt persisted state and covers no-op & chrome.storage listener branches', async () => {
    const scope = buildAlertScopeKey('pk_norm', 'testnet');
    const validItem = {
      id: 'in_1',
      notificationId: 10,
      dedupKey: 'dk_1',
      kind: 'spot_price_hit',
      category: 'prices',
      severity: 'normal',
      network: 'testnet',
      redactedTitle: 'Bread',
      redactedBody: 'Body',
      detailedTitle: 'Detail',
      detailedBody: 'Detail body',
      route: '/markets/spot',
      primaryAction: { id: 'trade', labelKey: 't', fallbackLabel: 'Trade', route: `${'javascript'}:bad()` },
      createdAt: 1000
    };
    mockStorage.set('wallet_alerts_state:v1', {
      preferences: { enabled: true, quietHours: { startMin: 60 }, categories: { prices: false } },
      rulesByScope: {
        [scope]: [
          null,
          {
            id: 'r_keep',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'testnet',
            status: 'active',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '10' },
            cooldownSec: 60,
            triggerCount: 0,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        bad: 'not-array'
      },
      inboxByScope: {
        [scope]: [null, { id: 123 }, validItem],
        badInbox: 'not-array'
      },
      dedupLedger: {
        stale: { timestamp: 1, severity: 'normal' },
        fresh: { timestamp: Date.now(), severity: 'urgent' }
      },
      rearmState: { r_keep: true, bad: 'ignored' },
      dismissedMismatchScopes: { [scope]: true, bad: 123 },
      remoteSyncState: {
        profileRegistered: true,
        registeredAccountPublicKey: 'pk_norm',
        deviceId: 'dev_x',
        pushTokenHash: 'h',
        lastSyncedPrivacyMode: 'rich',
        lastSyncedQuietHoursJson: '{}',
        lastSyncAt: 1234,
        lastError: 'prev err'
      }
    });

    await useAlertsStore.getState().hydrate();
    const state = useAlertsStore.getState();
    expect(state.inboxByScope[scope]).toHaveLength(1);
    expect(state.inboxByScope[scope]![0]!.primaryAction?.route).toBe('/');
    expect(state.remoteSyncState.lastSyncedPrivacyMode).toBe('rich');
    expect(state.remoteSyncState.lastError).toBe('prev err');

    // No-op & empty branches
    storeNoOps(scope, 'in_1');

    // Clear focus mute
    useAlertsStore.getState().setFocusMute(null);
    expect(useAlertsStore.getState().preferences.focusMuteUntilMs).toBeNull();

    // Missing storage hydrate failure sets hydrated: true cleanly
    const origChrome = (globalThis as { chrome?: unknown }).chrome;
    const listeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        onChanged: { addListener: (fn: (c: Record<string, unknown>, a: string) => void) => listeners.push(fn) }
      }
    };
    // ensureAlertsStorageListener already registered once, also verify real chrome.storage.onChanged behavior in isolated module
    expect(() => ensureAlertsStorageListener()).not.toThrow();
    await jest.isolateModulesAsync(async () => {
      const isoListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
      (globalThis as { chrome?: unknown }).chrome = {
        storage: {
          onChanged: {
            addListener: (fn: (c: Record<string, unknown>, a: string) => void) => isoListeners.push(fn)
          }
        }
      };
      const isoStoreMod = require('./store') as typeof import('./store');
      isoStoreMod.ensureAlertsStorageListener();
      await isoStoreMod.useAlertsStore.getState().hydrate();
      isoStoreMod.useAlertsStore.getState().setPreferences({ privacyMode: 'rich' });
      await isoStoreMod.flushAlertsPersistence();
      isoStoreMod.useAlertsStore.getState().setPendingMismatchAccount('pk_keep_mismatch');
      const prefsBeforeSelfEcho = isoStoreMod.useAlertsStore.getState().preferences;
      const savedRaw = mockStorage.get(ALERTS_STORE_STORAGE_KEY);

      expect(isoListeners.length).toBeGreaterThan(0);
      for (const listener of isoListeners) {
        listener({ [ALERTS_STORE_STORAGE_KEY]: { newValue: savedRaw } }, 'local');
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(isoStoreMod.useAlertsStore.getState().pendingMismatchAccount).toBe('pk_keep_mismatch');
      expect(isoStoreMod.useAlertsStore.getState().preferences).toBe(prefsBeforeSelfEcho);

      // External realm update omitting pendingMismatchAccount (legacy payload) preserves in-memory pendingMismatchAccount
      const { pendingMismatchAccount: _omittedMismatch, ...legacySaved } = savedRaw as Record<string, unknown>;
      const legacyExternalPayload = {
        ...legacySaved,
        writerId: 'other_realm_writer',
        writeSeq: 999
      };
      mockStorage.set(ALERTS_STORE_STORAGE_KEY, legacyExternalPayload);
      for (const listener of isoListeners) {
        listener({ [ALERTS_STORE_STORAGE_KEY]: { newValue: legacyExternalPayload } }, 'local');
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(isoStoreMod.useAlertsStore.getState().pendingMismatchAccount).toBe('pk_keep_mismatch');

      // External realm update with explicit pendingMismatchAccount: null clears stale in-memory mismatch
      const clearedExternalPayload = {
        ...(savedRaw as Record<string, unknown>),
        pendingMismatchAccount: null,
        writerId: 'other_realm_writer',
        writeSeq: 1000
      };
      mockStorage.set(ALERTS_STORE_STORAGE_KEY, clearedExternalPayload);
      for (const listener of isoListeners) {
        listener({ [ALERTS_STORE_STORAGE_KEY]: { newValue: clearedExternalPayload } }, 'local');
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(isoStoreMod.useAlertsStore.getState().pendingMismatchAccount).toBeNull();

      // Empty storage hydrate still preserves pendingMismatchAccount set before hydrate completed
      isoStoreMod.useAlertsStore.getState().setPendingMismatchAccount('pk_before_empty_hydrate');
      mockStorage.delete(ALERTS_STORE_STORAGE_KEY);
      await isoStoreMod.useAlertsStore.getState().hydrate();
      expect(isoStoreMod.useAlertsStore.getState().pendingMismatchAccount).toBe('pk_before_empty_hydrate');

      // Explicit non-empty pendingMismatchAccount from external window updates local state cleanly
      const updatedExternalPayload = {
        ...(savedRaw as Record<string, unknown>),
        pendingMismatchAccount: 'pk_external_set',
        writerId: 'other_realm_writer',
        writeSeq: 1001
      };
      mockStorage.set(ALERTS_STORE_STORAGE_KEY, updatedExternalPayload);
      for (const listener of isoListeners) {
        listener({ [ALERTS_STORE_STORAGE_KEY]: { newValue: updatedExternalPayload } }, 'local');
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(isoStoreMod.useAlertsStore.getState().pendingMismatchAccount).toBe('pk_external_set');
    });
    if (origChrome !== undefined) (globalThis as { chrome?: unknown }).chrome = origChrome;
    else delete (globalThis as { chrome?: unknown }).chrome;

    // Cover storage.get throwing in hydrate(), updateRule, and flushAlertsPersistence catch
    mockStorage.clear();
    const origSet = useAlertsStore.getState();
    expect(origSet.isRuleArmed('untracked_rule_id')).toBe(true);
    origSet.updateRule(scope, 'missing_rule_id', { status: 'paused' });
    const getMock = jest.requireMock('lib/platform/storage-adapter').getStorageProvider;
    const origProvider = getMock();
    jest.spyOn(require('lib/platform/storage-adapter'), 'getStorageProvider').mockReturnValueOnce({
      get: async () => {
        throw new Error('read boom');
      },
      set: async () => {
        throw new Error('write boom');
      },
      remove: async () => {}
    });
    await useAlertsStore.getState().hydrate();
    expect(useAlertsStore.getState().hydrated).toBe(true);
    expect(origProvider).toBeDefined();
  });

  it('persists strictly monotonic reactivatedAt on active transitions and preserves it across hydrate', async () => {
    const scope = buildAlertScopeKey('pk_react_store', 'mainnet');
    const rule = useAlertsStore.getState().addRule(
      {
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_react_store',
        status: 'triggered',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
      },
      1000
    );

    useAlertsStore.getState().toggleRuleStatus(scope, rule.id, 2000);
    const reactivated = useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === rule.id)!;
    expect(reactivated.status).toBe('active');
    expect(reactivated.reactivatedAt).toBe(2000);

    // Pausing preserves prior reactivatedAt without bumping it
    useAlertsStore.getState().toggleRuleStatus(scope, rule.id, 2000);
    const paused = useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === rule.id)!;
    expect(paused.status).toBe('paused');
    expect(paused.reactivatedAt).toBe(2000);

    // Same-millisecond re-activation advances reactivatedAt monotonically
    useAlertsStore.getState().toggleRuleStatus(scope, rule.id, 2000);
    const reactivatedAgain = useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === rule.id)!;
    expect(reactivatedAgain.status).toBe('active');
    expect(reactivatedAgain.reactivatedAt).toBe(2001);

    await flushAlertsPersistence();
    useAlertsStore.getState().reset();
    await useAlertsStore.getState().hydrate();
    const rehydrated = useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === rule.id)!;
    expect(rehydrated.reactivatedAt).toBe(2001);
  });

  it('covers normalization, settlement dedup keys, remote inbox merges, and store edge branches', async () => {
    const scope = buildAlertScopeKey('pk_edge', 'mainnet');
    const now = Date.now();

    // severityRank fallback and splitAlertScopeKey without separator
    expect(severityRank('unknown' as never)).toBe(0);
    expect(splitAlertScopeKey('mainnet')).toEqual({ accountPublicKey: 'anon', network: 'mainnet' });
    expect(splitAlertScopeKey('')).toEqual({ accountPublicKey: 'anon', network: 'testnet' });

    // generateRuleId fallback without crypto.randomUUID
    const origRandomUUID = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
    let expiresRule;
    try {
      expiresRule = useAlertsStore.getState().addRule(
        {
          kind: 'spot_price_target',
          category: 'prices',
          network: 'mainnet',
          accountPublicKey: 'pk_edge',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '100' },
          expiresAt: now + 60_000
        },
        now
      );
    } finally {
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: origRandomUUID });
    }
    expect(expiresRule.id).toMatch(/^rule_/);
    expect(expiresRule.expiresAt).toBe(now + 60_000);

    // updateRule changing expiresAt, snoozeInboxRule missing/remoteApplied/legacy, setRearmed missing
    useAlertsStore.getState().updateRule(scope, expiresRule.id, { expiresAt: now + 120_000 });
    expect(useAlertsStore.getState().rulesByScope[scope]![0]!.expiresAt).toBe(now + 120_000);
    useAlertsStore.getState().setRearmed('nonexistent_rule', false);
    useAlertsStore.getState().snoozeInboxRule(scope, { ruleId: undefined, createdAt: now });
    useAlertsStore
      .getState()
      .snoozeInboxRule(scope, { ruleId: expiresRule.id, ruleArmRev: expiresRule.armRevision, createdAt: now }, 60_000, {
        remoteApplied: true
      });
    await flushAlertsPersistence();

    // Hydrate corrupt/legacy payload covering preferences, dedup keys, retiredDevices, armRevision backfill, osSnoozeIntents
    mockStorage.set(ALERTS_STORE_STORAGE_KEY, {
      version: 1,
      preferences: {
        enabled: 'yes',
        quietHours: { startMin: 9999, endMin: -1 },
        categories: { prices: 'no' }
      },
      rulesByScope: {
        [scope]: [
          {
            id: 'legacy_rev',
            kind: 'spot_price_target',
            category: 'prices',
            network: 'mainnet',
            accountPublicKey: 'pk_edge',
            status: 'active',
            clientRevision: 7,
            params: { symbol: 'BTC', direction: 'above', targetPrice: '50' },
            cooldownSec: 300,
            triggerCount: 0,
            editedAt: 1000,
            createdAt: 1000,
            updatedAt: 1000
          }
        ]
      },
      dedupLedger: {
        bad_ts: { timestamp: Number.NaN, severity: 'normal' },
        'predictions_settled:1': { timestamp: now, severity: 'normal' },
        '["s","predictions_settled:2"]': { timestamp: now, severity: 'normal', expiresAt: now + 10_000 },
        '["s","predictions_settled:3"': { timestamp: now, severity: 'normal' },
        '["s","predictions_settled:4",1]': { timestamp: now, severity: 'normal' }
      },
      remoteSyncState: {
        profileRegistered: true,
        registeredEndpoint: 'not-a-url',
        retiredDevices: [
          null,
          { id: 'd1', endpoint: 'http://evil.example', deviceId: 'dev', vaultPublicKey: 'pk' },
          { id: 'd2', endpoint: 'https://alerts.example', deviceId: 'dev', vaultPublicKey: 'pk', registrationId: 'r1' }
        ]
      },
      osSnoozeIntents: {
        bad_obj: null,
        fallback_id: { tappedAt: now },
        bad_ts: { eventId: 'bad_ts', tappedAt: 0 },
        expired: { eventId: 'expired', tappedAt: 1 }
      }
    });
    await useAlertsStore.getState().hydrate();
    const hydrated = useAlertsStore.getState();
    expect(hydrated.preferences.enabled).toBe(true);
    expect(hydrated.preferences.quietHours.startMin).toBeGreaterThanOrEqual(0);
    expect(hydrated.preferences.quietHours.startMin).toBeLessThan(1440);
    expect(hydrated.rulesByScope[scope]![0]!.armRevision).toBe(7);
    expect(hydrated.remoteSyncState.registeredEndpoint).toBeUndefined();
    expect(hydrated.remoteSyncState.retiredDevices).toHaveLength(1);
    expect(hydrated.dedupLedger['predictions_settled:1']?.expiresAt).toBeDefined();
    expect(hydrated.dedupLedger['["s","predictions_settled:2"]']?.expiresAt).toBe(now + 10_000);
    expect(hydrated.osSnoozeIntents.fallback_id?.eventId).toBe('fallback_id');
    expect(hydrated.osSnoozeIntents.expired).toBeUndefined();

    // Legacy snooze rule missing armRevision + event created before rule.editedAt
    useAlertsStore.getState().snoozeInboxRule(scope, { ruleId: 'legacy_rev', createdAt: 500 });
    expect(useAlertsStore.getState().rulesByScope[scope]![0]!.snoozedUntilMs).toBeUndefined();

    // recordRemoteInboxEntry: unknown event time replaced by verified time + one-shot rule with stale createdAt
    const baseRemote: AlertInboxItem = {
      id: 'rem_1',
      notificationId: 50,
      dedupKey: 'rem_1',
      ruleId: 'legacy_rev',
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      network: 'mainnet',
      accountPublicKey: 'pk_edge',
      redactedTitle: 'Alert',
      redactedBody: 'Open',
      detailedTitle: 'Detail',
      detailedBody: 'Body',
      route: '/alerts',
      createdAt: 500,
      remoteEventTimeUnknown: true
    };
    recordRemoteInboxEntry({ scope, item: baseRemote, decrypted: true });
    recordRemoteInboxEntry({
      scope,
      item: { ...baseRemote, createdAt: 900, remoteEventTimeUnknown: undefined },
      decrypted: false
    });
    expect(useAlertsStore.getState().inboxByScope[scope]![0]!.remoteEventTimeUnknown).toBeUndefined();
    expect(useAlertsStore.getState().inboxByScope[scope]![0]!.createdAt).toBe(900);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]!.status).toBe('active');
    await flushAlertsPersistence();

    // OS snooze edge cases: blank eventId, merge missing scope/ruleId, conflict, paused local rule, expired finishOsSnoozeClaim
    await syncOsSnoozes({ eventId: '   ' }, now);
    await syncOsSnoozes({ eventId: 'merge_evt', tappedAt: now }, now);
    await syncOsSnoozes({ eventId: 'merge_evt', scope, ruleId: 'r_x', tappedAt: now }, now);
    expect(useAlertsStore.getState().osSnoozeIntents.merge_evt).toMatchObject({ scope, ruleId: 'r_x' });
    await syncOsSnoozes({ eventId: 'merge_evt', scope, ruleId: 'r_y', tappedAt: now }, now);
    expect(useAlertsStore.getState().osSnoozeIntents.merge_evt?.ruleId).toBe('r_x');

    // Conflicting item.ruleId drops intent
    useAlertsStore
      .getState()
      .recordInboxItem(scope, { ...baseRemote, id: 'rem_1', ruleId: 'other_rule', createdAt: 2000 });
    await flushAlertsPersistence();
    await syncOsSnoozes({ eventId: 'rem_1', scope, ruleId: 'different_rule', tappedAt: now }, now);
    expect(useAlertsStore.getState().osSnoozeIntents.rem_1).toBeUndefined();

    // Paused local rule causes withInboxSnooze to return undefined and drop intent
    useAlertsStore.getState().toggleRuleStatus(scope, 'legacy_rev', 2000);
    useAlertsStore.getState().recordInboxItem(scope, {
      ...baseRemote,
      id: 'rem_paused',
      ruleId: 'legacy_rev',
      createdAt: 3000,
      remoteEventTimeUnknown: undefined
    });
    await flushAlertsPersistence();
    await syncOsSnoozes({ eventId: 'rem_paused', scope, ruleId: 'legacy_rev', tappedAt: now }, now);
    expect(useAlertsStore.getState().osSnoozeIntents.rem_paused).toBeUndefined();

    // finishOsSnoozeClaim with unknown token and with expired tappedAt
    useAlertsStore.setState(state => ({
      osSnoozeIntents: {
        ...state.osSnoozeIntents,
        exp_claim: { eventId: 'exp_claim', tappedAt: 1, claimToken: 'tok-exp', claimUntil: now + 60_000 }
      }
    }));
    await flushAlertsPersistence();
    mockStorage.set(ALERTS_STORE_STORAGE_KEY, {
      ...(mockStorage.get(ALERTS_STORE_STORAGE_KEY) as Record<string, unknown>),
      osSnoozeIntents: {
        exp_claim: { eventId: 'exp_claim', tappedAt: now - 10_000, claimToken: 'tok-exp', claimUntil: now + 60_000 }
      }
    });
    await finishOsSnoozeClaim('exp_claim', 'wrong-tok', 'applied', now);
    await finishOsSnoozeClaim('exp_claim', 'tok-exp', 'applied', now + 24 * 60 * 60 * 1000);
    expect(useAlertsStore.getState().osSnoozeIntents.exp_claim).toBeUndefined();

    // claimLocalAlertDelivery invalid item and canCommit false
    expect(await claimLocalAlertDelivery(scope, { id: 123 } as never, 1000, false)).toEqual({
      status: 'suppressed_unavailable'
    });
    expect(await claimLocalAlertDelivery(scope, baseRemote, 1000, false, { canCommit: () => false })).toEqual({
      status: 'suppressed_unavailable'
    });

    // persistRemoteInboxEntries canCommit false and normal notification path
    expect(await persistRemoteInboxEntries([{ scope, item: baseRemote, decrypted: true }], () => false, false)).toEqual(
      []
    );
    const remoteAccepted = await persistRemoteInboxEntries(
      [
        {
          scope,
          item: { ...baseRemote, id: 'rem_new', createdAt: now, remoteEventTimeUnknown: undefined },
          decrypted: true
        }
      ],
      () => true,
      true
    );
    expect(remoteAccepted).toHaveLength(1);
    expect(remoteAccepted[0]?.notify).toBe(true);

    // captureDurableAlertsSnapshot + inCurrentAlertsStorageTurn
    const snap = await captureDurableAlertsSnapshot();
    expect(snap.snapshotRevision).toBeGreaterThan(0);
    expect(await inCurrentAlertsStorageTurn(async () => 'ok')).toBe('ok');

    // persistAlertsInboxForAcknowledgement failure catch
    const adapter = require('lib/platform/storage-adapter') as typeof import('lib/platform/storage-adapter');
    const getProviderSpy = jest.spyOn(adapter, 'getStorageProvider').mockReturnValue({
      get: async () => {
        throw new Error('readback failed');
      },
      set: async () => {
        throw new Error('write failed');
      },
      remove: async () => {}
    });
    try {
      expect(await persistAlertsInboxForAcknowledgement([{ scope, expected: baseRemote }])).toEqual([]);
    } finally {
      getProviderSpy.mockRestore();
    }

    // ensureAlertsStorageListener catch when addListener throws
    await jest.isolateModulesAsync(async () => {
      const origChrome = (globalThis as { chrome?: unknown }).chrome;
      (globalThis as { chrome?: unknown }).chrome = {
        storage: {
          onChanged: {
            addListener: () => {
              throw new Error('listener boom');
            }
          }
        }
      };
      try {
        const isoStore = require('./store') as typeof import('./store');
        expect(() => isoStore.ensureAlertsStorageListener()).not.toThrow();
      } finally {
        if (origChrome !== undefined) (globalThis as { chrome?: unknown }).chrome = origChrome;
        else delete (globalThis as { chrome?: unknown }).chrome;
      }
    });
  });
});

function storeNoOps(scope: string, inboxId: string) {
  const s = useAlertsStore.getState();
  s.updateRule('missing_scope', 'r1', { status: 'paused' });
  s.toggleRuleStatus(scope, 'missing_rule');
  s.unsnoozeRule(scope, 'missing_rule');
  s.deleteRule('missing_scope', 'r1');
  s.recordInboxItem(scope, { not: 'valid' } as never);
  s.markInboxRead('missing_scope', inboxId);
  s.markInboxRead(scope, inboxId, 2000);
  s.markInboxRead(scope, inboxId, 3000); // already read no-op
  s.markAllInboxRead('missing_scope');
  s.markAllInboxRead(scope);
  s.markAllInboxRead(scope); // all read no-op
  s.clearInbox('missing_scope');
  s.clearInbox(scope);
  expect(selectUnreadAlertCount(useAlertsStore.getState(), 'missing_scope')).toBe(0);
  expect(selectUrgentUnreadCount(useAlertsStore.getState(), 'missing_scope')).toBe(0);
}
