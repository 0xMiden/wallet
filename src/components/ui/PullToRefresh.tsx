import React, { FC, ReactNode, TouchEvent, useEffect, useRef, useState } from 'react';

import { useReducedMotion } from 'framer-motion';

import { cancelSpring, playSpring, resolveTransition, scaleKeyframe, springs } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

/** How far the page has to come down before letting go refreshes, in px. */
const READY_PX = 72;
/** Where the page waits while it refreshes. */
const REST_PX = 58;
/** A finger's travel before its direction counts. */
const SLOP_PX = 4;
/** The page gives less the further it is pulled, and never gives more than this. */
const LIMIT_PX = 200;
const GIVE = 0.7;
/** The content's own space above it (`pt-3`), part of the gap the spinner is centred in. */
const CONTENT_TOP_PX = 12;
const SPINNER_PX = 28;
const SPOKES = [0, 1, 2, 3, 4, 5, 6, 7];
const SPOKE_OPACITY = 0.85;
/** A read that answers at once still shows as a refresh, not as a flicker. */
const MIN_SPIN_MS = 700;

const pageOffset = (finger: number) => (GIVE * finger * LIMIT_PX) / (LIMIT_PX + GIVE * finger);
/** How far a finger has to be for the page to be at `offset`: a page caught on its way back stays put. */
const fingerOffset = (offset: number) => (offset * LIMIT_PX) / (GIVE * (LIMIT_PX - offset));

const pageFrame = (y: number): Keyframe => ({ transform: `translateY(${y}px)` });
const spinnerFrame = (y: number): Keyframe => ({
  transform: `translateY(${(y + CONTENT_TOP_PX - SPINNER_PX) / 2}px)`
});

interface Pull {
  startX: number;
  startY: number;
  /** Set once the finger clearly means down. */
  pulling: boolean;
  ready: boolean;
}

export interface PullToRefreshProps {
  /** Off, this is a plain scroller. */
  enabled: boolean;
  onRefresh: () => Promise<void>;
  /** Read out while it refreshes. */
  label: string;
  /** Layout of the content. Its top padding is set here. */
  contentClassName?: string;
  children: ReactNode;
  'data-testid'?: string;
}

/**
 * A page's scroller that refreshes when pulled down from the top, with the iPhone's own spinner: its spokes light up
 * around the clock as the page comes down, and it turns while the refresh runs. The finger moves the page and the
 * spinner directly, so a pull never renders the page.
 */
