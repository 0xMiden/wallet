import { hintChromeForceUpdate, resolveForceUpdateAction } from './force-update-action';

const mockIsAndroid = jest.fn(() => false);
const mockIsIOS = jest.fn(() => false);
const mockIsExtension = jest.fn(() => false);
const mockOpenPlayStore = jest.fn().mockResolvedValue({ started: true });
const mockOpenAppStore = jest.fn().mockResolvedValue(undefined);
const mockReload = jest.fn();
const mockRequestUpdateCheck = jest.fn().mockResolvedValue({ status: 'no_update' });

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
      requestUpdateCheck: (...args: unknown[]) => mockRequestUpdateCheck(...args)
    }
  }
}));

describe('resolveForceUpdateAction', () => {
  const originalTargetBrowser = process.env.TARGET_BROWSER;
  const originalE2E = process.env.MIDEN_E2E_TEST;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsAndroid.mockReturnValue(false);
    mockIsIOS.mockReturnValue(false);
    mockIsExtension.mockReturnValue(false);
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

    const action = resolveForceUpdateAction();
    expect(action).toMatchObject({ platform: 'android', labelKey: 'forceUpdateActionAndroid' });
    await action?.run();
    expect(mockOpenPlayStore).toHaveBeenCalledTimes(1);
  });

  it('opens the App Store on iOS', async () => {
    mockIsIOS.mockReturnValue(true);

    const action = resolveForceUpdateAction();
    expect(action).toMatchObject({ platform: 'ios', labelKey: 'updateNotificationActionIos' });
    await action?.run();
    expect(mockOpenAppStore).toHaveBeenCalledTimes(1);
  });

  it('reloads the extension on Chrome', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';

    const action = resolveForceUpdateAction();
    expect(action).toMatchObject({ platform: 'chrome', labelKey: 'updateNotificationActionChrome' });
    await action?.run();
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it('returns null on non-Chrome extensions and desktop/web', () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'firefox';
    expect(resolveForceUpdateAction()).toBeNull();

    mockIsExtension.mockReturnValue(false);
    process.env.TARGET_BROWSER = undefined;
    expect(resolveForceUpdateAction()).toBeNull();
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
      const action = resolveForceUpdateAction();
      expect(action).toMatchObject({ platform: 'ios', labelKey: 'updateNotificationActionIos' });
      await action?.run();
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toEqual({ platform: 'ios', forced: true });

      window.__MIDEN_E2E_UPDATE__ = {
        platform: 'desktop',
        currentVersion: '1.15.0',
        availableVersion: '1.19.0'
      };
      expect(resolveForceUpdateAction()).toBeNull();
    } finally {
      window.removeEventListener('miden:e2e-update-action', listener);
    }
  });
});

describe('hintChromeForceUpdate', () => {
  const originalTargetBrowser = process.env.TARGET_BROWSER;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsExtension.mockReturnValue(false);
    process.env.TARGET_BROWSER = originalTargetBrowser;
  });

  afterAll(() => {
    process.env.TARGET_BROWSER = originalTargetBrowser;
  });

  it('is a no-op outside Chrome extensions', async () => {
    await hintChromeForceUpdate();
    expect(mockRequestUpdateCheck).not.toHaveBeenCalled();

    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'firefox';
    await hintChromeForceUpdate();
    expect(mockRequestUpdateCheck).not.toHaveBeenCalled();
  });

  it('requests an update check on Chrome and swallows rejections', async () => {
    mockIsExtension.mockReturnValue(true);
    process.env.TARGET_BROWSER = 'chrome';

    await hintChromeForceUpdate();
    expect(mockRequestUpdateCheck).toHaveBeenCalledTimes(1);

    mockRequestUpdateCheck.mockRejectedValueOnce(new Error('throttled'));
    await expect(hintChromeForceUpdate()).resolves.toBeUndefined();
  });
});
