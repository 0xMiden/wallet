import { FC } from 'react';

import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isIOS } from 'lib/platform';
import { selectIsLocked, useWalletStore } from 'lib/store';
import { goBack, HistoryAction, navigate, useLocation } from 'lib/woozie';

import { RECOVER_FUNDS_PATH } from './pages/recover-funds-paths';

// Tab pages that should go to home on back (when no history)
const TAB_PAGES = ['/browser'];

const COLD_BACK_PARENTS: ReadonlyArray<readonly [prefix: string, parent: string]> = [
  ['/predictions/', '/predictions'],
  ['/activity/', '/history'],
  ['/history-details/', '/history'],
  [`${RECOVER_FUNDS_PATH}/`, RECOVER_FUNDS_PATH]
];

/**
 * Where back goes from a cold-opened subpage so deep-linked subpages fall back to their section root.
 */
function coldBackPath(pathname: string): string {
  return COLD_BACK_PARENTS.find(([prefix]) => pathname.startsWith(prefix))?.[1] ?? '/me';
}

/**
 * Bridges hardware back button/gesture with Woozie navigation.
 *
 * This is the lowest-priority back handler (registered first, called last).
 * Higher-priority handlers (dialogs, Navigator flows, onboarding) can intercept first.
 *
 * Behavior:
 * - Settings subpage (/settings/xxx): pop one entry, or land on /me when
 *   the page was opened cold — these are real routes now and can nest, so
 *   jumping straight to the list would skip the page the chevron goes back to
 * - Me's pushed pages: pop one entry, or land on Me when opened cold
 * - Tab pages (Me, browser, perps, predictions root): go to home
 * - If historyPosition > 0: go back in history
 * - Other pages with no history: go to home
 * - Home with no history: return false (let system handle - minimize on Android)
 */
export const MobileBackBridge: FC = () => {
  const { pathname, historyPosition } = useLocation();

  const inHome = pathname === '/';
  const isProfileSubpage = pathname === '/settings' || pathname === '/me/badges';
  const isSettingsSubpage = pathname.startsWith('/settings/') && !isProfileSubpage;
  const isColdFallbackSubpage =
    isProfileSubpage ||
    isSettingsSubpage ||
    COLD_BACK_PARENTS.some(([prefix]) => prefix !== `${RECOVER_FUNDS_PATH}/` && pathname.startsWith(prefix));
  const isTabPage =
    pathname === '/me' ||
    pathname === '/perps' ||
    pathname === '/predictions' ||
    TAB_PAGES.some(tab => pathname === tab || pathname.startsWith(tab + '/'));

  useMobileBackHandler(() => {
    if (isIOS() && selectIsLocked(useWalletStore.getState())) return true;

    // Nested section subpages pop history when pushed, or return to their parent root on cold open.
    if (isColdFallbackSubpage) {
      if (historyPosition > 0) {
        goBack();
      } else {
        navigate(coldBackPath(pathname), HistoryAction.Replace);
      }
      return true;
    }

    // Tab pages (Me, browser, perps, predictions) -> go to home
    if (isTabPage) {
      navigate('/', HistoryAction.Replace);
      return true;
    }

    // If there's history, go back
    if (historyPosition > 0) {
      goBack();
      return true;
    }

    // No history - if not on home, go to home
    if (!inHome) {
      navigate('/', HistoryAction.Replace);
      return true;
    }

    // On home with no history - let system handle (minimize on Android)
    return false;
  }, [pathname, historyPosition, inHome, isColdFallbackSubpage, isTabPage]);

  return null;
};
