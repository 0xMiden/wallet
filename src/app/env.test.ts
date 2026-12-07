import React from 'react';

import { act, render, renderHook } from '@testing-library/react';

import { isExtension, isMobile } from 'lib/platform';

import {
  AppEnvProvider,
  OpenInFullPage,
  useAppEnv,
  WindowType,
  IS_DEV_ENV,
  onboardingUrls,
  openCommandHome,
  openInFullPage
} from './env';

// Mock lib/platform
jest.mock('lib/platform', () => ({
  isMobile: jest.fn(() => false),
  isExtension: jest.fn(() => true),
  isDesktop: jest.fn(() => false)
}));

const mockIsExtension = isExtension as jest.MockedFunction<typeof isExtension>;

// Mock lib/woozie
jest.mock('lib/woozie', () => ({
  createUrl: jest.requireActual<typeof import('lib/woozie/history')>('lib/woozie/history').createUrl
}));

// Mock webextension-polyfill
const mockTabsCreate = jest.fn();
const mockTabsQuery = jest.fn().mockResolvedValue([]);
const mockTabsUpdate = jest.fn();
const mockSidebarClose = jest.fn();
const mockChromeGetCurrent = jest.fn();
const mockChromeGetLastFocused = jest.fn();
const mockChromeSidePanelClose = jest.fn();
const originalChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
const mockChrome = {
  windows: { getCurrent: mockChromeGetCurrent, getLastFocused: mockChromeGetLastFocused },
  sidePanel: { close: mockChromeSidePanelClose }
};
const mockRuntimeGetURL = jest.fn((path: string) => `chrome-extension://test/${path}`);
const mockAddListener = jest.fn();
const mockSendMessage = jest.fn().mockResolvedValue(undefined);

jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    tabs: {
      create: (...args: unknown[]) => mockTabsCreate(...args),
      query: (...args: unknown[]) => mockTabsQuery(...args),
      update: (...args: unknown[]) => mockTabsUpdate(...args)
    },
    sidebarAction: { close: (...args: unknown[]) => mockSidebarClose(...args) },
    runtime: {
      getURL: (path: string) => mockRuntimeGetURL(path),
      onMessage: {
        addListener: (...args: unknown[]) => mockAddListener(...args)
      },
      sendMessage: (...args: unknown[]) => mockSendMessage(...args)
    }
  },
  runtime: {
    getURL: (path: string) => mockRuntimeGetURL(path),
    onMessage: {
      addListener: (...args: unknown[]) => mockAddListener(...args)
    },
    sendMessage: (...args: unknown[]) => mockSendMessage(...args)
  }
}));

const mockIsMobile = isMobile as jest.MockedFunction<typeof isMobile>;

