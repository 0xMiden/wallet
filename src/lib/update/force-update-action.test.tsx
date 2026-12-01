import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { CHROME_UPDATE_AVAILABLE_MESSAGE, CHROME_UPDATE_STORAGE_KEY } from './chrome';
import { useForceUpdateAction } from './force-update-action';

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
  return (
    <button type="button" data-testid="hook-action" disabled={!action} onClick={() => void action?.run()}>
      {label}
    </button>
  );
};

// Chrome resolution runs after an async dynamic import inside useEffect, so a macrotask inside act is needed to settle.
const flushChromeResolution = () =>
  act(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });

const assertNoChromeSideEffects = () => {
  expect(mockGetSelf).not.toHaveBeenCalled();
  expect(mockRequestUpdateCheck).not.toHaveBeenCalled();
  expect(mockReload).not.toHaveBeenCalled();
  expect(messageListeners.size).toBe(0);
  expect(storageListeners.size).toBe(0);
};

describe('useForceUpdateAction', () => {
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

  it('resolves Android and iOS store actions synchronously on the first committed enabled render', async () => {
    const rendered: string[] = [];
    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';

    mockIsAndroid.mockReturnValue(true);
    const androidView = render(<HookHarness enabled={false} onRender={label => rendered.push(label)} />);
    rendered.length = 0;
    androidView.rerender(<HookHarness enabled={true} onRender={label => rendered.push(label)} />);
    expect(rendered).toEqual(['android:forceUpdateActionAndroid']);
    fireEvent.click(screen.getByTestId('hook-action'));
    await waitFor(() => expect(mockOpenPlayStore).toHaveBeenCalledTimes(1));
    await flushChromeResolution();
    assertNoChromeSideEffects();
    androidView.unmount();

    mockIsAndroid.mockReturnValue(false);
    mockIsIOS.mockReturnValue(true);
    const iosView = render(<HookHarness enabled={false} onRender={label => rendered.push(label)} />);
    rendered.length = 0;
    iosView.rerender(<HookHarness enabled={true} onRender={label => rendered.push(label)} />);
    expect(rendered).toEqual(['ios:updateNotificationActionIos']);
    fireEvent.click(screen.getByTestId('hook-action'));
    await waitFor(() => expect(mockOpenAppStore).toHaveBeenCalledTimes(1));
    await flushChromeResolution();
    assertNoChromeSideEffects();
    iosView.unmount();
  });

  it('hints Chrome on normal blocked installs, reacts to staged updates, and cleans up on disable', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';
    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };

    const view = render(<HookHarness enabled={false} />);
    await flushChromeResolution();
    expect(screen.getByTestId('hook-action')).toHaveTextContent('none');
    assertNoChromeSideEffects();

    delete storageState[CHROME_UPDATE_STORAGE_KEY];
    view.rerender(<HookHarness enabled={true} />);
    await flushChromeResolution();
    expect(messageListeners.size).toBe(1);
    expect(storageListeners.size).toBe(1);
    expect(mockGetSelf).toHaveBeenCalledTimes(2);
    expect(mockRequestUpdateCheck).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('hook-action')).toHaveTextContent('none');

    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.18.3' };
    await act(async () => {
      messageListeners.forEach(listener =>
        listener({ type: CHROME_UPDATE_AVAILABLE_MESSAGE, availableVersion: '1.18.3' })
      );
    });
    await flushChromeResolution();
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

    fireEvent.click(screen.getByTestId('hook-action'));
    await waitFor(() => expect(mockReload).toHaveBeenCalledTimes(1));

    delete storageState[CHROME_UPDATE_STORAGE_KEY];
    await act(async () => {
      storageListeners.forEach(listener => listener({ [CHROME_UPDATE_STORAGE_KEY]: {} }, 'local'));
    });
    await waitFor(() => expect(screen.getByTestId('hook-action')).toHaveTextContent('none'));

    view.rerender(<HookHarness enabled={false} />);
    await waitFor(() => expect(messageListeners.size).toBe(0));
    expect(storageListeners.size).toBe(0);
  });

  it('swallows Chrome update-check rejections and denies reload CTA on non-normal installs', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';
    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };

    mockGetSelf.mockResolvedValue({ installType: 'development' });
    const view = render(<HookHarness enabled={true} />);
    await flushChromeResolution();
    expect(messageListeners.size).toBe(1);
    expect(storageListeners.size).toBe(1);
    expect(mockGetSelf).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('hook-action')).toHaveTextContent('none');
    expect(mockRequestUpdateCheck).not.toHaveBeenCalled();

    mockGetSelf.mockResolvedValue({ installType: 'sideload' });
    await act(async () => {
      messageListeners.forEach(listener =>
        listener({ type: CHROME_UPDATE_AVAILABLE_MESSAGE, availableVersion: '1.19.0' })
      );
    });
    await flushChromeResolution();
    expect(mockGetSelf).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('hook-action')).toHaveTextContent('none');
    expect(mockRequestUpdateCheck).not.toHaveBeenCalled();
    view.unmount();

    mockGetSelf.mockResolvedValue({ installType: 'normal' });
    mockRequestUpdateCheck.mockRejectedValueOnce(new Error('throttled'));
    render(<HookHarness enabled={true} />);
    await flushChromeResolution();
    expect(mockRequestUpdateCheck).toHaveBeenCalledTimes(1);
    expect(mockGetSelf).toHaveBeenCalledTimes(5);
    expect(screen.getByTestId('hook-action')).toHaveTextContent('chrome:updateNotificationActionChrome');
  });

  it('returns none on non-Chrome extensions and desktop/web even with staged Chrome availability', async () => {
    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };

    const setups = [
      () => {
        mockIsExtension.mockReturnValue(true);
        process.env.TARGET_BROWSER = 'firefox';
      },
      () => {
        mockIsExtension.mockReturnValue(false);
        process.env.TARGET_BROWSER = 'chrome';
      },
      () => {
        mockIsExtension.mockReturnValue(false);
        delete process.env.TARGET_BROWSER;
      }
    ];

    for (const setup of setups) {
      setup();
      const view = render(<HookHarness enabled={true} />);
      await flushChromeResolution();
      expect(screen.getByTestId('hook-action')).toHaveTextContent('none');
      assertNoChromeSideEffects();
      view.unmount();
    }
  });

  it('uses synchronous E2E injection when MIDEN_E2E_TEST is true and treats desktop injection as manual', async () => {
    process.env.MIDEN_E2E_TEST = 'true';
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';
    storageState[CHROME_UPDATE_STORAGE_KEY] = { currentVersion: '1.18.3', availableVersion: '1.19.0' };
    window.__MIDEN_E2E_UPDATE__ = {
      platform: 'ios',
      currentVersion: '1.15.0',
      availableVersion: '1.19.0'
    };

    const events: Array<CustomEvent<{ platform: string; forced: boolean }>> = [];
    const listener = (event: Event) => events.push(event as CustomEvent<{ platform: string; forced: boolean }>);
    window.addEventListener('miden:e2e-update-action', listener);
    try {
      const rendered: string[] = [];
      const view = render(<HookHarness enabled={false} onRender={label => rendered.push(label)} />);
      rendered.length = 0;
      view.rerender(<HookHarness enabled={true} onRender={label => rendered.push(label)} />);
      expect(rendered).toEqual(['ios:updateNotificationActionIos']);

      fireEvent.click(screen.getByTestId('hook-action'));
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toEqual({ platform: 'ios', forced: true });
      await flushChromeResolution();
      assertNoChromeSideEffects();

      window.__MIDEN_E2E_UPDATE__ = {
        platform: 'desktop',
        currentVersion: '1.15.0',
        availableVersion: '1.19.0'
      };
      view.rerender(<HookHarness enabled={true} />);
      await flushChromeResolution();
      expect(screen.getByTestId('hook-action')).toHaveTextContent('none');
      assertNoChromeSideEffects();
      view.unmount();

      render(<HookHarness enabled={true} />);
      await flushChromeResolution();
      expect(screen.getByTestId('hook-action')).toHaveTextContent('none');
      assertNoChromeSideEffects();
    } finally {
      window.removeEventListener('miden:e2e-update-action', listener);
    }
  });
});
