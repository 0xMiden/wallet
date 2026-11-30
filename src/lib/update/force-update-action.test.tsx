import React from 'react';

import { act, render, screen, waitFor } from '@testing-library/react';

import { CHROME_UPDATE_AVAILABLE_MESSAGE, CHROME_UPDATE_STORAGE_KEY } from './chrome';
import { hintChromeForceUpdate, resolveForceUpdateAction, useForceUpdateAction } from './force-update-action';

const mockIsAndroid = jest.fn(() => false);
const mockIsIOS = jest.fn(() => false);
const mockIsExtension = jest.fn(() => false);
const mockOpenPlayStore = jest.fn().mockResolvedValue({ started: true });
const mockOpenAppStore = jest.fn().mockResolvedValue(undefined);
const mockReload = jest.fn();
const mockRequestUpdateCheck = jest.fn().mockResolvedValue({ status: 'no_update' });
const mockGetManifest = jest.fn(() => ({ version: '1.18.3' }));
const mockGetSelf = jest.fn().mockResolvedValue({ installType: 'normal' });

let storageState: Record<string, unknown> = {};
const messageListeners = new Set<(message: unknown) => void>();
const storageListeners = new Set<(changes: Record<string, unknown>, areaName: string) => void>();

jest.mock('lib/platform', () => ({
  isAndroid: () => mockIsAndroid(),
  isIOS: () => mockIsIOS(),
  isExtension: () => mockIsExtension()
}));

jest.mock('./native-plugin', () => ({
  getNativeUpdateAvailabilityPlugin: () => ({
    openPlayStore: (...args: unknown[]) => mockOpenPlayStore(...args),
    openAppStore: (...args: unknown[]) => mockOpenAppStore(...args)
  })
}));

jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    runtime: {
      reload: (...args: unknown[]) => mockReload(...args),
      requestUpdateCheck: (...args: unknown[]) => mockRequestUpdateCheck(...args),
      getManifest: () => mockGetManifest(),
      onUpdateAvailable: { addListener: jest.fn() },
      onMessage: {
        addListener: (listener: (message: unknown) => void) => messageListeners.add(listener),
        removeListener: (listener: (message: unknown) => void) => messageListeners.delete(listener)
      }
    },
    storage: {
      local: {
        get: jest.fn(async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const key of keys) {
            if (key in storageState) out[key] = storageState[key];
          }
          return out;
        }),
        set: jest.fn(async (items: Record<string, unknown>) => {
          Object.assign(storageState, items);
        }),
        remove: jest.fn(async (keys: string[]) => {
          for (const key of keys) delete storageState[key];
        })
      },
      onChanged: {
        addListener: (listener: (changes: Record<string, unknown>, areaName: string) => void) =>
          storageListeners.add(listener),
        removeListener: (listener: (changes: Record<string, unknown>, areaName: string) => void) =>
          storageListeners.delete(listener)
      }
    },
    management: {
      getSelf: () => mockGetSelf()
    }
  }
}));

const HookHarness: React.FC<{ enabled: boolean; onRender?: (label: string) => void }> = ({ enabled, onRender }) => {
  const action = useForceUpdateAction(enabled);
  const label = action ? `${action.platform}:${action.labelKey}` : 'none';
  onRender?.(label);
  return <span data-testid="hook-action">{label}</span>;
};

