import {
  createContext,
  createElement,
  FC,
  ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef
} from 'react';

import constate from 'constate';
import type { Browser, Tabs } from 'webextension-polyfill';

import { isExtension } from 'lib/platform';
import { createUrl } from 'lib/woozie';

export const IS_DEV_ENV = process.env.NODE_ENV === 'development';

// Lazy-loaded browser polyfill (only in extension context)
let browserInstance: Browser | null = null;
async function getBrowser(): Promise<Browser> {
  /* c8 ignore start */ if (!isExtension())
    throw new Error('Browser APIs only available in extension context'); /* c8 ignore stop */
  if (!browserInstance) {
    const module = await import('webextension-polyfill');
    browserInstance = module.default;
  }
  return browserInstance;
}

export type AppEnvironment = {
  windowType: WindowType;
  confirmWindow?: boolean;
};

export enum WindowType {
  Popup,
  FullPage,
  SidePanel
}

export type BackHandler = () => void;

const OptionalAppEnvContext = createContext<{ sidePanel: boolean; confirmWindow: boolean }>({
  sidePanel: false,
  confirmWindow: false
});

export function useOptionalAppEnv() {
  return useContext(OptionalAppEnvContext);
}

const [BaseAppEnvProvider, useAppEnv] = constate((env: AppEnvironment) => {
  const fullPage = env.windowType === WindowType.FullPage;
  const popup = env.windowType === WindowType.Popup;
  const sidePanel = env.windowType === WindowType.SidePanel;
  const compact = popup || sidePanel;
  const confirmWindow = env.confirmWindow ?? false;

  const handlerRef = useRef<BackHandler>();
  const prevHandlerRef = useRef<BackHandler>();

  const onBack = useCallback(() => {
    if (handlerRef.current) {
      handlerRef.current();
    }
  }, []);

  const registerBackHandler = useCallback((handler: BackHandler) => {
    if (handlerRef.current) {
      prevHandlerRef.current = handlerRef.current;
    }
    handlerRef.current = handler;

    return () => {
      if (handlerRef.current === handler) {
        handlerRef.current = prevHandlerRef.current;
      }
    };
  }, []);

  return {
    fullPage,
    popup,
    sidePanel,
    compact,
    confirmWindow,
    onBack,
    registerBackHandler
  };
});

export { useAppEnv };

export const AppEnvProvider: FC<AppEnvironment & { children?: ReactNode }> = ({ children, ...env }) => {
  const sidePanel = env.windowType === WindowType.SidePanel;
  const confirmWindow = env.confirmWindow ?? false;
  const optionalValue = useMemo(() => ({ sidePanel, confirmWindow }), [confirmWindow, sidePanel]);
  return createElement(
    OptionalAppEnvContext.Provider,
    { value: optionalValue },
    createElement(BaseAppEnvProvider, env, children)
  );
};

async function prepareChromeSidebarClose() {
  const panel = typeof chrome === 'undefined' ? undefined : chrome.sidePanel;
  if (!panel || !('close' in panel) || typeof panel.close !== 'function') return undefined;
  const close = panel.close as (options: { windowId: number }) => Promise<void>;

  try {
    // Tab activation can change focus, so identify this panel's window before it.
    const { id } = await chrome.windows.getCurrent();
    return id === undefined ? undefined : () => close.call(panel, { windowId: id });
  } catch {
    // Without an initiating window, do not target a different panel.
    return undefined;
  }
}

export const OpenInFullPage: FC = () => {
  const appEnv = useAppEnv();

  useLayoutEffect(() => {
    // Only handle full page navigation in extension context
    if (!isExtension()) {
      return;
    }

    (async () => {
      try {
        const browser = await getBrowser();
        const urls = await onboardingUrls();
        const tabs = await browser.tabs.query({});
        const onboardingTab = tabs.find((t: Tabs.Tab) => t.url && urls.includes(t.url));
        const closeSidebar = appEnv.sidePanel ? await prepareChromeSidebarClose() : undefined;
        if (onboardingTab?.id) {
          await browser.tabs.update(onboardingTab.id, { active: true });
        } else {
          await openInFullPage();
        }
        if (closeSidebar) {
          await closeSidebar();
        } else if (appEnv.compact) {
          window.close();
        }
      } catch (err) {
        console.error('OpenInFullPage error:', err);
      }
    })();
  }, [appEnv.compact, appEnv.sidePanel]);

  return null;
};

export const onboardingUrls = async () => {
  if (!isExtension()) {
    return [];
  }

  const browser = await getBrowser();
  const hashes = [
    '',
    '/',
    '/#mainnet-access',
    '/#network-notice',
    '/#select-wallet-type',
    '/#choose-protection',
    '/#setup-biometric',
    '/#setup-passcode',
    '/#guardian-intro',
    '/#meet-guardian',
    '/#choose-guardian',
    '/#reused-phrase',
    '/#select-import-type',
    '/#import-from-seed',
    '/#import-from-key',
    '/#import-from-file',
    '/#import-select-recovery-method',
    '/#backup-seed-phrase',
    '/#verify-seed-phrase',
    '/#create-password',
    '/#confirmation'
  ];

  const urls = hashes.map(hash => {
    return browser.runtime.getURL(createUrl('fullpage.html', '', hash));
  });

  return urls;
};

export async function openCommandHome(source: WindowType.Popup | WindowType.SidePanel): Promise<void> {
  if (!isExtension()) return;
  const chromePanel = typeof chrome === 'undefined' ? undefined : chrome.sidePanel;
  const closeChromePanel = source === WindowType.SidePanel ? await prepareChromeSidebarClose() : undefined;
  const browser = await getBrowser();
  await browser.tabs.create({ url: browser.runtime.getURL('fullpage.html#/'), active: true });
  if (source === WindowType.Popup) {
    window.close();
  } else {
    try {
      if (chromePanel) {
        await closeChromePanel?.();
      } else {
        await browser.sidebarAction?.close?.();
      }
    } catch {
      // The new tab is already open; failure to close the old panel is harmless.
    }
  }
}

export async function openInFullPage() {
  // Only extension can open new tabs
  if (!isExtension()) {
    return;
  }

  const browser = await getBrowser();
  const { search, hash } = window.location;
  const url = createUrl('fullpage.html', search, hash);
  await browser.tabs.create({
    url: browser.runtime.getURL(url)
  });
}

/** Opens a web page in a new browser tab. Unlike `window.open`, the page gets no `opener` back to the wallet. */
export async function openUrlInNewTab(url: string) {
  const browser = await getBrowser();
  await browser.tabs.create({ url });
}

/** Reloads this page. Its own function because jsdom's `location.reload` cannot be replaced, so tests replace this. */
/* c8 ignore next 3 -- jsdom cannot observe a reload */
export function reloadPage(): void {
  window.location.reload();
}
