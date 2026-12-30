import { createContext, type RefObject, useCallback, useContext, useEffect, useLayoutEffect, useRef } from 'react';

import { useReducedMotion } from 'framer-motion';

import { usePageActive } from 'app/layouts/page-active';
import { isMobile } from 'lib/platform';

import { EDGE_SWIPE_START_PX, pageTakesBack, runMobileBack } from './back-handler';
import { AXIS_LOCK_PX, pageLayerOf, PROJECTION_MS, touchById, VELOCITY_WINDOW_MS } from './page-gesture';
import { liftPage, liftStep, type LiftedPage } from './swipe-down-card';

/** Put on a control that owns every touch on it, such as a slide to confirm. */
export const OWNS_TOUCH_ATTRIBUTE = 'data-owns-touch';

/** The share of the page's height the projected release must pass to close it. */
const CLOSE_SHARE = 0.25;

interface SwipeDownClose {
  onClose: () => void;
  enabled: boolean;
  /** The close lands on Home whatever is under the page, so the swipe uncovers Home. */
  returnsHome: boolean;
}

interface SwipeTarget {
  close: SwipeDownClose;
  resolveClose: () => SwipeDownClose;
  lift: () => LiftedPage | null;
}

/** Whether something between the touch and the page has a claim on a downward drag: a scroller off its top, a slider. */
function touchIsTaken(target: Element, page: HTMLElement): boolean {
  if (target.closest(`[${OWNS_TOUCH_ATTRIBUTE}]`)) return true;
  for (let el: Element | null = target; el && page.contains(el); el = el.parentElement) {
    if (el.scrollTop > 0 || getComputedStyle(el).touchAction === 'none') return true;
  }
  return false;
}

/**
 * The gesture. `find` names what a touch would close, or null. The page follows the finger as a card with the page it
 * returns to already under it (`swipe-down-card`); past a quarter of its height (a flick counts) it leaves off the
 * bottom and closes, short of that it glides back, and a finger can catch it on the way. A close that is refused
 * brings the page back. With nothing to uncover (a cold open, reduced motion) the page stays put and closes on release.
 */
