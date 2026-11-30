import { isAndroid, isExtension, isIOS } from 'lib/platform';

import { getE2EUpdateInjection } from './guards';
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

export function resolveForceUpdateAction(): ForceUpdateAction | null {
  const injected = getE2EUpdateInjection();
  if (injected) {
    if (injected.platform === 'desktop') return null;
    const platform = injected.platform;
    return {
      platform,
      labelKey: actionLabelKey(platform),
      run: async () => {
        window.dispatchEvent(new CustomEvent('miden:e2e-update-action', { detail: { platform, forced: true } }));
      }
    };
  }

  if (isAndroid()) {
    return {
      platform: 'android',
      labelKey: actionLabelKey('android'),
      run: async () => {
        await getNativeUpdateAvailabilityPlugin().openPlayStore();
      }
    };
  }

  if (isIOS()) {
    return {
      platform: 'ios',
      labelKey: actionLabelKey('ios'),
      run: async () => {
        await getNativeUpdateAvailabilityPlugin().openAppStore();
      }
    };
  }

  if (isExtension() && process.env.TARGET_BROWSER === 'chrome') {
    return {
      platform: 'chrome',
      labelKey: actionLabelKey('chrome'),
      run: async () => {
        const browser = await import('webextension-polyfill').then(module => module.default);
        browser.runtime.reload();
      }
    };
  }

  return null;
}

/**
 * Ask Chrome to check the Web Store immediately when a hard breakpoint blocks
 * the extension so the update is ready by the time the user restarts.
 */
export async function hintChromeForceUpdate(): Promise<void> {
  if (!isExtension() || process.env.TARGET_BROWSER !== 'chrome') return;
  try {
    const browser = await import('webextension-polyfill').then(module => module.default);
    const runtime = browser.runtime as unknown as { requestUpdateCheck?: () => Promise<unknown> };
    await runtime.requestUpdateCheck?.();
  } catch {
    // Chrome throttling or extension teardown leaves availability unchanged.
  }
}
