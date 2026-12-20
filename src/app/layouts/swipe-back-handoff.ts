/**
 * Where an interactive edge swipe left the two page layers when it committed to going back.
 *
 * The swipe moves the layers itself while the finger is down, then navigates back. The return
 * animation `MobilePageLayers` plays for that navigation starts from these positions instead of the
 * resting ones, so the pages carry on from under the finger rather than jumping back first.
 */
export interface SwipeBackHandoff {
  /** The leaving page's offset when the finger lifted, in px. */
  leavingX: number;
  /** Where the leaving page ends: its own width, in px. */
  leavingEndX: number;
  /** The page beneath's offset when the finger lifted, in px (negative, towards 0). */
  coveredX: number;
  /** The dim over the page beneath when the finger lifted. */
  dim: number;
  /** How long the rest of the return takes, in seconds. */
  duration: number;
}

// A handoff is read by the render the navigation causes. One that no render read in time belongs
// to a back that never popped (a cold-open fallback), and must not shape a later return.
const HANDOFF_TTL_MS = 500;

let pending: { handoff: SwipeBackHandoff; at: number } | null = null;

export function handOffSwipeBack(handoff: SwipeBackHandoff): void {
  pending = { handoff, at: performance.now() };
}

/** Both layers of the return read the same handoff, so reading does not clear it; it expires. */
export function peekSwipeBackHandoff(): SwipeBackHandoff | null {
  if (pending && performance.now() - pending.at > HANDOFF_TTL_MS) {
    pending = null;
  }
  return pending?.handoff ?? null;
}
