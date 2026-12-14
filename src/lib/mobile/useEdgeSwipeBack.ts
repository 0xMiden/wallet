import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode
} from 'react';

import { useReducedMotion } from 'framer-motion';

import { usePageActive } from 'app/layouts/page-active';
import { handOffSwipeBack } from 'app/layouts/swipe-back-handoff';
import { durations, easings, pageSlideDim } from 'lib/animation';
import { isIOS } from 'lib/platform';
import { selectIsLocked, useWalletStore } from 'lib/store';

import type { BackHandlerTier } from './back-handler';
import { useMobileBackHandler } from './useMobileBackHandler';

/** How far from the left edge a touch may start and still count as a back swipe. */
export const EDGE_SWIPE_START_PX = 24;
/** Travel before the gesture picks an axis, so a scroll that starts at the edge stays a scroll. */
const AXIS_LOCK_PX = 8;
/** The page beneath rests this far left (`pageSlideParallax`, -24%) while it is covered. */
const COVERED_OFFSET = 0.24;
/** How far ahead a release is projected along its velocity, in ms (UIKit's deceleration feel). */
const PROJECTION_MS = 200;
/** The quickest a committed or cancelled swipe finishes, in seconds: never a snap. */
const MIN_SETTLE_S = 0.12;
/** How far a swipe with no page beneath to drag (a cold open, reduced motion) must travel to go back. */
const FALLBACK_BACK_PX = 60;
/** Only movement this recent counts towards the release velocity, in ms. */
const VELOCITY_WINDOW_MS = 100;

const sheetCurve = `cubic-bezier(${easings.sheet.join(',')})`;

/** How long after a swipe lets go that iOS's own late back still belongs to it, in ms. */
const RELEASE_GRACE_MS = 500;
// True from the moment a swipe goes sideways until it has settled, and briefly after.
let swipeHeld = false;
let swipeReleasedAt = -Infinity;
const holdSwipe = () => {
  swipeHeld = true;
};
const releaseSwipe = () => {
  swipeHeld = false;
  swipeReleasedAt = performance.now();
};

/**
 * True while an edge swipe this hook drives is under the finger or settling. The native edge
 * recognizer (`AppViewController`) also sends a back as the finger lifts; a page's back handler takes
 * that one and does nothing while this is true, since the swipe goes back itself. Without the check
 * that back navigated at once and the page jumped instead of following the finger.
 */
export function edgeSwipeOwnsGesture(): boolean {
  return swipeHeld || performance.now() - swipeReleasedAt < RELEASE_GRACE_MS;
}

/** Tests only: forget a swipe an earlier test left inside its grace window. */
export function _resetEdgeSwipeOwnershipForTest(): void {
  swipeHeld = false;
  swipeReleasedAt = -Infinity;
}

interface Layers {
  page: HTMLElement;
  covered: HTMLElement;
  dim: HTMLElement | null;
  width: number;
  restore: { page: string; covered: string; dim: string };
}

// The routed layer on screen that a touch landed in. A portaled drawer or popover is in none.
function pageLayerOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('[data-page-layer]:not([aria-hidden])') : null;
}

function touchById(touches: TouchList, id: number): Touch | undefined {
  return Array.from(touches).find(touch => touch.identifier === id);
}

// The routed layer this page is drawn in, and the one it covers (the stack keeps the page beneath
// mounted, inert, as the layer just before it). No page beneath means there is nothing to reveal.
function findLayers(target: EventTarget | null): Layers | null {
  const page = pageLayerOf(target);
  let covered = page?.previousElementSibling ?? null;
  while (covered && !(covered instanceof HTMLElement && covered.matches('[data-page-layer][aria-hidden]'))) {
    covered = covered.previousElementSibling;
  }
  if (!page || !(covered instanceof HTMLElement)) return null;
  const dim = covered.lastElementChild instanceof HTMLElement ? covered.lastElementChild : null;
  return {
    page,
    covered,
    dim,
    width: page.getBoundingClientRect().width,
    restore: { page: page.style.transform, covered: covered.style.transform, dim: dim?.style.opacity ?? '' }
  };
}

