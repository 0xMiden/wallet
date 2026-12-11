import {
  dispatchAlertEvent,
  ingestRemoteInboxItem,
  notifyIngestedAlertEvent,
  registerPlatformNotificationSink,
  registerUnreadBadgeUpdater,
  setAlertsRuntimeContext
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

  it('honestly reports unsupported desktop permission without invoking stub IPC commands', async () => {
    expect(await getDesktopNotificationPermission()).toBe('unsupported');
    expect(await requestDesktopNotificationPermission()).toBe('unsupported');
    expect(mockInvoke).not.toHaveBeenCalled();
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

  it('checks delivery eligibility again after loading the native notification bridge', async () => {
    await initDesktopAlertsBridge();
    const item = ingestRemoteInboxItem(
      {
        id: 'desktop-alert',
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Price alert',
        redactedBody: 'Open Wallet',
        route: '/alerts'
      },
      null,
      { accountPublicKey: 'pk_desk', network: 'mainnet' }
    );
    mockInvoke.mockClear();

    let allowed = true;
    const canDeliver = () => {
      void Promise.resolve().then(() => {
        allowed = false;
      });
      return allowed;
    };
    await notifyIngestedAlertEvent(item, { canDeliver });

    expect(allowed).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalledWith('alerts_show_notification', expect.anything());
    await notifyIngestedAlertEvent(item, { canDeliver: () => true });
    expect(mockInvoke).toHaveBeenCalledWith('alerts_show_notification', expect.anything());
  });

  it.each(['private', 'rich'] as const)('uses %s copy after the desktop bridge loads', async privacyMode => {
    await initDesktopAlertsBridge();
    useAlertsStore.getState().setPreferences({ enabled: true, privacyMode: 'rich' });
    const item = ingestRemoteInboxItem(
      {
        id: 'desktop-privacy-alert',
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Price alert',
        redactedBody: 'Open Bread',
        route: '/alerts'
      },
      null,
      { accountPublicKey: 'pk_desk', network: 'mainnet' }
    );
    const detailedTitle = 'MIDEN crossed the threshold';
    const detailedBody = 'The public market price moved.';

    await notifyIngestedAlertEvent(
      { ...item, detailedTitle, detailedBody },
      {
        isPublicMarketAlert: true,
        canDeliver: () => {
          void Promise.resolve().then(() => useAlertsStore.getState().setPreferences({ privacyMode }));
          return true;
        }
      }
    );

    expect(mockInvoke).toHaveBeenCalledWith('alerts_show_notification', {
      payload: expect.objectContaining({
        title: privacyMode === 'private' ? 'Price alert' : detailedTitle,
        body: privacyMode === 'private' ? 'Open Bread' : detailedBody
      })
    });
  });

  it('calls handleDesktopSnoozeEvent safely on missing payload or rule', async () => {
    await expect(handleDesktopSnoozeEvent(undefined)).resolves.toBeUndefined();
    await expect(handleDesktopSnoozeEvent({ alertId: 'missing' })).resolves.toBeUndefined();
  });

  it('covers silent skip, double init, badge error, and unlisten error handling', async () => {
    await showDesktopAlertNotification({
      notificationId: 902,
      title: 'Silent',
      body: 'B',
      route: '/alerts',
      category: 'wallet',
      severity: 'silent',
      channelId: 'miden_notes',
      alertId: 'a_silent',
      network: 'mainnet',
      silent: true
    });
    expect(mockInvoke).not.toHaveBeenCalled(); // silent skipped

    // findInboxMatch rule lookup when payload omits ruleId
    const rule = useAlertsStore.getState().addRule({
      kind: 'spot_price_target',
      category: 'prices',
      network: 'mainnet',
      accountPublicKey: 'pk_d2',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
    });
    const scope = buildAlertScopeKey('pk_d2', 'mainnet');
    useAlertsStore.getState().recordInboxItem(scope, {
      id: 'in_d2',
      notificationId: 903,
      dedupKey: 'dd2',
      ruleId: rule.id,
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      network: 'mainnet',
      redactedTitle: 'R',
      redactedBody: 'RB',
      detailedTitle: 'D',
      detailedBody: 'DB',
      route: '/alerts',
      createdAt: 100
    });
    await showDesktopAlertNotification({
      notificationId: 903,
      title: 'With lookup',
      body: 'B',
      route: '/alerts',
      primaryAction: { id: 'trade', labelKey: 't', fallbackLabel: 'Trade', route: '/swap' },
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      alertId: 'in_d2',
      network: 'mainnet',
      silent: false
    });
    expect(mockInvoke).toHaveBeenLastCalledWith(
      'alerts_show_notification',
      expect.objectContaining({ payload: expect.objectContaining({ ruleId: rule.id, primaryRoute: '/swap' }) })
    );

    mockInvoke.mockRejectedValueOnce(new Error('badge unsupported'));
    await expect(setDesktopAlertsBadge(5)).resolves.toBeUndefined();

    // Snooze via explicit ruleId after unhydrated state
    useAlertsStore.setState({ hydrated: false });
    await handleDesktopSnoozeEvent({ ruleId: rule.id });
    expect((useAlertsStore.getState().rulesByScope[scope]?.[0]?.snoozedUntilMs ?? 0) > Date.now()).toBe(true);

    // Double init is idempotent; unlisten throwing on reset is caught; listen throwing is warned
    mockUnlisten.mockImplementationOnce(() => {
      throw new Error('unlisten fail');
    });
    await initDesktopAlertsBridge();
    await initDesktopAlertsBridge();
    expect(mockListen).toHaveBeenCalledTimes(2);
    resetDesktopAlertsBridgeForTests();

    mockListen.mockRejectedValueOnce(new Error('listen unavailable'));
    await initDesktopAlertsBridge();

    // Additional branch coverage: undefined navigate event, orphan ruleId inbox scope match,
    // and empty runtime network fallback
    jest.mocked(navigate).mockClear();
    await handleDesktopNavigateEvent(undefined);
    expect(navigate).toHaveBeenCalledWith('/alerts');

    setAlertsRuntimeContext({ accountPublicKey: 'pk_desk', network: '', locked: false });
    useAlertsStore.getState().recordInboxItem(scope, {
      id: 'in_orphan',
      notificationId: 904,
      dedupKey: 'd_orphan',
      ruleId: 'orphan_rule_not_in_store',
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      network: 'mainnet',
      redactedTitle: 'R',
      redactedBody: 'RB',
      detailedTitle: 'D',
      detailedBody: 'DB',
      route: '/alerts',
      createdAt: 100
    });
    await expect(handleDesktopSnoozeEvent({ alertId: 'in_orphan' })).resolves.toBeUndefined();
    await expect(handleDesktopSnoozeEvent({ ruleId: 'totally_missing_rule' })).resolves.toBeUndefined();
  });
});
