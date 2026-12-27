import { useEffect, useRef, type RefObject } from 'react';

import { useReducedMotion } from 'framer-motion';

import { handOffSwipeBack } from 'app/layouts/swipe-back-handoff';
import { durations, easings } from 'lib/animation';
import { isMobile } from 'lib/platform';

import { EDGE_SWIPE_START_PX } from './useEdgeSwipeBack';

/** Put on a control that owns every touch on it, such as a slide to confirm. */
export const OWNS_TOUCH_ATTRIBUTE = 'data-owns-touch';

/** Travel before the gesture picks an axis, so a tap or a sideways drag stays one. */
const AXIS_LOCK_PX = 8;
/** How far ahead a release is projected along its velocity, in ms, so a flick counts. */
const PROJECTION_MS = 200;
/** The share of the page's height the projected release must pass to close it. */
const CLOSE_SHARE = 0.25;
/** Only movement this recent counts towards the release velocity, in ms. */
const VELOCITY_WINDOW_MS = 100;

const curve = `cubic-bezier(${easings.sheet.join(',')})`;

function scrolledWithin(target: Element, page: HTMLElement): boolean {
  for (let el: Element | null = target; el && page.contains(el); el = el.parentElement) {
    if (el.scrollTop > 0) return true;
  }
  return false;
}

/**
 * A page pushed over another one has already left with the swipe, so the return to the page beneath must not slide
 * it in from the side as well: that page is put at rest and `MobilePageLayers` is told so. Returns the undo for a
 * refused close. A page with none beneath (a step inside a tab) is left alone.
 */
function settlePageBeneath(page: HTMLElement): () => void {
  const layer = page.closest<HTMLElement>('[data-page-layer]');
  const beneath = layer?.previousElementSibling;
  if (!layer || !(beneath instanceof HTMLElement) || !beneath.matches('[data-page-layer][aria-hidden]')) {
    return () => undefined;
  }
  const dim = beneath.lastElementChild instanceof HTMLElement ? beneath.lastElementChild : null;
  const before = { transform: beneath.style.transform, dim: dim?.style.opacity ?? '' };
  beneath.style.transform = 'translateX(0px)';
  if (dim) dim.style.opacity = '0';
  const { width } = layer.getBoundingClientRect();
  handOffSwipeBack({ leavingX: width, leavingEndX: width, coveredX: 0, dim: 0, duration: 0 });
  return () => {
    beneath.style.transform = before.transform;
    if (dim) dim.style.opacity = before.dim;
  };
}

/**
 * Swipe a full-screen step down to close it. The page follows the finger and fades; past a quarter of its height
 * (a flick counts) it leaves and calls `onClose`, short of that it glides back. A touch in a portaled sheet, on a
 * control marked `data-owns-touch`, at the left edge (the back swipe) or in scrolled content is left alone.
 * Under reduced motion the page stays put and closes on release.
 *
 * A close that has not moved the route by the time `onClose` returns counts as refused, and the page comes back.
 * `onClose` returns true for one that is on its way: a router Back lands on a later task.
 *
 * `takeOver` is asked first, as the finger lifts on a swipe that closes. It returns true when it has closed the page
 * itself: the page is then left where the finger let go, to fade out from there.
 */
export function useSwipeDownToClose(
  ref: RefObject<HTMLElement | null>,
  onClose: () => boolean | void,
  enabled = true,
  takeOver?: () => boolean
): void {
  const reduce = useReducedMotion();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const takeOverRef = useRef(takeOver);
  takeOverRef.current = takeOver;

  useEffect(() => {
    if (!enabled || !isMobile()) return;

    let start: { id: number; x: number; y: number; page: HTMLElement } | null = null;
    let dragging = false;
    let y = 0;
    let samples: { t: number; y: number }[] = [];
    let settling: Animation | null = null;
    let moved: HTMLElement | null = null;

    const frame = (page: HTMLElement, at: number) => ({
      transform: `translateY(${at}px)`,
      opacity: String(Math.max(0, 1 - at / (page.offsetHeight * 0.6 || 1)))
    });
    const restore = () => {
      moved?.style.removeProperty('transform');
      moved?.style.removeProperty('opacity');
      moved = null;
    };
    const reset = () => {
      start = null;
      dragging = false;
      y = 0;
      samples = [];
    };

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      const page = ref.current;
      if (dragging) return;
      reset();
      if (settling || event.touches.length !== 1 || !touch || !page || !(event.target instanceof Element)) return;
      if (!page.contains(event.target) || touch.clientX <= EDGE_SWIPE_START_PX) return;
      if (event.target.closest(`[${OWNS_TOUCH_ATTRIBUTE}]`) || scrolledWithin(event.target, page)) return;
      start = { id: touch.identifier, x: touch.clientX, y: touch.clientY, page };
    };

    const onTouchMove = (event: TouchEvent) => {
      const from = start;
      const touch = from && Array.from(event.touches).find(({ identifier }) => identifier === from.id);
      if (!from || !touch) return;
      const dx = touch.clientX - from.x;
      const dy = touch.clientY - from.y;
      if (!dragging) {
        if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return;
        if (dy <= Math.abs(dx)) {
          start = null;
          return;
        }
        dragging = true;
      }
      if (event.cancelable) event.preventDefault();
      y = Math.max(0, dy);
      samples = [...samples, { t: event.timeStamp, y }].filter(({ t }) => event.timeStamp - t <= VELOCITY_WINDOW_MS);
      if (reduce) return;
      moved = from.page;
      Object.assign(from.page.style, frame(from.page, y));
    };

    const onTouchEnd = (event: TouchEvent) => {
      const from = start;
      if (!from || !Array.from(event.changedTouches).some(({ identifier }) => identifier === from.id)) return;
      const { page } = from;
      const at = y;
      const recent = samples.filter(({ t }) => event.timeStamp - t <= VELOCITY_WINDOW_MS);
      const first = recent[0];
      const last = recent[recent.length - 1];
      const velocity = first && last && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
      const closes =
        dragging &&
        event.type !== 'touchcancel' &&
        velocity >= 0 &&
        at + velocity * PROJECTION_MS > page.offsetHeight * CLOSE_SHARE;
      const wasDragging = dragging;
      reset();
      if (!wasDragging) return;

      const close = () => {
        const here = window.location.href;
        const unsettle = reduce ? undefined : settlePageBeneath(page);
        const onItsWay = onCloseRef.current() === true;
        // Refused (a send already on its way): the page is still the one on screen, so it comes back.
        if (!onItsWay && window.location.href === here) {
          unsettle?.();
          restore();
        }
      };
      if (reduce || typeof page.animate !== 'function') {
        if (closes) close();
        else restore();
        return;
      }
      if (closes && takeOverRef.current?.()) return;
      const to = closes ? page.offsetHeight * 0.6 : 0;
      const animation = page.animate([frame(page, at), frame(page, to)], {
        duration: durations.normal * 1000,
        easing: curve
      });
      settling = animation;
      Object.assign(page.style, frame(page, to));
      animation.finished.then(
        () => {
          settling = null;
          if (closes) close();
          else restore();
        },
        () => undefined
      );
    };

    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      settling?.cancel();
      // A page that is leaving after its close stays where the swipe left it.
      if (settling || dragging) restore();
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [enabled, reduce, ref]);
}