function place(layers: Layers, x: number) {
  const progress = layers.width > 0 ? x / layers.width : 0;
  layers.page.style.transform = `translateX(${x}px)`;
  layers.covered.style.transform = `translateX(${-COVERED_OFFSET * layers.width * (1 - progress)}px)`;
  if (layers.dim) layers.dim.style.opacity = String(pageSlideDim * (1 - progress));
}

function restoreStyles(layers: Layers) {
  layers.page.style.transform = layers.restore.page;
  layers.covered.style.transform = layers.restore.covered;
  if (layers.dim) layers.dim.style.opacity = layers.restore.dim;
}

// Time left for the rest of the travel: the speed the finger had, but no slower than the push and
// no quicker than MIN_SETTLE_S.
function settleSeconds(distance: number, velocity: number, width: number): number {
  const pushSpeed = width / (durations.page * 1000);
  const speed = Math.max(Math.abs(velocity), pushSpeed);
  return Math.min(durations.page, Math.max(MIN_SETTLE_S, distance / speed / 1000));
}

/**
 * The iOS edge swipe back for a pushed page. iOS has no system back gesture inside the WebView, and
 * Android's arrives as the hardware back press `useMobileBackHandler` already takes.
 *
 * A touch from the left edge of the routed page that moves sideways drags the page with the finger, and the page beneath
 * slides out from under it and brightens, as a navigation controller's interactive pop does. On release
 * the gesture projects where the page is heading: past half the width (a flick counts) it calls
 * `onBack`, and `MobilePageLayers` finishes the return from where the finger left both pages; short
 * of that, or if the system cancels the touch, the pages glide back to rest. With no page beneath (a cold open) or reduced motion, the
 * swipe calls `onBack` when it is released having travelled far enough.
 *
 * A page that is off screen (retained under another page) listens to nothing, and one that goes off
 * screen or unmounts mid-gesture drops it: the pages get their own styles back and `onBack` is not called.
 */
