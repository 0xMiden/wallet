/** What the edge swipe back and the swipe down to close share: how a touch becomes a page drag and how it ends. */

/** Travel before the gesture picks an axis, so a tap or a scroll the other way stays one. */
export const AXIS_LOCK_PX = 8;
/** How far ahead a release is projected along its velocity, in ms (UIKit's deceleration feel). */
export const PROJECTION_MS = 200;
/** Only movement this recent counts towards the release velocity, in ms. */
export const VELOCITY_WINDOW_MS = 100;

// The routed layer on screen that a touch landed in. A portaled drawer or popover is in none.
export function pageLayerOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('[data-page-layer]:not([aria-hidden])') : null;
}

// The layer a page covers: the stack keeps it mounted, inert, before the page's own. None means nothing to reveal.
export function coveredLayerOf(page: HTMLElement): HTMLElement | null {
  let covered = page.previousElementSibling;
  while (covered && !(covered instanceof HTMLElement && covered.matches('[data-page-layer][aria-hidden]'))) {
    covered = covered.previousElementSibling;
  }
  return covered;
}

export function touchById(touches: TouchList, id: number): Touch | undefined {
  return Array.from(touches).find(touch => touch.identifier === id);
}
