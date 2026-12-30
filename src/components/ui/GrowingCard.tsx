import React, {
  FC,
  MutableRefObject,
  ReactNode,
  RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef
} from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { animate, motion, motionValue, usePresence, useReducedMotion, type HTMLMotionProps } from 'framer-motion';

import { glassScreenClassName } from 'components/ui/FloatingActionMenu';
import { outlineSurfaceClassName } from 'components/ui/surfaces';
import { cancelSpring, durations, playSpring, springs, usePreset } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import { HOST_MODAL_LAYER } from 'lib/ui/host-modal';
import { cn } from 'lib/ui/util';

/** Where a line of text was drawn before it moved to its new place in the card. */
export interface CarrySource {
  element: HTMLElement;
  left: number;
  top: number;
  fontSize: number;
}

export function carrySource(element: HTMLElement): CarrySource {
  const { left, top, height } = element.getBoundingClientRect();
  const scale = element.offsetHeight > 0 ? height / element.offsetHeight : 1;
  return { element, left, top, fontSize: parseFloat(getComputedStyle(element).fontSize) * scale };
}

export interface GrowingCardProps {
  /** The round button the card grows out of and goes back into, measured each time. */
  button: HTMLElement;
  buttonIcon: ReactNode;
  /** What the button's icon turns into: the icon in the footer's `data-glyph` element, if the footer has one. */
  glyph?: ReactNode;
  /** Read as the card leaves: back into its button, or up into the page it has opened. */
  leaveTo: RefObject<'button' | 'page'>;
  onClose: () => void;
  /** True while the card stands in for the button, so the button is never on screen twice. */
  onShown: (shown: boolean) => void;
  header: ReactNode;
  footer: ReactNode;
  /** The card's content. The element of the current stage is `[data-stage]`; its `data-carry` line travels. */
  children: ReactNode;
  stage: string;
  /** The line tapped or typed that the next `data-carry` line continues. */
  carryFrom: MutableRefObject<CarrySource | null>;
  'data-testid'?: string;
}

const CARD_RADIUS_PX = 28;
/** The speed the card leaves the button at, so it answers the tap at once and not from a standstill. */
const OPENING_SPEED = 2;
/** How far below its place the content starts, rising with the card's top edge. */
const RISE_PX = 28;
/** A finger that moves this far down the card drags it. */
const DRAG_START_PX = 8;
/** A flick this fast, or a drag past this share of the card, sends it away. */
const FLICK_PX_PER_S = 500;
const DISMISS_SHARE = 0.35;
/** How far back a release looks for the finger's speed. */
const VELOCITY_WINDOW_MS = 100;
/** The card covers the screen by now, so the page under it can be shown. */
const PAGE_COVER_MS = 300;

const lerp = (from: number, to: number, at: number) => from + (to - from) * at;
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
/** Upwards the card resists more the further it is pulled. */
const resist = (over: number) => (over * 0.55 * 400) / (400 + 0.55 * over);

/**
 * A card over the glass screen that is the button a person pressed, grown: one surface from the button to the card,
 * back into the button when it closes, or up into the page it opens. A change of content eases its height, with the
 * footer still and the rest riding the top edge. It follows a finger pulled down and a flick sends it away.
 *
 * The values are written to the elements in the same task as they are set, since a frame between a change of content
 * and the height that hides it would show. Reduced motion keeps the card in place and only fades it.
 */
export const GrowingCard: FC<GrowingCardProps> = props => (
  // The portal mounts its content a render late: the surface under it finds its elements in place when it starts.
  <Dialog.Portal forceMount>
    <div>
      <GrowingSurface {...props} />
    </div>
  </Dialog.Portal>
);

