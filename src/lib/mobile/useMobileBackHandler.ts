import { useEffect } from 'react';

import { usePageActive } from 'app/layouts/page-active';
import { isMobile } from 'lib/platform';

import { type BackHandler, type BackHandlerOptions, registerMobileBackHandler } from './back-handler';

/**
 * React hook to register a mobile back button handler.
 *
 * The handler is automatically registered on mount and unregistered on unmount.
 * Handlers are called in reverse order (most recently registered first), and
 * overlay handlers before page handlers. A retained page that is off screen registers none.
 *
 * @param handler - Function that returns true if it handled the back press
 * @param deps - Dependency array (like useEffect)
 * @param options - `{ overlay: true }` for UI rendered outside the routed page's tree; a sheet on the
 *   shared Drawer or a popover that closes itself is registered there by the Drawer or
 *   `useCloseOnBack`; read at registration
 *
 * @example
 * ```typescript
 * useMobileBackHandler(() => {
 *   if (cardStack.length > 1) {
 *     goBack();
 *     return true; // Consumed
 *   }
 *   return false; // Pass to next handler
 * }, [cardStack.length, goBack]);
 * ```
 */
export function useMobileBackHandler(
  handler: BackHandler,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deps: any[],
  options?: BackHandlerOptions
): void {
  const overlay = options?.overlay === true;
  const tier = options?.tier;
  // A retained page that is off screen (a hidden tab, a page a slide page covers, or a Home page not shown) registers
  // nothing, so the page on screen always gets the press; a page coming back on screen registers again, on top, as a
  // tab switch does for the Home page it shows.
  const onScreen = usePageActive();
  useEffect(() => {
    if (!isMobile() || !onScreen) {
      return;
    }

    const unregister = registerMobileBackHandler(handler, tier !== undefined ? { overlay, tier } : { overlay });
    return unregister;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, onScreen, overlay, tier]);
}