describe('env', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsMobile.mockReturnValue(false);
    mockIsExtension.mockReturnValue(true);
    mockSidebarClose.mockResolvedValue(undefined);
    mockChromeGetCurrent.mockResolvedValue({ id: 27 });
    mockChromeSidePanelClose.mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'chrome', { configurable: true, value: undefined });
  });

  afterEach(() => {
    if (originalChrome) Object.defineProperty(globalThis, 'chrome', originalChrome);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });

  describe('IS_DEV_ENV', () => {
    it('reflects NODE_ENV', () => {
      expect(typeof IS_DEV_ENV).toBe('boolean');
    });
  });

  describe('useAppEnv', () => {
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(AppEnvProvider, { windowType: WindowType.FullPage }, children);

    it('returns fullPage true when windowType is FullPage', () => {
      const { result } = renderHook(() => useAppEnv(), { wrapper });

      expect(result.current.fullPage).toBe(true);
      expect(result.current.popup).toBe(false);
    });

    it('returns popup true when windowType is Popup', () => {
      const popupWrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(AppEnvProvider, { windowType: WindowType.Popup }, children);

      const { result } = renderHook(() => useAppEnv(), { wrapper: popupWrapper });

      expect(result.current.popup).toBe(true);
      expect(result.current.fullPage).toBe(false);
    });

    it('returns confirmWindow from env', () => {
      const confirmWrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(AppEnvProvider, { windowType: WindowType.FullPage, confirmWindow: true }, children);

      const { result } = renderHook(() => useAppEnv(), { wrapper: confirmWrapper });

      expect(result.current.confirmWindow).toBe(true);
    });

    describe('onBack', () => {
      it('calls the registered handler', () => {
        const { result } = renderHook(() => useAppEnv(), { wrapper });

        const handler = jest.fn();
        act(() => {
          result.current.registerBackHandler(handler);
        });

        act(() => {
          result.current.onBack();
        });

        expect(handler).toHaveBeenCalled();
      });

      it('does nothing when no handler registered', () => {
        const { result } = renderHook(() => useAppEnv(), { wrapper });

        // Should not throw when onBack is called without a registered handler.
        expect(() =>
          act(() => {
            result.current.onBack();
          })
        ).not.toThrow();
      });
    });

    describe('registerBackHandler', () => {
      it('registers and unregisters handlers', () => {
        const { result } = renderHook(() => useAppEnv(), { wrapper });

        const handler = jest.fn();
        let unregister: () => void;

        act(() => {
          unregister = result.current.registerBackHandler(handler);
        });

        act(() => {
          result.current.onBack();
        });
        expect(handler).toHaveBeenCalledTimes(1);

        act(() => {
          unregister();
        });

        // Register a new handler to test previous handler was restored
        const handler2 = jest.fn();
        act(() => {
          result.current.registerBackHandler(handler2);
        });

        act(() => {
          result.current.onBack();
        });
        expect(handler2).toHaveBeenCalled();
      });

      it('stacks handlers and restores previous on unregister', () => {
        const { result } = renderHook(() => useAppEnv(), { wrapper });

        const handler1 = jest.fn();
        const handler2 = jest.fn();

        act(() => {
          result.current.registerBackHandler(handler1);
        });

        let unregister2: () => void;
        act(() => {
          unregister2 = result.current.registerBackHandler(handler2);
        });

        // Current handler should be handler2
        act(() => {
          result.current.onBack();
        });
        expect(handler2).toHaveBeenCalled();
        expect(handler1).not.toHaveBeenCalled();

        // Unregister handler2, handler1 should be restored
        act(() => {
          unregister2();
        });

        handler1.mockClear();
        handler2.mockClear();

        act(() => {
          result.current.onBack();
        });
        expect(handler1).toHaveBeenCalled();
        expect(handler2).not.toHaveBeenCalled();
      });
    });
  });

  describe('onboardingUrls', () => {
    it('returns empty array when not in extension context', async () => {
      mockIsExtension.mockReturnValue(false);

      const urls = await onboardingUrls();

      expect(urls).toEqual([]);
    });

    it('returns array of onboarding URLs', async () => {
      mockIsMobile.mockReturnValue(false);

      const urls = await onboardingUrls();

      expect(Array.isArray(urls)).toBe(true);
      expect(urls.length).toBeGreaterThan(0);
      expect(mockRuntimeGetURL).toHaveBeenCalled();
    });
  });

  describe('openInFullPage', () => {
    it('does nothing when not in extension context', async () => {
      mockIsExtension.mockReturnValue(false);

      await openInFullPage();

      expect(mockTabsCreate).not.toHaveBeenCalled();
    });

    it('creates a new tab with fullpage URL', async () => {
      mockIsMobile.mockReturnValue(false);

      await openInFullPage();

      expect(mockTabsCreate).toHaveBeenCalledWith({
        url: expect.stringContaining('fullpage.html')
      });
    });
  });

  describe('openCommandHome', () => {
    it('does not open a tab outside the extension', async () => {
      mockIsExtension.mockReturnValue(false);
      await openCommandHome(WindowType.Popup);
      expect(mockTabsCreate).not.toHaveBeenCalled();
    });

    const compactSources: Array<WindowType.Popup | WindowType.SidePanel> = [WindowType.Popup, WindowType.SidePanel];
    it.each(compactSources)('opens extension-owned home in an active tab (%s)', async source => {
      mockTabsCreate.mockResolvedValueOnce({ id: 21 });
      const close = jest.spyOn(window, 'close').mockImplementation(() => {});
      try {
        window.history.replaceState(null, '', '/?draft=private#/send?amount=123');
        await openCommandHome(source);
        expect(mockTabsCreate).toHaveBeenCalledWith({
          url: 'chrome-extension://test/fullpage.html#/',
          active: true
        });
        expect(close).toHaveBeenCalledTimes(source === WindowType.Popup ? 1 : 0);
      } finally {
        window.history.replaceState(null, '', '/');
        close.mockRestore();
      }
    });

    it('closes a supported sidebar only after successful creation', async () => {
      mockTabsCreate.mockResolvedValueOnce({ id: 21 });
      await openCommandHome(WindowType.SidePanel);
      expect(mockSidebarClose).toHaveBeenCalledTimes(1);
      expect(mockTabsCreate.mock.invocationCallOrder[0]).toBeLessThan(mockSidebarClose.mock.invocationCallOrder[0]!);
    });

    it('closes only the initiating Chrome window panel after creating the tab', async () => {
      Object.defineProperty(globalThis, 'chrome', { configurable: true, value: mockChrome });
      mockTabsCreate.mockImplementationOnce(() => {
        expect(mockChromeGetCurrent).toHaveBeenCalledTimes(1);
        mockChromeGetCurrent.mockResolvedValue({ id: 99 });
        return Promise.resolve({ id: 21 });
      });
      await openCommandHome(WindowType.SidePanel);
      expect(mockChromeSidePanelClose).toHaveBeenCalledWith({ windowId: 27 });
      expect(mockTabsCreate.mock.invocationCallOrder[0]).toBeLessThan(
        mockChromeSidePanelClose.mock.invocationCallOrder[0]!
      );
      expect(mockChromeGetLastFocused).not.toHaveBeenCalled();
      expect(mockSidebarClose).not.toHaveBeenCalled();
    });

    it('leaves the Chrome panel usable when its close API is unavailable or its window identity is unknown', async () => {
      Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { ...mockChrome, sidePanel: {} } });
      mockTabsCreate.mockResolvedValueOnce({ id: 21 });
      await openCommandHome(WindowType.SidePanel);
      expect(mockChromeGetCurrent).not.toHaveBeenCalled();
      expect(mockSidebarClose).not.toHaveBeenCalled();

      Object.defineProperty(globalThis, 'chrome', { configurable: true, value: mockChrome });
      mockChromeGetCurrent.mockResolvedValueOnce({});
      mockTabsCreate.mockResolvedValueOnce({ id: 22 });
      await openCommandHome(WindowType.SidePanel);
      expect(mockChromeSidePanelClose).not.toHaveBeenCalled();
    });

    it('opens the tab and keeps the panel usable when the initiating window cannot be read', async () => {
      Object.defineProperty(globalThis, 'chrome', { configurable: true, value: mockChrome });
      mockChromeGetCurrent.mockRejectedValueOnce(new Error('window unavailable'));
      mockTabsCreate.mockResolvedValueOnce({ id: 21 });
      await expect(openCommandHome(WindowType.SidePanel)).resolves.toBeUndefined();
      expect(mockTabsCreate).toHaveBeenCalledTimes(1);
      expect(mockChromeSidePanelClose).not.toHaveBeenCalled();
    });

    it('does not report Chrome closure failure after successful tab creation', async () => {
      Object.defineProperty(globalThis, 'chrome', { configurable: true, value: mockChrome });
      mockTabsCreate.mockResolvedValueOnce({ id: 21 });
      mockChromeSidePanelClose.mockRejectedValueOnce(new Error('panel already closed'));
      await expect(openCommandHome(WindowType.SidePanel)).resolves.toBeUndefined();
      expect(mockChromeSidePanelClose).toHaveBeenCalledWith({ windowId: 27 });
    });

    it('keeps a side panel usable when creating the tab fails', async () => {
      Object.defineProperty(globalThis, 'chrome', { configurable: true, value: mockChrome });
      mockTabsCreate.mockRejectedValueOnce(new Error('tabs unavailable'));
      await expect(openCommandHome(WindowType.SidePanel)).rejects.toThrow('tabs unavailable');
      expect(mockChromeSidePanelClose).not.toHaveBeenCalled();
      expect(mockSidebarClose).not.toHaveBeenCalled();
    });

    it('does not close a popup before tab creation resolves, and keeps it open on rejection', async () => {
      let rejectCreate: (error: Error) => void = () => {};
      mockTabsCreate.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectCreate = reject)));
      const close = jest.spyOn(window, 'close').mockImplementation(() => {});
      try {
        const opening = openCommandHome(WindowType.Popup);
        await Promise.resolve();
        await Promise.resolve();
        expect(close).not.toHaveBeenCalled();
        rejectCreate(new Error('tabs unavailable'));
        await expect(opening).rejects.toThrow('tabs unavailable');
        expect(close).not.toHaveBeenCalled();
      } finally {
        close.mockRestore();
      }
    });
  });

  describe('OpenInFullPage', () => {
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(AppEnvProvider, { windowType: WindowType.Popup }, children);

    describe.each([
      { surface: 'popup', windowType: WindowType.Popup },
      { surface: 'sidebar', windowType: WindowType.SidePanel }
    ])('$surface onboarding handoff', ({ windowType }) => {
      const compactWrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(AppEnvProvider, { windowType }, children);

      it.each([
        { flow: 'Guardian', hash: 'guardian-intro' },
        { flow: 'Guardian', hash: 'meet-guardian' },
        { flow: 'Guardian', hash: 'choose-guardian' },
        { flow: 'Guardian', hash: 'reused-phrase' },
        { flow: 'import', hash: 'select-import-type' },
        { flow: 'import', hash: 'import-from-seed' },
        { flow: 'import', hash: 'import-from-key' },
        { flow: 'import', hash: 'import-from-file' },
        { flow: 'import', hash: 'import-select-recovery-method' },
        { flow: 'setup', hash: 'mainnet-access' },
        { flow: 'setup', hash: 'network-notice' },
        { flow: 'setup', hash: 'choose-protection' },
        { flow: 'setup', hash: 'setup-biometric' },
        { flow: 'setup', hash: 'setup-passcode' },
        { flow: 'setup', hash: 'select-wallet-type' }
      ])('reuses $flow onboarding without navigation ($hash)', async ({ hash }) => {
        mockTabsQuery.mockResolvedValueOnce([
          { id: 7, url: 'chrome-extension://test/fullpage.html#/history' },
          { id: 42, url: `chrome-extension://test/fullpage.html#/#${hash}` }
        ]);
        const closeSpy = jest.spyOn(window, 'close').mockImplementation(() => {});
        try {
          render(React.createElement(OpenInFullPage), { wrapper: compactWrapper });
          await new Promise(resolve => setTimeout(resolve, 0));

          expect(mockTabsUpdate).toHaveBeenCalledWith(42, { active: true });
          expect(mockTabsUpdate).toHaveBeenCalledTimes(1);
          expect(mockTabsCreate).not.toHaveBeenCalled();
          expect(closeSpy).toHaveBeenCalledTimes(1);
        } finally {
          closeSpy.mockRestore();
        }
      });

      it.each([
        'chrome-extension://test/fullpage.html#/history',
        'chrome-extension://test/confirm.html#?id=request',
        'chrome-extension://other/fullpage.html#/#guardian-intro',
        'https://example.com/fullpage.html#/#guardian-intro',
        'chrome-extension://test/popup.html#/#guardian-intro'
      ])('does not reuse unrelated wallet or approval tabs (%s)', async url => {
        mockTabsQuery.mockResolvedValueOnce([{ id: 42, url }]);
        const closeSpy = jest.spyOn(window, 'close').mockImplementation(() => {});
        try {
          render(React.createElement(OpenInFullPage), { wrapper: compactWrapper });
          await new Promise(resolve => setTimeout(resolve, 0));

          expect(mockTabsUpdate).not.toHaveBeenCalled();
          expect(mockTabsCreate).toHaveBeenCalledTimes(1);
          expect(closeSpy).toHaveBeenCalledTimes(1);
        } finally {
          closeSpy.mockRestore();
        }
      });
    });

    it.each([true, false])('closes the initiating Chrome sidebar after onboarding handoff (reuse=%s)', async reuse => {
      Object.defineProperty(globalThis, 'chrome', { configurable: true, value: mockChrome });
      mockTabsQuery.mockResolvedValueOnce(reuse ? [{ id: 42, url: 'chrome-extension://test/fullpage.html' }] : []);
      const activate = reuse ? mockTabsUpdate : mockTabsCreate;
      activate.mockImplementationOnce(async () => {
        mockChromeGetCurrent.mockResolvedValue({ id: 99 });
      });
      const sidebarWrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(AppEnvProvider, { windowType: WindowType.SidePanel }, children);
      const closeWindow = jest.spyOn(window, 'close').mockImplementation(() => {});
      try {
        render(React.createElement(OpenInFullPage), { wrapper: sidebarWrapper });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(activate).toHaveBeenCalledTimes(1);
        expect(mockChromeSidePanelClose).toHaveBeenCalledWith({ windowId: 27 });
        expect(activate.mock.invocationCallOrder[0]).toBeLessThan(
          mockChromeSidePanelClose.mock.invocationCallOrder[0]!
        );
        expect(closeWindow).not.toHaveBeenCalled();
      } finally {
        closeWindow.mockRestore();
      }
    });

    it('focuses an existing onboarding tab when one exists', async () => {
      mockTabsQuery.mockResolvedValueOnce([{ id: 42, url: 'chrome-extension://test/fullpage.html' }]);
      // Stub window.close so we can verify it's called for compact windows
      const closeSpy = jest.spyOn(window, 'close').mockImplementation(() => {});
      render(React.createElement(OpenInFullPage), { wrapper });
      // Wait for the async useLayoutEffect chain to settle
      await new Promise(r => setTimeout(r, 0));
      expect(mockTabsUpdate).toHaveBeenCalledWith(42, { active: true });
      closeSpy.mockRestore();
    });

    it('opens a new tab when no onboarding tab is found', async () => {
      mockTabsQuery.mockResolvedValueOnce([]);
      const closeSpy = jest.spyOn(window, 'close').mockImplementation(() => {});
      render(React.createElement(OpenInFullPage), { wrapper });
      await new Promise(r => setTimeout(r, 0));
      expect(mockTabsCreate).toHaveBeenCalled();
      closeSpy.mockRestore();
    });

    it('is a no-op outside extension context', async () => {
      mockIsExtension.mockReturnValue(false);
      const fullPageWrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(AppEnvProvider, { windowType: WindowType.FullPage }, children);
      render(React.createElement(OpenInFullPage), { wrapper: fullPageWrapper });
      await new Promise(r => setTimeout(r, 0));
      expect(mockTabsQuery).not.toHaveBeenCalled();
    });

    it('logs and recovers when browser APIs throw', async () => {
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockTabsQuery.mockRejectedValueOnce(new Error('boom'));
      render(React.createElement(OpenInFullPage), { wrapper });
      await new Promise(r => setTimeout(r, 0));
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('OpenInFullPage'), expect.any(Error));
      errSpy.mockRestore();
    });
  });
});
