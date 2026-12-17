import { LocalNotifications } from '@capacitor/local-notifications';

import { ALERT_DEFAULT_SNOOZE_MS } from 'lib/alerts/constants';
import {
  dispatchAlertEvent,
  getAlertsRuntimeContext,
  ingestRemoteInboxItem,
  registerPlatformNotificationSink,
  registerUnreadBadgeUpdater,
  setAlertsRuntimeContext,
  settlePendingOsSnoozes
} from 'lib/alerts/dispatcher';
import { consumePendingAlertDeepLink } from 'lib/alerts/pending-deep-link';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { hapticSuccess } from 'lib/mobile/haptics';
import { isMobile, isAndroid, isIOS } from 'lib/platform';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

import {
  clearMobileAlertsForWalletReset,
  clearNoteReceivedNotification,
  getCachedMobilePushToken,
  handlePushAlertsActionEvent,
  initNativeNotifications,
  markMobileNavigationReady,
  registerForMobilePushToken,
  registerIncomingNoteTapHandler,
  requestNotificationPermission,
  resetMobileNavigationReadyForTests,
  setupNotificationTapListener,
  showMobileAlertNotification,
  showNoteReceivedNotification,
  showPerpsAlertNotification,
  showPredictionsAlertNotification,
  showRewardsAlertNotification,
  subscribeMobilePushTokenRefresh
} from './native-notifications';

const mockPushCheckPermissions = jest.fn(async () => ({ display: 'granted' }));
const mockPushRequestPermissions = jest.fn(async () => ({ display: 'granted' }));
const mockPushRegisterForPush = jest.fn(async () => ({ token: 'apns_tok_123', supported: true }));
const mockPushShowLocalAlert = jest.fn(async () => ({ shown: true, identifier: 'miden-alert-1' }));
const mockPushSetBadgeCount = jest.fn(async ({ count }: { count: number }) => ({ count }));
const mockPushConsumePendingAction = jest.fn(async () => ({ actions: [] as any[] }));
const mockPushClearDeliveredAlerts = jest.fn(async (_options: { forWalletReset: boolean }) => {});
const mockPushAddListener = jest.fn(async (_n: string, _cb: (ev: any) => void) => ({
  remove: jest.fn(async () => {})
}));
let mockPushAlertsAvailable = false;

const mockPreferences = new Map<string, string>();
const mockCloseAllDapps = jest.fn();

jest.mock('@capacitor/core', () => {
  const core = jest.requireActual<typeof import('@capacitor/core')>('@capacitor/core');
  return {
    ...core,
    Capacitor: {
      ...core.Capacitor,
      isPluginAvailable: (name: string) => name === 'PushAlerts' && mockPushAlertsAvailable
    },
    registerPlugin: (...args: Parameters<typeof core.registerPlugin>) => {
      if (args[0] === 'Preferences') {
        return {
          get: async ({ key }: { key: string }) => ({ value: mockPreferences.get(key) ?? null }),
          set: async ({ key, value }: { key: string; value: string }) => {
            mockPreferences.set(key, value);
          },
          remove: async ({ key }: { key: string }) => {
            mockPreferences.delete(key);
          }
        };
      }
      if (args[0] !== 'PushAlerts') return core.registerPlugin(...args);
      return {
        checkPermissions: (...args: unknown[]) => (mockPushCheckPermissions as (...a: unknown[]) => unknown)(...args),
        requestPermissions: (...args: unknown[]) =>
          (mockPushRequestPermissions as (...a: unknown[]) => unknown)(...args),
        registerForPush: (...args: unknown[]) => (mockPushRegisterForPush as (...a: unknown[]) => unknown)(...args),
        showLocalAlert: (...args: unknown[]) => (mockPushShowLocalAlert as (...a: unknown[]) => unknown)(...args),
        setBadgeCount: (...args: unknown[]) => (mockPushSetBadgeCount as (...a: unknown[]) => unknown)(...args),
        consumePendingAction: (...args: unknown[]) =>
          (mockPushConsumePendingAction as (...a: unknown[]) => unknown)(...args),
        clearDeliveredAlerts: (options: { forWalletReset: boolean }) => mockPushClearDeliveredAlerts(options),
        addListener: (...args: unknown[]) => (mockPushAddListener as (...a: unknown[]) => unknown)(...args)
      };
    }
  };
});

jest.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    checkPermissions: jest.fn(),
    requestPermissions: jest.fn(),
    createChannel: jest.fn(),
    cancel: jest.fn(),
    getPending: jest.fn(),
    schedule: jest.fn(),
    addListener: jest.fn()
  }
}));

jest.mock('@miden/dapp-browser', () => ({
  InAppBrowser: {
    // PR-4 chunk 9: native-notifications now closes ALL active dApp
    // instances on notification tap, not just the legacy default slot.
    close: jest.fn(),
    closeAll: () => mockCloseAllDapps()
  }
}));

let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticSuccess: jest.fn()
}));

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isMobile: jest.fn(),
  isAndroid: jest.fn(),
  isIOS: jest.fn()
}));

jest.mock('lib/store', () => ({
  useWalletStore: {
    getState: jest.fn(() => ({ isDappBrowserOpen: false }))
  }
}));

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

const mockGetMessage = jest.fn((key: string) => key);
jest.mock('lib/i18n/core', () => ({
  getMessage: (key: string) => mockGetMessage(key)
}));

const mockIsMobile = isMobile as jest.MockedFunction<typeof isMobile>;
const mockIsAndroid = isAndroid as jest.MockedFunction<typeof isAndroid>;

