import { FC } from 'react';

import { edgeSwipeOwnsGesture } from 'lib/mobile/back-handler';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isIOS } from 'lib/platform';
import { selectIsLocked, useWalletStore } from 'lib/store';
import { goBack, HistoryAction, navigate, useLocation } from 'lib/woozie';

import { RECOVER_FUNDS_PATH } from './pages/recover-funds-paths';

// Tab root pages that should return to home on hardware back (plus nested /browser/* routes).
const TAB_ROOTS = new Set(['/me', '/markets', '/perps', '/predictions', '/browser']);

const COLD_FALLBACK_PARENTS: ReadonlyArray<readonly [prefix: string, parent: string]> = [
  [`${RECOVER_FUNDS_PATH}/`, RECOVER_FUNDS_PATH],
  ['/markets/', '/markets'],
  ['/predictions/recovery', '/settings/advanced'],
  ['/predictions/', '/markets/predictions'],
  ['/perps/recovery', '/settings/advanced'],
  ['/perps/', '/markets/perps'],
  ['/activity/', '/history'],
  ['/history-details/', '/history']
];

/**
 * Where back goes from a cold-opened subpage so deep-linked subpages fall back to their section root.
 */
function coldFallbackParent(pathname: string): string | undefined {
  for (const [prefix, parent] of COLD_FALLBACK_PARENTS) {
    if (prefix.endsWith('/') ? pathname.startsWith(prefix) : pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return parent;
    }
  }
  if (
    pathname === '/settings' ||
    pathname.startsWith('/settings/') ||
    pathname === '/me/badges' ||
    pathname === '/rewards' ||
    pathname.startsWith('/rewards/')
  ) {
    return '/me';
  }
  return undefined;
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
  const { pathname, search, historyPosition } = useLocation();

  const inHome = pathname === '/';
  const fallbackParent =
    pathname.startsWith('/token-detail/') && new URLSearchParams(search).get('from') === 'markets'
      ? '/markets'
      : coldFallbackParent(pathname);
  const isTabPage = TAB_ROOTS.has(pathname) || pathname.startsWith('/browser/');

  useMobileBackHandler(
    source => {
      if (isIOS() && selectIsLocked(useWalletStore.getState())) return true;
      if (source === 'edge_swipe' && edgeSwipeOwnsGesture()) return true;

      // Nested section subpages pop history when pushed, or return to their parent root on cold open.
      if (fallbackParent) {
        if (historyPosition > 0) {
          goBack();
        } else {
          navigate(fallbackParent, HistoryAction.Replace);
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
    },
    [pathname, historyPosition, inHome, fallbackParent, isTabPage],
    { tier: 'root' }
  );

  return null;
};
