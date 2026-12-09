import {
  dispatchAlertEvent,
  getAlertsRuntimeContext,
  handleAlertNotificationTap,
  hasRegisteredPlatformSink,
  ingestRemoteInboxItem,
  isOsDeliverySuppressed,
  registerPlatformNotificationSink,
  registerUnreadBadgeUpdater,
  selectOsNotificationCopy,
  setAlertsRuntimeContext
} from './dispatcher';
import { peekPendingAlertDeepLink, clearPendingAlertDeepLink } from './pending-deep-link';
import { buildAlertScopeKey, useAlertsStore } from './store';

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
        route: '/perps/position/BTC?action=add-margin',
        bypassQuietHours: true
      },
      { nowMs: quietNow }
    );
    expect(urgentBypass.status).toBe('dispatched');
    expect(sink).toHaveBeenCalledTimes(1);
    expect(badgeUpdater).toHaveBeenLastCalledWith(2, true);
    expect(isOsDeliverySuppressed(useAlertsStore.getState().preferences, 'normal', false, quietNow)).toBe(true);
  });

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
    expect(peekPendingAlertDeepLink()?.route).toBe('/perps/position/ETH?action=add-margin');
    expect(useAlertsStore.getState().inboxByScope[buildAlertScopeKey('pk_1', 'mainnet')]![0]!.readAt).toBeDefined();

    const unlockedTap = await handleAlertNotificationTap({
      route: '/markets/perps',
      isLocked: false,
      onNavigate: nav
    });
    expect(unlockedTap).toEqual({ destination: '/markets/perps', deferredUntilUnlock: false });
    expect(nav).toHaveBeenCalledWith('/markets/perps');
  });
});
