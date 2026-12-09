import { FC, useEffect } from 'react';

import { useAlertsCoordinator } from 'lib/alerts/useAlertsCoordinator';
import { initDesktopAlertsBridge } from 'lib/desktop/notifications';
import { initNativeNotifications, markMobileNavigationReady } from 'lib/mobile/native-notifications';
import { isDesktop, isMobile } from 'lib/platform';

/**
 * Unconditionally mounted bridge connecting the alerts coordinator, platform notification
 * action listeners (Desktop Tauri & Capacitor iOS/Android), and cold-start navigation readiness.
 */
export const AlertsRuntimeBridge: FC = () => {
  useAlertsCoordinator();

  useEffect(() => {
    if (isDesktop()) {
      void initDesktopAlertsBridge().catch(() => undefined);
    } else if (isMobile()) {
      markMobileNavigationReady();
      void initNativeNotifications().catch(() => undefined);
    }
  }, []);

  return null;
};
