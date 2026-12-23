import { type RefObject, useLayoutEffect, useRef } from 'react';

import { useIsPresent, useReducedMotion } from 'framer-motion';

import { usePageActive } from 'app/layouts/page-active';
import { peekSwipeBackHandoff } from 'app/layouts/swipe-back-handoff';
import { durations, springKeyframes, springs } from 'lib/animation';
import { isMobile } from 'lib/platform';

import { type CarrySnapshot, flyCarried, ghostOf, hideCarriedIn, landCarried, snapshotCarried } from './carry';

/** The next step takes over within a frame or two; a picture nothing took over goes after this long. */
const HOLD_TTL_MS = 500;

interface FooterButton {
  top: number;
  opacity: string;
  backgroundColor: string;
}

interface LeavingStep {
  root: HTMLElement;
  values: CarrySnapshot;
  ghost: HTMLElement | null;
  button: FooterButton | null;
  /** `keepGhost`: the flight took the picture over. */
  release: (keepGhost?: boolean) => void;
}

// One flow is on screen at a time, so its screens meet here: the step that is leaving, the step on
// screen, and the pushed page above it.
let leavingStep: LeavingStep | null = null;
let stepOnScreen: HTMLElement | null = null;
let pageOnTop: HTMLElement | null = null;
/** The step's values as drawn when a page began to cover it. */
let coveredValues: CarrySnapshot = [];

const footerButton = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-flow-footer] button');

function readButton(root: HTMLElement): FooterButton | null {
  const button = footerButton(root);
  if (!button) return null;
  const { opacity, backgroundColor } = getComputedStyle(button);
  return { top: button.getBoundingClientRect().top, opacity, backgroundColor };
}

/** Pictures the step where it stands and hides the real one, which the bars around it are about to move. */
function holdStep(root: HTMLElement): void {
  landCarried();
  leavingStep?.release();
  const values = snapshotCarried(root);
  const button = readButton(root);
  const ghost = ghostOf(root);
  if (ghost) {
    document.body.append(ghost);
    root.style.visibility = 'hidden';
  }
  const timer = window.setTimeout(() => step.release(), HOLD_TTL_MS);
  const step: LeavingStep = {
    root,
    values,
    ghost,
    button,
    release: keepGhost => {
      window.clearTimeout(timer);
      if (leavingStep === step) leavingStep = null;
      if (!keepGhost) ghost?.remove();
      root.style.visibility = '';
    }
  };
  leavingStep = step;
}

/** The footer's button carries on from the last step's: its place, and its look (enabled or not). */
function continueButton(root: HTMLElement, from: FooterButton): void {
  const button = footerButton(root);
  const to = readButton(root);
  if (!button?.animate || !to) return;
  const glide = springKeyframes(springs.standard, from.top - to.top, 0, y => ({ translate: `0 ${y}px` }), 'px');
  if (glide) button.animate(glide.keyframes, { duration: glide.duration, easing: 'linear' });
  button.animate(
    [
      { opacity: from.opacity, backgroundColor: from.backgroundColor },
      { opacity: to.opacity, backgroundColor: to.backgroundColor }
    ],
    { duration: durations.fast * 1000, easing: 'ease-out' }
  );
}

/** Fades in everything around the footer, whose button carries on from the last step's. */
function fadeInAroundFooter(root: HTMLElement) {
  const fade = { duration: durations.fast * 1000, delay: 40, easing: 'ease-out', fill: 'backwards' } as const;
  const visit = (el: Element) => {
    if (el.matches('[data-flow-footer]')) return;
    if (el.querySelector('[data-flow-footer]')) Array.from(el.children).forEach(visit);
    else el.animate?.([{ opacity: 0 }, { opacity: 1 }], fade);
  };
  visit(root);
}

/** One step of a flow whose steps swap in place (`Navigator`), or that a pushed page covers and reveals. */
export function useCarryStep(ref: RefObject<HTMLElement>): void {
  const still = !!useReducedMotion() || !isMobile();
  const active = usePageActive();
  const wasActive = useRef(active);
  const present = useIsPresent();

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || still) return undefined;
    if (active) stepOnScreen = root;
    const left = leavingStep;
    if (left && active) {
      const { values, ghost, button } = left;
      if (ghost) hideCarriedIn(ghost, values, snapshotCarried(root));
      fadeInAroundFooter(root);
      if (button) continueButton(root, button);
      flyCarried(values, root, ghost ?? undefined);
      // The flight has taken the picture onto its own layer, and removes it.
      left.release(true);
    }
    return undefined;
  }, [active, ref, still]);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || still) return undefined;
    return () => {
      landCarried();
      if (stepOnScreen === root) stepOnScreen = null;
    };
  }, [ref, still]);

  // In the cleanup, because that is the first thing a commit runs, children before parents: the flow shows
  // or hides the bars around this step in the same commit, and this has to read the step before it moves.
  const leaving = useRef(false);
  leaving.current = !present && active;
  useLayoutEffect(() => {
    const root = ref.current;
    if (!present || still || !root) return undefined;
    // Turned back before it was gone: the real step is the one on screen again.
    if (leavingStep?.root === root) leavingStep.release();
    return () => {
      if (leaving.current) holdStep(root);
    };
  }, [present, still, ref]);

  // Read in the cleanup for the same reason: the flow lets go of the bars it hides as a page covers it.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!active || still || !root) return undefined;
    return () => {
      landCarried();
      coveredValues = root.isConnected ? snapshotCarried(root) : [];
    };
  }, [active, still, ref]);

  // Back from the page above. A swipe has already moved that page away under the finger.
  useLayoutEffect(() => {
    const returned = active && !wasActive.current;
    wasActive.current = active;
    if (!returned || still || !ref.current || !pageOnTop || peekSwipeBackHandoff()) return;
    const root = ref.current;
    const from = snapshotCarried(pageOnTop);
    // After this commit, still before paint: the flow hides its bars again in a parent's effect.
    queueMicrotask(() => {
      if (root.isConnected) flyCarried(from, root);
    });
  }, [active, ref, still]);
}

/** A page pushed over a flow's step (`FullScreenPage entrance="dissolve"`), taking that step's values. */
export function useCarryPage(ref: RefObject<HTMLElement>): void {
  const still = !!useReducedMotion() || !isMobile();
  const active = usePageActive();
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || still || !active) return undefined;
    pageOnTop = root;
    if (stepOnScreen?.isConnected) flyCarried(coveredValues, root);
    coveredValues = [];
    return () => {
      if (pageOnTop === root) pageOnTop = null;
    };
  }, [active, ref, still]);
}
