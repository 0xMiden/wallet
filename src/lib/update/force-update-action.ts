import { useEffect, useRef, useState } from 'react';

import { isAndroid, isExtension, isIOS } from 'lib/platform';

import { getE2EUpdateInjection } from './guards';
import { getNativeUpdateAvailabilityPlugin } from './native-plugin';

type ForceUpdatePlatform = 'android' | 'ios' | 'chrome';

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

const isChromeForceUpdatePlatform = (): boolean => isExtension() && process.env.TARGET_BROWSER === 'chrome';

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

/**
 * Resolves the forced-update CTA for the current platform and, when blocked on
 * Chrome, requests an immediate Web Store check and subscribes to staged
 * update availability until the user restarts.
 */
export function useForceUpdateAction(enabled: boolean): ForceUpdateAction | null {
  const sync = enabled ? resolveSyncForceUpdateAction() : { handled: true, action: null };
  const shouldResolveChrome = enabled && !sync.handled;
  const [asyncAction, setAsyncAction] = useState<ForceUpdateAction | null>(null);
  const checkIdRef = useRef(0);

  useEffect(() => {
    const checkId = ++checkIdRef.current;
    if (!shouldResolveChrome) {
      setAsyncAction(null);
      return;
    }

    let cancelled = false;
    let removeListeners: (() => void) | undefined;

    void (async () => {
      try {
        const { ChromeUpdateAdapter, requestChromeUpdateCheck, subscribeChromeUpdateEvents } = await import('./chrome');
        if (cancelled || checkIdRef.current !== checkId) return;

        const refresh = () => {
          const runId = ++checkIdRef.current;
          void new ChromeUpdateAdapter()
            .check()
            .then(availability => {
              if (!cancelled && checkIdRef.current === runId) {
                setAsyncAction(
                  availability.status === 'available'
                    ? { platform: 'chrome', labelKey: actionLabelKey('chrome'), run: availability.action }
                    : null
                );
              }
            })
            .catch(() => {
              if (!cancelled && checkIdRef.current === runId) {
                setAsyncAction(null);
              }
            });
        };

        removeListeners = subscribeChromeUpdateEvents(refresh, { includeStorageChanges: true });
        void requestChromeUpdateCheck();
        refresh();
      } catch {
        if (!cancelled && checkIdRef.current === checkId) {
          setAsyncAction(null);
        }
      }
    })();

    return () => {
      cancelled = true;
      checkIdRef.current += 1;
      removeListeners?.();
    };
  }, [shouldResolveChrome]);

  return sync.handled ? sync.action : asyncAction;
}
