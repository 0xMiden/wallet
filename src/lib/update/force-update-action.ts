import { useEffect, useRef, useState } from 'react';

import { isAndroid, isExtension, isIOS } from 'lib/platform';

import { CHROME_UPDATE_AVAILABLE_MESSAGE } from './events';
import { getE2EUpdateInjection, isRecord } from './guards';
import { getNativeUpdateAvailabilityPlugin } from './native-plugin';

export type ForceUpdatePlatform = 'android' | 'ios' | 'chrome';

export interface ForceUpdateAction {
  platform: ForceUpdatePlatform;
  labelKey: string;
  run: () => Promise<void>;
}

const actionLabelKey = (platform: ForceUpdatePlatform): string => {
  switch (platform) {
    case 'android':
      return 'forceUpdateActionAndroid';
    case 'ios':
      return 'updateNotificationActionIos';
    case 'chrome':
      return 'updateNotificationActionChrome';
  }
};

export const isChromeForceUpdatePlatform = (): boolean => isExtension() && process.env.TARGET_BROWSER === 'chrome';

function resolveSyncForceUpdateAction(): { handled: boolean; action: ForceUpdateAction | null } {
  const injected = getE2EUpdateInjection();
  if (injected) {
    if (injected.platform === 'desktop') return { handled: true, action: null };
    const platform = injected.platform;
    return {
      handled: true,
      action: {
        platform,
        labelKey: actionLabelKey(platform),
        run: async () => {
          window.dispatchEvent(new CustomEvent('miden:e2e-update-action', { detail: { platform, forced: true } }));
        }
      }
    };
  }

  if (isAndroid()) {
    return {
      handled: true,
      action: {
        platform: 'android',
        labelKey: actionLabelKey('android'),
        run: async () => {
          await getNativeUpdateAvailabilityPlugin().openPlayStore();
        }
      }
    };
  }

  if (isIOS()) {
    return {
      handled: true,
      action: {
        platform: 'ios',
        labelKey: actionLabelKey('ios'),
        run: async () => {
          await getNativeUpdateAvailabilityPlugin().openAppStore();
        }
      }
    };
  }

  if (!isChromeForceUpdatePlatform()) {
    return { handled: true, action: null };
  }

  return { handled: false, action: null };
}

export async function resolveForceUpdateAction(): Promise<ForceUpdateAction | null> {
  const sync = resolveSyncForceUpdateAction();
  if (sync.handled) return sync.action;

  const { ChromeUpdateAdapter } = await import('./chrome');
  const availability = await new ChromeUpdateAdapter().check();
  if (availability.status !== 'available') return null;

  return {
    platform: 'chrome',
    labelKey: actionLabelKey('chrome'),
    run: availability.action
  };
}

export function useForceUpdateAction(enabled: boolean): ForceUpdateAction | null {
  const [action, setAction] = useState<ForceUpdateAction | null>(() =>
    enabled ? resolveSyncForceUpdateAction().action : null
  );
  const checkIdRef = useRef(0);

  useEffect(() => {
    const checkId = ++checkIdRef.current;
    if (!enabled) {
      setAction(null);
      return;
    }

    const sync = resolveSyncForceUpdateAction();
    if (sync.handled) {
      setAction(sync.action);
      return;
    }

    let cancelled = false;
    let removeListeners: (() => void) | undefined;

    const refresh = () => {
      const runId = ++checkIdRef.current;
      void resolveForceUpdateAction()
        .then(next => {
          if (!cancelled && checkIdRef.current === runId) {
            setAction(next);
          }
        })
        .catch(() => {
          if (!cancelled && checkIdRef.current === runId) {
            setAction(null);
          }
        });
    };

    void (async () => {
      const [{ default: browser }, { CHROME_UPDATE_STORAGE_KEY }] = await Promise.all([
        import('webextension-polyfill'),
        import('./chrome')
      ]);
      if (cancelled || checkIdRef.current !== checkId) return;

      const onMessage = (message: unknown) => {
        if (isRecord(message) && message.type === CHROME_UPDATE_AVAILABLE_MESSAGE) {
          refresh();
        }
      };
      const onStorageChanged = (changes: Record<string, unknown>, areaName: string) => {
        if (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, CHROME_UPDATE_STORAGE_KEY)) {
          refresh();
        }
      };

      browser.runtime?.onMessage?.addListener?.(onMessage);
      browser.storage?.onChanged?.addListener?.(onStorageChanged);
      removeListeners = () => {
        browser.runtime?.onMessage?.removeListener?.(onMessage);
        browser.storage?.onChanged?.removeListener?.(onStorageChanged);
      };

      refresh();
    })();

    return () => {
      cancelled = true;
      checkIdRef.current += 1;
      removeListeners?.();
    };
  }, [enabled]);

  return action;
}

/**
 * Ask Chrome to check the Web Store immediately when a hard breakpoint blocks
 * a normal Web Store install so the update is ready by the time the user restarts.
 */
export async function hintChromeForceUpdate(): Promise<void> {
  if (!isChromeForceUpdatePlatform()) return;
  try {
    const [{ default: browser }, { isChromeNormalInstall }] = await Promise.all([
      import('webextension-polyfill'),
      import('./chrome')
    ]);
    if (!(await isChromeNormalInstall())) return;
    const runtime = browser.runtime as unknown as { requestUpdateCheck?: () => Promise<unknown> };
    await runtime.requestUpdateCheck?.();
  } catch {
    // Chrome throttling or extension teardown leaves availability unchanged.
  }
}