describe('native-notifications', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRewardsUiEnabled = false;
    mockPreferences.clear();
    mockPushConsumePendingAction.mockReset().mockResolvedValue({ actions: [] });
    mockPushAlertsAvailable = false;
    resetMobileNavigationReadyForTests();
    registerPlatformNotificationSink(null);
    registerUnreadBadgeUpdater(null);
    useAlertsStore.getState().reset();
    mockIsMobile.mockReturnValue(true);
    mockIsAndroid.mockReturnValue(true);
    jest.mocked(isIOS).mockReturnValue(false);
    mockGetMessage.mockImplementation((key: string) => key);
  });

  describe('clearNoteReceivedNotification', () => {
    it('does nothing when not on mobile', async () => {
      mockIsMobile.mockReturnValue(false);

      await clearNoteReceivedNotification();

      expect(LocalNotifications.cancel).not.toHaveBeenCalled();
    });

    it('cancels the note-received notification by its fixed id', async () => {
      await clearNoteReceivedNotification();

      expect(LocalNotifications.cancel).toHaveBeenCalledWith({ notifications: [{ id: 1001 }] });
    });

    it('swallows errors from the platform', async () => {
      (LocalNotifications.cancel as jest.Mock).mockRejectedValueOnce(new Error('cancel failed'));

      await expect(clearNoteReceivedNotification()).resolves.toBeUndefined();
    });
  });

  it('clears native wallet alerts and only the app-owned scheduled Android fallbacks', async () => {
    mockPushAlertsAvailable = true;
    jest.mocked(LocalNotifications.getPending).mockResolvedValueOnce({
      notifications: [
        { id: 1, title: 'Wallet Alert', body: '', extra: { type: 'wallet_alert' } },
        { id: 2, title: 'Price Alert', body: '', extra: { type: 'prices_alert' } },
        { id: 3, title: 'Note', body: '', extra: { type: 'note_received' } },
        { id: 4, title: 'Other', body: '' },
        { id: 4001, title: 'Seasonal Rewards', body: '', extra: { type: 'rewards_alert' } }
      ]
    });

    await clearMobileAlertsForWalletReset();

    expect(mockPushClearDeliveredAlerts).toHaveBeenCalledWith({ forWalletReset: true });
    expect(LocalNotifications.cancel).toHaveBeenCalledWith({ notifications: [{ id: 1 }, { id: 2 }, { id: 4001 }] });
  });

  it('reports incomplete cleanup after a native error and still cancels the Android fallback', async () => {
    mockPushAlertsAvailable = true;
    mockPushClearDeliveredAlerts.mockRejectedValueOnce(new Error('native failure'));
    jest.mocked(LocalNotifications.getPending).mockResolvedValueOnce({
      notifications: [{ id: 3, title: 'Wallet Alert', body: '', extra: { type: 'wallet_alert' } }]
    });

    await expect(clearMobileAlertsForWalletReset()).resolves.toBe(false);

    expect(LocalNotifications.cancel).toHaveBeenCalledWith({ notifications: [{ id: 3 }] });
  });

  describe('requestNotificationPermission', () => {
    it('returns false when not on mobile', async () => {
      mockIsMobile.mockReturnValue(false);

      const result = await requestNotificationPermission();

      expect(result).toBe(false);
      expect(LocalNotifications.checkPermissions).not.toHaveBeenCalled();
    });

    it('returns true when permission already granted', async () => {
      (LocalNotifications.checkPermissions as jest.Mock).mockResolvedValue({ display: 'granted' });

      const result = await requestNotificationPermission();

      expect(result).toBe(true);
      expect(LocalNotifications.requestPermissions).not.toHaveBeenCalled();
    });

    it('requests permission when not yet granted', async () => {
      (LocalNotifications.checkPermissions as jest.Mock).mockResolvedValue({ display: 'prompt' });
      (LocalNotifications.requestPermissions as jest.Mock).mockResolvedValue({ display: 'granted' });

      const result = await requestNotificationPermission();

      expect(result).toBe(true);
      expect(LocalNotifications.requestPermissions).toHaveBeenCalled();
    });

    it('returns false when permission denied', async () => {
      (LocalNotifications.checkPermissions as jest.Mock).mockResolvedValue({ display: 'prompt' });
      (LocalNotifications.requestPermissions as jest.Mock).mockResolvedValue({ display: 'denied' });

      const result = await requestNotificationPermission();

      expect(result).toBe(false);
    });

    it('handles errors gracefully', async () => {
      (LocalNotifications.checkPermissions as jest.Mock).mockRejectedValue(new Error('Permission error'));

      const result = await requestNotificationPermission();

      expect(result).toBe(false);
    });
  });

  describe('showNoteReceivedNotification', () => {
    it('does nothing when not on mobile', async () => {
      mockIsMobile.mockReturnValue(false);

      await showNoteReceivedNotification('Title', 'Body');

      expect(hapticSuccess).not.toHaveBeenCalled();
      expect(LocalNotifications.schedule).not.toHaveBeenCalled();
    });

    it('triggers haptic feedback', async () => {
      await showNoteReceivedNotification('Title', 'Body');

      expect(hapticSuccess).toHaveBeenCalled();
    });

    it('cancels existing notification before scheduling new one', async () => {
      await showNoteReceivedNotification('Title', 'Body');

      expect(LocalNotifications.cancel).toHaveBeenCalledWith({
        notifications: [{ id: 1001 }]
      });
    });

    it('schedules notification with correct parameters', async () => {
      await showNoteReceivedNotification('Test Title', 'Test Body');

      expect(LocalNotifications.schedule).toHaveBeenCalledWith({
        notifications: [
          expect.objectContaining({
            id: 1001,
            title: 'Test Title',
            body: 'Test Body',
            autoCancel: true,
            channelId: 'miden_notes',
            extra: {
              type: 'note_received',
              navigateTo: '/history?filter=pending&view=list'
            }
          })
        ]
      });
    });

    it('handles errors gracefully', async () => {
      (LocalNotifications.schedule as jest.Mock).mockRejectedValue(new Error('Schedule error'));

      await expect(showNoteReceivedNotification('Title', 'Body')).resolves.not.toThrow();
    });
  });

  describe('setupNotificationTapListener', () => {
    it('does nothing when not on mobile', async () => {
      mockIsMobile.mockReturnValue(false);

      await setupNotificationTapListener();

      expect(LocalNotifications.addListener).not.toHaveBeenCalled();
    });

    it('adds notification action listener', async () => {
      await setupNotificationTapListener();

      expect(LocalNotifications.addListener).toHaveBeenCalledWith(
        'localNotificationActionPerformed',
        expect.any(Function)
      );
    });

    it('delivers one note tap after concurrent initialization', async () => {
      mockPushAlertsAvailable = true;
      jest.mocked(LocalNotifications.addListener).mockResolvedValue({ remove: jest.fn(async () => {}) });
      markMobileNavigationReady();

      await Promise.all([initNativeNotifications(), initNativeNotifications()]);
      await setupNotificationTapListener();

      for (const [, callback] of jest.mocked(LocalNotifications.addListener).mock.calls) {
        await callback({
          actionId: 'tap',
          notification: {
            id: 1001,
            title: 'Incoming note',
            body: '',
            extra: { type: 'note_received', navigateTo: '/receive' }
          }
        });
      }

      expect(navigate).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith('/history?filter=pending&view=list');
      expect(LocalNotifications.addListener).toHaveBeenCalledTimes(1);
      expect(mockPushAddListener.mock.calls.map(([event]) => event)).toEqual(['alertAction', 'pushTokenRefresh']);
      expect(mockPushConsumePendingAction).toHaveBeenCalledTimes(1);
    });

    it('retries a failed pending-action drain without reattaching listeners', async () => {
      mockPushAlertsAvailable = true;
      jest.mocked(LocalNotifications.addListener).mockResolvedValue({ remove: jest.fn(async () => {}) });
      mockPushConsumePendingAction
        .mockRejectedValueOnce(new Error('Unable to read pending actions'))
        .mockResolvedValueOnce({ actions: [{ type: 'navigate', route: '/alerts' }] });
      markMobileNavigationReady();

      await setupNotificationTapListener();
      await setupNotificationTapListener();
      await setupNotificationTapListener();

      expect(mockPushConsumePendingAction).toHaveBeenCalledTimes(2);
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith('/alerts');
      expect(LocalNotifications.addListener).toHaveBeenCalledTimes(1);
      expect(mockPushAddListener.mock.calls.map(([event]) => event)).toEqual(['alertAction', 'pushTokenRefresh']);
    });

    it('acknowledged received-note tap preserves browsers and route', async () => {
      jest.useFakeTimers();
      let capturedCallback: ((action: any) => Promise<void>) | null = null;
      (LocalNotifications.addListener as jest.Mock).mockImplementation((_event, callback) => {
        capturedCallback = callback;
        return Promise.resolve();
      });
      const cleanup = registerIncomingNoteTapHandler(() => true);
      try {
        await setupNotificationTapListener();
        await capturedCallback!({ notification: { extra: { type: 'note_received', navigateTo: '/history' } } });
        jest.advanceTimersByTime(200);
        expect(mockCloseAllDapps).not.toHaveBeenCalled();
        expect(navigate).not.toHaveBeenCalled();
      } finally {
        cleanup();
        jest.useRealTimers();
      }
    });

    it('generic notification ignores incoming handler', async () => {
      jest.useFakeTimers();
      let capturedCallback: ((action: any) => Promise<void>) | null = null;
      (LocalNotifications.addListener as jest.Mock).mockImplementation((_event, callback) => {
        capturedCallback = callback;
        return Promise.resolve();
      });
      const handler = jest.fn(() => true);
      const cleanup = registerIncomingNoteTapHandler(handler);
      try {
        await setupNotificationTapListener();
        await capturedCallback!({ notification: { extra: { type: 'generic', navigateTo: '/settings' } } });
        jest.advanceTimersByTime(200);
        expect(handler).not.toHaveBeenCalled();
        expect(navigate).toHaveBeenCalledWith('/settings');
      } finally {
        cleanup();
        jest.useRealTimers();
      }
    });

    it('cleanup cannot remove a newer handler', () => {
      const first = jest.fn(() => false);
      const second = jest.fn(() => true);
      const cleanupFirst = registerIncomingNoteTapHandler(first);
      const cleanupSecond = registerIncomingNoteTapHandler(second);
      cleanupFirst();
      // Registration identity is observed through the tap path.
      let capturedCallback: ((action: any) => Promise<void>) | null = null;
      (LocalNotifications.addListener as jest.Mock).mockImplementation((_event, callback) => {
        capturedCallback = callback;
        return Promise.resolve();
      });
      return setupNotificationTapListener().then(async () => {
        await capturedCallback!({ notification: { extra: { type: 'note_received', navigateTo: '/history' } } });
        expect(second).toHaveBeenCalledTimes(1);
        expect(first).not.toHaveBeenCalled();
        cleanupSecond();
      });
    });

    it('handles notification tap and navigates', async () => {
      jest.useFakeTimers();

      let capturedCallback: ((action: any) => Promise<void>) | null = null;
      (LocalNotifications.addListener as jest.Mock).mockImplementation((_event, callback) => {
        capturedCallback = callback;
        return Promise.resolve();
      });

      await setupNotificationTapListener();

      expect(capturedCallback).not.toBeNull();

      // Simulate notification tap
      await capturedCallback!({
        notification: {
          extra: { navigateTo: '/settings' }
        }
      });

      jest.advanceTimersByTime(200);

      expect(navigate).toHaveBeenCalledWith('/settings');

      jest.useRealTimers();
    });

    it('sends a note_received tap to the current pending List path, not the one stored on an older notification', async () => {
      jest.useFakeTimers();

      let capturedCallback: ((action: any) => Promise<void>) | null = null;
      (LocalNotifications.addListener as jest.Mock).mockImplementation((_event, callback) => {
        capturedCallback = callback;
        return Promise.resolve();
      });

      await setupNotificationTapListener();

      // Posted by 1.16.2, before `view=list` was added to ACTIVITY_PENDING_PATH.
      await capturedCallback!({
        notification: {
          extra: { type: 'note_received', navigateTo: '/history?filter=pending' }
        }
      });

      jest.advanceTimersByTime(200);

      expect(navigate).toHaveBeenCalledWith('/history?filter=pending&view=list');

      jest.useRealTimers();
    });

    it('closes all InAppBrowser instances if open when notification tapped', async () => {
      jest.useFakeTimers();

      (useWalletStore.getState as jest.Mock).mockReturnValue({ isDappBrowserOpen: true });

      let capturedCallback: ((action: any) => Promise<void>) | null = null;
      (LocalNotifications.addListener as jest.Mock).mockImplementation((_event, callback) => {
        capturedCallback = callback;
        return Promise.resolve();
      });

      await setupNotificationTapListener();

      await capturedCallback!({
        notification: {
          extra: { navigateTo: '/receive' }
        }
      });

      // PR-4 chunk 9: must call closeAll() so multi-instance dApps are
      // also torn down, not just the legacy default slot via close().
      expect(mockCloseAllDapps).toHaveBeenCalled();

      jest.useRealTimers();
    });

    it('handles errors gracefully', async () => {
      (LocalNotifications.addListener as jest.Mock).mockRejectedValue(new Error('Listener error'));

      await expect(setupNotificationTapListener()).resolves.not.toThrow();
    });
  });

  describe('initNativeNotifications', () => {
    it('does nothing when not on mobile', async () => {
      mockIsMobile.mockReturnValue(false);

      await initNativeNotifications();

      expect(LocalNotifications.checkPermissions).not.toHaveBeenCalled();
    });

    it('creates all 6 private channels and sets up listener without eager boot permission prompt', async () => {
      await initNativeNotifications();

      expect(LocalNotifications.checkPermissions).not.toHaveBeenCalled();
      expect(LocalNotifications.requestPermissions).not.toHaveBeenCalled();
      expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'miden_notes', visibility: 0 })
      );
      expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'miden_price_alerts', visibility: 0 })
      );
      expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'miden_perps_alerts', visibility: 0 })
      );
      expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'miden_perps_urgent', visibility: 0 })
      );
      expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'miden_predictions_alerts', visibility: 0 })
      );
      expect(LocalNotifications.addListener).toHaveBeenCalled();
    });

    it('schedules privacy-redacted Perps alerts on miden_perps_alerts channel with id >= 2001 and /perps route guard', async () => {
      await showPerpsAlertNotification(
        3,
        'Position alert',
        'Open Miden Wallet to check your position.',
        '/perps/position/BTC'
      );
      expect(LocalNotifications.schedule).toHaveBeenCalledWith({
        notifications: [
          expect.objectContaining({
            id: 2004,
            channelId: 'miden_perps_alerts',
            title: 'Position alert',
            body: 'Open Miden Wallet to check your position.',
            extra: { type: 'perps_alert', navigateTo: '/perps/position/BTC' }
          })
        ]
      });

      await showPerpsAlertNotification(0, 'Alert', 'Check details', '/evil-route');
      expect(LocalNotifications.schedule).toHaveBeenLastCalledWith({
        notifications: [
          expect.objectContaining({
            extra: { type: 'perps_alert', navigateTo: '/perps' }
          })
        ]
      });
    });

    it('schedules privacy-redacted Predictions alerts on miden_predictions_alerts channel with id >= 3001 and /predictions route guard', async () => {
      await showPredictionsAlertNotification(
        4,
        'Prediction market settled',
        'Open Miden Wallet to check your settled outcome.',
        '/predictions/event/12'
      );
      expect(LocalNotifications.schedule).toHaveBeenCalledWith({
        notifications: [
          expect.objectContaining({
            id: 3005,
            channelId: 'miden_predictions_alerts',
            title: 'Prediction market settled',
            body: 'Open Miden Wallet to check your settled outcome.',
            extra: { type: 'predictions_alert', navigateTo: '/predictions/event/12' }
          })
        ]
      });

      await showPredictionsAlertNotification(0, 'Alert', 'Check details', '/evil-route');
      expect(LocalNotifications.schedule).toHaveBeenLastCalledWith({
        notifications: [
          expect.objectContaining({
            extra: { type: 'predictions_alert', navigateTo: '/predictions' }
          })
        ]
      });
    });

    it('does not create channel on iOS', async () => {
      mockIsAndroid.mockReturnValue(false);
      (LocalNotifications.checkPermissions as jest.Mock).mockResolvedValue({ display: 'granted' });

      await initNativeNotifications();

      expect(LocalNotifications.createChannel).not.toHaveBeenCalled();
    });

    it('resolves Perps alert channel name and description through getMessage with safe fallback', async () => {
      (LocalNotifications.checkPermissions as jest.Mock).mockResolvedValue({ display: 'granted' });
      mockGetMessage.mockImplementation((key: string) => {
        if (key === 'perpsNotificationChannelName') return 'Alertas Perps';
        if (key === 'perpsNotificationChannelDescription') return 'Alertas privadas de margen y órdenes';
        return key;
      });

      await initNativeNotifications();

      expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'miden_perps_alerts',
          name: 'Alertas Perps',
          description: 'Alertas privadas de margen y órdenes'
        })
      );

      mockGetMessage.mockImplementation((key: string) => key);
      await initNativeNotifications();
      expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'miden_perps_alerts',
          name: 'Perps Alerts',
          description: 'Privacy-preserving margin and order execution alerts'
        })
      );
      expect(LocalNotifications.createChannel).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'miden_predictions_alerts',
          name: 'Prediction Alerts',
          description: 'Privacy-preserving outcome settlement and order alerts'
        })
      );
      expect(LocalNotifications.createChannel).not.toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'miden_rewards_alerts'
        })
      );

      (LocalNotifications.createChannel as jest.Mock).mockClear();
      mockRewardsUiEnabled = true;
      try {
        await initNativeNotifications();
        expect(LocalNotifications.createChannel).toHaveBeenLastCalledWith(
          expect.objectContaining({
            id: 'miden_rewards_alerts',
            name: 'Seasonal Rewards',
            description: 'Privacy-preserving seasonal tier, streak, and recap alerts',
            visibility: 0
          })
        );
      } finally {
        mockRewardsUiEnabled = false;
      }
    });

    it('navigates immediately once readiness gate is marked ready and sanitizes unsafe routes', async () => {
      let capturedCallback: ((action: any) => Promise<void>) | null = null;
      (LocalNotifications.addListener as jest.Mock).mockImplementation((_event, callback) => {
        capturedCallback = callback;
        return Promise.resolve();
      });
      await setupNotificationTapListener();
      markMobileNavigationReady();

      await capturedCallback!({ notification: { extra: { navigateTo: '/alerts?tab=rules' } } });
      expect(navigate).toHaveBeenCalledWith('/alerts?tab=rules');

      (navigate as jest.Mock).mockClear();
      await capturedCallback!({ notification: { extra: { navigateTo: 'https://evil.example/steal' } } });
      expect(navigate).toHaveBeenCalledWith('/');
    });

    it.each([
      ['/rewards/tiers', '/me'],
      ['/rewards/../settings', '/me'],
      ['/rewards/badges', '/me/badges']
    ])('routes a Rewards notification tap from %s to %s when Rewards UI is disabled', async (route, expected) => {
      let tap: ((action: unknown) => Promise<void>) | undefined;
      jest.mocked(LocalNotifications.addListener).mockImplementationOnce(async (_event, callback) => {
        tap = callback as typeof tap;
        return { remove: async () => {} };
      });
      await setupNotificationTapListener();
      markMobileNavigationReady();

      await tap!({ notification: { extra: { type: 'rewards_alert', navigateTo: route } } });

      expect(navigate).toHaveBeenCalledWith(expected);
    });

    it.each([
      ['/rewards/tiers', '/rewards/tiers'],
      ['/rewards/../settings', '/rewards']
    ])('routes a Rewards notification tap from %s to %s', async (route, expected) => {
      mockRewardsUiEnabled = true;
      try {
        let tap: ((action: unknown) => Promise<void>) | undefined;
        jest.mocked(LocalNotifications.addListener).mockImplementationOnce(async (_event, callback) => {
          tap = callback as typeof tap;
          return { remove: async () => {} };
        });
        await setupNotificationTapListener();
        markMobileNavigationReady();

        await tap!({ notification: { extra: { type: 'rewards_alert', navigateTo: route } } });

        expect(navigate).toHaveBeenCalledWith(expected);
      } finally {
        mockRewardsUiEnabled = false;
      }
    });

    it.each([
      ['/rewards/tiers', '/me'],
      ['/rewards/badges', '/me/badges']
    ])(
      'routes a buffered local Rewards notification from %s to %s when Rewards UI is disabled',
      async (route, expected) => {
        mockPushAlertsAvailable = true;
        mockIsAndroid.mockReturnValue(false);
        jest.mocked(isIOS).mockReturnValue(true);
        mockPushConsumePendingAction.mockResolvedValueOnce({
          actions: [{ type: 'navigate', route, category: 'rewards_alert' }]
        });

        await initNativeNotifications();
        expect(navigate).not.toHaveBeenCalled();
        markMobileNavigationReady();

        expect(navigate).toHaveBeenCalledWith(expected);
      }
    );

    it.each([
      ['/rewards/tiers', '/rewards/tiers'],
      ['/rewards/../settings', '/rewards']
    ])(
      'routes a buffered local Rewards notification from %s to %s after navigation is ready',
      async (route, expected) => {
        mockRewardsUiEnabled = true;
        try {
          mockPushAlertsAvailable = true;
          mockIsAndroid.mockReturnValue(false);
          jest.mocked(isIOS).mockReturnValue(true);
          mockPushConsumePendingAction.mockResolvedValueOnce({
            actions: [{ type: 'navigate', route, category: 'rewards_alert' }]
          });

          await initNativeNotifications();
          expect(navigate).not.toHaveBeenCalled();
          markMobileNavigationReady();

          expect(navigate).toHaveBeenCalledWith(expected);
        } finally {
          mockRewardsUiEnabled = false;
        }
      }
    );

    it('does not treat an Android push category as a local Rewards tap', async () => {
      markMobileNavigationReady();

      await handlePushAlertsActionEvent({ type: 'navigate', route: '/rewards/tiers', category: 'rewards_alert' });

      expect(navigate).not.toHaveBeenCalledWith(expect.stringMatching(/^\/rewards/));
    });

    it.each([
      ['/alerts?tab=inbox', false],
      ['/perps/position/BTC?action=add-margin', true]
    ])('keeps the matching fallback alert pending while the wallet is locked on %s', async (route, opensMargin) => {
      const previous = getAlertsRuntimeContext();
      const owner = { accountPublicKey: 'pk_fallback', network: 'mainnet' };
      const scope = buildAlertScopeKey(owner.accountPublicKey, owner.network);
      let tap: ((action: unknown) => Promise<void>) | undefined;
      jest.mocked(LocalNotifications.addListener).mockImplementationOnce(async (_event, callback) => {
        tap = callback as typeof tap;
        return { remove: async () => {} };
      });
      jest.mocked(LocalNotifications.schedule).mockResolvedValueOnce({ notifications: [] });
      setAlertsRuntimeContext({ ...owner, locked: true });
      try {
        await initNativeNotifications();
        markMobileNavigationReady();
        const delivered = await dispatchAlertEvent({
          ...owner,
          entityKey: 'fallback_margin',
          dedupKey: 'fallback_margin',
          kind: 'liquidation_urgent',
          category: 'perps',
          severity: 'urgent',
          redactedTitle: 'Bread Alert',
          redactedBody: 'Review margin.',
          detailedTitle: 'Margin warning',
          detailedBody: 'Review your position.',
          route
        });
        const notification = jest.mocked(LocalNotifications.schedule).mock.lastCall?.[0]?.notifications[0];
        expect(notification?.extra).toMatchObject({ alertId: delivered.item?.id, navigateTo: route });

        await tap!({ notification });
        expect(navigate).not.toHaveBeenCalled();
        expect(await consumePendingAlertDeepLink()).toMatchObject({
          route: opensMargin ? `${route}&alertId=${delivered.item!.id}` : route,
          alertId: delivered.item!.id
        });
        expect(useAlertsStore.getState().inboxByScope[scope]?.[0]?.readAt).toEqual(expect.any(Number));
      } finally {
        setAlertsRuntimeContext(previous);
      }
    });

    it('applies a cold native snooze only after its exact inbox event arrives', async () => {
      const ctx = { accountPublicKey: 'pk_cold_snooze', network: 'mainnet' };
      const scope = buildAlertScopeKey(ctx.accountPublicKey, ctx.network);
      const store = useAlertsStore.getState();
      const rule = store.addRule({
        ...ctx,
        kind: 'spot_price_target',
        category: 'prices',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000', repeat: true }
      });
      const raw = {
        id: 'evt_cold_snooze_other',
        ruleId: rule.id,
        ruleArmRev: rule.armRevision,
        kind: 'price_target' as const,
        category: 'prices' as const,
        severity: 'normal' as const,
        redactedTitle: 'Bread',
        redactedBody: 'Open Bread to review the alert.',
        createdAt: Date.now()
      };
      const latestRule = () => useAlertsStore.getState().rulesByScope[scope]?.find(item => item.id === rule.id);
      mockPushAlertsAvailable = true;
      mockPushConsumePendingAction.mockResolvedValueOnce({
        actions: [{ type: 'snooze', route: '/alerts', alertId: 'evt_cold_snooze', ruleId: rule.id }]
      });

      await initNativeNotifications();
      expect(mockPushConsumePendingAction).toHaveBeenCalledTimes(1);
      expect(latestRule()?.snoozedUntilMs).toBeUndefined();
      ingestRemoteInboxItem(raw, null, ctx);
      await settlePendingOsSnoozes();
      expect(latestRule()?.snoozedUntilMs).toBeUndefined();

      ingestRemoteInboxItem({ ...raw, id: 'evt_cold_snooze', createdAt: undefined }, null, ctx);
      await settlePendingOsSnoozes();
      expect(latestRule()?.snoozedUntilMs).toBeUndefined();

      ingestRemoteInboxItem({ ...raw, id: 'evt_cold_snooze' }, null, ctx);
      await settlePendingOsSnoozes();
      expect(latestRule()?.snoozedUntilMs).toBeGreaterThan(raw.createdAt);
      const deadline = latestRule()?.snoozedUntilMs;
      ingestRemoteInboxItem({ ...raw, id: 'evt_cold_snooze' }, null, ctx);
      await settlePendingOsSnoozes();
      expect(latestRule()?.snoozedUntilMs).toBe(deadline);
    });

    it.each([
      { source: 'inbox', alertId: 'evt_delayed_native_snooze', replayDelayMs: 60_000 },
      { source: 'rule fallback', alertId: undefined, replayDelayMs: 60_000 },
      { source: 'expired inbox', alertId: 'evt_delayed_native_snooze', replayDelayMs: ALERT_DEFAULT_SNOOZE_MS },
      { source: 'expired rule fallback', alertId: undefined, replayDelayMs: ALERT_DEFAULT_SNOOZE_MS }
    ])('uses the original Snooze tap time for a cold $source action', async ({ alertId, replayDelayMs }) => {
      const tappedAtMs = Date.UTC(2026, 5, 10, 12);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(tappedAtMs + replayDelayMs);
      const owner = { accountPublicKey: 'pk_delayed_snooze', network: 'mainnet' };
      const scope = buildAlertScopeKey(owner.accountPublicKey, owner.network);

      try {
        const rule = useAlertsStore.getState().addRule(
          {
            ...owner,
            kind: 'spot_price_target',
            category: 'prices',
            params: { symbol: 'BTC', direction: 'above', targetPrice: '100000', repeat: true }
          },
          tappedAtMs - 1_000
        );
        if (alertId) {
          ingestRemoteInboxItem(
            {
              id: alertId,
              ruleId: rule.id,
              ruleArmRev: rule.armRevision,
              kind: 'price_target',
              category: 'prices',
              severity: 'normal',
              redactedTitle: 'Bread',
              redactedBody: 'Open Bread to review the alert.',
              createdAt: tappedAtMs - 500
            },
            null,
            owner
          );
          await settlePendingOsSnoozes();
        }
        mockPushAlertsAvailable = true;
        mockPushConsumePendingAction.mockResolvedValueOnce({
          actions: [{ type: 'snooze', route: '/alerts', alertId, ruleId: rule.id, tappedAtMs }]
        });

        await initNativeNotifications();

        expect(mockPushConsumePendingAction).toHaveBeenCalledTimes(1);
        const updated = useAlertsStore.getState().rulesByScope[scope]?.find(item => item.id === rule.id);
        expect(updated).toBeDefined();
        expect(updated?.snoozedUntilMs).toBe(
          replayDelayMs < ALERT_DEFAULT_SNOOZE_MS ? tappedAtMs + ALERT_DEFAULT_SNOOZE_MS : undefined
        );
      } finally {
        clock.mockRestore();
      }
    });

    it('keeps the original Snooze deadline when the same exact armed notification is tapped again', async () => {
      const firstTapAt = Date.UTC(2026, 5, 10, 12);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(firstTapAt);
      const target = { accountPublicKey: 'pk_snooze_replay', network: 'mainnet' };
      const scope = buildAlertScopeKey(target.accountPublicKey, target.network);
      const rule = useAlertsStore.getState().addRule(
        {
          ...target,
          kind: 'spot_price_target',
          category: 'prices',
          params: { symbol: 'BTC', direction: 'above', targetPrice: '100000', repeat: true }
        },
        firstTapAt - 1_000
      );
      const tap = {
        type: 'snooze',
        route: '/alerts',
        alertId: 'evt_os_snooze_replayed',
        ruleId: rule.id
      } as const;
      const latestRule = () => useAlertsStore.getState().rulesByScope[scope]?.find(item => item.id === rule.id);

      try {
        expect(rule.armRevision).toEqual(expect.any(Number));
        ingestRemoteInboxItem(
          {
            id: tap.alertId,
            ruleId: rule.id,
            ruleArmRev: rule.armRevision,
            kind: 'price_target',
            category: 'prices',
            severity: 'normal',
            redactedTitle: 'Bread',
            redactedBody: 'Open Bread to review the alert.',
            createdAt: firstTapAt - 500
          },
          null,
          target
        );
        await settlePendingOsSnoozes();
        expect(useAlertsStore.getState().inboxByScope[scope]).toEqual([
          expect.objectContaining({ id: tap.alertId, ruleId: rule.id, ruleArmRev: rule.armRevision })
        ]);

        await handlePushAlertsActionEvent(tap);
        const originalDeadline = firstTapAt + ALERT_DEFAULT_SNOOZE_MS;
        expect(latestRule()).toMatchObject({ snoozedUntilMs: originalDeadline, armRevision: rule.armRevision });

        clock.mockReturnValue(firstTapAt + 60_000);
        await handlePushAlertsActionEvent(tap);
        expect(latestRule()).toMatchObject({ snoozedUntilMs: originalDeadline, armRevision: rule.armRevision });
      } finally {
        clock.mockRestore();
      }
    });

    it('wires first-party PushAlerts plugin for dispatch, push token, badge count, and snooze action', async () => {
      mockPushAlertsAvailable = true;
      mockPushConsumePendingAction.mockResolvedValueOnce({
        actions: [{ type: 'navigate', route: '/perps/position/BTC?action=add-margin', alertId: 'cold_1' }]
      });
      const rule = useAlertsStore.getState().addRule({
        id: 'mob_rule_1',
        kind: 'perps_margin_health',
        category: 'perps',
        network: 'mainnet',
        accountPublicKey: 'pk_mob',
        params: { burnerAddress: '0x1111111111111111111111111111111111111111' }
      });
      expect(rule.id).toBe('mob_rule_1');

      markMobileNavigationReady();
      await initNativeNotifications();

      expect(mockPushConsumePendingAction).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith('/perps/position/BTC?action=add-margin&alertId=cold_1');

      const tokenRes = await registerForMobilePushToken();
      expect(tokenRes).toEqual({ token: 'apns_tok_123', supported: true });

      const dispatchRes = await dispatchAlertEvent({
        entityKey: 'mob_rule_1',
        dedupKey: 'mob:test:1',
        ruleId: 'mob_rule_1',
        kind: 'liquidation_urgent',
        category: 'perps',
        severity: 'urgent',
        accountPublicKey: 'pk_mob',
        network: 'mainnet',
        redactedTitle: 'Urgent position alert',
        redactedBody: 'Open Bread to inspect your position.',
        detailedTitle: 'Margin warning',
        detailedBody: 'Buffer low',
        route: '/perps/position/BTC?action=add-margin'
      });
      expect(dispatchRes.status).toBe('dispatched');
      expect(mockPushShowLocalAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: 'miden_perps_urgent',
          route: '/perps/position/BTC?action=add-margin',
          ruleId: 'mob_rule_1'
        })
      );
      expect(mockPushSetBadgeCount).toHaveBeenCalledWith({ count: 1 });

      await handlePushAlertsActionEvent({
        type: 'snooze',
        route: '/alerts',
        alertId: dispatchRes.item?.id,
        ruleId: 'mob_rule_1'
      });
      const scope = buildAlertScopeKey('pk_mob', 'mainnet');
      const updated = useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === 'mob_rule_1');
      expect((updated?.snoozedUntilMs ?? 0) > Date.now()).toBe(true);
    });

    it.each([
      ['perps', 'perps_fill'],
      ['predictions', 'prediction_fill']
    ] as const)('forwards %s notification kind %s for the fill action', async (category, kind) => {
      mockPushAlertsAvailable = true;
      const payload = {
        notificationId: 2042,
        title: 'Order fill',
        body: 'Open Wallet',
        route: '/alerts',
        category,
        kind,
        severity: 'normal',
        channelId: 'miden_price_alerts',
        alertId: 'fill-alert',
        network: 'mainnet',
        silent: false
      } as const;

      await showMobileAlertNotification(payload);

      expect(mockPushShowLocalAlert).toHaveBeenCalledWith(expect.objectContaining({ category, kind }));
    });

    it('reports a native posting failure without retrying a suppressed alert', async () => {
      mockPushAlertsAvailable = true;
      const payload = {
        notificationId: 2042,
        title: 'Price alert',
        body: 'Open Wallet',
        route: '/alerts',
        category: 'prices',
        severity: 'normal',
        channelId: 'miden_price_alerts',
        alertId: 'native-alert',
        network: 'mainnet',
        silent: false
      } as const;
      const identifier = 'miden-alert-2042';
      const disabled = { shown: false, identifier };
      const failed = { ...disabled, failure: 'post_failed' };
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        mockPushShowLocalAlert.mockResolvedValueOnce(disabled).mockResolvedValueOnce(failed);
        await showMobileAlertNotification(payload);
        expect(warn).not.toHaveBeenCalled();
        await showMobileAlertNotification(payload);
        expect(warn).toHaveBeenCalledWith('[NativeNotifications] Android notification posting failed');
        expect(mockPushShowLocalAlert).toHaveBeenCalledTimes(2);
        expect(LocalNotifications.schedule).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('stops the native fallback if Alerts are disabled while PushAlerts is pending', async () => {
      mockPushAlertsAvailable = true;
      useAlertsStore.getState().setPreferences({ enabled: true });
      mockPushShowLocalAlert.mockImplementationOnce(async () => {
        useAlertsStore.getState().setPreferences({ enabled: false });
        throw new Error('native show failed');
      });
      await initNativeNotifications();

      await dispatchAlertEvent({
        entityKey: 'native-fallback-guard',
        dedupKey: 'native-fallback-guard',
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        network: 'mainnet',
        redactedTitle: 'Price alert',
        redactedBody: 'Open Wallet',
        detailedTitle: 'Price alert',
        detailedBody: 'Price threshold reached',
        route: '/alerts'
      });

      expect(mockPushShowLocalAlert).toHaveBeenCalledTimes(1);
      expect(LocalNotifications.schedule).not.toHaveBeenCalled();
    });

    it('redacts the fallback when privacy becomes private while PushAlerts is pending', async () => {
      mockPushAlertsAvailable = true;
      useAlertsStore.getState().setPreferences({ enabled: true, privacyMode: 'rich' });
      mockPushShowLocalAlert.mockImplementationOnce(async () => {
        useAlertsStore.getState().setPreferences({ privacyMode: 'private' });
        throw new Error('native show failed');
      });
      await initNativeNotifications();

      const result = await dispatchAlertEvent({
        entityKey: 'native-fallback-privacy',
        dedupKey: 'native-fallback-privacy',
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        network: 'mainnet',
        redactedTitle: 'Price alert',
        redactedBody: 'Open Bread',
        detailedTitle: 'MIDEN crossed the threshold',
        detailedBody: 'The public market price moved.',
        route: '/alerts',
        isPublicMarketAlert: true
      });

      expect(result.item?.detailedTitle).toBe('MIDEN crossed the threshold');
      expect(mockPushShowLocalAlert).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'MIDEN crossed the threshold' })
      );
      expect(LocalNotifications.schedule).toHaveBeenCalledWith({
        notifications: [expect.objectContaining({ title: 'Price alert', body: 'Open Bread' })]
      });
    });

    it('covers PushAlerts error fallbacks, non-mobile token guards, silent skip, dApp browser close, and deferred ready timer', async () => {
      jest.useFakeTimers();
      try {
        mockIsMobile.mockReturnValue(false);
        expect(await registerForMobilePushToken()).toEqual({
          token: null,
          supported: false,
          reason: 'Not running on mobile'
        });
        await handlePushAlertsActionEvent({ type: 'snooze', route: '/alerts', alertId: 'missing' });

        mockIsMobile.mockReturnValue(true);
        mockPushAlertsAvailable = false;
        expect(await registerForMobilePushToken()).toEqual({
          token: null,
          supported: false,
          reason: 'PushAlerts native plugin unavailable'
        });

        mockPushAlertsAvailable = true;
        mockPushRegisterForPush.mockRejectedValueOnce(new Error('apns blocked'));
        expect(await registerForMobilePushToken()).toEqual({
          token: null,
          supported: false,
          reason: 'apns blocked'
        });

        mockPushCheckPermissions.mockResolvedValueOnce({ display: 'denied' });
        mockPushRequestPermissions.mockResolvedValueOnce({ display: 'denied' });
        expect(await requestNotificationPermission()).toBe(false);

        // PushAlerts.showLocalAlert throws -> falls back to LocalNotifications.schedule
        (useWalletStore.getState as jest.Mock).mockReturnValue({ isDappBrowserOpen: true });
        markMobileNavigationReady();
        mockPushShowLocalAlert.mockRejectedValueOnce(new Error('native show failed'));
        (LocalNotifications.schedule as jest.Mock).mockRejectedValueOnce(new Error('sched failed'));
        await initNativeNotifications();
        await dispatchAlertEvent({
          entityKey: 'fb_e',
          dedupKey: 'fb_d',
          kind: 'price_target',
          category: 'prices',
          severity: 'silent',
          network: 'mainnet',
          redactedTitle: 'R',
          redactedBody: 'RB',
          detailedTitle: 'D',
          detailedBody: 'DB',
          route: '/alerts'
        });
        await dispatchAlertEvent({
          entityKey: 'fb_e2',
          dedupKey: 'fb_d2',
          kind: 'price_target',
          category: 'prices',
          severity: 'normal',
          network: 'mainnet',
          redactedTitle: 'R',
          redactedBody: 'RB',
          detailedTitle: 'D',
          detailedBody: 'DB',
          route: '/alerts'
        });
        expect(LocalNotifications.schedule).toHaveBeenCalled();

        // Trigger alertAction callback + fallback delay timer when nav not yet ready
        let actionCb: ((ev: any) => void) | null = null;
        mockPushAddListener.mockImplementationOnce(async (_n: string, cb: (ev: any) => void) => {
          actionCb = cb;
          return { remove: jest.fn(async () => {}) };
        });
        resetMobileNavigationReadyForTests();
        mockPushConsumePendingAction.mockRejectedValueOnce(new Error('pending err'));
        await setupNotificationTapListener();
        expect(actionCb).not.toBeNull();
        useAlertsStore.setState({ hydrated: false });
        jest.mocked(navigate).mockClear();
        actionCb!({ type: 'navigate', route: '/perps' });
        await jest.advanceTimersByTimeAsync(199);
        expect(navigate).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(navigate).toHaveBeenCalledTimes(1);
        expect(navigate).toHaveBeenCalledWith('/perps');
        expect(mockCloseAllDapps).toHaveBeenCalled();

        // Additional branch coverage: already granted PushAlerts, non-Error throw on registerForPush,
        // non-mobile & error guards on perps/predictions helpers, showMobileAlertNotification without primaryAction
        mockPushCheckPermissions.mockResolvedValueOnce({ display: 'granted' });
        expect(await requestNotificationPermission()).toBe(true);

        mockPushRegisterForPush.mockRejectedValueOnce('raw str fail');
        expect(await registerForMobilePushToken()).toEqual({
          token: null,
          supported: false,
          reason: 'Push token registration failed'
        });

        await showPerpsAlertNotification(1, 'T', 'B');
        (LocalNotifications.schedule as jest.Mock).mockRejectedValueOnce(new Error('perps sched err'));
        await showPerpsAlertNotification(1, 'T', 'B', '/perps/market/BTC');
        (LocalNotifications.schedule as jest.Mock).mockRejectedValueOnce(new Error('pred sched err'));
        await showPredictionsAlertNotification(1, 'T', 'B', '/predictions/event/5');

        mockIsMobile.mockReturnValue(false);
        await showPerpsAlertNotification(0, 'T', 'B');
        await showPredictionsAlertNotification(0, 'T', 'B');
        await handlePushAlertsActionEvent({ type: 'snooze', route: '/alerts', ruleId: 'orphan_rule' });

        // Cover waiter callback error catch + showMobileAlertNotification without primaryAction + already granted LocalNotifications
        markMobileNavigationReady();
        mockPushAlertsAvailable = true;
        mockIsMobile.mockReturnValue(true);
        await initNativeNotifications();
        await dispatchAlertEvent({
          entityKey: 'no_prim_e',
          dedupKey: 'no_prim_d',
          kind: 'price_target',
          category: 'prices',
          severity: 'normal',
          network: 'mainnet',
          redactedTitle: 'R',
          redactedBody: 'RB',
          detailedTitle: 'D',
          detailedBody: 'DB',
          route: '/alerts'
        });

        mockPushAlertsAvailable = false;
        (LocalNotifications.checkPermissions as jest.Mock).mockResolvedValueOnce({ display: 'granted' });
        expect(await requestNotificationPermission()).toBe(true);

        // Covers pushTokenRefresh listener, cache updates, empty token ignore, and subscriber error safety
        resetMobileNavigationReadyForTests();
        mockPushAlertsAvailable = true;
        let tokenRefreshCb: ((ev: any) => void) | null = null;
        mockPushAddListener.mockImplementation(async (eventName: string, cb: (ev: any) => void) => {
          if (eventName === 'pushTokenRefresh') {
            tokenRefreshCb = cb;
          }
          return { remove: jest.fn(async () => {}) };
        });
        const observedTokens: string[] = [];
        const unsubGood = subscribeMobilePushTokenRefresh(tok => observedTokens.push(tok));
        const unsubBad = subscribeMobilePushTokenRefresh(() => {
          throw new Error('subscriber boom');
        });
        await setupNotificationTapListener();
        expect(tokenRefreshCb).not.toBeNull();
        tokenRefreshCb!({ token: '   ', platform: 'ios' });
        expect(getCachedMobilePushToken()).toBeNull();
        tokenRefreshCb!({ token: 'fcm_live_1', platform: 'android' });
        expect(getCachedMobilePushToken()).toBe('fcm_live_1');
        expect(observedTokens).toEqual(['fcm_live_1']);

        mockPushRegisterForPush.mockResolvedValueOnce({ token: 'fcm_live_2', supported: true });
        await registerForMobilePushToken();
        expect(getCachedMobilePushToken()).toBe('fcm_live_2');
        expect(observedTokens).toEqual(['fcm_live_1', 'fcm_live_2']);
        unsubGood();
        unsubBad();
        mockPushAddListener.mockImplementation(async () => ({ remove: jest.fn(async () => {}) }));
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('showRewardsAlertNotification', () => {
    it('returns false and does not schedule when Rewards UI is disabled', async () => {
      mockIsMobile.mockReturnValue(true);
      await expect(showRewardsAlertNotification(0, 'Title', 'Body', '/rewards')).resolves.toBe(false);
      expect(LocalNotifications.schedule).not.toHaveBeenCalled();
    });

    it.each([
      [-1, 4001],
      [1000, 5000]
    ])('bounds offset %i and falls back from an invalid rewards route', async (offset, id) => {
      mockRewardsUiEnabled = true;
      try {
        mockIsMobile.mockReturnValue(true);
        (LocalNotifications.schedule as jest.Mock).mockResolvedValueOnce(undefined);

        await expect(showRewardsAlertNotification(offset, 'Title', 'Body', '/other')).resolves.toBe(true);
        expect(LocalNotifications.schedule).toHaveBeenLastCalledWith({
          notifications: [
            expect.objectContaining({
              id,
              extra: { type: 'rewards_alert', navigateTo: '/rewards' }
            })
          ]
        });
      } finally {
        mockRewardsUiEnabled = false;
      }
    });

    it('returns true when scheduling succeeds and false on rejection or non-mobile', async () => {
      mockRewardsUiEnabled = true;
      try {
        mockIsMobile.mockReturnValue(false);
        await expect(showRewardsAlertNotification(0, 'Title', 'Body')).resolves.toBe(false);
        expect(LocalNotifications.schedule).not.toHaveBeenCalled();

        mockIsMobile.mockReturnValue(true);
        (LocalNotifications.schedule as jest.Mock).mockResolvedValueOnce(undefined);
        await expect(showRewardsAlertNotification(4, 'Tier update', 'Progress moved', '/rewards/quests')).resolves.toBe(
          true
        );
        expect(LocalNotifications.schedule).toHaveBeenLastCalledWith({
          notifications: [
            expect.objectContaining({
              id: 4005,
              channelId: 'miden_rewards_alerts',
              extra: { type: 'rewards_alert', navigateTo: '/rewards/quests' }
            })
          ]
        });

        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        (LocalNotifications.schedule as jest.Mock).mockRejectedValueOnce(new Error('schedule rejected'));
        await expect(showRewardsAlertNotification(5, 'Tier update', 'Progress moved', '/other')).resolves.toBe(false);
        consoleSpy.mockRestore();
      } finally {
        mockRewardsUiEnabled = false;
      }
    });
  });
});
