import { RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { cubicBezier, useReducedMotion } from 'framer-motion';

import { cancelSpring, easings, playKeyframes, springProgressAt, springs } from 'lib/animation';
import { useKeyboardOpen } from 'lib/mobile/keyboard-inset';

/**
 * How a marked part (`data-tuck`) moves between a page's resting layout and the tucked one:
 * - `line`: straight to its new place.
 * - `figure`: the amount, which also grows or shrinks from its left edge.
 * - `selector`: the token pill. It goes right, then up; it comes back in one curve.
 * - `clear`: the field's clear button, out of sight while the pill passes over it.
 */
type TuckPart = 'line' | 'figure' | 'selector' | 'clear';

interface Drawn {
  left: number;
  top: number;
  height: number;
  fontSize: number;
}

type Places = Map<HTMLElement, Drawn>;

const FRAME_MS = 1000 / 60;
const MOVE_MS = 520;
/** The pill starts up only once it is on its way right, so it does not cross the lines it sat under. */
const PILL_RISE_DELAY_MS = 30;
/** On the way back it drops clear of the figure before it swings left. */
const PILL_SWING_DELAY_MS = 15;
const PILL_SWING_MS = 460;

function drawn(el: HTMLElement): Drawn {
  const box = el.getBoundingClientRect();
  const field = el.dataset.tuck === 'figure' ? (el.querySelector('input') ?? el) : el;
  const scale = el.offsetWidth ? box.width / el.offsetWidth : 1;
  return {
    left: box.left,
    top: box.top,
    height: box.height,
    fontSize: (parseFloat(getComputedStyle(field).fontSize) || 1) * scale
  };
}

function places(root: HTMLElement): Places {
  return new Map(Array.from(root.querySelectorAll<HTMLElement>('[data-tuck]'), el => [el, drawn(el)]));
}

const along = (spring: (typeof springs)[keyof typeof springs], ms: number) =>
  ms <= 0 ? 0 : springProgressAt(spring, ms / 1000, 0, 1, 0).value;

/** The keyframes that take a part from where it was drawn to its new place, `ms` after the move began. */
export function tuckFrame(part: TuckPart, tucking: boolean, from: Drawn, to: Drawn, ms: number): Keyframe {
  const pill = part === 'selector';
  // Up with the button that rides the keyboard; back down with a soft landing.
  const y = tucking ? along(springs.standard, pill ? ms - PILL_RISE_DELAY_MS : ms) : along(springs.tuckRelease, ms);
  const x = !pill
    ? y
    : tucking
      ? along(springs.tabIconPop, ms)
      : cubicBezier(...easings.swingBack)(Math.min(1, Math.max(0, ms - PILL_SWING_DELAY_MS) / PILL_SWING_MS));
  const grown = part === 'figure' ? from.fontSize / to.fontSize : 1;
  const scale = grown + (1 - grown) * y;
  const dx = (from.left - to.left) * (1 - x);
  const dy = (from.top + from.height / 2 - (to.top + to.height / 2)) * (1 - y);
  const frame: Keyframe = { transform: `translate(${dx}px, ${dy}px) scale(${scale})` };
  if (part === 'clear') frame.opacity = ms <= 0 ? 1 : Math.min(1, Math.max(0, (ms - MOVE_MS * 0.55) / 120));
  return frame;
}

const isPart = (part: string | undefined): part is TuckPart =>
  part === 'line' || part === 'figure' || part === 'selector' || part === 'clear';

const unclipped = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function play(from: Places, root: HTMLElement, tucking: boolean) {
  for (const el of from.keys()) cancelSpring(el);
  const to = places(root);
  const frames = Math.round(MOVE_MS / FRAME_MS);
  // The page's scroller has already shrunk to the room above the keyboard: unclipped, the lower side is seen on
  // its way up instead of appearing at the end.
  const scroller = root.closest<HTMLElement>('[data-home-pane-body]');
  if (scroller && scroller.scrollTop === 0) {
    scroller.style.overflow = 'visible';
    clearTimeout(unclipped.get(scroller));
    unclipped.set(
      scroller,
      setTimeout(() => (scroller.style.overflow = ''), MOVE_MS)
    );
  }
  for (const [el, end] of to) {
    const start = from.get(el);
    const part = el.dataset.tuck;
    if (!start || !isPart(part)) continue;
    const keyframes = Array.from({ length: frames }, (_, i) => ({
      ...tuckFrame(part, tucking, start, end, i * FRAME_MS),
      offset: i / frames
    }));
    const rest: Keyframe = part === 'clear' ? { transform: 'none', opacity: 1 } : { transform: 'none' };
    // A growing figure keeps its left edge.
    if (part === 'figure') el.style.transformOrigin = '0 50%';
    playKeyframes(el, [...keyframes, { ...rest, offset: 1 }], MOVE_MS, { transform: '', opacity: '' });
  }
}

/** Room past the last digit that still puts the caret at the end of the figure. */
const CARET_REACH_PX = 44;

/**
 * While the page is tucked, a tap on anything but a number or a control puts the keyboard away. An amount's field
 * is as wide as its row, so the empty space beside the figure counts as away too, once that field has focus: the
 * first tap on the other amount still moves the caret there.
 */
function closeOnTapAway(page: HTMLElement): () => void {
  let focusedBefore: Element | null = null;
  const onPointerDown = () => {
    focusedBefore = document.activeElement;
  };
  const onClick = (event: MouseEvent) => {
    const { target } = event;
    if (!(target instanceof Element) || target.closest('button, a, [role="button"]')) return;
    const figure = target.closest('[data-tuck="figure"]');
    if (figure) {
      if (!focusedBefore || !figure.contains(focusedBefore)) return;
      const digits = figure.querySelector('[data-figure-width]') ?? figure;
      if (event.clientX <= digits.getBoundingClientRect().right + CARET_REACH_PX) return;
    }
    // The amount's row would hand the focus straight back.
    event.stopPropagation();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  };
  page.addEventListener('pointerdown', onPointerDown, true);
  page.addEventListener('click', onClick, true);
  return () => {
    page.removeEventListener('pointerdown', onPointerDown, true);
    page.removeEventListener('click', onClick, true);
  };
}

/**
 * True while the soft keyboard is up for a text field inside `root`: the page then draws its tucked layout, so
 * everything it says fits above the keyboard. Layout snaps, like the keyboard inset (see `useSlideOnReflow`), and
 * each part marked `data-tuck` is moved from where it was drawn with a transform. It picks up from mid-flight.
 */
export function useKeyboardTuck(root: RefObject<HTMLElement | null>): boolean {
  const keyboardOpen = useKeyboardOpen();
  const reduceMotion = useReducedMotion();
  // Which page the keyboard is for: a sheet's search field raises it too.
  const [editing, setEditing] = useState(false);
  const [tucked, setTucked] = useState(false);
  const from = useRef<Places | null>(null);
  const wanted = keyboardOpen && editing;

  useEffect(() => {
    const onFocusIn = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
      setEditing(!!root.current?.contains(target));
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, [root]);

  // Read where everything is drawn while the old layout is still in place; the state it sets lands before a paint.
  useLayoutEffect(() => {
    if (wanted === tucked) return;
    from.current = root.current && places(root.current);
    setTucked(wanted);
  }, [root, wanted, tucked]);

  useLayoutEffect(() => {
    const start = from.current;
    from.current = null;
    if (!start || !root.current || reduceMotion) return;
    play(start, root.current, tucked);
  }, [root, tucked, reduceMotion]);

  useEffect(() => {
    const page = root.current?.closest<HTMLElement>('[data-home-pane-body]') ?? root.current;
    return tucked && page ? closeOnTapAway(page) : undefined;
  }, [root, tucked]);

  return tucked;
}