describe('resolveForceUpdateAction', () => {
  const originalTargetBrowser = process.env.TARGET_BROWSER;
  const originalE2E = process.env.MIDEN_E2E_TEST;

  beforeEach(() => {
    jest.clearAllMocks();
    storageState = {};
    messageListeners.clear();
    storageListeners.clear();
    mockIsAndroid.mockReturnValue(false);
    mockIsIOS.mockReturnValue(false);
    mockIsExtension.mockReturnValue(false);
    mockGetManifest.mockReturnValue({ version: '1.18.3' });
    mockGetSelf.mockResolvedValue({ installType: 'normal' });
    process.env.TARGET_BROWSER = originalTargetBrowser;
    process.env.MIDEN_E2E_TEST = 'false';
    delete window.__MIDEN_E2E_UPDATE__;
    window.sessionStorage.clear();
  });

  afterAll(() => {
    process.env.TARGET_BROWSER = originalTargetBrowser;
    process.env.MIDEN_E2E_TEST = originalE2E;
  });

  it('opens Google Play on Android', async () => {
    mockIsAndroid.mockReturnValue(true);

    const action = await resolveForceUpdateAction();
    expect(action).toMatchObject({ platform: 'android', labelKey: 'forceUpdateActionAndroid' });
    await action?.run();
    expect(mockOpenPlayStore).toHaveBeenCalledTimes(1);
  });

  it('opens the App Store on iOS', async () => {
    mockIsIOS.mockReturnValue(true);

    const action = await resolveForceUpdateAction();
    expect(action).toMatchObject({ platform: 'ios', labelKey: 'updateNotificationActionIos' });
    await action?.run();
    expect(mockOpenAppStore).toHaveBeenCalledTimes(1);
  });

  it('reloads Chrome only on a normal Web Store install with a newer staged update', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';

    await expect(resolveForceUpdateAction()).resolves.toBeNull();

    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.18.3' };
    await expect(resolveForceUpdateAction()).resolves.toBeNull();

    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };
    const action = await resolveForceUpdateAction();
    expect(action).toMatchObject({ platform: 'chrome', labelKey: 'updateNotificationActionChrome' });
    await action?.run();
    expect(mockReload).toHaveBeenCalledTimes(1);

    mockGetSelf.mockResolvedValueOnce({ installType: 'development' });
    await expect(resolveForceUpdateAction()).resolves.toBeNull();

    mockGetSelf.mockResolvedValueOnce({ installType: 'sideload' });
    await expect(resolveForceUpdateAction()).resolves.toBeNull();
  });

  it('returns null on non-Chrome extensions and desktop/web', async () => {
    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'firefox';
    await expect(resolveForceUpdateAction()).resolves.toBeNull();
    expect(mockGetSelf).not.toHaveBeenCalled();
    expect(mockReload).not.toHaveBeenCalled();

    mockIsExtension.mockReturnValue(false);
    process.env.TARGET_BROWSER = undefined;
    await expect(resolveForceUpdateAction()).resolves.toBeNull();
    expect(mockGetSelf).not.toHaveBeenCalled();
    expect(mockReload).not.toHaveBeenCalled();
  });

  it('resolves Android, iOS, and E2E actions synchronously on the first committed enabled render', () => {
    const rendered: string[] = [];

    mockIsAndroid.mockReturnValue(true);
    const androidView = render(<HookHarness enabled={false} onRender={label => rendered.push(label)} />);
    rendered.length = 0;
    androidView.rerender(<HookHarness enabled={true} onRender={label => rendered.push(label)} />);
    expect(rendered).toEqual(['android:forceUpdateActionAndroid']);
    androidView.unmount();

    mockIsAndroid.mockReturnValue(false);
    mockIsIOS.mockReturnValue(true);
    const iosView = render(<HookHarness enabled={false} onRender={label => rendered.push(label)} />);
    rendered.length = 0;
    iosView.rerender(<HookHarness enabled={true} onRender={label => rendered.push(label)} />);
    expect(rendered).toEqual(['ios:updateNotificationActionIos']);
    iosView.unmount();

    mockIsIOS.mockReturnValue(false);
    process.env.MIDEN_E2E_TEST = 'true';
    window.__MIDEN_E2E_UPDATE__ = {
      platform: 'chrome',
      currentVersion: '1.15.0',
      availableVersion: '1.19.0'
    };
    const e2eView = render(<HookHarness enabled={false} onRender={label => rendered.push(label)} />);
    rendered.length = 0;
    e2eView.rerender(<HookHarness enabled={true} onRender={label => rendered.push(label)} />);
    expect(rendered).toEqual(['chrome:updateNotificationActionChrome']);
  });

  it('uses E2E action injection when MIDEN_E2E_TEST is true', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    window.__MIDEN_E2E_UPDATE__ = {
      platform: 'ios',
      currentVersion: '1.15.0',
      availableVersion: '1.19.0'
    };
    const events: Array<CustomEvent<{ platform: string; forced: boolean }>> = [];
    const listener = (event: Event) => events.push(event as CustomEvent<{ platform: string; forced: boolean }>);
    window.addEventListener('miden:e2e-update-action', listener);
    try {
      const action = await resolveForceUpdateAction();
      expect(action).toMatchObject({ platform: 'ios', labelKey: 'updateNotificationActionIos' });
      await action?.run();
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toEqual({ platform: 'ios', forced: true });

      mockIsExtension.mockReturnValue(true);
      process.env.TARGET_BROWSER = 'chrome';
      storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };
      window.__MIDEN_E2E_UPDATE__ = {
        platform: 'desktop',
        currentVersion: '1.15.0',
        availableVersion: '1.19.0'
      };
      await expect(resolveForceUpdateAction()).resolves.toBeNull();
    } finally {
      window.removeEventListener('miden:e2e-update-action', listener);
    }
  });

  it('reactively resolves Chrome reload CTA when staged-update message or storage event fires', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';

    render(<HookHarness enabled={true} />);
    await waitFor(() => expect(messageListeners.size).toBe(1));
    expect(screen.getByTestId('hook-action')).toHaveTextContent('none');

    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };
    await act(async () => {
      messageListeners.forEach(listener =>
        listener({ type: CHROME_UPDATE_AVAILABLE_MESSAGE, availableVersion: '1.19.0' })
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId('hook-action')).toHaveTextContent('chrome:updateNotificationActionChrome')
    );

    delete storageState[CHROME_UPDATE_STORAGE_KEY];
    await act(async () => {
      storageListeners.forEach(listener => listener({ [CHROME_UPDATE_STORAGE_KEY]: {} }, 'local'));
    });
    await waitFor(() => expect(screen.getByTestId('hook-action')).toHaveTextContent('none'));
  });
});