export const PullToRefresh: FC<PullToRefreshProps> = ({
  enabled,
  onRefresh,
  label,
  contentClassName,
  children,
  'data-testid': dataTestId
}) => {
  const reduceMotion = useReducedMotion();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const spinnerRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const spokesRef = useRef<SVGGElement>(null);
  const pullRef = useRef<Pull | null>(null);
  const offsetRef = useRef(0);
  const busyRef = useRef(false);
  const [spinning, setSpinning] = useState(false);

  useEffect(() => {
    const animated = [contentRef.current, spinnerRef.current, popRef.current];
    return () => animated.forEach(el => el && cancelSpring(el));
  }, []);

  const light = (opacityOf: (spoke: number) => number) =>
    [...(spokesRef.current?.children ?? [])].forEach((spoke, i) =>
      spoke.setAttribute('opacity', String(Math.min(1, Math.max(0, opacityOf(i))) * SPOKE_OPACITY))
    );

  /** Move the page, with the spinner in the middle of the gap it leaves. */
  const move = (to: number, glide: boolean, done?: () => void) => {
    const content = contentRef.current;
    const spinner = spinnerRef.current;
    if (!content || !spinner) return;
    const from = glide ? offsetRef.current : to;
    offsetRef.current = to;
    const transition = resolveTransition(reduceMotion, springs.pageCard);
    playSpring(spinner, transition, from, to, spinnerFrame, 'px');
    const animation = playSpring(content, transition, from, to, pageFrame, 'px');
    if (!done) return;
    if (animation) animation.onfinish = done;
    else done();
  };

  const scaleSpinner = (from: number, to: number) => {
    if (popRef.current) {
      playSpring(popRef.current, resolveTransition(reduceMotion, springs.snappy), from, to, scaleKeyframe, 'scale');
    }
  };

  const clearSpinner = () => {
    setSpinning(false);
    light(() => 0);
    scaleSpinner(1, 1);
  };

  const refresh = async () => {
    busyRef.current = true;
    setSpinning(true);
    // The brightest spoke leads and the ones behind it fade; the turn is the svg's own.
    light(i => 1 - (0.8 * ((SPOKES.length - i) % SPOKES.length)) / (SPOKES.length - 1));
    move(REST_PX, true);
    await Promise.all([onRefresh(), new Promise(resolve => setTimeout(resolve, MIN_SPIN_MS))]);
    busyRef.current = false;
    scaleSpinner(1, 0);
    move(0, true, clearSpinner);
  };

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    if (!touch || event.touches.length !== 1 || busyRef.current) return;
    // React also sends up the touches of a sheet opened from the page, which is drawn outside it.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    if (event.currentTarget.scrollTop > 0) return;
    pullRef.current = { startX: touch.clientX, startY: touch.clientY, pulling: false, ready: false };
  };

  const endPull = () => {
    const pull = pullRef.current;
    pullRef.current = null;
    if (!pull?.pulling) return;
    if (pull.ready) void refresh();
    else move(0, true, clearSpinner);
  };

  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const pull = pullRef.current;
    const touch = event.touches[0];
    if (!pull || !touch || event.touches.length !== 1 || event.currentTarget.scrollTop > 0) return;

    if (!pull.pulling) {
      const down = touch.clientY - pull.startY;
      const aside = Math.abs(touch.clientX - pull.startX);
      // Too small to tell which way it goes.
      if (Math.max(Math.abs(down), aside) < SLOP_PX) return;
      // Sideways belongs to the content under the finger and up to the native scroller.
      if (down <= 0 || aside > down) {
        pullRef.current = null;
        return;
      }
      pull.pulling = true;
      const top = scrollerRef.current?.getBoundingClientRect().top ?? 0;
      const drawn = Math.max(0, (contentRef.current?.getBoundingClientRect().top ?? 0) - top);
      pull.startY -= fingerOffset(drawn);
      clearSpinner();
    }

    const finger = touch.clientY - pull.startY;
    if (finger <= 0) {
      pull.ready = false;
      move(0, false);
      endPull();
      return;
    }
    if (event.cancelable) event.preventDefault();
    const offset = pageOffset(finger);
    move(offset, false);
    const lit = Math.min(1, offset / READY_PX) * SPOKES.length;
    light(i => lit - i);
    const ready = offset >= READY_PX;
    if (ready && !pull.ready) {
      hapticLight();
      scaleSpinner(1.2, 1);
    }
    pull.ready = ready;
  };

  return (
    <div
      ref={scrollerRef}
      className="relative flex-1 min-h-0 overflow-y-auto overscroll-y-contain"
      data-testid={dataTestId}
      onTouchStart={enabled ? onTouchStart : undefined}
      onTouchMove={enabled ? onTouchMove : undefined}
      onTouchEnd={enabled ? endPull : undefined}
      onTouchCancel={enabled ? endPull : undefined}
    >
      {enabled && (
        <div
          className="pointer-events-none absolute inset-x-0 top-0 flex justify-center text-ink"
          data-testid="pull-to-refresh-indicator"
          aria-live="polite"
        >
          <div ref={spinnerRef}>
            <div ref={popRef}>
              <svg
                viewBox="0 0 28 28"
                width={SPINNER_PX}
                height={SPINNER_PX}
                aria-hidden="true"
                className={cn('block', spinning && 'animate-spin [animation-timing-function:steps(8)]')}
              >
                <g ref={spokesRef} fill="currentColor">
                  {SPOKES.map(i => (
                    <rect
                      key={i}
                      x="12.6"
                      width="2.8"
                      height="8"
                      rx="1.4"
                      transform={`rotate(${i * 45} 14 14)`}
                      opacity="0"
                    />
                  ))}
                </g>
              </svg>
            </div>
          </div>
          {spinning && <span className="sr-only">{label}</span>}
        </div>
      )}

      <div
        ref={contentRef}
        className={cn('relative bg-app-bg pt-3', contentClassName)}
        style={{ transform: 'translateY(0px)' }}
      >
        {children}
      </div>
    </div>
  );
};