const GrowingSurface: FC<GrowingCardProps> = ({
  button,
  buttonIcon,
  glyph,
  leaveTo,
  onClose,
  onShown,
  header,
  footer,
  children,
  stage,
  carryFrom,
  'data-testid': testId
}) => {
  const [isPresent, safeToRemove] = usePresence();
  const reduceMotion = useReducedMotion();
  const fade = usePreset('fade');
  const contentRef = useRef<HTMLDivElement>(null);
  const glassRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const insideRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const glyphRef = useRef<HTMLDivElement>(null);

  const values = useMemo(
    () => ({
      /** 0 is the button, 1 the card. */
      grow: motionValue(0),
      /** How far the top edge is drawn below its place while the height eases. */
      lift: motionValue(0),
      drag: motionValue(0),
      glass: motionValue(0)
    }),
    []
  );
  /** `held` is how much larger than its rest the button was; `early` shows the content sooner, for the way in. */
  const from = useRef({ left: 0, top: 0, size: 0, held: 1, early: true });
  const height = useRef<number | null>(null);

  const draw = useCallback(() => {
    const card = cardRef.current;
    const shell = shellRef.current;
    const inside = insideRef.current;
    const top = topRef.current;
    const mark = glyphRef.current;
    if (!card || !shell || !inside || !top || !mark) return;
    const grow = values.grow.get();
    const lift = values.lift.get();
    const { left, top: buttonTop, size, held, early } = from.current;
    const width = card.offsetWidth;
    const tall = card.offsetHeight;
    const rest = 1 - grow;
    const inset = {
      top: rest * buttonTop + lift,
      right: rest * (width - left - size),
      bottom: rest * (tall - buttonTop - size),
      left: rest * left
    };
    const radius = Math.max(0, lerp(size / 2, CARD_RADIUS_PX, grow));
    shell.style.inset = `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px`;
    shell.style.borderRadius = `${radius}px`;
    const settled = grow === 1 && lift === 0;
    // One pixel in, so nothing is drawn on the shell's own edge.
    const edge = ({ top: t, right: r, bottom: b, left: l }: typeof inset) =>
      `${t + 1}px ${r + 1}px ${b + 1}px ${l + 1}px`;
    inside.style.clipPath = settled ? 'none' : `inset(${edge(inset)} round ${Math.max(0, radius - 1)}px)`;
    inside.style.opacity = String(early ? clamp01((grow - 0.28) / 0.5) : clamp01((grow - 0.35) / 0.5));
    const down = lift + (early ? Math.max(0, rest) * RISE_PX : 0);
    top.style.transform = down ? `translateY(${down}px)` : 'none';
    card.style.transform = values.drag.get() ? `translateY(${values.drag.get()}px)` : 'none';

    // The icon travels from the button's centre to the field's, and the field's own waits for it.
    const field = footerRef.current?.querySelector<HTMLElement>('[data-glyph]') ?? null;
    const travelling = grow < 0.995;
    mark.style.visibility = travelling ? 'visible' : 'hidden';
    if (field) field.style.visibility = travelling ? 'hidden' : 'visible';
    if (travelling) {
      const cardBox = card.getBoundingClientRect();
      const fieldBox = field?.getBoundingClientRect();
      const toX = fieldBox ? fieldBox.left + fieldBox.width / 2 - cardBox.left : width - size;
      const toY = fieldBox ? fieldBox.top + fieldBox.height / 2 - cardBox.top : tall - size;
      const x = lerp(left + size / 2, toX, grow);
      const y = lerp(buttonTop + size / 2, toY, grow);
      const scale = lerp(held, 1, clamp01(grow));
      mark.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) scale(${scale})`;
      const [resting, after] = mark.children;
      const turned = clamp01((grow - 0.1) / 0.35);
      const arrived = clamp01((grow - 0.45) / 0.35);
      if (resting instanceof HTMLElement) {
        resting.style.opacity = String(1 - turned);
        resting.style.transform = `scale(${lerp(1, 0.8, turned)})`;
      }
      if (after instanceof HTMLElement) {
        after.style.opacity = String(field ? arrived : 0);
        after.style.transform = `scale(${lerp(0.6, 1, arrived)})`;
      }
    }
  }, [values]);

  const drawGlass = useCallback(() => {
    const pulled = Math.min(Math.max(0, values.drag.get()) / 900, 0.35);
    if (glassRef.current) glassRef.current.style.opacity = String(values.glass.get() * (1 - pulled));
  }, [values]);

  const measureButton = useCallback(
    (opening: boolean) => {
      const card = cardRef.current?.getBoundingClientRect();
      if (!card) return;
      const box = button.getBoundingClientRect();
      // It leaves the button as large as the press has made it, and goes back to one at rest.
      const restSize = button.offsetWidth;
      const size = opening ? box.width : restSize;
      from.current = {
        left: box.left + (box.width - size) / 2 - card.left,
        top: box.top + (box.height - size) / 2 - (card.top - values.drag.get()),
        size,
        held: restSize > 0 ? size / restSize : 1,
        // Closed on its way in, the content goes on from what it shows.
        early: opening || values.grow.get() < 0.9
      };
    },
    [button, values]
  );

  useLayoutEffect(() => {
    const stops = [
      values.grow.on('change', draw),
      values.lift.on('change', draw),
      values.drag.on('change', () => {
        draw();
        drawGlass();
      }),
      values.glass.on('change', drawGlass)
    ];
    return () => stops.forEach(stop => stop());
  }, [draw, drawGlass, values]);

  /** After any change of content: the card is drawn at the height it had, and eases to the new one. */
  const settle = useCallback(() => {
    const card = cardRef.current;
    const scroller = scrollRef.current;
    if (!card || !scroller) return;
    const current = scroller.querySelector<HTMLElement>(`[data-stage="${CSS.escape(stage)}"]`);
    // Only a body taller than its room scrolls: a line travelling in from below must not be cut off.
    const scrolls = (current?.offsetHeight ?? 0) > scroller.clientHeight + 1;
    scroller.style.overflowY = scrolls ? 'auto' : 'visible';
    scroller.style.touchAction = scrolls ? 'pan-y' : 'none';

    const next = card.offsetHeight;
    const last = height.current;
    height.current = next;
    if (last === null || last === next) return;
    if (reduceMotion || values.grow.get() < 0.5) {
      draw();
      return;
    }
    // A jump, so the spring starts at the speed the edge had and not at the speed of this correction.
    const velocity = values.lift.getVelocity();
    values.lift.jump(values.lift.get() + next - last);
    draw();
    animate(values.lift, 0, { ...springs.morphExpand, velocity });
  }, [draw, reduceMotion, stage, values]);

  const carried = useRef<CarrySource | null>(null);
  useLayoutEffect(() => {
    settle();
    const line = scrollRef.current?.querySelector<HTMLElement>(
      `[data-stage="${CSS.escape(stage)}"] [data-carry="true"]`
    );
    if (!line) {
      carried.current = null;
      return;
    }
    if (carried.current?.element === line) return;
    // An answer can come while the question is still on its way: it goes on from where it is drawn.
    const before = carried.current;
    const source = carryFrom.current ?? (before?.element.isConnected ? carrySource(before.element) : before);
    carryFrom.current = null;
    const now = carrySource(line);
    carried.current = { ...now, top: now.top - values.lift.get() };
    if (!source || reduceMotion) return;
    if (!(source.element instanceof HTMLInputElement)) source.element.style.visibility = 'hidden';
    const dx = source.left - now.left;
    const dy = source.top - now.top;
    const grown = now.fontSize > 0 ? source.fontSize / now.fontSize - 1 : 0;
    const distance = Math.hypot(dx, dy);
    if (distance < 1) return;
    line.style.transformOrigin = '0 0';
    playSpring(
      line,
      springs.morphExpand,
      distance,
      0,
      left => {
        const share = left / distance;
        return left === 0
          ? { transform: 'none' }
          : { transform: `translate(${dx * share}px, ${dy * share}px) scale(${1 + grown * share})` };
      },
      'px'
    );
  });

  useEffect(() => {
    if (!cardRef.current || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(settle);
    observer.observe(cardRef.current);
    return () => observer.disconnect();
  }, [settle]);

  const thrown = useRef(0);
  useLayoutEffect(() => {
    const card = cardRef.current;
    const shell = shellRef.current;
    const inside = insideRef.current;
    if (!card || !shell || !inside) return undefined;
    let live = true;
    const done = () => {
      if (!live) return;
      onShown(false);
      safeToRemove?.();
    };
    const timers: number[] = [];
    let frame = 0;

    const anims: Array<{ stop?: () => void }> = [];
    if (isPresent) {
      cancelSpring(shell);
      shell.style.transform = '';
      shell.style.transformOrigin = '';
      shell.style.borderRadius = '';
      shell.style.opacity = '';
      inside.style.opacity = '';
      onShown(true);
      if (reduceMotion) {
        values.grow.set(1);
        draw();
        card.style.opacity = '0';
        anims.push(animate(card, { opacity: 1 }, fade.transition));
      } else {
        measureButton(true);
        draw();
      }
      drawGlass();
      // The first frames are long ones, since the card and the glass are made in them. A spring started now would
      // jump to catch up, so it starts when they are over.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (!reduceMotion) {
            measureButton(true);
            anims.push(animate(values.grow, 1, { ...springs.morphExpand, velocity: OPENING_SPEED }));
          }
          anims.push(
            animate(values.glass, 1, reduceMotion ? fade.transition : { duration: durations.normal, ease: 'easeOut' })
          );
        });
      });
    } else if (reduceMotion) {
      anims.push(animate(values.glass, 0, fade.transition));
      anims.push(animate(card, { opacity: 0 }, { ...fade.transition, onComplete: done }));
    } else if (leaveTo.current === 'page') {
      values.lift.jump(0);
      values.grow.jump(1);
      draw();
      anims.push(animate(inside, { opacity: 0 }, { duration: durations.fast }));
      const box = shell.getBoundingClientRect();
      const distance = Math.max(box.top, 1);
      const wide = box.width > 0 ? window.innerWidth / box.width - 1 : 0;
      const high = box.height > 0 ? window.innerHeight / box.height - 1 : 0;
      shell.style.transformOrigin = '0 0';
      playSpring(
        shell,
        springs.morphExpand,
        distance,
        0,
        left => {
          const at = 1 - left / distance;
          const across = 1 + wide * at;
          const down = 1 + high * at;
          // The scale would stretch the corners, so the radius takes it back out on each axis.
          const radius = Math.max(0, CARD_RADIUS_PX * (1 - at));
          return {
            transform: `translate(${-box.left * at}px, ${-box.top * at}px) scale(${across}, ${down})`,
            borderRadius: `${radius / across}px / ${radius / down}px`
          };
        },
        'px'
      );
      timers.push(
        window.setTimeout(() => {
          onShown(false);
          values.glass.jump(0);
          drawGlass();
          anims.push(animate(shell, { opacity: 0 }, { ...fade.transition, onComplete: done }));
        }, PAGE_COVER_MS)
      );
    } else {
      measureButton(false);
      anims.push(animate(values.glass, 0, { ...fade.transition, delay: durations.exit }));
      anims.push(animate(values.drag, 0, { ...springs.morphCollapse, velocity: thrown.current }));
      anims.push(animate(values.lift, 0, springs.morphCollapse));
      anims.push(
        animate(values.grow, 0, { ...springs.morphCollapse, restDelta: 0.002, restSpeed: 0.05, onComplete: done })
      );
    }
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      timers.forEach(timer => window.clearTimeout(timer));
      anims.forEach(anim => anim.stop?.());
      cancelSpring(shell);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs as the card comes or goes; the rest is read then
  }, [isPresent]);

  const finger = useRef<{ id: number; x: number; y: number; dragging: boolean; trail: [number, number][] } | null>(
    null
  );
  const dragged = useRef(false);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    dragged.current = false;
    if (finger.current || reduceMotion || !isPresent || event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    const scroller = scrollRef.current;
    if (target?.closest('input') || (scroller?.style.overflowY === 'auto' && scroller.contains(target))) return;
    finger.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false, trail: [] };
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const held = finger.current;
    if (!held || held.id !== event.pointerId) return;
    const moved = event.clientY - held.y;
    if (!held.dragging) {
      if (Math.abs(moved) < DRAG_START_PX || Math.abs(moved) < Math.abs(event.clientX - held.x)) return;
      held.dragging = true;
      dragged.current = true;
      // The row under the finger is being pulled, not pressed.
      scrollRef.current?.setAttribute('data-dragging', '');
      held.y = event.clientY - values.drag.get();
      event.currentTarget.setPointerCapture(event.pointerId);
      values.drag.stop();
    }
    const y = event.clientY - held.y;
    held.trail = [...held.trail.filter(([at]) => event.timeStamp - at < VELOCITY_WINDOW_MS), [event.timeStamp, y]];
    values.drag.set(y < 0 ? -resist(-y) : y);
  };
  const onPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const held = finger.current;
    if (!held || held.id !== event.pointerId) return;
    finger.current = null;
    if (event.type === 'pointercancel') dragged.current = false;
    if (!held.dragging) return;
    scrollRef.current?.removeAttribute('data-dragging');
    const trail = held.trail.filter(([at]) => event.timeStamp - at < VELOCITY_WINDOW_MS);
    const first = trail[0];
    const last = trail[trail.length - 1];
    const speed = first && last && last[0] > first[0] ? ((last[1] - first[1]) / (last[0] - first[0])) * 1000 : 0;
    const far = values.drag.get() > (cardRef.current?.offsetHeight ?? 0) * DISMISS_SHARE;
    if (event.type !== 'pointercancel' && (speed > FLICK_PX_PER_S || (far && speed >= 0))) {
      hapticLight();
      thrown.current = speed;
      onClose();
    } else {
      thrown.current = 0;
      animate(values.drag, 0, { ...springs.dragRelease, velocity: speed });
    }
  };

  return (
    <>
      <Dialog.Overlay asChild forceMount>
        <div ref={glassRef} className={cn(glassScreenClassName, 'data-[state=closed]:pointer-events-none')} />
      </Dialog.Overlay>
      <Dialog.Content
        ref={contentRef}
        forceMount
        aria-describedby={undefined}
        onOpenAutoFocus={event => {
          event.preventDefault();
          contentRef.current?.focus();
        }}
        onClick={event => {
          if (event.target === event.currentTarget) onClose();
        }}
        data-testid={testId}
        className={cn(
          'fixed inset-0 flex flex-col items-center justify-end px-3 outline-none',
          'pt-[max(16px,env(safe-area-inset-top))] pb-[max(var(--app-safe-bottom,16px),calc(var(--keyboard-height,0px)+12px))] data-[state=closed]:pointer-events-none',
          HOST_MODAL_LAYER
        )}
      >
        <div
          ref={cardRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onClickCapture={event => {
            // A drag that started on a row is not a tap on it.
            if (dragged.current) event.stopPropagation();
            dragged.current = false;
          }}
          className="relative flex max-h-full min-h-0 w-full max-w-md touch-none flex-col text-ink"
        >
          <div
            ref={shellRef}
            aria-hidden
            className={cn(
              'absolute',
              outlineSurfaceClassName,
              'shadow-[0_8px_32px_rgba(0,0,0,0.1)] dark:shadow-[0_8px_32px_rgba(0,0,0,0.35)]'
            )}
          />
          <div ref={insideRef} className="relative flex min-h-0 flex-col p-5">
            <div ref={topRef} className="flex min-h-0 flex-col gap-5">
              {header}
              <div
                ref={scrollRef}
                className="relative -mx-1 flex min-h-0 flex-col overscroll-contain px-1 [&[data-dragging]_button]:bg-transparent!"
                aria-live="polite"
              >
                {children}
              </div>
            </div>
            {/* Its own ground, so a line riding the top edge passes behind the field and not through it. */}
            <div
              ref={footerRef}
              className="relative -mx-[19px] -mb-[19px] shrink-0 rounded-b-[27px] bg-page px-[19px] pt-5 pb-[19px]"
            >
              {footer}
            </div>
          </div>
          <div ref={glyphRef} aria-hidden className="pointer-events-none absolute top-0 left-0 text-accent-primary">
            <span className="flex">{buttonIcon}</span>
            <span className="absolute inset-0 flex items-center justify-center">{glyph}</span>
          </div>
        </div>
      </Dialog.Content>
    </>
  );
};

/** One stage of a card's content. What it replaces fades where it was, at once, so two stages are never both read. */
export const CardStage = React.forwardRef<HTMLDivElement, HTMLMotionProps<'div'> & { stage: string }>(
  ({ stage, ...rest }, ref) => <motion.div {...rest} ref={ref} data-stage={stage} className="flex flex-col gap-4" />
);