describe('hintChromeForceUpdate', () => {
  const originalTargetBrowser = process.env.TARGET_BROWSER;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsExtension.mockReturnValue(false);
    mockGetSelf.mockResolvedValue({ installType: 'normal' });
    process.env.TARGET_BROWSER = originalTargetBrowser;
  });

  afterAll(() => {
    process.env.TARGET_BROWSER = originalTargetBrowser;
  });

  it('is a no-op outside Chrome extensions and non-normal Chrome installs', async () => {
    await hintChromeForceUpdate();
    expect(mockRequestUpdateCheck).not.toHaveBeenCalled();

    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'firefox';
    await hintChromeForceUpdate();
    expect(mockRequestUpdateCheck).not.toHaveBeenCalled();

    process.env.TARGET_BROWSER = 'chrome';
    mockGetSelf.mockResolvedValueOnce({ installType: 'development' });
    await hintChromeForceUpdate();
    expect(mockRequestUpdateCheck).not.toHaveBeenCalled();

    mockGetSelf.mockResolvedValueOnce({ installType: 'sideload' });
    await hintChromeForceUpdate();
    expect(mockRequestUpdateCheck).not.toHaveBeenCalled();
  });

  it('requests an update check on normal Chrome installs and swallows rejections', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';

    await hintChromeForceUpdate();
    expect(mockRequestUpdateCheck).toHaveBeenCalledTimes(1);

    mockRequestUpdateCheck.mockRejectedValueOnce(new Error('throttled'));
    await expect(hintChromeForceUpdate()).resolves.toBeUndefined();
  });
});
