import { MAX_ALERT_RULES_PER_SCOPE, MAX_INBOX_EVENTS_PER_SCOPE } from './constants';
import {
  buildAlertScopeKey,
  ensureAlertsStorageListener,
  flushAlertsPersistence,
  selectUnreadAlertCount,
  selectUrgentUnreadCount,
  useAlertsStore
} from './store';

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

describe('alerts persisted store', () => {
  beforeEach(() => {
    mockStorage.clear();
    useAlertsStore.getState().reset();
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
});
