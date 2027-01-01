/**
 * Standard animation durations (in seconds).
 *
 * Use these for tween/CSS transitions where a spring isn't appropriate
 * (e.g. opacity fades, color crossfades, layout-only transitions).
 */

export const durations = {
  /** The delay between one item and the next when a group comes in together. */
  stagger: 0.03,
  /** Something read already leaving ahead of the surface it was on */
  exit: 0.09,
  fast: 0.18,
  normal: 0.28,
  slow: 0.42,
  extraSlow: 0.6,
  /** A stacked page sliding in or out, and the page beneath moving with it (`presets.page`) */
  page: 0.34,
  /** A step swap inside one page: the `Navigator` flows and onboarding (`pageStepTransition`) */
  pageStep: 0.15,
  /**
   * A displayed number travelling from its old value to its new one (`presets.count`). Longer than
   * `normal` on purpose: the whole point of the count is that the reader sees which way the number
   * moved, and much under half a second reads as a flash rather than a climb.
   */
  count: 0.6,
  /** Duration of the one-shot Red Packet envelope choreography. */
  redPacketReveal: 0.7,
  /** One on-off beat of the caret the amount field draws over its input (`AnimatedAmountText`) */
  caretBlink: 1,
  /** One pass of a looping shimmer (`presets.shimmer`) */
  shimmer: 1.2,
  /** One breath of a looping pulse — an unread indicator asking to be looked at (`presets.pulse`) */
  pulse: 2.4,
  /** One loop of the bread that waits with a queued transaction (`playBreadWait`) */
  breadWait: 3.6,
  /** Seconds a slow decorative drift takes to move one tile along (the Finance hero's tile band, run on the Web Animations API) */
  driftPerTile: 3
} as const;

export type DurationName = keyof typeof durations;
