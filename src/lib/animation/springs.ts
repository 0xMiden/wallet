/**
 * Centralized spring physics presets for the wallet UI.
 *
 * Stiffness/damping values are derived from iOS UIKit (response, dampingRatio):
 *   stiffness = (2π/response)^2
 *   damping = 4π * dampingRatio / response
 *
 * Use these presets via framer-motion's `transition` prop instead of inlining
 * spring config in components. This keeps animation feel consistent across
 * the app and lets us tune the whole system from one place.
 *
 * Naming guide:
 * - `snappy`: button presses, taps, capsule chrome
 * - `standard`: default screen / sheet motion (response 0.4 / 0.85)
 * - `magnetic`: bubble fly-to-corner with overshoot
 * - `settle`: bubble final landing (no bounce)
 * - `sheetPresent`: bottom sheet present/dismiss
 * - `dragRelease`: post-drag rebound
 * - `tabSwitch`: a tab bar's highlight sliding to the new tab - one visible
 *   overshoot (~7%), settled within ~340ms even across three tabs
 * - `tabIconPop`: the newly active tab icon rising to its pop scale, quickly
 *   and without overshoot, before `tabSwitch` brings it back to rest
 * - `tuckRelease`: a page's parts dropping back to their resting places as the keyboard leaves, with one
 *   small overshoot (~3%)
 * - `sheetOpen`: a vaul bottom sheet rising into place (`lib/animation/sheet.ts`), critically
 *   damped so it never passes its resting edge
 * - `pageCard`: a page swiped down, let go (`lib/mobile/swipe-down-card.ts`)
 * - `loadArt` / `walletOpen`: the app opening (`lib/animation/wallet-opening.ts`)
 * - `morphExpand` / `morphCollapse` / `morphRelease`: the native dApp morph
 *   (`lib/animation/morph.ts`), run by the plugin with the same physics
 */

import type { Transition } from 'framer-motion';

// Tuned against `springToLinearEasing` (lib/animation/tab-bar.test.ts pins it):
// damping ratio ≈ 0.64, a single ~7% overshoot, and quiet (under 0.5px) after
// ~230ms for a one-tab hop of 90px and ~340ms for a 270px jump.
const tabSwitch: Transition = { type: 'spring', stiffness: 680, damping: 30, mass: 0.8 };
// Damping ratio ≈ 0.87: reaches the pop scale in about a tenth of a second
// with no visible overshoot past it.
const tabIconPop: Transition = { type: 'spring', stiffness: 900, damping: 40, mass: 0.6 };
// A bottom sheet rises and settles without passing its resting edge: damping ratio ≈ 1.0 at a
// natural frequency of ≈ 19 rad/s, so it decelerates into place like an iOS sheet. The earlier
// tab-highlight shape (ratio 0.64) overshot a 420px sheet by about 30px and read as a hard pop.
const sheetOpen: Transition = { type: 'spring', stiffness: 289, damping: 30.4, mass: 0.8 };

function responseSpring(response: number, dampingRatio: number): Transition {
  return {
    type: 'spring',
    stiffness: ((2 * Math.PI) / response) ** 2,
    damping: (4 * Math.PI * dampingRatio) / response,
    mass: 1
  };
}

// The iOS and Android morph drivers derive their stiffness and damping from these same response and
// damping-ratio pairs, so the host companions that follow the page read the page's own curve.
const morphExpand = responseSpring(0.42, 0.88);
const morphCollapse = responseSpring(0.38, 0.9);
const morphRelease = responseSpring(0.4, 0.82);

// A page swiped down leaving the screen, or coming back: critically damped, so it gathers speed from the finger's
// and never passes its rest.
const pageCard = responseSpring(0.45, 1);

// The load screen's art shrinking into its place over the passcode: a wide move, with one small overshoot.
const loadArt = responseSpring(0.62, 0.84);
// The passcode's dot opening into Home's balance card.
const walletOpen = responseSpring(0.52, 0.96);

export const springs = {
  snappy: { type: 'spring', stiffness: 500, damping: 38, mass: 1 } as Transition,
  standard: { type: 'spring', stiffness: 322, damping: 32, mass: 1 } as Transition,
  magnetic: { type: 'spring', stiffness: 380, damping: 26, mass: 1 } as Transition,
  settle: { type: 'spring', stiffness: 260, damping: 30, mass: 1 } as Transition,
  sheetPresent: { type: 'spring', stiffness: 380, damping: 34, mass: 1 } as Transition,
  dragRelease: { type: 'spring', stiffness: 420, damping: 40, mass: 1 } as Transition,
  tabSwitch,
  tabIconPop,
  sheetOpen,
  tuckRelease: { type: 'spring', stiffness: 330, damping: 27, mass: 1 } as Transition,
  morphExpand,
  morphCollapse,
  morphRelease,
  pageCard,
  loadArt,
  walletOpen
};

export type SpringName = keyof typeof springs;