export function useEdgeSwipeBack(onBack: () => void, enabled = true): void {
  const onScreen = usePageActive();
  const reduce = useReducedMotion();
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (!enabled || !onScreen || !isIOS()) {
      return;
    }

    let start: { id: number; x: number; y: number; target: EventTarget | null } | null = null;
    let layers: Layers | null = null;
    let axis: 'x' | 'y' | null = null;
    let x = 0;
    let samples: { t: number; x: number }[] = [];
    let settling: Animation[] = [];
    let settlingLayers: Layers | null = null;
    let disposed = false;

    const reset = () => {
      start = null;
      layers = null;
      axis = null;
      samples = [];
    };

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (
        event.touches.length !== 1 ||
        !touch ||
        touch.clientX > EDGE_SWIPE_START_PX ||
        !pageLayerOf(event.target) ||
        settling.length > 0
      ) {
        // A second finger mid-drag would make the page jump to it: keep following the first.
        if (axis !== 'x') reset();
        return;
      }
      start = { id: touch.identifier, x: touch.clientX, y: touch.clientY, target: event.target };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!start) return;
      const touch = touchById(event.touches, start.id);
      if (!touch) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (!axis) {
        if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return;
        axis = Math.abs(dx) > Math.abs(dy) && dx > 0 ? 'x' : 'y';
        if (axis === 'y') {
          start = null;
          return;
        }
        layers = reduce ? null : findLayers(start.target);
        holdSwipe();
      }
      // Sideways now: the page, not the scroller, owns this touch.
      if (event.cancelable) event.preventDefault();
      x = Math.max(0, dx);
      // Nothing beneath to reveal (or reduced motion): no drag. The swipe goes back on release once it
      // has travelled far enough (see `onTouchEnd`), so a touch the system cancels never navigates.
      if (!layers) return;
      const now = event.timeStamp;
      samples.push({ t: now, x });
      samples = samples.filter(sample => now - sample.t <= VELOCITY_WINDOW_MS);
      place(layers, x);
    };

    const onTouchEnd = (event: TouchEvent) => {
      // Another finger lifting is not the end of this swipe.
      if (start && !touchById(event.changedTouches, start.id)) return;
      const active = layers;
      if (!active) {
        const fallbackBack = start !== null && axis === 'x' && x >= FALLBACK_BACK_PX && event.type !== 'touchcancel';
        const held = axis === 'x';
        reset();
        if (held) releaseSwipe();
        if (fallbackBack) onBackRef.current();
        return;
      }
      // A finger that stopped before lifting has no speed left, however fast it moved earlier.
      const recent = samples.filter(sample => event.timeStamp - sample.t <= VELOCITY_WINDOW_MS);
      const first = recent[0];
      const last = recent[recent.length - 1];
      const velocity = first && last && last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0;
      const commit = event.type !== 'touchcancel' && velocity >= 0 && x + velocity * PROJECTION_MS > active.width / 2;
      const progress = active.width > 0 ? x / active.width : 0;
      const coveredX = -COVERED_OFFSET * active.width * (1 - progress);
      const dim = pageSlideDim * (1 - progress);
      reset();
      settlingLayers = active;

      if (commit) {
        // Finish on the compositor at once: the route change re-renders both pages, and starting the
        // return from that render drops its first frames. Navigate only once the pages are at rest,
        // and hand the stack positions that are already final, so it settles without moving.
        const options: KeyframeAnimationOptions = {
          duration: settleSeconds(active.width - x, velocity, active.width) * 1000,
          easing: sheetCurve,
          fill: 'forwards'
        };
        settling = [
          active.page.animate(
            [{ transform: `translateX(${x}px)` }, { transform: `translateX(${active.width}px)` }],
            options
          ),
          active.covered.animate(
            [{ transform: `translateX(${coveredX}px)` }, { transform: 'translateX(0px)' }],
            options
          )
        ];
        if (active.dim) settling.push(active.dim.animate([{ opacity: dim }, { opacity: 0 }], options));
        Promise.all(settling.map(animation => animation.finished))
          .catch(() => undefined)
          .finally(() => {
            if (disposed) return;
            active.page.style.transform = `translateX(${active.width}px)`;
            active.covered.style.transform = 'translateX(0px)';
            if (active.dim) active.dim.style.opacity = '0';
            settling.forEach(animation => animation.cancel());
            settling = [];
            settlingLayers = null;
            handOffSwipeBack({ leavingX: active.width, leavingEndX: active.width, coveredX: 0, dim: 0, duration: 0 });
            onBackRef.current();
            releaseSwipe();
          });
        return;
      }

      // Not far or fast enough: glide back on the same curve, then hand the layers their own styles back.
      const options: KeyframeAnimationOptions = {
        duration: settleSeconds(x, velocity, active.width) * 1000,
        easing: sheetCurve
      };
      const restingCovered = active.restore.covered || `translateX(${-COVERED_OFFSET * 100}%)`;
      settling = [
        active.page.animate([{ transform: `translateX(${x}px)` }, { transform: 'translateX(0px)' }], options),
        active.covered.animate([{ transform: `translateX(${coveredX}px)` }, { transform: restingCovered }], options)
      ];
      if (active.dim) {
        settling.push(active.dim.animate([{ opacity: dim }, { opacity: pageSlideDim }], options));
      }
      restoreStyles(active);
      Promise.all(settling.map(animation => animation.finished))
        .catch(() => undefined)
        .finally(() => {
          if (disposed) return;
          settling = [];
          settlingLayers = null;
          releaseSwipe();
        });
    };

    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      disposed = true;
      if (axis === 'x' || settlingLayers) releaseSwipe();
      const held = layers ?? settlingLayers;
      settling.forEach(animation => animation.cancel());
      if (held) restoreStyles(held);
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [enabled, onScreen, reduce]);
}

