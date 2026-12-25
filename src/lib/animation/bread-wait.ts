/**
 * The loop of a transaction that waits its turn: the bread bobs, blinks and steams.
 *
 * It plays as Web Animations, on `transform` and `opacity` of HTML layers only, so the compositor runs it. The
 * transaction pipeline uses the same main thread on mobile and desktop, and a loop driven from JavaScript frames stops
 * there while a proof runs. React renders the layers once and does no work for each frame. A Framer
 * `repeat: Infinity` tween also stopped in the iOS WebView (see `FinanceHero`).
 */
import { durations } from './durations';
import { easings } from './easings';

const EASE_OUT = `cubic-bezier(${easings.easeOutCubic.join(', ')})`;
const EASE_IN_OUT = `cubic-bezier(${easings.easeInOut.join(', ')})`;

/** One wisp of steam. `start` puts the wisps out of step with each other. */
const steam = (start: number): Keyframe[] => [
  { offset: 0, opacity: 0, transform: 'translateY(6px) scaleY(0.6)' },
  { offset: start, opacity: 0, transform: 'translateY(6px) scaleY(0.6)', easing: EASE_OUT },
  { offset: start + 0.2, opacity: 0.9, transform: 'translateY(-2px) scaleY(1)', easing: 'linear' },
  { offset: start + 0.5, opacity: 0, transform: 'translateY(-12px) scaleY(1.15)' },
  { offset: 1, opacity: 0, transform: 'translateY(-12px) scaleY(1.15)' }
];

/** The keyframes of each layer. Every loop ends where it starts, so it repeats with no seam. */
export const breadWaitTimeline = {
  body: [
    { offset: 0, transform: 'translateY(0px) rotate(0deg) scale(1.02, 0.98)', easing: EASE_IN_OUT },
    { offset: 0.25, transform: 'translateY(-6px) rotate(-2.5deg) scale(0.99, 1.01)', easing: EASE_IN_OUT },
    { offset: 0.5, transform: 'translateY(0px) rotate(0deg) scale(1.02, 0.98)', easing: EASE_IN_OUT },
    { offset: 0.75, transform: 'translateY(-6px) rotate(2.5deg) scale(0.99, 1.01)', easing: EASE_IN_OUT },
    { offset: 1, transform: 'translateY(0px) rotate(0deg) scale(1.02, 0.98)' }
  ],
  shadow: [
    { offset: 0, opacity: 1, transform: 'scaleX(1)', easing: EASE_IN_OUT },
    { offset: 0.25, opacity: 0.6, transform: 'scaleX(0.84)', easing: EASE_IN_OUT },
    { offset: 0.5, opacity: 1, transform: 'scaleX(1)', easing: EASE_IN_OUT },
    { offset: 0.75, opacity: 0.6, transform: 'scaleX(0.84)', easing: EASE_IN_OUT },
    { offset: 1, opacity: 1, transform: 'scaleX(1)' }
  ],
  eyes: [
    { offset: 0, transform: 'scaleY(1)' },
    { offset: 0.6, transform: 'scaleY(1)' },
    { offset: 0.625, transform: 'scaleY(0.1)' },
    { offset: 0.65, transform: 'scaleY(1)' },
    { offset: 1, transform: 'scaleY(1)' }
  ],
  'steam-1': steam(0.2),
  'steam-2': steam(0),
  'steam-3': steam(0.4)
} satisfies Record<string, Keyframe[]>;

export type BreadWaitLayer = keyof typeof breadWaitTimeline;

/**
 * Plays the loop on the layers under `root` (`[data-bread-layer]`) until the returned function is called. The layers
 * share one start time, so they stay in step.
 */
export function playBreadWait(root: HTMLElement): () => void {
  const now = document.timeline?.currentTime;
  const running = Object.entries(breadWaitTimeline).flatMap(([layer, keyframes]) => {
    const el = root.querySelector<HTMLElement>(`[data-bread-layer="${layer}"]`);
    if (!el || typeof el.animate !== 'function') return [];
    const animation = el.animate(keyframes, { duration: durations.breadWait * 1000, iterations: Infinity });
    if (typeof now === 'number') animation.startTime = now;
    return [animation];
  });
  return () => running.forEach(animation => animation.cancel());
}
