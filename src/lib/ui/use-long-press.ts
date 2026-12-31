import { useCallback, useEffect, useRef, useState } from 'react';

import { hapticMedium } from 'lib/mobile/haptics';

const HOLD_MS = 380;
/** A finger that moves further than this is scrolling or leaving, not holding. */
const MOVE_TOLERANCE_PX = 10;
/** How long after the finger lifts its click can still come. */
const RELEASE_CLICK_MS = 350;

/**
 * A hold on a control that also takes a tap. The hold fires while the finger is still down, and the click its release
 * makes is swallowed, so a hold never also counts as a tap. The context-menu key and a right click stand in for the
 * hold where there is no touch. With no `onHold` the control keeps only its tap.
 */
export function useLongPress(onHold: (() => void) | undefined, onTap: () => void) {
  const [holding, setHolding] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const releaseTimer = useRef<number | undefined>(undefined);
  const clearPointerListeners = useRef<(() => void) | undefined>(undefined);
  const pointerDown = useRef(false);
  const origin = useRef({ x: 0, y: 0 });
  const fired = useRef(false);

  const clearReleaseGuards = useCallback(() => {
    window.clearTimeout(releaseTimer.current);
    releaseTimer.current = undefined;
    clearPointerListeners.current?.();
    clearPointerListeners.current = undefined;
  }, []);

  const release = useCallback(() => {
    pointerDown.current = false;
    window.clearTimeout(timer.current);
    setHolding(false);
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      clearReleaseGuards();
    },
    [clearReleaseGuards]
  );

  const scheduleReset = () => {
    window.clearTimeout(releaseTimer.current);
    releaseTimer.current = window.setTimeout(() => {
      releaseTimer.current = undefined;
      fired.current = false;
    }, RELEASE_CLICK_MS);
  };

  // What the hold opens can cover the control, and then its release makes no click here. Without this the next press
  // that has no pointer of its own (a key, a screen reader) would be swallowed in its place.
  const forgetAfterRelease = () => {
    clearReleaseGuards();
    if (!pointerDown.current) {
      scheduleReset();
      return;
    }
    const lifted = () => {
      pointerDown.current = false;
      setHolding(false);
      clearPointerListeners.current?.();
      clearPointerListeners.current = undefined;
      scheduleReset();
    };
    const cleanup = () => {
      window.removeEventListener('pointerup', lifted, true);
      window.removeEventListener('pointercancel', lifted, true);
    };
    clearPointerListeners.current = cleanup;
    window.addEventListener('pointerup', lifted, true);
    window.addEventListener('pointercancel', lifted, true);
  };

  const fire = () => {
    if (!onHold || fired.current) return;
    fired.current = true;
    forgetAfterRelease();
    window.clearTimeout(timer.current);
    hapticMedium();
    onHold();
  };

  return {
    /** The finger is down, before the hold fires and after it, until it lifts. */
    holding,
    handlers: {
      onPointerDown: (event: React.PointerEvent) => {
        clearReleaseGuards();
        fired.current = false;
        if (!onHold || event.button !== 0) return;
        pointerDown.current = true;
        origin.current = { x: event.clientX, y: event.clientY };
        setHolding(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(fire, HOLD_MS);
      },
      onPointerMove: (event: React.PointerEvent) => {
        const { x, y } = origin.current;
        if (Math.hypot(event.clientX - x, event.clientY - y) > MOVE_TOLERANCE_PX) release();
      },
      onPointerUp: release,
      onPointerCancel: release,
      onPointerLeave: release,
      onContextMenu: (event: React.MouseEvent) => {
        if (!onHold) return;
        event.preventDefault();
        fire();
      },
      onClick: () => {
        if (fired.current) {
          clearReleaseGuards();
          fired.current = false;
          return;
        }
        onTap();
      }
    }
  };
}
