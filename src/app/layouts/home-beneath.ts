import { useSyncExternalStore } from 'react';

/**
 * Home shown under a page that closes to it by a swipe down, whatever tab or Home page was under it: the swipe turns
 * this on as the page lifts, so what the drag uncovers is what the close lands on. `TabLayout` and `HomePanes` draw
 * Overview while it is on, with no motion of their own; the route does not change until the page has left.
 */
let shown = false;
const listeners = new Set<() => void>();

export function setHomeBeneath(next: boolean): void {
  if (shown === next) return;
  shown = next;
  listeners.forEach(listener => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useHomeBeneath = (): boolean => useSyncExternalStore(subscribe, () => shown);
