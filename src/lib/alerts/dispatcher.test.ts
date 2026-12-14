import {
  dispatchAlertEvent,
  getAlertsRuntimeContext,
  handleAlertNotificationTap,
  hasRegisteredPlatformSink,
  ingestRemoteInboxItem,
  isOsDeliverySuppressed,
  notifyIngestedAlertEvent,
  persistRemoteInboxPage,
  registerPlatformNotificationSink,
  registerUnreadBadgeUpdater,
  resolveChannelId,
  selectOsNotificationCopy,
  setAlertsRuntimeContext,
  stageRemoteInboxItem
} from './dispatcher';
import { clearPendingAlertDeepLink, consumePendingAlertDeepLink } from './pending-deep-link';
import { buildAlertScopeKey, persistAlertsInboxForAcknowledgement, useAlertsStore } from './store';

const mockStorage = new Map<string, unknown>();

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => Object.fromEntries(keys.map(k => [k, mockStorage.get(k)])),
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) mockStorage.set(k, v);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) mockStorage.delete(k);
    }
  })
}));

describe('alerts unified dispatcher & lockscreen privacy gate', () => {
  beforeEach(async () => {
    mockStorage.clear();
    useAlertsStore.getState().reset();
    registerPlatformNotificationSink(null);
    registerUnreadBadgeUpdater(null);
    await clearPendingAlertDeepLink();
    setAlertsRuntimeContext({ accountPublicKey: 'pk_1', network: 'mainnet', locked: false });
  });

  it('accepts a remote test only when its authenticated Inbox scope matches', async () => {
    const accountRef = 'a'.repeat(64);
    const originNetwork = 'mainnet';
    const scope = buildAlertScopeKey('pk_1', originNetwork);
    const scopeRefs = new Map([
      [`${accountRef}:${originNetwork}`, { accountPublicKey: 'pk_1', network: originNetwork }]
    ]);
    const event = {
      id: 'remote-test-notification',
      kind: 'test_push',
      category: 'wallet',
      severity: 'normal',
      redactedTitle: 'Test alert',
      redactedBody: 'Open Bread',
      createdAt: 1_000
    } as const;
    const scoped = { ...event, accountRef, originNetwork, e2eeEnvelope: 'fixture-envelope' };
    expect(stageRemoteInboxItem(event, null, scopeRefs)).toBeNull();
    expect(stageRemoteInboxItem({ ...event, accountRef, originNetwork }, null, scopeRefs)).toBeNull();
    expect(stageRemoteInboxItem(scoped, { accountRef, originNetwork: 'testnet' }, scopeRefs)).toBeNull();
    expect(stageRemoteInboxItem(scoped, { originNetwork }, scopeRefs)).toBeNull();
    expect(stageRemoteInboxItem({ ...event, kind: 'perps_fill', category: 'perps' }, null, scopeRefs)).toBeNull();

    const staged = stageRemoteInboxItem(scoped, { accountRef, originNetwork }, scopeRefs);
    expect(staged).toMatchObject({ scope, item: { accountPublicKey: 'pk_1', network: originNetwork } });
    if (!staged) throw new Error('Expected the authenticated test notification');
    await expect(persistRemoteInboxPage([staged], () => true, false)).resolves.toEqual([event.id]);
    await expect(persistRemoteInboxPage([staged], () => true, false)).resolves.toEqual([event.id]);
    expect(useAlertsStore.getState().inboxByScope[scope]).toHaveLength(1);
  });

  it('redacts OS notifications in private mode and downgrades accidental financial/address strings even in rich mode', () => {
    expect(
      selectOsNotificationCopy(
        {
          redactedTitle: 'Bread Alert',
          redactedBody: 'A price alert triggered.',
          detailedTitle: 'BTC crossed above 100,000',
          detailedBody: 'Tap to trade BTC.',
          isPublicMarketAlert: true
        },
        { privacyMode: 'private' }
      )
    ).toEqual({ title: 'Bread Alert', body: 'A price alert triggered.' });

    expect(
      selectOsNotificationCopy(
        {
          redactedTitle: 'Bread Alert',
          redactedBody: 'A price alert triggered.',
          detailedTitle: 'BTC crossed above $100,000',
          detailedBody: 'Tap to trade BTC.',
          isPublicMarketAlert: true
        },
        { privacyMode: 'rich' }
      )
    ).toEqual({ title: 'Bread Alert', body: 'A price alert triggered.' });

    expect(
      selectOsNotificationCopy(
        {
          redactedTitle: 'Bread Alert',
          redactedBody: 'Safe public summary',
          detailedTitle: 'BTC 95000 USD',
          detailedBody: 'Account mlcl1qxyz1234567890',
          isPublicMarketAlert: true
        },
        { privacyMode: 'rich' }
      )
    ).toEqual({ title: 'Bread Alert', body: 'Safe public summary' });

    expect(
      selectOsNotificationCopy(
        {
          redactedTitle: 'Bread Alert',
          redactedBody: 'Safe public summary',
          detailedTitle: 'BTC crossed target',
          detailedBody: 'BTC crossed your alert threshold.',
          isPublicMarketAlert: true
        },
        { privacyMode: 'rich' }
      )
    ).toEqual({ title: 'BTC crossed target', body: 'BTC crossed your alert threshold.' });
  });

  it('suppresses non-urgent OS pushes during Quiet Hours / Focus Mute while preserving Inbox and urgent liquidation bypass', async () => {
    const sink = jest.fn();
    const badgeUpdater = jest.fn();
    registerPlatformNotificationSink(sink);
    registerUnreadBadgeUpdater(badgeUpdater);
    expect(hasRegisteredPlatformSink()).toBe(true);

    const quietNow = Date.UTC(2026, 0, 15, 2, 0, 0); // 02:00 UTC inside 22:00 -> 08:00 UTC
    useAlertsStore.getState().setPreferences({
      quietHours: { enabled: true, startMin: 22 * 60, endMin: 8 * 60, allowUrgent: true, timezone: 'UTC' }
    });

    const quietNormal = await dispatchAlertEvent(
      {
        entityKey: 'spot:1',
        dedupKey: 'spot:1',
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        network: 'mainnet',
        redactedTitle: 'Bread Alert',
        redactedBody: 'Price crossed',
        detailedTitle: 'ETH crossed 4,000',
        detailedBody: 'ETH reached 4,000',
        route: '/token-detail/ETH?action=trade'
      },
      { nowMs: quietNow }
    );
    expect(quietNormal.status).toBe('inbox_only_quiet');
    expect(sink).not.toHaveBeenCalled();

    const urgentBypass = await dispatchAlertEvent(
      {
        entityKey: 'perp:btc',
        dedupKey: 'perp:btc',
        kind: 'liquidation_urgent',
        category: 'perps',
        severity: 'urgent',
        network: 'mainnet',
        redactedTitle: 'Urgent position alert',
        redactedBody: 'Review margin.',
        detailedTitle: 'BTC urgent margin',
        detailedBody: '5% from liquidation',
        route: '/perps/position/BTC?action=add-margin'
      },
      { nowMs: quietNow }
    );
    expect(urgentBypass.status).toBe('dispatched');
    expect(sink).toHaveBeenCalledTimes(1);
    expect(badgeUpdater).toHaveBeenLastCalledWith(2, true);
    expect(isOsDeliverySuppressed(useAlertsStore.getState().preferences, 'normal', quietNow)).toBe(true);
  });

  it.each(['quiet hours', 'focus mute'])(
    'respects Allow Urgent Alerts during %s for local and remote alerts',
    async mute => {
      const sink = jest.fn();
      registerPlatformNotificationSink(sink);
      const nowMs = Date.UTC(2026, 0, 15, 2);
      const quietHours = {
        enabled: mute === 'quiet hours',
        startMin: 0,
        endMin: 600,
        allowUrgent: false,
        timezone: 'UTC'
      };
      useAlertsStore.getState().setPreferences({
        quietHours,
        focusMuteUntilMs: mute === 'focus mute' ? nowMs + 60_000 : null
      });
      const localInput = {
        entityKey: 'perp:btc',
        dedupKey: 'perp:btc',
        kind: 'liquidation_urgent' as const,
        category: 'perps' as const,
        severity: 'urgent' as const,
        network: 'mainnet',
        redactedTitle: 'Urgent position alert',
        redactedBody: 'Review margin.',
        detailedTitle: 'BTC urgent margin',
        detailedBody: '5% from liquidation',
        route: '/perps/position/BTC?action=add-margin'
      };
      const remote = ingestRemoteInboxItem({ ...localInput, id: 'remote-urgent' }, null, {
        accountPublicKey: 'pk_1',
        network: 'mainnet'
      });

      const localMuted = await dispatchAlertEvent(localInput, { nowMs });
      const remoteMuted = await notifyIngestedAlertEvent(remote, { nowMs });
      expect([localMuted.status, remoteMuted.status, sink.mock.calls.length]).toEqual([
        'inbox_only_quiet',
        'inbox_only_quiet',
        0
      ]);
      const scope = buildAlertScopeKey('pk_1', 'mainnet');
      expect(useAlertsStore.getState().inboxByScope[scope]?.map(item => item.id)).toEqual(
        expect.arrayContaining([localMuted.item?.id, remote.id])
      );

      useAlertsStore.getState().setPreferences({ quietHours: { ...quietHours, allowUrgent: true } });
      const localAllowed = await dispatchAlertEvent({ ...localInput, dedupKey: 'perp:btc:later' }, { nowMs });
      const remoteAllowed = await notifyIngestedAlertEvent(remote, { nowMs });
      expect([localAllowed.status, remoteAllowed.status]).toEqual(['dispatched', 'dispatched']);
      expect(sink).toHaveBeenCalledTimes(2);
    }
  );

  it('defers deep-links when locked, marks inbox read, and ingests sanitized remote E2EE inbox events', async () => {
    expect(getAlertsRuntimeContext()).toEqual({ accountPublicKey: 'pk_1', network: 'mainnet', locked: false });
    const ingested = ingestRemoteInboxItem(
      {
        id: 'rem_1',
        kind: 'liquidation_caution',
        category: 'perps',
        severity: 'caution',
        redactedTitle: 'Position alert',
        redactedBody: 'Review margin',
        route: 'https://evil.example'
      },
      {
        detailedTitle: 'ETH margin caution',
        detailedBody: 'ETH distance dropped below 15%.',
        route: '/perps/position/ETH?action=add-margin'
      },
      { accountPublicKey: 'pk_1', network: 'mainnet' }
    );
    expect(ingested.route).toBe('/perps/position/ETH?action=add-margin');
    expect(ingested.detailedTitle).toBe('ETH margin caution');

    const nav = jest.fn();
    const lockedTap = await handleAlertNotificationTap({
      route: '/perps/position/ETH?action=add-margin',
      accountPublicKey: 'pk_1',
      alertId: 'rem_1',
      isLocked: true,
      onNavigate: nav
    });
    expect(lockedTap.deferredUntilUnlock).toBe(true);
    expect(nav).not.toHaveBeenCalled();
    expect(await consumePendingAlertDeepLink()).toMatchObject({
      route: '/perps/position/ETH?action=add-margin&alertId=rem_1',
      alertId: 'rem_1'
    });
    expect(useAlertsStore.getState().inboxByScope[buildAlertScopeKey('pk_1', 'mainnet')]![0]!.readAt).toBeDefined();

    const unlockedTap = await handleAlertNotificationTap({
      route: '/markets/perps',
      isLocked: false,
      onNavigate: nav
    });
    expect(unlockedTap).toEqual({ destination: '/markets/perps', deferredUntilUnlock: false });
    expect(nav).toHaveBeenCalledWith('/markets/perps');
  });

  it('marks the originating notification read after switching account and network', async () => {
    const raw = {
      id: 'origin-alert',
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      redactedTitle: 'Bread',
      redactedBody: 'Open Bread',
      route: '/alerts?tab=inbox'
    } as const;
    ingestRemoteInboxItem(raw, null, { accountPublicKey: 'pk_1', network: 'mainnet' });
    ingestRemoteInboxItem({ ...raw, id: 'current-alert' }, null, { accountPublicKey: 'pk_2', network: 'testnet' });
    setAlertsRuntimeContext({ accountPublicKey: 'pk_2', network: 'testnet', locked: true });

    await handleAlertNotificationTap({ route: raw.route, alertId: raw.id });

    const { inboxByScope } = useAlertsStore.getState();
    expect(inboxByScope[buildAlertScopeKey('pk_1', 'mainnet')]).toEqual([
      expect.objectContaining({ id: raw.id, readAt: expect.any(Number) })
    ]);
    const current = inboxByScope[buildAlertScopeKey('pk_2', 'testnet')];
    expect(current).toMatchObject([{ id: 'current-alert' }]);
    expect(current?.[0]?.readAt).toBeUndefined();
    expect(await consumePendingAlertDeepLink()).toMatchObject({
      route: raw.route,
      alertId: raw.id,
      accountPublicKey: 'pk_1'
    });
  });

  it('covers channel resolution, focus mute, notifyIngestedAlertEvent, disabled/cooldown/error suppression', async () => {
    expect(resolveChannelId('perps', 'urgent')).toBe('miden_perps_urgent');
    expect(resolveChannelId('perps', 'normal')).toBe('miden_perps_alerts');
    expect(resolveChannelId('predictions', 'normal')).toBe('miden_predictions_alerts');
    expect(resolveChannelId('prices', 'normal')).toBe('miden_price_alerts');
    expect(resolveChannelId('wallet', 'normal')).toBe('miden_notes');

    // Focus mute suppresses non-urgent and respects urgent bypass
    const now = new Date().setHours(12, 0, 0, 0);
    useAlertsStore.getState().setPreferences({
      focusMuteUntilMs: now + 60_000,
      quietHours: { enabled: false, startMin: 0, endMin: 60, allowUrgent: false, timezone: 'UTC' }
    });
    expect(isOsDeliverySuppressed(useAlertsStore.getState().preferences, 'normal', now)).toBe(true);
    expect(isOsDeliverySuppressed(useAlertsStore.getState().preferences, 'urgent', now)).toBe(true);
    useAlertsStore
      .getState()
      .setPreferences({ quietHours: { ...useAlertsStore.getState().preferences.quietHours, allowUrgent: true } });
    expect(isOsDeliverySuppressed(useAlertsStore.getState().preferences, 'urgent', now)).toBe(false);

    // Badge updater exception and platformSink exception are non-fatal
    registerUnreadBadgeUpdater(() => {
      throw new Error('badge boom');
    });
    const failingSink = jest.fn().mockRejectedValue(new Error('os boom'));
    registerPlatformNotificationSink(failingSink);

    useAlertsStore.getState().setPreferences({ focusMuteUntilMs: null });
    const baseInput = {
      entityKey: 'e_1',
      dedupKey: 'k_1',
      ruleId: 'rule_1',
      kind: 'price_target' as const,
      category: 'prices' as const,
      severity: 'normal' as const,
      network: 'testnet',
      redactedTitle: 'Bread',
      redactedBody: 'Triggered',
      detailedTitle: 'BTC hit',
      detailedBody: 'BTC crossed 100k',
      route: '/token-detail/BTC',
      primaryAction: {
        id: 'trade' as const,
        labelKey: 'trade',
        fallbackLabel: 'Trade',
        route: `${'javascript'}:evil()`
      },
      cooldownMs: 60_000
    };

    const first = await dispatchAlertEvent(baseInput, { nowMs: now });
    expect(first.status).toBe('dispatched');
    expect(first.item?.primaryAction?.route).toBe('/');

    // Cooldown suppression
    const cooled = await dispatchAlertEvent(baseInput, { nowMs: now + 1000 });
    expect(cooled.status).toBe('suppressed_cooldown');

    // Category disabled suppression
    useAlertsStore
      .getState()
      .setPreferences({ categories: { prices: false, perps: true, predictions: true, wallet: true } });
    expect((await dispatchAlertEvent({ ...baseInput, dedupKey: 'k_2' }, { nowMs: now })).status).toBe(
      'suppressed_disabled'
    );

    // notifyIngestedAlertEvent disabled / quiet / sink fail / silent succeed
    expect((await notifyIngestedAlertEvent(first.item!, { nowMs: now })).status).toBe('suppressed_disabled');
    useAlertsStore.getState().setPreferences({
      categories: { prices: true, perps: true, predictions: true, wallet: true },
      focusMuteUntilMs: now + 60_000
    });
    expect((await notifyIngestedAlertEvent(first.item!, { nowMs: now })).status).toBe('inbox_only_quiet');

    useAlertsStore.getState().setPreferences({ focusMuteUntilMs: null });
    const quietNotify = await notifyIngestedAlertEvent({ ...first.item!, severity: 'silent' }, { nowMs: now });
    expect(quietNotify.status).toBe('dispatched');
    expect(failingSink).toHaveBeenCalledWith(expect.objectContaining({ silent: true, ruleId: 'rule_1' }));

    // ingestRemoteInboxItem defaults when fields omitted
    const minimal = ingestRemoteInboxItem(
      {
        id: 'rem_min',
        ruleId: 'r_m',
        kind: 'spot_price_hit' as never,
        category: 'wallet',
        severity: 'normal',
        redactedTitle: '',
        redactedBody: '',
        readAt: now,
        createdAt: now,
        primaryAction: { id: 'tap', labelKey: 'open', fallbackLabel: 'Open', route: '/alerts' }
      },
      null,
      { network: 'mainnet' }
    );
    expect(minimal.redactedTitle).toBe('Bread Alert');
    expect(minimal.readAt).toBe(now);

    // Covers quietHours missing timezone fallback, urgent non-bypass quiet hours, runtime network fallback,
    // locked tap without optional account/alertId, and undefined redactedTitle/redactedBody in ingestRemoteInboxItem
    setAlertsRuntimeContext({ accountPublicKey: 'pk_disp', network: 'testnet', locked: true });
    const quietHours = { enabled: true, startMin: 0, endMin: 1439, allowUrgent: false, timezone: '' };
    const testPreferences = { ...useAlertsStore.getState().preferences, focusMuteUntilMs: null, quietHours };
    expect(isOsDeliverySuppressed(testPreferences, 'urgent', now)).toBe(true);
    useAlertsStore.getState().setPreferences({ focusMuteUntilMs: null, quietHours });
    const urgentQuiet = await dispatchAlertEvent(
      { ...baseInput, dedupKey: 'k_uq', severity: 'urgent', network: '' },
      { nowMs: now }
    );
    expect(urgentQuiet.status).toBe('inbox_only_quiet');
    expect(urgentQuiet.item?.network).toBe('testnet');

    const minLocked = await handleAlertNotificationTap({
      route: '/markets/predictions',
      isLocked: true
    });
    expect(minLocked).toEqual({ destination: '/markets/predictions', deferredUntilUnlock: true });

    const undefIngested = ingestRemoteInboxItem(
      {
        id: 'rem_undef',
        kind: 'spot_price_hit' as never,
        category: 'prices',
        severity: 'normal',
        redactedTitle: undefined as unknown as string,
        redactedBody: undefined as unknown as string
      },
      null,
      { accountPublicKey: 'pk_disp', network: 'mainnet' }
    );
    expect(undefIngested.detailedTitle).toBe('Bread Alert');
    expect(undefIngested.detailedBody).toBe('New alert available.');
  });

  it('reconciles worker-only one-shot fires onto local active rules idempotently and ignores stale fires older than local reactivation', () => {
    const scope = buildAlertScopeKey('pk_reconcile', 'mainnet');
    const store = useAlertsStore.getState();

    const spotRule = store.addRule(
      {
        kind: 'spot_price_target',
        category: 'prices',
        network: 'mainnet',
        accountPublicKey: 'pk_reconcile',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
      },
      1000
    );
    const repeatPerps = store.addRule(
      {
        kind: 'perps_price_target',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_reconcile',
        params: { coin: 'ETH', direction: 'above', targetPrice: '4000', repeat: true }
      },
      1000
    );
    const oddsRule = store.addRule(
      {
        kind: 'prediction_odds_target',
        category: 'predictions',
        network: 'mainnet',
        accountPublicKey: 'pk_reconcile',
        remoteRuleId: 'remote_odds_1',
        params: {
          venue: 'hyperliquid-hip4',
          outcomeId: 77,
          side: 0,
          direction: 'above',
          targetProbability: '70'
        }
      },
      1000
    );

    ingestRemoteInboxItem(
      {
        id: 'ev_one_1',
        ruleId: spotRule.id,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Alert',
        redactedBody: 'Triggered',
        createdAt: 2000
      },
      null,
      { accountPublicKey: 'pk_reconcile', network: 'mainnet' }
    );

    const updatedSpot = useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === spotRule.id)!;
    expect(updatedSpot.status).toBe('triggered');
    expect(updatedSpot.triggerCount).toBe(1);
    expect(updatedSpot.lastTriggeredAt).toBe(2000);
    expect(updatedSpot.clientRevision).toBe(spotRule.clientRevision);
    expect(useAlertsStore.getState().isRuleArmed(spotRule.id)).toBe(false);

    // Repeating rule stays active on remote fire
    ingestRemoteInboxItem(
      {
        id: 'ev_repeat_1',
        ruleId: repeatPerps.id,
        kind: 'price_target',
        category: 'perps',
        severity: 'normal',
        redactedTitle: 'Alert',
        redactedBody: 'Triggered',
        createdAt: 2100
      },
      null,
      { accountPublicKey: 'pk_reconcile', network: 'mainnet' }
    );
    expect(useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === repeatPerps.id)!.status).toBe('active');

    // Matches via remoteRuleId as well as local id
    ingestRemoteInboxItem(
      {
        id: 'ev_odds_1',
        ruleId: 'remote_odds_1',
        kind: 'prediction_odds',
        category: 'predictions',
        severity: 'normal',
        redactedTitle: 'Alert',
        redactedBody: 'Triggered',
        createdAt: 2200
      },
      null,
      { accountPublicKey: 'pk_reconcile', network: 'mainnet' }
    );
    expect(useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === oddsRule.id)!.status).toBe('triggered');

    // User reactivates locally at t=2500 -> re-polling same event id or ingesting stale fire <= reactivatedAt stays active
    useAlertsStore.getState().toggleRuleStatus(scope, spotRule.id, 2500);
    ingestRemoteInboxItem(
      {
        id: 'ev_one_1',
        ruleId: spotRule.id,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Alert',
        redactedBody: 'Triggered',
        createdAt: 2000
      },
      null,
      { accountPublicKey: 'pk_reconcile', network: 'mainnet' }
    );
    expect(useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === spotRule.id)!.status).toBe('active');

    useAlertsStore.getState().clearInbox(scope);
    ingestRemoteInboxItem(
      {
        id: 'ev_one_stale',
        ruleId: spotRule.id,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Alert',
        redactedBody: 'Triggered',
        createdAt: 2400
      },
      null,
      { accountPublicKey: 'pk_reconcile', network: 'mainnet' }
    );
    expect(useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === spotRule.id)!.status).toBe('active');

    // Newer genuine remote fire after reactivation transitions to triggered again
    ingestRemoteInboxItem(
      {
        id: 'ev_one_2',
        ruleId: spotRule.id,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Alert',
        redactedBody: 'Triggered',
        createdAt: 3000
      },
      null,
      { accountPublicKey: 'pk_reconcile', network: 'mainnet' }
    );
    const secondSpot = useAlertsStore.getState().rulesByScope[scope]!.find(r => r.id === spotRule.id)!;
    expect(secondSpot.status).toBe('triggered');
    expect(secondSpot.triggerCount).toBe(2);
  });

  it('reconciles a legacy one-shot only when the same inbox id gains current event time', () => {
    const context = { accountPublicKey: 'pk_legacy_edit', network: 'mainnet' };
    const scope = buildAlertScopeKey(context.accountPublicKey, context.network);
    const now = Date.now();
    const params = { symbol: 'BTC', direction: 'above', targetPrice: '50000' } as const;
    const rule = useAlertsStore.getState().addRule(
      {
        ...context,
        kind: 'spot_price_target',
        category: 'prices',
        params
      },
      now - 4_000
    );
    useAlertsStore.getState().updateRule(scope, rule.id, {
      params: { ...params, targetPrice: '100000' },
      updatedAt: now
    });
    const edited = useAlertsStore.getState().rulesByScope[scope]![0]!;
    expect(edited.armRevision).not.toBe(rule.armRevision);

    const event = {
      id: 'evt_pre_edit',
      ruleId: rule.id,
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      redactedTitle: 'Bread Alert',
      redactedBody: 'Open Bread',
      createdAt: now - 1_000
    } as const;
    ingestRemoteInboxItem({ ...event, createdAt: undefined }, null, context);
    ingestRemoteInboxItem(event, null, context);
    ingestRemoteInboxItem({ ...event, id: 'evt_without_event_time', createdAt: undefined }, null, context);
    const invalidTime = ingestRemoteInboxItem(
      { ...event, id: 'evt_nonfinite_event_time', createdAt: Infinity },
      null,
      context
    );
    expect(Number.isFinite(invalidTime.createdAt)).toBe(true);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]).toMatchObject({ status: 'active', triggerCount: 0 });

    const corrected = { ...event, id: 'evt_without_event_time', createdAt: now + 1_000 };
    ingestRemoteInboxItem(corrected, null, context);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]).toMatchObject({ status: 'triggered', triggerCount: 1 });
    ingestRemoteInboxItem(corrected, null, context);
    expect(useAlertsStore.getState().rulesByScope[scope]![0]?.triggerCount).toBe(1);
    expect(useAlertsStore.getState().inboxByScope[scope]?.filter(row => row.id === corrected.id)).toEqual([
      expect.objectContaining({ createdAt: corrected.createdAt })
    ]);
  });

  it('promotes one decrypted retry in place, keeps readAt, and withholds a mismatched readback', async () => {
    const context = { accountPublicKey: 'pk_promote', network: 'mainnet' };
    const scope = buildAlertScopeKey(context.accountPublicKey, context.network);
    const raw = {
      id: 'evt_promote',
      kind: 'price_target' as const,
      category: 'prices' as const,
      severity: 'normal' as const,
      redactedTitle: 'Bread Alert',
      redactedBody: 'Open Bread',
      createdAt: 50
    };
    ingestRemoteInboxItem(raw, null, context);
    useAlertsStore.getState().markInboxRead(scope, raw.id, 77);
    const promoted = ingestRemoteInboxItem(
      raw,
      { detailedTitle: 'Market details', detailedBody: 'Threshold crossed', route: '/alerts' },
      context
    );
    expect(promoted).toMatchObject({
      id: raw.id,
      detailedTitle: 'Market details',
      detailedBody: 'Threshold crossed',
      readAt: 77
    });
    const stored = () => useAlertsStore.getState().inboxByScope[scope]!.find(item => item.id === raw.id)!;
    const afterPromote = stored();
    const again = ingestRemoteInboxItem(
      raw,
      { detailedTitle: 'Market details', detailedBody: 'Threshold crossed', route: '/alerts' },
      context
    );
    expect(again).toBe(afterPromote);
    expect(stored()).toBe(afterPromote);
    const primaryAction = { id: 'trade', labelKey: 'alertsActionTrade', fallbackLabel: 'Trade', route: '/alerts' };
    const withAction = ingestRemoteInboxItem(
      raw,
      { detailedTitle: 'Market details', detailedBody: 'Threshold crossed', route: '/alerts', primaryAction },
      context
    );
    expect(withAction).toMatchObject({ id: raw.id, primaryAction, readAt: 77 });
    expect(
      await persistAlertsInboxForAcknowledgement([{ scope, expected: { ...withAction, detailedTitle: 'wrong' } }])
    ).toEqual([]);
    expect(await persistAlertsInboxForAcknowledgement([{ scope, expected: promoted }])).toEqual([]);
    expect(await persistAlertsInboxForAcknowledgement([{ scope, expected: withAction }])).toEqual([raw.id]);
  });

  it.each([
    { eventRevision: 1, createdAt: 30_000, expectedStatus: 'active', expectedCount: 0, armed: true },
    { eventRevision: 2, createdAt: 10_000, expectedStatus: 'triggered', expectedCount: 1, armed: false }
  ])(
    'reconciles remote one-shot fires by arm revision $eventRevision across clock skew',
    ({ eventRevision, createdAt, expectedStatus, expectedCount, armed }) => {
      const accountPublicKey = 'pk_revision';
      const network = 'mainnet';
      const scope = buildAlertScopeKey(accountPublicKey, network);
      const rule = useAlertsStore.getState().addRule(
        {
          kind: 'spot_price_target',
          category: 'prices',
          network,
          accountPublicKey,
          params: { symbol: 'BTC', direction: 'above', targetPrice: '110000' }
        },
        20_000
      );
      const revisedRule = { ...rule, armRevision: 2, reactivatedAt: 20_000 };
      useAlertsStore.setState({ rulesByScope: { [scope]: [revisedRule] } });

      const event = {
        id: 'evt_arm_revision',
        ruleId: rule.id,
        ruleArmRev: eventRevision,
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Alert',
        redactedBody: 'Triggered',
        createdAt
      } as const;
      const item = ingestRemoteInboxItem(event, null, { accountPublicKey, network });

      expect(useAlertsStore.getState().rulesByScope[scope]![0]).toMatchObject({
        status: expectedStatus,
        triggerCount: expectedCount
      });
      expect(useAlertsStore.getState().isRuleArmed(rule.id)).toBe(armed);
      expect(item).toMatchObject({ ruleArmRev: eventRevision });
    }
  );
});
