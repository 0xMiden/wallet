import { sharedAlertsApiClient } from 'lib/alerts/api-client';
import { ALERTS_EXTENSION_POLLER_STATE_KEY } from 'lib/alerts/constants';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';

import {
  EXTENSION_ALERTS_ALARM_NAME,
  handleExtensionAlertsAlarm,
  handleExtensionNotificationButtonClick,
  resetExtensionAlertsForTests,
  resolveExtensionAlertClickRoute,
  saveNotificationTarget,
  showExtensionRichAlertNotification,
  updateExtensionToolbarBadge
} from './alerts-poller';

const mockStorage = new Map<string, unknown>();
const mockBadgeText = jest.fn();
const mockBadgeColor = jest.fn();
const mockNotifCreate = jest.fn((_id: string, _opts: unknown, cb: () => void) => cb());
const mockNotifClear = jest.fn<Promise<void>, [string]>(async () => {});

jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    runtime: {
      getURL: (p: string) => `chrome-ext://test/${p}`,
      onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
    },
    storage: {
      onChanged: { addListener: jest.fn(), removeListener: jest.fn() }
    },
    notifications: { clear: (id: string) => mockNotifClear(id) },
    alarms: { get: jest.fn(async () => undefined), create: jest.fn() }
  }
}));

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

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: jest.fn()
}));

jest.mock('lib/miden/back/actions', () => ({
  registerAlertsLockListener: () => () => {}
}));

