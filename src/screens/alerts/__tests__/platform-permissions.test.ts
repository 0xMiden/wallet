import { Capacitor, registerPlugin } from '@capacitor/core';

import { isRemoteAlertsEligible, sharedAlertsApiClient } from 'lib/alerts/api-client';
import { registerForMobilePushToken, requestNotificationPermission } from 'lib/mobile/native-notifications';
import { isAndroid, isDesktop, isExtension, isIOS, isMobile } from 'lib/platform';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import {
  getAlertNotificationPermission,
  requestAlertNotificationPermission
} from 'screens/alerts/platform-permissions';

jest.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: jest.fn(() => false) },
  registerPlugin: jest.fn()
}));

jest.mock('lib/platform', () => ({
  isDesktop: jest.fn(() => false),
  isExtension: jest.fn(() => false),
  isMobile: jest.fn(() => false),
  isIOS: jest.fn(() => false),
  isAndroid: jest.fn(() => false)
}));

const mockDesktopGet = jest.fn();
const mockDesktopReq = jest.fn();
jest.mock('lib/desktop/notifications', () => ({
  getDesktopNotificationPermission: (...args: unknown[]) => mockDesktopGet(...args),
  requestDesktopNotificationPermission: (...args: unknown[]) => mockDesktopReq(...args)
}));

jest.mock('lib/mobile/native-notifications', () => ({
  requestNotificationPermission: jest.fn(),
  registerForMobilePushToken: jest.fn(() => Promise.resolve())
}));

jest.mock('lib/alerts/api-client', () => ({
  ...jest.requireActual('lib/alerts/api-client'),
  isRemoteAlertsEligible: jest.fn(() => false),
  sharedAlertsApiClient: {
    registerDevice: jest.fn(async () => ({ registered: true, deviceId: 'dev_mob' }))
  }
}));

function alertsSnapshot(serviceUrl: string, alertsPush = true): BridgeConfigSnapshot {
  return {
    status: 'ready',
    network: 'mainnet',
    lastFetch: { at: 1000, ok: true },
    derived: null,
    config: {
      features: { alertsPush },
      alerts: { serviceUrl, platforms: { ios: true } }
    } as NonNullable<BridgeConfigSnapshot['config']>
  };
}

const permissionEndpoint = 'https://permission-alerts-a.example';
let mockLiveSnapshot = alertsSnapshot(permissionEndpoint);
jest.mock('lib/remote-config/runtime', () => ({
  ...jest.requireActual('lib/remote-config/runtime'),
  getBridgeConfigSnapshot: () => mockLiveSnapshot
}));

let mockPrefs: {
  enabled: boolean;
  remotePushOptIn: boolean;
  privacyMode: 'private' | 'rich';
  quietHours?: { enabled: boolean; startMin: number; endMin: number; allowUrgent: boolean; timezone: string };
} = { enabled: true, remotePushOptIn: true, privacyMode: 'private' };
jest.mock('lib/alerts/store', () => ({
  useAlertsStore: {
    getState: () => ({ preferences: mockPrefs })
  }
}));

jest.mock('lib/store', () => ({
  useWalletStore: { getState: () => ({ currentAccount: { publicKey: 'pk_mob' } }) }
}));

