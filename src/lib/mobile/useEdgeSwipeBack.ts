import { useEffect, useRef } from 'react';

import { useReducedMotion } from 'framer-motion';

import { usePageActive } from 'app/layouts/page-active';
import { handOffSwipeBack } from 'app/layouts/swipe-back-handoff';
import { durations, easings, pageSlideDim } from 'lib/animation';
import { isIOS } from 'lib/platform';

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

const sheetCurve = `cubic-bezier(${easings.sheet.join(',')})`;

interface Layers {
  page: HTMLElement;
  covered: HTMLElement;
  dim: HTMLElement | null;
  width: number;
  restore: { page: string; covered: string; dim: string };
}

// The routed layer this page is drawn in, and the one it covers (the stack keeps the page beneath
// mounted, inert, as the layer just before it). No page beneath means there is nothing to reveal.
function findLayers(target: EventTarget | null): Layers | null {
  const page = target instanceof Element ? target.closest<HTMLElement>('[data-page-layer]:not([aria-hidden])') : null;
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
 * A touch from the left edge that moves sideways drags the page with the finger, and the page beneath
 * slides out from under it and brightens, as a navigation controller's interactive pop does. On release
 * the gesture projects where the page is heading: past half the width (a flick counts) it calls
 * `onBack`, and `MobilePageLayers` finishes the return from where the finger left both pages; short
 * of that the pages glide back to rest. With no page beneath (a cold open) or reduced motion, the
 * swipe just calls `onBack` once it travels far enough.
 *
 * A page that is off screen (retained under another page) listens to nothing.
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

    let start: { x: number; y: number; target: EventTarget | null } | null = null;
    let layers: Layers | null = null;
    let axis: 'x' | 'y' | null = null;
    let x = 0;
    let samples: { t: number; x: number }[] = [];
    let settling: Animation[] = [];

    const reset = () => {
      start = null;
      layers = null;
      axis = null;
      samples = [];
    };

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (event.touches.length !== 1 || !touch || touch.clientX > EDGE_SWIPE_START_PX || settling.length > 0) {
        // A second finger mid-drag would make the page jump to it: keep following the first.
        if (!layers) reset();
        return;
      }
      start = { x: touch.clientX, y: touch.clientY, target: event.target };
    };

    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!start || !touch) return;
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
      }
      // Sideways now: the page, not the scroller, owns this touch.
      if (event.cancelable) event.preventDefault();
      x = Math.max(0, dx);
      if (!layers) {
        // Nothing beneath to reveal (or reduced motion): no drag, just go back once it is clearly meant.
        if (x >= 60) {
          start = null;
          onBackRef.current();
        }
        return;
      }
      const now = event.timeStamp;
      samples.push({ t: now, x });
      samples = samples.filter(sample => now - sample.t <= 100);
      place(layers, x);
    };

    const onTouchEnd = () => {
      const active = layers;
      if (!active) {
        reset();
        return;
      }
      const first = samples[0];
      const last = samples[samples.length - 1];
      const velocity = first && last && last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0;
      const commit = velocity >= 0 && x + velocity * PROJECTION_MS > active.width / 2;
      const progress = active.width > 0 ? x / active.width : 0;
      const coveredX = -COVERED_OFFSET * active.width * (1 - progress);
      const dim = pageSlideDim * (1 - progress);
      reset();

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
            active.page.style.transform = `translateX(${active.width}px)`;
            active.covered.style.transform = 'translateX(0px)';
            if (active.dim) active.dim.style.opacity = '0';
            settling.forEach(animation => animation.cancel());
            settling = [];
            handOffSwipeBack({ leavingX: active.width, leavingEndX: active.width, coveredX: 0, dim: 0, duration: 0 });
            onBackRef.current();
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
      active.page.style.transform = active.restore.page;
      active.covered.style.transform = active.restore.covered;
      if (active.dim) active.dim.style.opacity = active.restore.dim;
      Promise.all(settling.map(animation => animation.finished))
        .catch(() => undefined)
        .finally(() => {
          settling = [];
        });
    };

    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [enabled, onScreen, reduce]);
}