function useSwipeDown(active: boolean, find: (target: Element) => SwipeTarget | null): void {
  const reduce = useReducedMotion();
  const findRef = useRef(find);
  findRef.current = find;

  useEffect(() => {
    if (!active || !isMobile()) return;

    let start: { id: number; x: number; y: number; target: SwipeTarget } | null = null;
    let dragging = false;
    let lifted: LiftedPage | null = null;
    // Where the card was when the finger caught it on its way back.
    let caughtAt = 0;
    // The travel spent finding the axis, so the page starts from rest and not with a jump.
    let slop = 0;
    let y = 0;
    let samples: { t: number; y: number }[] = [];
    let closing = false;

    const forget = () => {
      start = null;
      dragging = false;
      caughtAt = 0;
      slop = 0;
      y = 0;
      samples = [];
    };
    const settleBack = (velocity = 0) => {
      const card = lifted;
      card?.settle('rest', velocity, () => {
        if (lifted !== card) return;
        card.drop();
        lifted = null;
      });
    };

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      // A second finger mid-drag would make the page jump to it: keep following the first.
      if (dragging || closing) return;
      forget();
      if (event.touches.length !== 1 || !touch || !(event.target instanceof Element)) {
        if (lifted) settleBack();
        return;
      }
      if (touch.clientX <= EDGE_SWIPE_START_PX) {
        if (lifted) settleBack();
        return;
      }
      const target = findRef.current(event.target);
      if (!target?.close.enabled) {
        if (lifted) settleBack();
        return;
      }
      start = { id: touch.identifier, x: touch.clientX, y: touch.clientY, target };
      if (lifted) {
        caughtAt = lifted.hold();
        y = caughtAt;
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      const from = start;
      const touch = from && touchById(event.touches, from.id);
      if (!from || !touch) return;
      const dx = touch.clientX - from.x;
      const dy = touch.clientY - from.y;
      if (!dragging) {
        if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return;
        if (!lifted && dy <= Math.abs(dx)) {
          start = null;
          return;
        }
        dragging = true;
        slop = Math.max(-AXIS_LOCK_PX, Math.min(AXIS_LOCK_PX, dy));
        // The keyboard closes with the page's drag, not in the middle of the page it uncovers.
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        if (!lifted && !reduce) lifted = from.target.lift();
      }
      if (event.cancelable) event.preventDefault();
      y = Math.max(0, caughtAt + dy - slop);
      samples = [...samples, { t: event.timeStamp, y }].filter(({ t }) => event.timeStamp - t <= VELOCITY_WINDOW_MS);
      lifted?.place(y);
    };

    const onTouchEnd = (event: TouchEvent) => {
      const from = start;
      if (!from || !touchById(event.changedTouches, from.id)) return;
      const at = y;
      // A finger that stopped before lifting has no speed left, however fast it moved earlier.
      const recent = samples.filter(({ t }) => event.timeStamp - t <= VELOCITY_WINDOW_MS);
      const first = recent[0];
      const last = recent[recent.length - 1];
      const velocity = first && last && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
      const height = lifted?.height ?? window.innerHeight;
      const closes =
        dragging &&
        event.type !== 'touchcancel' &&
        velocity >= 0 &&
        at + velocity * PROJECTION_MS > height * CLOSE_SHARE;
      forget();
      const card = lifted;
      if (!closes) {
        settleBack(velocity);
        return;
      }
      const currentClose = from.target.resolveClose();
      if (!currentClose.enabled) {
        settleBack(velocity);
        return;
      }
      if (!card) {
        currentClose.onClose();
        return;
      }
      closing = true;
      card.settle('away', velocity, () => {
        const latestClose = from.target.resolveClose();
        if (!latestClose.enabled) {
          card.settle('rest', 0, () => {
            if (lifted === card) {
              lifted = null;
              closing = false;
            }
            card.drop();
          });
          return;
        }
        // Keep `lifted` and `closing` locked until the close succeeds or its refused bounce-back completes.
        card.close(latestClose.onClose, () => {
          if (lifted === card) {
            lifted = null;
            closing = false;
          }
        });
      });
    };

    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      const card = lifted;
      if (!closing) {
        lifted = null;
        card?.drop();
      }
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [active, reduce]);
}

type OwnClose = RefObject<SwipeDownClose>;

/** Set by the pushed page around its content, for `useSwipeDownToClose`. */
export const SwipeDownPageContext = createContext<((own: OwnClose) => () => void) | null>(null);

const goBack = () => {
  runMobileBack();
};

/**
 * The swipe down that every pushed page has (`FullScreenPage`). It closes the page the way Back does. A page that takes
 * a back itself, for a step inside it or work in flight, has no swipe until it says when one is safe, through
 * `useSwipeDownToClose`: a drag must never pull a page away and then find it is staying. Returns the context's value.
 */
export function usePageSwipeDown(enabled: boolean): (own: OwnClose) => () => void {
  const active = usePageActive();
  const owns = useRef<OwnClose[]>([]);
  useSwipeDown(enabled && active, target => {
    const page = pageLayerOf(target);
    if (!page || touchIsTaken(target, page)) return null;
    const resolveClose = (): SwipeDownClose =>
      owns.current[owns.current.length - 1]?.current ?? {
        onClose: goBack,
        enabled: !pageTakesBack(),
        returnsHome: false
      };
    const close = resolveClose();
    return { close, resolveClose, lift: () => liftPage(page, close.returnsHome) };
  });
  return useCallback(own => {
    owns.current.push(own);
    return () => {
      owns.current = owns.current.filter(entry => entry !== own);
    };
  }, []);
}

/**
 * A pushed page's own say over its swipe down: when it may close (`enabled`), and what closing does (`onClose`, Back
 * unless given). `returnsHome` marks a close that lands on Home from anywhere, so the swipe uncovers Home.
 */
export function useSwipeDownToClose({
  onClose = goBack,
  enabled = true,
  returnsHome = false
}: Partial<SwipeDownClose> = {}): void {
  const register = useContext(SwipeDownPageContext);
  const own = useRef<SwipeDownClose>({ onClose, enabled, returnsHome });
  own.current = { onClose, enabled, returnsHome };
  useLayoutEffect(() => register?.(own), [register]);
}

/** The same swipe for a step drawn inside a Home page, which closes to Home: the whole Home page is the card. */
export function useStepSwipeDown(ref: RefObject<HTMLElement | null>, onClose: (() => void) | undefined): void {
  const active = usePageActive();
  useSwipeDown(active && onClose !== undefined, target => {
    const step = ref.current;
    const page = step?.closest<HTMLElement>('[data-home-page]');
    if (!onClose || !step?.contains(target) || !page || touchIsTaken(target, page)) return null;
    const close: SwipeDownClose = { onClose, enabled: true, returnsHome: true };
    return { close, resolveClose: () => close, lift: () => liftStep(page) };
  });
}