describe('extension MV3 alerts poller & notification action router', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStorage.clear();
    useAlertsStore.getState().reset();
    resetExtensionAlertsForTests();
    (globalThis as any).chrome = {
      action: { setBadgeText: mockBadgeText, setBadgeBackgroundColor: mockBadgeColor },
      notifications: { create: mockNotifCreate }
    };
  });

  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('skips remote fetch when remotePushOptIn is false (zero-egress guarantee)', async () => {
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue({
      status: 'ready',
      network: 'mainnet',
      lastFetch: null,
      derived: null,
      config: {
        features: { alertsPush: true },
        alerts: { serviceUrl: 'https://alerts.example', platforms: { extension: true } }
      }
    } as any);
    expect(EXTENSION_ALERTS_ALARM_NAME).toBe('miden-alerts-poll');
    useAlertsStore.setState({ hydrated: true });
    expect(await handleExtensionAlertsAlarm()).toEqual({ fetched: 0 });
  });

  it('creates Chrome rich notifications with Primary + Snooze 24h buttons, sets badge, and resolves click/snooze', async () => {
    updateExtensionToolbarBadge(5, true);
    expect(mockBadgeText).toHaveBeenCalledWith({ text: '5' });
    expect(mockBadgeColor).toHaveBeenCalledWith({ color: '#DC2626' });

    const scope = buildAlertScopeKey('pk_1', 'mainnet');
    const rule = useAlertsStore.getState().addRule({
      id: 'ext_rule_1',
      kind: 'perps_margin_health',
      category: 'perps',
      network: 'mainnet',
      accountPublicKey: 'pk_1',
      params: { burnerAddress: '0x1111111111111111111111111111111111111111' }
    });
    expect(rule.id).toBe('ext_rule_1');

    const notifId = await showExtensionRichAlertNotification({
      notificationId: 400_123,
      title: 'Urgent position alert',
      body: 'Review margin.',
      route: '/perps/position/BTC?action=add-margin',
      category: 'perps',
      severity: 'urgent',
      channelId: 'miden_perps_urgent',
      primaryAction: {
        id: 'add_margin',
        labelKey: 'alertsActionAddMargin',
        fallbackLabel: 'Add Margin',
        route: '/perps/position/BTC?action=add-margin'
      },
      alertId: 'alrt_ext_1',
      accountPublicKey: 'pk_1',
      network: 'mainnet',
      silent: false
    });
    expect(notifId).toBe('miden-alert-alrt_ext_1');
    expect(mockNotifCreate).toHaveBeenCalled();

    expect(await resolveExtensionAlertClickRoute(notifId!)).toBe('/perps/position/BTC?action=add-margin');

    // Re-create to verify buttonIndex 0 opens primary action & buttonIndex 1 snoozes without opening tab
    const id2 = await showExtensionRichAlertNotification({
      notificationId: 400_124,
      title: 'Bread Alert',
      body: 'Price triggered.',
      route: '/markets/spot',
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      primaryAction: {
        id: 'trade',
        labelKey: 'alertsActionTrade',
        fallbackLabel: 'Trade',
        route: '/token-detail/MIDEN?action=trade'
      },
      alertId: 'alrt_ext_2',
      accountPublicKey: 'pk_1',
      network: 'mainnet',
      silent: false
    });
    expect(await handleExtensionNotificationButtonClick(id2!, 0)).toBe('/token-detail/MIDEN?action=trade');

    const id3 = await showExtensionRichAlertNotification({
      notificationId: 400_125,
      title: 'Bread Alert',
      body: 'Price triggered.',
      route: '/markets/spot',
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      alertId: 'alrt_ext_3',
      ruleId: 'ext_rule_1',
      accountPublicKey: 'pk_1',
      network: 'mainnet',
      silent: false
    });
    expect(await handleExtensionNotificationButtonClick(id3!, 1)).toBeNull();
    const snoozedRule = useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === 'ext_rule_1');
    expect((snoozedRule?.snoozedUntilMs ?? 0) > Date.now()).toBe(true);
  });

  it('preserves prior persisted targets across SW eviction, falls back on lastError, and avoids double inbox recording', async () => {
    await saveNotificationTarget({
      notificationId: 'miden-alert-old',
      route: '/alerts',
      alertId: 'old_1',
      network: 'mainnet',
      createdAt: 100
    });
    // Simulate SW eviction clearing in-memory map before a new target is saved
    resetExtensionAlertsForTests();
    await saveNotificationTarget({
      notificationId: 'miden-alert-new',
      route: '/markets',
      alertId: 'new_1',
      network: 'mainnet',
      createdAt: 200
    });
    const persisted = mockStorage.get(ALERTS_EXTENSION_POLLER_STATE_KEY) as {
      targets: Array<{ notificationId: string }>;
    };
    expect(persisted.targets.map(t => t.notificationId)).toEqual(['miden-alert-old', 'miden-alert-new']);

    // Simulate Chrome runtime.lastError on rich notification fallback to minimal options
    let callIdx = 0;
    (globalThis as any).chrome.runtime = { lastError: null };
    mockNotifCreate.mockImplementation((_id: string, _opts: unknown, cb: () => void) => {
      callIdx += 1;
      (globalThis as any).chrome.runtime.lastError = callIdx === 1 ? { message: 'buttons unsupported' } : null;
      cb();
    });
    await showExtensionRichAlertNotification({
      notificationId: 400_126,
      title: 'Fallback test',
      body: 'Triggers minimal retry',
      route: '/alerts',
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      alertId: 'alrt_fb',
      network: 'mainnet',
      silent: false
    });
    expect(mockNotifCreate).toHaveBeenCalledTimes(2);
    (globalThis as any).chrome.runtime.lastError = null;

    // Remote poll should record each alert ONCE into inboxByScope (not double-recorded)
    useAlertsStore.getState().setPreferences({ remotePushOptIn: true, enabled: true });
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue({
      status: 'ready',
      network: 'testnet',
      lastFetch: null,
      derived: null,
      config: {
        features: { alertsPush: true },
        alerts: { serviceUrl: 'https://alerts.example', platforms: { extension: true } }
      }
    } as any);
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({
      profileId: 'prof_1',
      items: [
        {
          id: 'rem_single_1',
          kind: 'price_target',
          category: 'prices',
          severity: 'normal',
          redactedTitle: 'Bread alert',
          redactedBody: 'Open Bread to view update.',
          detailedTitle: 'BTC crossed threshold',
          detailedBody: 'Price crossed target',
          route: '/token-detail/BTC?action=trade'
        }
      ]
    });
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);
    const pollResult = await handleExtensionAlertsAlarm();
    expect(pollResult).toEqual({ fetched: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(ackSpy).toHaveBeenCalledTimes(1);
    const totalInboxItems = Object.values(useAlertsStore.getState().inboxByScope).flat();
    expect(
      totalInboxItems.filter(i => i.id.includes('rem_single_1') || i.dedupKey.includes('rem_single_1'))
    ).toHaveLength(1);
  });
});
