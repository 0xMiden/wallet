import { Capacitor, registerPlugin } from '@capacitor/core';

import { isRemoteAlertsEligible, sharedAlertsApiClient } from 'lib/alerts/api-client';
import { useAlertsStore } from 'lib/alerts/store';
import { getDesktopNotificationPermission, requestDesktopNotificationPermission } from 'lib/desktop/notifications';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import {
  type PushAlertsPluginContract,
  registerForMobilePushToken,
  requestNotificationPermission
} from 'lib/mobile/native-notifications';
import { isDesktop, isExtension, isMobile } from 'lib/platform';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useWalletStore } from 'lib/store';

export type AlertPermissionStatus = 'granted' | 'denied' | 'prompt' | 'unsupported';

function getPushAlertsPlugin(): PushAlertsPluginContract | null {
  try {
    if (!Capacitor.isNativePlatform()) return null;
    return registerPlugin<PushAlertsPluginContract>('PushAlerts');
  } catch {
    return null;
  }
}

export async function getAlertNotificationPermission(): Promise<AlertPermissionStatus> {
  try {
    if (isDesktop()) {
      return await getDesktopNotificationPermission();
    }

    if (isMobile()) {
      const plugin = getPushAlertsPlugin();
      if (!plugin) return 'unsupported';
      const status = await plugin.checkPermissions();
      const raw = status?.display;
      if (raw === 'granted' || raw === 'denied' || raw === 'prompt') {
        return raw;
      }
      return 'prompt';
    }

    if (isExtension()) {
      const chromeGlobal = (globalThis as { chrome?: typeof chrome }).chrome;
      if (chromeGlobal?.notifications?.getPermissionLevel) {
        return await new Promise<AlertPermissionStatus>(resolve => {
          try {
            chromeGlobal.notifications.getPermissionLevel(level => {
              if (chromeGlobal.runtime?.lastError) {
                resolve('granted');
                return;
              }
              resolve(level === 'denied' ? 'denied' : 'granted');
            });
          } catch {
            resolve('granted');
          }
        });
      }
      if (typeof Notification !== 'undefined') {
        if (Notification.permission === 'granted') return 'granted';
        if (Notification.permission === 'denied') return 'denied';
        return 'prompt';
      }
      return 'granted';
    }

    if (typeof Notification !== 'undefined') {
      if (Notification.permission === 'granted') return 'granted';
      if (Notification.permission === 'denied') return 'denied';
      return 'prompt';
    }

    return 'unsupported';
  } catch {
    return 'unsupported';
  }
}

/**
 * Explicitly requests OS notification permission in response to a user gesture.
 * Never call automatically on boot. If granted while remote push opt-in is eligible,
 * triggers mobile push token registration immediately.
 */
export async function requestAlertNotificationPermission(
  remoteConfig?: BridgeConfigSnapshot | null
): Promise<AlertPermissionStatus> {
  try {
    if (isDesktop()) {
      return await requestDesktopNotificationPermission();
    }

    if (isMobile()) {
      const granted = await requestNotificationPermission();
      if (granted) {
        const prefs = useAlertsStore.getState().preferences;
        const platform = detectPerpsPlatform();
        if (
          isRemoteAlertsEligible({
            remoteConfig,
            preferences: prefs,
            platform
          })
        ) {
          void registerForMobilePushToken()
            .then(tokenRes => {
              const token = tokenRes.token?.trim();
              if (!token) return undefined;
              const liveSnapshot = getBridgeConfigSnapshot();
              const freshPrefs = useAlertsStore.getState().preferences;
              const accountPublicKey = useWalletStore.getState().currentAccount?.publicKey;
              const network = getEffectiveNetworkName();
              if (
                !accountPublicKey ||
                !isRemoteAlertsEligible({ remoteConfig: liveSnapshot, preferences: freshPrefs, platform })
              ) {
                return undefined;
              }
              return sharedAlertsApiClient.registerDevice(
                {
                  remoteConfig: liveSnapshot,
                  preferences: freshPrefs,
                  platform,
                  resolveCurrentPreferences: () => useAlertsStore.getState().preferences,
                  resolveCurrentRemoteConfig: getBridgeConfigSnapshot,
                  isCurrentWalletScope: () =>
                    useWalletStore.getState().currentAccount?.publicKey === accountPublicKey &&
                    getEffectiveNetworkName() === network
                },
                {
                  platform,
                  pushToken: token,
                  privacyMode: freshPrefs.privacyMode,
                  quietHours: freshPrefs.quietHours,
                  accountPublicKey,
                  network
                }
              );
            })
            .catch(() => undefined);
        }
        return 'granted';
      }
      return await getAlertNotificationPermission();
    }

    if (isExtension()) {
      const current = await getAlertNotificationPermission();
      if (current === 'granted') return 'granted';
      if (typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
        const res = await Notification.requestPermission();
        return res === 'granted' ? 'granted' : res === 'denied' ? 'denied' : 'prompt';
      }
      return current;
    }

    if (typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
      const res = await Notification.requestPermission();
      return res === 'granted' ? 'granted' : res === 'denied' ? 'denied' : 'prompt';
    }

    return 'unsupported';
  } catch {
    return 'denied';
  }
}
