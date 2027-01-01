/**
 * Home's load-in: after an unlock its pieces rise into place, top to bottom.
 *
 * Played as Web Animations on `transform` and `opacity`, so it runs on the compositor. The moment
 * after an unlock is the app's busiest (the vault opens, balances and notes load, the first sync
 * starts), and a reveal driven from JavaScript frames stalls with the main thread there. A tween,
 * not a spring: several pieces overshooting 14px at once read as a wobble.
 */
import { durations } from './durations';
import { easings } from './easings';

export const homeReveal = {
  /** How far below its place a piece starts, in px. */
  offset: 14,
  /** Delay between one piece and the next, in ms. */
  staggerMs: 45,
  /** One piece's rise and fade, in ms. */
  durationMs: durations.slow * 1000,
  /** The soft-out the app uses for entering content, as a CSS easing. */
  easing: `cubic-bezier(${easings.easeOutCubic.join(', ')})`
} as const;

/**
 * Plays the reveal on `pieces`, in order, `delayMs` from now. Each piece is hidden until its turn and is left with no
 * style of its own afterwards. Returns a function that cancels whatever is still running.
 */
export function playHomeReveal(pieces: readonly HTMLElement[], delayMs = 0): () => void {
  const animations = pieces
    .filter(piece => typeof piece.animate === 'function')
    .map((piece, index) =>
      piece.animate(
        [
          { opacity: 0, transform: `translateY(${homeReveal.offset}px)` },
          { opacity: 1, transform: 'translateY(0)' }
        ],
        {
          duration: homeReveal.durationMs,
          delay: delayMs + index * homeReveal.staggerMs,
          easing: homeReveal.easing,
          fill: 'backwards'
        }
      )
    );
  return () => animations.forEach(animation => animation.cancel());
}
