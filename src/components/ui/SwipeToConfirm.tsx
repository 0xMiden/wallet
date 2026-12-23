import React, { FC, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useReducedMotion } from 'framer-motion';

import { ACCENT_CLASSES, FlowAccent } from 'components/flow/accent';
import { FlowSpinner } from 'components/flow/FlowSpinner';
import { durations, easings } from 'lib/animation';
import { hapticLight, hapticMedium } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

/** How far along the track a release confirms, as a share of the knob's travel. */
const CONFIRM_AT = 0.8;
/** A fast flick confirms from shorter, in px per ms. */
const FLICK_VELOCITY = 0.6;
/** A flick counts only while the finger was still moving this recently, in ms, as in the edge swipe. */
const FLICK_WINDOW_MS = 100;
const KNOB_INSET_PX = 4;

export interface SwipeToConfirmProps {
  /** The action, read on the track and as the control's accessible name ("Swipe to swap"). */
  label: string;
  onConfirm: () => void;
  disabled?: boolean;
  /** The confirmed action is running: the knob holds at the end with a spinner. */
  loading?: boolean;
  /** Keep the label at full opacity while `loading` is true (for status copy like generating a deposit address). */
  showLabelWhileLoading?: boolean;
  accent?: FlowAccent;
  /** Fires light/medium haptic feedback on drag and confirmation when true (default). */
  haptic?: boolean;
  'data-testid'?: string;
}

/**
 * A primary action confirmed by dragging the knob across the track, for an action that must not
 * fire on a stray tap. A release short of the end springs the knob back. A keyboard press
 * (Enter or Space) confirms at once, so the control is never drag-only.
 *
 * The knob moves on `transform` alone, written straight to its style while dragging and played as
 * Web Animations on release, so the drag keeps up with the finger on a busy main thread.
 */
export const SwipeToConfirm: FC<SwipeToConfirmProps> = ({
  label,
  onConfirm,
  disabled = false,
  loading = false,
  showLabelWhileLoading = false,
  accent = 'brand',
  haptic = true,
  'data-testid': dataTestId
}) => {
  const trackRef = useRef<HTMLButtonElement>(null);
  const knobRef = useRef<HTMLSpanElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  // The drag in progress, held by the one pointer that started it: another finger's events never move or end it.
  const drag = useRef<{
    pointerId: number;
    startX: number;
    x: number;
    lastX: number;
    lastT: number;
    velocity: number;
  } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  // Where the knob is drawn, so a glide starts from there whatever moved it last.
  const at = useRef(0);
  const reduceMotion = useReducedMotion();
  const accentClasses = ACCENT_CLASSES[accent];

  const travel = () => {
    const track = trackRef.current,
      knob = knobRef.current;
    return track && knob ? track.clientWidth - knob.offsetWidth - KNOB_INSET_PX * 2 : 0;
  };
  const place = (x: number) => {
    const knob = knobRef.current,
      text = labelRef.current,
      max = travel();
    at.current = x;
    if (knob) knob.style.transform = `translateX(${x}px)`;
    if (text && max > 0) {
      text.style.opacity = showLabelWhileLoading && loading ? '1' : String(Math.max(0, 1 - (x / max) * 1.6));
    }
  };
  const glide = (to: number, onDone?: () => void) => {
    const knob = knobRef.current;
    const from = at.current;
    place(to);
    if (!knob || reduceMotion || typeof knob.animate !== 'function') return onDone?.();
    knob
      .animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], {
        duration: durations.normal * 1000,
        easing: `cubic-bezier(${easings.easeOutCubic.join(', ')})`
      })
      .finished.then(
        () => onDone?.(),
        () => undefined
      );
  };

  const confirm = () => {
    if (confirmed || disabled || loading) return;
    setConfirmed(true);
    if (haptic) void hapticMedium();
    onConfirm();
  };

  // The action finished without leaving the page (it failed, or was refused): the knob goes home.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (loading) {
      wasBusy.current = true;
      return;
    }
    if (wasBusy.current) {
      wasBusy.current = false;
      setConfirmed(false);
      glide(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading]);
  // A confirm the action refused before it started (a warning, a check that failed) never turns
  // `loading` on: the knob goes home once it is clear nothing started.
  const loadingNow = useRef(loading);
  loadingNow.current = loading;
  useEffect(() => {
    if (!confirmed) return undefined;
    const timer = setTimeout(() => {
      if (!loadingNow.current && !wasBusy.current) {
        setConfirmed(false);
        glide(0);
      }
    }, durations.page * 1000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmed]);
  // Held at the end while the action runs, whatever the width does meanwhile.
  useLayoutEffect(() => {
    if (confirmed || loading) place(travel());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmed, loading]);

  const inactive = disabled && !loading;
  return (
    <button
      ref={trackRef}
      type="button"
      data-testid={dataTestId}
      data-owns-touch=""
      aria-label={label}
      aria-disabled={inactive || undefined}
      disabled={inactive}
      // A click with no pointer behind it (`detail` 0) is a keyboard press or assistive tech: it confirms.
      // A tap on the track does not; only the drag does.
      onClick={event => {
        if (event.detail === 0) confirm();
      }}
      className={cn(
        'relative flex h-14 w-full touch-none select-none items-center justify-center overflow-hidden rounded-full outline-none',
        'focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page',
        accentClasses.bg,
        inactive && 'opacity-40'
      )}
    >
      <span
        ref={labelRef}
        className={cn(
          'pointer-events-none min-w-0 max-w-full truncate whitespace-nowrap px-16 text-cta',
          accentClasses.on
        )}
      >
        {label}
      </span>
      <span
        ref={knobRef}
        aria-hidden="true"
        className={cn(
          'absolute top-1 left-1 flex size-12 items-center justify-center rounded-full bg-page shadow-raised',
          accentClasses.text,
          !inactive && !confirmed && 'cursor-grab active:cursor-grabbing'
        )}
        onPointerDown={event => {
          if (inactive || confirmed || loading || !event.isPrimary || drag.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            x: 0,
            lastX: event.clientX,
            lastT: event.timeStamp,
            velocity: 0
          };
          if (haptic) void hapticLight();
        }}
        onPointerMove={event => {
          const d = drag.current;
          if (!d || event.pointerId !== d.pointerId) return;
          const x = Math.min(Math.max(0, event.clientX - d.startX), travel());
          const dt = event.timeStamp - d.lastT;
          if (dt > 0) d.velocity = (event.clientX - d.lastX) / dt;
          d.x = x;
          d.lastX = event.clientX;
          d.lastT = event.timeStamp;
          place(x);
        }}
        onPointerUp={event => {
          const d = drag.current;
          if (!d || event.pointerId !== d.pointerId) return;
          const max = travel();
          // The speed of the last move, unless the finger has been still since: a fast drag held short
          // of the end is a release, not a flick.
          const velocity = event.timeStamp - d.lastT <= FLICK_WINDOW_MS ? d.velocity : 0;
          if (max > 0 && (d.x >= max * CONFIRM_AT || (velocity > FLICK_VELOCITY && d.x > max * 0.4))) {
            glide(max);
            drag.current = null;
            confirm();
          } else {
            glide(0);
            drag.current = null;
          }
        }}
        onPointerCancel={event => {
          if (!drag.current || event.pointerId !== drag.current.pointerId) return;
          glide(0);
          drag.current = null;
        }}
      >
        {loading || confirmed ? (
          <FlowSpinner accent={accent} size={22} thickness={0.14} />
        ) : (
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
            <path
              d="M5 12h13M13.5 7l5 5-5 5"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </span>
    </button>
  );
};

export default SwipeToConfirm;
