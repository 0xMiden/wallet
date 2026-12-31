import { App } from '@capacitor/app';

import { backgroundLockPending } from 'lib/lock-up/background-lock';
import { isAndroid, isIOS, isMobile } from 'lib/platform';

/**
 * Mobile back button handler system.
 *
 * Handles hardware back button and swipe-back gestures on both Android and iOS.
 * Overlay handlers run before page handlers, so a page that re-registers while an
 * overlay is open cannot take the press from it. They are for UI rendered outside the
 * routed page's React tree (app-level dialogs and gates, provider modals, the router's
 * banner sheet) and for a sheet or popover that closes itself (it returns false while
 * closed): every sheet on the shared `Drawer` does this for itself, and `Popover` uses
 * `useCloseOnBack`. A sheet its host's page handler closes passes `closeOnBack={false}`
 * to the Drawer and stays in the page tier.
 * Within each tier the last registered runs first.
 * If a handler returns true, it consumed the event and no other handlers are called.
 * If no handler consumes the event: Android minimizes app, iOS does nothing.
 */

/** How far from the left edge a touch may start and still count as a back swipe. */
export const EDGE_SWIPE_START_PX = 24;

export type BackHandler = (source?: 'edge_swipe') => boolean | void;

export type BackHandlerTier = 'overlay' | 'page' | 'pageFallback' | 'root';

export interface BackHandlerOptions {
  /**
   * Runs before every page handler: for UI outside the routed page's tree, or a sheet or popover that
   * closes itself (returning false while closed; the shared Drawer and `useCloseOnBack` do this).
   */
  overlay?: boolean;
  /**
   * Priority tier (`overlay -> page -> pageFallback -> root`). Defaults to `'page'` (or `'overlay'`
   * when `overlay: true`).
   */
  tier?: BackHandlerTier;
}

const overlayHandlers: BackHandler[] = [];
const handlers: BackHandler[] = [];
const pageFallbackHandlers: BackHandler[] = [];
const rootHandlers: BackHandler[] = [];
let initialized = false;

/** How long after a swipe lets go that iOS's own late back still belongs to it, in ms. */
const RELEASE_GRACE_MS = 500;
// True from the moment a swipe goes sideways until it has settled, and briefly after.
let swipeHeld = false;
let swipeReleasedAt = -Infinity;

export function holdEdgeSwipe(): void {
  swipeHeld = true;
}

export function releaseEdgeSwipe(): void {
  swipeHeld = false;
  swipeReleasedAt = performance.now();
}

/**
 * True while an edge swipe driven in JS is under the finger or settling. The native edge
 * recognizer (`AppViewController`) also sends a back as the finger lifts; back handlers take that
 * one and do nothing while this is true, since the swipe goes back itself. Without the check that
 * back navigated at once and the page jumped instead of following the finger.
 */
export function edgeSwipeOwnsGesture(): boolean {
  return swipeHeld || performance.now() - swipeReleasedAt < RELEASE_GRACE_MS;
}

/** Tests only: forget a swipe an earlier test left inside its grace window. */
export function _resetEdgeSwipeOwnershipForTest(): void {
  swipeHeld = false;
  swipeReleasedAt = -Infinity;
}

function handlersForTier(options: BackHandlerOptions): BackHandler[] {
  const tier: BackHandlerTier = options.overlay ? 'overlay' : (options.tier ?? 'page');
  switch (tier) {
    case 'overlay':
      return overlayHandlers;
    case 'pageFallback':
      return pageFallbackHandlers;
    case 'root':
      return rootHandlers;
    case 'page':
    default:
      return handlers;
  }
}

/**
 * Offer a back to the handlers: overlays, pages, page fallbacks, then root, the most recently registered first within
 * each tier. Returns whether one took it. The native listener calls this, as does a page swiped down.
 */
export function runMobileBack(source?: 'edge_swipe'): boolean {
  if (!isAndroid() && backgroundLockPending.get()) return false;
  for (const tier of [overlayHandlers, handlers, pageFallbackHandlers, rootHandlers]) {
    for (let i = tier.length - 1; i >= 0; i--) {
      const handler = tier[i];
      /* c8 ignore next -- defensive guard for sparse array, mobile-only */ if (!handler) continue;
      const result = tier !== overlayHandlers && source ? handler(source) : handler();
      if (result === true) return true;
    }
    if (tier === overlayHandlers && source === 'edge_swipe' && edgeSwipeOwnsGesture()) return true;
  }
  return false;
}

/** Whether the page on screen takes a back itself, for a step inside it or work in flight. */
export function pageTakesBack(): boolean {
  return handlers.length > 0;
}

/**
 * Initialize the mobile back button listener.
 * Call once at app start (in mobile-app.tsx).
 */
export async function initMobileBackHandler(): Promise<void> {
  if (!isMobile() || initialized) {
    return;
  }

  initialized = true;

  await App.addListener('backButton', event => {
    const android = isAndroid();
    if (!android && backgroundLockPending.get()) return;

    const source =
      !android &&
      typeof event === 'object' &&
      event !== null &&
      'source' in event &&
      event.source === 'edge_swipe' &&
      isIOS()
        ? 'edge_swipe'
        : undefined;

    if (runMobileBack(source)) return;

    // No handler consumed the event
    if (android) {
      // On Android, minimize the app (go to home screen)
      App.minimizeApp();
    }
  });
}

/**
 * Register a back handler. Returns a function to unregister.
 *
 * @param handler - Function that returns true if it handled the back press
 * @param options - `{ overlay: true }` for UI rendered outside the routed page's tree, or for a
 *   sheet or popover that closes itself (returning false while closed; the Drawer and
 *   `useCloseOnBack` register it)
 * @returns Unregister function
 *
 * @example
 * ```typescript
 * // A sheet this page renders and closes (its Drawer passes closeOnBack={false}); UI
 * // outside the page tree would pass { overlay: true }.
 * useEffect(() => {
 *   const unregister = registerMobileBackHandler(() => {
 *     if (sheetOpen) {
 *       closeSheet();
 *       return true; // Consumed
 *     }
 *     return false; // Pass to next handler
 *   });
 *   return unregister;
 * }, [sheetOpen]);
 * ```
 */
export function registerMobileBackHandler(handler: BackHandler, options: BackHandlerOptions = {}): () => void {
  const tier = handlersForTier(options);
  tier.push(handler);

  return () => {
    const index = tier.indexOf(handler);
    if (index !== -1) {
      tier.splice(index, 1);
    }
  };
}
