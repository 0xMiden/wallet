import type { WalletOpening } from 'lib/animation';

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

/** How long the passcode's last picture waits for Home before it gives way to another page, in ms. */
const OPENING_WAIT_MS = 700;

let opening: WalletOpening | null = null;
let openingTimer: ReturnType<typeof setTimeout> | undefined;

/** The lock screen hands over its last picture as it goes; the next Home mount opens out of it. */
export function offerWalletOpening(next: WalletOpening | null): void {
  dropWalletOpening();
  if (!next) return;
  opening = next;
  // An unlock can lead somewhere else, such as an alert's own page.
  openingTimer = setTimeout(dropWalletOpening, OPENING_WAIT_MS);
}

export function takeWalletOpening(): WalletOpening | null {
  const taken = opening;
  opening = null;
  clearTimeout(openingTimer);
  return taken;
}

export function dropWalletOpening(): void {
  takeWalletOpening()?.leave();
}
