/**
 * Standard easing curves for tween animations.
 *
 * These cubic-bezier tuples are framer-motion compatible.
 * Use a spring from `springs.ts` when possible — easings are for
 * cases where you specifically need a tween (e.g. opacity-only transitions).
 */

export const easings = {
  /** Smooth acceleration for small state changes */
  easeInCubic: [0.32, 0, 0.67, 0] as const,
  /** iOS soft-out — feels right for entering content */
  easeOutCubic: [0.16, 1, 0.3, 1] as const,
  /** Symmetrical, balanced */
  easeInOut: [0.65, 0, 0.35, 1] as const,
  /** Something read already going back the way it came: moves at once, and is gone before it slows */
  leave: [0.35, 0.1, 0.65, 0.9] as const,
  /** Slight overshoot — used for the bubble pop-in on park */
  easeOutBack: [0.34, 1.56, 0.64, 1] as const,
  /** Material standard curve — the stacked-page slide (`presets.page`) */
  standard: [0.4, 0, 0.2, 1] as const,
  /** Leaves gently, then covers most of the way at once and lands softly: a part swinging back to its place */
  swingBack: [0.5, 0, 0.12, 1] as const,
  /** vaul's drawer curve — for tween or CSS motion that has to match a vaul sheet */
  sheet: [0.32, 0.72, 0, 1] as const
};

export type EasingName = keyof typeof easings;
