/**
 * Whether Home should play its load-in reveal.
 *
 * Home's pieces rise into place once after the wallet is unlocked, and once on the first open of a
 * session, never on a return from another page: Home remounts on some Back navigations, and a
 * reveal there would be noise. The lock screen arms it; Home's first mount after that takes it.
 */

let pending = true;

/** True once per arming: the Home mount that reads it plays the reveal. */
export function takeHomeReveal(): boolean {
  const play = pending;
  pending = false;
  return play;
}

/** Called by the lock screen: the next Home mount plays the reveal again. */
export function armHomeReveal(): void {
  pending = true;
}
