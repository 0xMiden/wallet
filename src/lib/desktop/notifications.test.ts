import {
  dispatchAlertEvent,
  registerPlatformNotificationSink,
  registerUnreadBadgeUpdater
} from 'lib/alerts/dispatcher';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { isDesktop } from 'lib/platform';
import { navigate } from 'lib/woozie';

import {
  getDesktopNotificationPermission,
  handleDesktopNavigateEvent,
  handleDesktopSnoozeEvent,
  initDesktopAlertsBridge,
  requestDesktopNotificationPermission,
  resetDesktopAlertsBridgeForTests,
  setDesktopAlertsBadge,
  showDesktopAlertNotification
} from './notifications';

const mockInvoke = jest.fn();
const mockListen = jest.fn();
const mockUnlisten = jest.fn();

jest.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args)
}));

jest.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => mockListen(...args)
}));

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isDesktop: jest.fn(() => true)
}));

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

describe('desktop Tauri notifications bridge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetDesktopAlertsBridgeForTests();
    registerPlatformNotificationSink(null);
    registerUnreadBadgeUpdater(null);
    useAlertsStore.getState().reset();
    jest.mocked(isDesktop).mockReturnValue(true);
    mockInvoke.mockResolvedValue('granted');
    mockListen.mockImplementation(async () => mockUnlisten);
  });

  it('no-ops cleanly when not running in Desktop Tauri', async () => {
    jest.mocked(isDesktop).mockReturnValue(false);
    expect(await getDesktopNotificationPermission()).toBe('denied');
    expect(await requestDesktopNotificationPermission()).toBe('denied');
    await setDesktopAlertsBadge(3);
    await initDesktopAlertsBridge();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockListen).not.toHaveBeenCalled();
  });

  it('queries and requests desktop permission via Tauri IPC', async () => {
    mockInvoke.mockResolvedValueOnce('prompt').mockResolvedValueOnce('granted');
    expect(await getDesktopNotificationPermission()).toBe('prompt');
    expect(await requestDesktopNotificationPermission()).toBe('granted');
    expect(mockInvoke).toHaveBeenNthCalledWith(1, 'alerts_get_permission');
    expect(mockInvoke).toHaveBeenNthCalledWith(2, 'alerts_request_permission');
  });

  it('registers platform sink + tray badge updater and handles alerts:navigate and alerts:snooze events', async () => {
    const rule = useAlertsStore.getState().addRule({
      id: 'desk_rule_1',
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_desk',
      params: { symbol: 'MIDEN', direction: 'above', targetPrice: '1.5' }
    });
    expect(rule.id).toBe('desk_rule_1');

    const listeners = new Map<string, (evt: { payload: any }) => void>();
    mockListen.mockImplementation(async (eventName: string, cb: (evt: { payload: any }) => void) => {
      listeners.set(eventName, cb);
      return mockUnlisten;
    });

    await initDesktopAlertsBridge();

    const result = await dispatchAlertEvent({
      entityKey: 'desk_rule_1',
      dedupKey: 'desk:test:1',
      ruleId: 'desk_rule_1',
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      accountPublicKey: 'pk_desk',
      network: 'mainnet',
      redactedTitle: 'Bread alert',
      redactedBody: 'Open Bread to view your alert.',
      detailedTitle: 'MIDEN crossed $1.50',
      detailedBody: 'Spot price reached $1.55',
      route: '/token-detail/MIDEN?action=trade',
      isPublicMarketAlert: true
    });
    expect(result.status).toBe('dispatched');
    expect(mockInvoke).toHaveBeenCalledWith(
      'alerts_show_notification',
      expect.objectContaining({
        payload: expect.objectContaining({
          route: '/token-detail/MIDEN?action=trade',
          ruleId: 'desk_rule_1'
        })
      })
    );
    expect(mockInvoke).toHaveBeenCalledWith('alerts_set_badge', { count: 1 });

    // Simulate OS banner click -> sanitizes route & navigates
    listeners.get('alerts:navigate')?.({
      payload: { route: '/token-detail/MIDEN?action=trade', alertId: result.item?.id }
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(navigate).toHaveBeenCalledWith('/token-detail/MIDEN?action=trade');

    // Simulate Snooze 24h action -> snoozes rule without navigating
    listeners.get('alerts:snooze')?.({ payload: { alertId: result.item?.id } });
    await new Promise(resolve => setTimeout(resolve, 0));
    const scope = buildAlertScopeKey('pk_desk', 'mainnet');
    const updated = useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === 'desk_rule_1');
    expect((updated?.snoozedUntilMs ?? 0) > Date.now()).toBe(true);
  });

  it('enforces closed route sanitizer before native show and navigate', async () => {
    await showDesktopAlertNotification({
      notificationId: 901,
      title: 'Test',
      body: 'Body',
      route: 'https://phish.example/steal',
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      alertId: 'alrt_evil',
      network: 'mainnet',
      silent: false
    });
    expect(mockInvoke).toHaveBeenCalledWith(
      'alerts_show_notification',
      expect.objectContaining({
        payload: expect.objectContaining({ route: '/' })
      })
    );

    jest.mocked(navigate).mockClear();
    await handleDesktopNavigateEvent({ route: '//evil.example/perps' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('calls handleDesktopSnoozeEvent safely on missing payload or rule', async () => {
    await expect(handleDesktopSnoozeEvent(undefined)).resolves.toBeUndefined();
    await expect(handleDesktopSnoozeEvent({ alertId: 'missing' })).resolves.toBeUndefined();
  });
});
