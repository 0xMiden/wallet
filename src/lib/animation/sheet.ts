/**
 * Bottom-sheet motion, expressed as CSS so vaul can run it.
 *
 * Every sheet in the app opens on a spring that decelerates into place without passing its
 * resting edge, and closes on a quick ease-out tween. vaul drives the sheet with a CSS `animation`
 * (open/close) and an inline `transition` (the drag-release snap-back), so the motion cannot be a
 * framer transition here: it has to be CSS.
 *
 * The open runs as `@keyframes` sampled from its spring (`springKeyframeStops`) with `linear`
 * timing between stops; the close is two keyframes under its cubic-bezier. Measured on an iPhone 17 Pro Max (#1841), WebKit runs the same
 * spring as a `linear()` timing function at 60 fps, while sampled keyframes run at 117-120 fps, so
 * `linear()` does NOT hand the curve to the compositor there. `springToLinearEasing` still supplies
 * the `--sheet-*-easing` vars, which the overlay fade and vaul's drag-release snap-back read.
 *
 * Duration depends on the distance travelled, so the curves are solved once against a nominal
 * sheet travel. A shorter sheet settles a little sooner than the curve says and a taller one a
 * little later; neither is perceptible, and solving per sheet would mean measuring the element
 * before it is on screen.
 *
 * Reduced motion is NOT handled here: the `prefers-reduced-motion` block in `main.css` clamps
 * every vaul duration to nothing, which covers these curves along with vaul's own.
 */

import { springKeyframeStops, springToLinearEasing, supportsLinearEasing } from './spring-easing';
import { springs } from './springs';

/** Nominal sheet travel, near the 80vh cap `DrawerContent` sets on a phone. */
const SHEET_TRAVEL_PX = 420;

/** vaul's own stock curve, kept as the fallback the CSS variables declare. */
const FALLBACK = { durationMs: 500, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' };

/**
 * The close is a tween, not a spring. A spring starts from rest, so a sheet leaving on one gathers
 * speed on its way out, which reads as an accelerating fall. An exit should start at speed and
 * ease off evenly: a gentle quadratic ease-out over 440ms, not the iOS curve, which snaps most of the way in its first third. A cubic-bezier is a
 * plain timing function, so WebKit hands it to the compositor, unlike a long `linear()`.
 */
const SHEET_CLOSE = { durationMs: 440, easing: 'cubic-bezier(0.25, 0.46, 0.45, 0.94)' };

export interface SheetCurve {
  /** The sampled spring's duration, which the keyframes span. */
  durationMs: number;
  /** A CSS timing function: `linear(...)` tracing the spring, or the fallback cubic-bezier. */
  easing: string;
}

type Spring = Parameters<typeof springToLinearEasing>[0];

function curve(transition: Spring): SheetCurve {
  // The keyframes span the sampled duration whether or not the engine parses linear().
  const durationMs = springKeyframeStops(transition, { distance: SHEET_TRAVEL_PX })?.duration ?? FALLBACK.durationMs;
  // An unparsed linear() is dropped from the declaration, which would leave the overlay no curve.
  if (!supportsLinearEasing()) return { durationMs, easing: FALLBACK.easing };
  const solved = springToLinearEasing(transition, { distance: SHEET_TRAVEL_PX });
  return { durationMs, easing: solved ? solved.easing : FALLBACK.easing };
}

/**
 * `open` (`sheetOpen`) is critically damped: the sheet rises fast and decelerates into place
 * without passing its resting edge, like an iOS sheet. `close` is an ease-out tween (see
 * `SHEET_CLOSE`): it leaves at speed and eases off, so dismissing never gathers speed on its way
 * out. The drag-release snap-back uses `open`, since that is the sheet returning to rest.
 */
export const sheetMotion = {
  open: curve(springs.sheetOpen),
  close: SHEET_CLOSE
};

/**
 * The curves as CSS custom properties, for the elements `main.css` styles by their vaul data
 * attributes (`[data-vaul-drawer]`, `[data-vaul-overlay]`). Spread onto both the sheet and its
 * backdrop so the two run on one timing.
 */
export const sheetMotionVars: Record<string, string> = {
  '--sheet-open-duration': `${sheetMotion.open.durationMs}ms`,
  '--sheet-open-easing': sheetMotion.open.easing,
  '--sheet-close-duration': `${sheetMotion.close.durationMs}ms`,
  '--sheet-close-easing': sheetMotion.close.easing
};

const KEYFRAMES_ELEMENT_ID = 'miden-sheet-keyframes';

const round = (value: number) => Number(value.toFixed(4));

/**
 * One `@keyframes` block, as a fraction of `--initial-transform` (vaul sets it on the sheet; 100% is
 * fully offscreen). The open runs on `transform`. The close runs on the individual `translate` from 0:
 * vaul's closeDrawer only flips `data-state`, so a sheet dragged down keeps its inline
 * `transform: translate3d(0, Ypx, 0)`, and `translate` adds to that rather than replacing it, so the
 * close starts where the finger left the sheet. Nothing is left on `translate` once it ends (vaul sets
 * no fill mode, and the sheet unmounts).
 */
function keyframes(name: string, transition: Spring, closing: boolean): string {
  const sampled = springKeyframeStops(transition, { distance: SHEET_TRAVEL_PX });
  if (!sampled) return '';
  const body = sampled.stops
    .map(({ offset, progress }) => {
      const factor = round(closing ? progress : 1 - progress);
      const y = `calc(var(--initial-transform, 100%) * ${factor})`;
      return `  ${round(offset * 100)}% { ${closing ? `translate: 0 ${y}` : `transform: translate3d(0, ${y}, 0)`}; }`;
    })
    .join('\n');
  return `@keyframes ${name} {\n${body}\n}`;
}

/**
 * The close's two keyframes: the sheet's own timing function (`--sheet-close-easing`, set in
 * `main.css`) runs between them, so the curve stays one cubic-bezier.
 */
const CLOSE_KEYFRAMES = [
  '@keyframes miden-sheet-close {',
  '  0% { translate: 0 0; }',
  '  100% { translate: 0 var(--initial-transform, 100%); }',
  '}'
].join('\n');

/** The open and close keyframes `main.css` points a bottom sheet at. */
export function sheetKeyframesCss(): string {
  return [keyframes('miden-sheet-open', springs.sheetOpen, false), CLOSE_KEYFRAMES].join('\n');
}

/** Idempotent, so every sheet may call it; the keyframes are global CSS. */
export function installSheetKeyframes(): void {
  const css = sheetKeyframesCss();
  const existing = document.getElementById(KEYFRAMES_ELEMENT_ID);
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const style = document.createElement('style');
  style.id = KEYFRAMES_ELEMENT_ID;
  style.textContent = css;
  document.head.appendChild(style);
}