const EdgeSwipePauseStateContext = createContext(false);
const EdgeSwipePauseRegisterContext = createContext<(() => () => void) | null>(null);

/** True while a nested child flow inside an `EdgeSwipePauseProvider` is pausing parent edge swipe. */
export function useEdgeSwipePaused(): boolean {
  return useContext(EdgeSwipePauseStateContext);
}

/**
 * Ref-counted pause host for `EdgeSwipePauseProvider`, giving a parent page (such as `Settings`) live
 * `paused` state above its own provider boundary.
 */
export function useEdgeSwipePauseHost(): {
  paused: boolean;
  EdgeSwipePauseProvider: FC<{ children: ReactNode }>;
} {
  const [pauseCount, setPauseCount] = useState(0);
  const paused = pauseCount > 0;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const acquirePause = useCallback(() => {
    setPauseCount(count => count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setPauseCount(count => Math.max(0, count - 1));
    };
  }, []);

  const Provider = useMemo<FC<{ children: ReactNode }>>(() => {
    const HostProvider: FC<{ children: ReactNode }> = ({ children }) =>
      createElement(
        EdgeSwipePauseRegisterContext.Provider,
        { value: acquirePause },
        createElement(EdgeSwipePauseStateContext.Provider, { value: pausedRef.current }, children)
      );
    return HostProvider;
  }, [acquirePause]);

  return { paused, EdgeSwipePauseProvider: Provider };
}

/** Provider allowing nested child flows to pause an enclosing `useEdgeSwipePageBack`. */
export const EdgeSwipePauseProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const { EdgeSwipePauseProvider: HostProvider } = useEdgeSwipePauseHost();
  return createElement(HostProvider, null, children);
};

/**
 * Ref-counted signal from a nested child flow pausing an enclosing parent page's edge-swipe back.
 * Safe no-op when rendered standalone without an enclosing `EdgeSwipePauseProvider`.
 */
export function usePauseParentEdgeSwipe(paused: boolean): void {
  const acquirePause = useContext(EdgeSwipePauseRegisterContext);
  useEffect(() => {
    if (!paused || !acquirePause) return;
    return acquirePause();
  }, [paused, acquirePause]);
}

export interface UseEdgeSwipePageBackOptions {
  enabled?: boolean;
  beforeEdgeSwipe?: () => boolean;
  tier?: BackHandlerTier;
}

/**
 * Shared iOS JS + native `edge_swipe` back handler for pushed pages (`Settings`, `AllHistory`,
 * `HistoryDetails`). Respects `EdgeSwipePauseProvider`, lock state, and JS gesture ownership.
 */
export function useEdgeSwipePageBack(
  onBack: (source?: 'edge_swipe') => void,
  options: UseEdgeSwipePageBackOptions = {}
): void {
  const { enabled = true, beforeEdgeSwipe, tier } = options;
  const parentPaused = useEdgeSwipePaused();
  const activeEnabled = enabled && !parentPaused;

  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const beforeEdgeSwipeRef = useRef(beforeEdgeSwipe);
  beforeEdgeSwipeRef.current = beforeEdgeSwipe;
  const activeEnabledRef = useRef(activeEnabled);
  activeEnabledRef.current = activeEnabled;

  useEdgeSwipeBack(() => onBackRef.current('edge_swipe'), activeEnabled);

  useMobileBackHandler(
    source => {
      if (beforeEdgeSwipeRef.current?.()) return true;
      if (source !== 'edge_swipe' || !activeEnabledRef.current || selectIsLocked(useWalletStore.getState())) {
        return false;
      }
      // The drag already under the finger goes back itself; this late back must not jump the page.
      if (edgeSwipeOwnsGesture()) return true;
      onBackRef.current('edge_swipe');
      return true;
    },
    [],
    tier !== undefined ? { tier } : undefined
  );
}