describe('platform-permissions', () => {
  const origNotification = (globalThis as { Notification?: unknown }).Notification;
  const origChrome = (globalThis as { chrome?: unknown }).chrome;

  beforeEach(() => {
    jest.clearAllMocks();
    (isDesktop as jest.Mock).mockReturnValue(false);
    (isExtension as jest.Mock).mockReturnValue(false);
    (isMobile as jest.Mock).mockReturnValue(false);
    (isIOS as jest.Mock).mockReturnValue(false);
    (isAndroid as jest.Mock).mockReturnValue(false);
    mockPrefs = { enabled: true, remotePushOptIn: true, privacyMode: 'private' };
    mockLiveSnapshot = alertsSnapshot(permissionEndpoint);
    (Capacitor.isNativePlatform as jest.Mock).mockReturnValue(false);
    delete (globalThis as { Notification?: unknown }).Notification;
    delete (globalThis as { chrome?: unknown }).chrome;
  });

  afterAll(() => {
    if (origNotification !== undefined) (globalThis as { Notification?: unknown }).Notification = origNotification;
    if (origChrome !== undefined) (globalThis as { chrome?: unknown }).chrome = origChrome;
  });

  it('delegates desktop permission get and request', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    mockDesktopGet.mockResolvedValue('granted');
    mockDesktopReq.mockResolvedValue('denied');

    expect(await getAlertNotificationPermission()).toBe('granted');
    expect(await requestAlertNotificationPermission()).toBe('denied');
  });

  it('checks and requests native mobile permissions with PushAlerts plugin', async () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (Capacitor.isNativePlatform as jest.Mock).mockReturnValue(false);
    expect(await getAlertNotificationPermission()).toBe('unsupported');

    const checkPermissions = jest.fn().mockResolvedValue({ display: 'granted' });
    (Capacitor.isNativePlatform as jest.Mock).mockReturnValue(true);
    (registerPlugin as jest.Mock).mockReturnValue({ checkPermissions });
    expect(await getAlertNotificationPermission()).toBe('granted');

    checkPermissions.mockResolvedValue({ display: 'denied' });
    expect(await getAlertNotificationPermission()).toBe('denied');

    checkPermissions.mockResolvedValue({ display: 'prompt' });
    expect(await getAlertNotificationPermission()).toBe('prompt');

    checkPermissions.mockResolvedValue({ display: 'weird' });
    expect(await getAlertNotificationPermission()).toBe('prompt');

    (registerPlugin as jest.Mock).mockImplementation(() => {
      throw new Error('no plugin');
    });
    expect(await getAlertNotificationPermission()).toBe('unsupported');

    (registerPlugin as jest.Mock).mockReturnValue({ checkPermissions });
    (requestNotificationPermission as jest.Mock).mockResolvedValue(true);
    (isRemoteAlertsEligible as jest.Mock).mockReturnValue(true);
    (registerForMobilePushToken as jest.Mock).mockRejectedValueOnce(new Error('ignore'));
    expect(await requestAlertNotificationPermission(mockLiveSnapshot)).toBe('granted');
    expect(registerForMobilePushToken).toHaveBeenCalledTimes(1);

    (isIOS as jest.Mock).mockReturnValue(true);
    (registerForMobilePushToken as jest.Mock).mockResolvedValueOnce({ token: 'apns_999', supported: true });
    expect(await requestAlertNotificationPermission(mockLiveSnapshot)).toBe('granted');
    await Promise.resolve();
    await Promise.resolve();
    expect(sharedAlertsApiClient.registerDevice).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: 'ios',
        resolveCurrentPreferences: expect.any(Function)
      }),
      expect.objectContaining({ pushToken: 'apns_999', accountPublicKey: 'pk_mob' })
    );
    const passedCtx = (sharedAlertsApiClient.registerDevice as jest.Mock).mock.calls.at(-1)?.[0] as {
      resolveCurrentPreferences?: () => typeof mockPrefs;
    };
    mockPrefs = { ...mockPrefs, remotePushOptIn: false };
    expect(passedCtx.resolveCurrentPreferences?.().remotePushOptIn).toBe(false);
    mockPrefs = { ...mockPrefs, remotePushOptIn: true };

    // Covers empty token early-return branch cleanly
    (registerForMobilePushToken as jest.Mock).mockResolvedValueOnce({ token: '   ', supported: true });
    expect(await requestAlertNotificationPermission(mockLiveSnapshot)).toBe('granted');
    await Promise.resolve();
    await Promise.resolve();

    // If user opts out while registerForMobilePushToken() is pending, delayed token resolution must NOT register
    (sharedAlertsApiClient.registerDevice as jest.Mock).mockClear();
    let resolveDelayedToken!: (v: { token: string; supported: boolean }) => void;
    (registerForMobilePushToken as jest.Mock).mockReturnValueOnce(
      new Promise<{ token: string; supported: boolean }>(resolve => {
        resolveDelayedToken = resolve;
      })
    );
    expect(await requestAlertNotificationPermission(mockLiveSnapshot)).toBe('granted');
    mockPrefs = { ...mockPrefs, remotePushOptIn: false };
    (isRemoteAlertsEligible as jest.Mock).mockImplementation(({ preferences }: { preferences?: typeof mockPrefs }) =>
      Boolean(preferences?.enabled && preferences?.remotePushOptIn)
    );
    resolveDelayedToken({ token: 'apns_late', supported: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(sharedAlertsApiClient.registerDevice).not.toHaveBeenCalled();

    // If user stays opted in but changes privacyMode/quietHours while token resolves, freshPrefs are sent
    let resolveUpdatedToken!: (v: { token: string; supported: boolean }) => void;
    (registerForMobilePushToken as jest.Mock).mockReturnValueOnce(
      new Promise<{ token: string; supported: boolean }>(resolve => {
        resolveUpdatedToken = resolve;
      })
    );
    mockPrefs = { enabled: true, remotePushOptIn: true, privacyMode: 'private' };
    expect(await requestAlertNotificationPermission(mockLiveSnapshot)).toBe('granted');
    mockPrefs = {
      enabled: true,
      remotePushOptIn: true,
      privacyMode: 'rich',
      quietHours: { enabled: true, startMin: 1320, endMin: 420, allowUrgent: true, timezone: 'UTC' }
    };
    resolveUpdatedToken({ token: 'apns_rich', supported: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(sharedAlertsApiClient.registerDevice).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'ios' }),
      expect.objectContaining({
        pushToken: 'apns_rich',
        privacyMode: 'rich',
        quietHours: { enabled: true, startMin: 1320, endMin: 420, allowUrgent: true, timezone: 'UTC' }
      })
    );

    (requestNotificationPermission as jest.Mock).mockResolvedValue(false);
    checkPermissions.mockResolvedValue({ display: 'denied' });
    expect(await requestAlertNotificationPermission()).toBe('denied');
  });

  it.each([true, false])('revalidates the alerts host after the native token wait (enabled: %s)', async enabled => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isIOS as jest.Mock).mockReturnValue(true);
    (requestNotificationPermission as jest.Mock).mockResolvedValue(true);
    const actual = jest.requireActual<typeof import('lib/alerts/api-client')>('lib/alerts/api-client');
    jest.mocked(isRemoteAlertsEligible).mockImplementation(actual.isRemoteAlertsEligible);
    let resolveToken!: (token: { token: string; supported: boolean }) => void;
    jest.mocked(registerForMobilePushToken).mockReturnValueOnce(
      new Promise(resolve => {
        resolveToken = resolve;
      })
    );
    const captured = mockLiveSnapshot;
    const next = alertsSnapshot('https://permission-alerts-b.example', enabled);

    expect(await requestAlertNotificationPermission(captured)).toBe('granted');
    expect(registerForMobilePushToken).toHaveBeenCalledTimes(1);
    mockLiveSnapshot = next;
    resolveToken({ token: 'apns_fixture', supported: true });
    await Promise.resolve();
    await Promise.resolve();

    const registerDevice = jest.mocked(sharedAlertsApiClient.registerDevice);
    if (enabled) {
      expect(registerDevice).toHaveBeenCalledTimes(1);
      expect(registerDevice).toHaveBeenCalledWith(
        expect.objectContaining({ remoteConfig: next, platform: 'ios' }),
        expect.objectContaining({ pushToken: 'apns_fixture', accountPublicKey: 'pk_mob' })
      );
      expect(registerDevice.mock.calls[0][0].resolveCurrentRemoteConfig?.()).toBe(next);
    } else {
      expect(registerDevice).not.toHaveBeenCalled();
    }
  });

  it('checks and requests extension chrome.notifications and Notification API fallbacks', async () => {
    (isExtension as jest.Mock).mockReturnValue(true);
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {},
      notifications: {
        getPermissionLevel: (cb: (lvl: string) => void) => cb('denied')
      }
    };
    expect(await getAlertNotificationPermission()).toBe('denied');

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: { lastError: { message: 'err' } },
      notifications: {
        getPermissionLevel: (cb: (lvl: string) => void) => cb('denied')
      }
    };
    expect(await getAlertNotificationPermission()).toBe('granted');

    (globalThis as { chrome?: unknown }).chrome = {
      notifications: {
        getPermissionLevel: () => {
          throw new Error('boom');
        }
      }
    };
    expect(await getAlertNotificationPermission()).toBe('granted');

    delete (globalThis as { chrome?: unknown }).chrome;
    expect(await getAlertNotificationPermission()).toBe('granted');
    expect(await requestAlertNotificationPermission()).toBe('granted');

    (globalThis as { Notification?: unknown }).Notification = {
      permission: 'denied',
      requestPermission: jest.fn().mockResolvedValue('granted')
    };
    expect(await getAlertNotificationPermission()).toBe('denied');
    expect(await requestAlertNotificationPermission()).toBe('granted');

    (globalThis as { Notification?: unknown }).Notification = {
      permission: 'default',
      requestPermission: jest.fn().mockResolvedValue('default')
    };
    expect(await getAlertNotificationPermission()).toBe('prompt');
    expect(await requestAlertNotificationPermission()).toBe('prompt');

    (globalThis as { Notification?: unknown }).Notification = {
      permission: 'granted',
      requestPermission: jest.fn().mockResolvedValue('denied')
    };
    expect(await getAlertNotificationPermission()).toBe('granted');
  });

  it('checks and requests plain web Notification API and handles missing/throwing APIs', async () => {
    expect(await getAlertNotificationPermission()).toBe('unsupported');
    expect(await requestAlertNotificationPermission()).toBe('unsupported');

    (globalThis as { Notification?: unknown }).Notification = {
      permission: 'granted',
      requestPermission: jest.fn().mockResolvedValue('denied')
    };
    expect(await getAlertNotificationPermission()).toBe('granted');
    expect(await requestAlertNotificationPermission()).toBe('denied');

    (globalThis as { Notification?: unknown }).Notification = {
      permission: 'denied',
      requestPermission: jest.fn().mockResolvedValue('default')
    };
    expect(await getAlertNotificationPermission()).toBe('denied');
    expect(await requestAlertNotificationPermission()).toBe('prompt');

    (globalThis as { Notification?: unknown }).Notification = {
      permission: 'default',
      requestPermission: jest.fn().mockRejectedValue(new Error('blocked'))
    };
    expect(await getAlertNotificationPermission()).toBe('prompt');
    expect(await requestAlertNotificationPermission()).toBe('denied');

    (isDesktop as jest.Mock).mockImplementation(() => {
      throw new Error('platform err');
    });
    expect(await getAlertNotificationPermission()).toBe('unsupported');
    expect(await requestAlertNotificationPermission()).toBe('denied');
  });
});
