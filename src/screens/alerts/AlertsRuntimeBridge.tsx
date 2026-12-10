import { FC, useEffect } from 'react';

import { useAlertsCoordinator } from 'lib/alerts/useAlertsCoordinator';
import { initDesktopAlertsBridge } from 'lib/desktop/notifications';
import { registerExtensionAlertsBridge } from 'lib/extension/alerts-poller';
import { initNativeNotifications, markMobileNavigationReady } from 'lib/mobile/native-notifications';
import { isDesktop, isExtension, isMobile } from 'lib/platform';

/**
 * Unconditionally mounted bridge connecting the alerts coordinator, platform notification
 * action listeners (Desktop Tauri, Extension chrome.notifications, & Capacitor iOS/Android),
 * and cold-start navigation readiness.
 */
export const AlertsRuntimeBridge: FC = () => {
  useAlertsCoordinator();

  useEffect(() => {
    if (isDesktop()) {
      void initDesktopAlertsBridge().catch(() => undefined);
    } else if (isMobile()) {
      markMobileNavigationReady();
      void initNativeNotifications().catch(() => undefined);
    } else if (isExtension()) {
      registerExtensionAlertsBridge();
    }
  }, []);

  return null;
};
