import './RedPacketOpening.css';

import React, { type CSSProperties, type FC, useLayoutEffect, useRef } from 'react';

import { cancelSpring, durations, easings, playKeyframes } from 'lib/animation';

const revealEasing = `cubic-bezier(${easings.easeOutCubic.join(', ')})`;
const pressStyle: CSSProperties & { '--red-packet-opening-ease': string; '--red-packet-press-duration': string } = {
  '--red-packet-opening-ease': revealEasing,
  '--red-packet-press-duration': `${durations.fast}s`
};

const flap = [
  { offset: 0, transform: 'scaleY(1)' },
  { offset: 0.21, transform: 'scaleY(1)' },
  { offset: 0.379, transform: 'scaleY(0.025)' },
  { offset: 0.38, transform: 'scaleY(0.025)' },
  { offset: 0.62, transform: 'scaleY(-0.8)' },
  { offset: 1, transform: 'scaleY(-0.76)' }
];

// Switch both surfaces at the edge-on position so the rear stays behind the insert.
const flapFace = (closedOpacity: number, openedOpacity: number): Keyframe[] =>
  flap.map(frame => ({ ...frame, opacity: frame.offset < 0.38 ? closedOpacity : openedOpacity }));

const tracks: readonly [selector: string, keyframes: Keyframe[]][] = [
  [
    '.red-packet-opening__envelope',
    [
      { offset: 0, transform: 'none' },
      { offset: 0.14, transform: 'scale(0.985) translateY(1px)' },
      { offset: 0.48, transform: 'none' },
      { offset: 1, transform: 'none' }
    ]
  ],
  ['.red-packet-opening__flap', flapFace(1, 0)],
  ['.red-packet-opening__reverse', flapFace(0, 1)],
  [
    '.red-packet-opening__seal',
    [
      { offset: 0, transform: 'translateX(-50%)', opacity: 1 },
      { offset: 0.12, transform: 'translateX(-50%)', opacity: 1 },
      { offset: 0.26, transform: 'translate(-50%, -4px) rotate(-9deg)', opacity: 1 },
      { offset: 0.38, transform: 'translate(-50%, -4px) rotate(-9deg)', opacity: 0 },
      { offset: 1, transform: 'translate(-50%, -4px) rotate(-9deg)', opacity: 0 }
    ]
  ],
  [
    '.red-packet-opening__insert',
    [
      { offset: 0, transform: 'translateY(1.25rem)', opacity: 0 },
      { offset: 0.4, transform: 'translateY(1.25rem)', opacity: 0 },
      { offset: 0.47, opacity: 1 },
      { offset: 0.77, transform: 'translateY(-1.85rem)' },
      { offset: 1, transform: 'translateY(-1.6rem)', opacity: 1 }
    ]
  ],
  [
    '.red-packet-opening__foil span',
    [
      { offset: 0, transform: 'scale(0.4)', opacity: 0 },
      { offset: 0.45, transform: 'scale(0.4)', opacity: 0 },
      { offset: 0.59, opacity: 0.83 },
      {
        offset: 1,
        transform: 'translate(var(--foil-x), var(--foil-y)) rotate(var(--foil-angle)) scale(0.65)',
        opacity: 0
      }
    ]
  ]
];

export const RedPacketOpening: FC<{ open: boolean; busy: boolean; compact?: boolean }> = ({ open, busy, compact }) => {
  const root = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !root.current) return;
    const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (preference?.matches) return;

    const duration = durations.redPacketReveal * 1000;
    const stage = root.current;
    const animated: HTMLElement[] = [];
    for (const [selector, track] of tracks) {
      for (const part of stage.querySelectorAll<HTMLElement>(selector)) {
        playKeyframes(
          part,
          track.map(frame => ({ ...frame, easing: revealEasing })),
          duration,
          {}
        );
        animated.push(part);
      }
    }

    const stop = () => animated.forEach(cancelSpring);
    const onMotionChange = (event: MediaQueryListEvent) => {
      if (event.matches) stop();
    };
    preference?.addEventListener?.('change', onMotionChange);
    return () => {
      stop();
      preference?.removeEventListener?.('change', onMotionChange);
    };
  }, [open]);

  return (
    <div
      ref={root}
      style={pressStyle}
      className={compact ? 'red-packet-opening red-packet-opening--compact' : 'red-packet-opening'}
      data-testid="red-packet-opening"
      data-open={open}
      data-busy={busy}
      aria-hidden="true"
    >
      <div className="red-packet-opening__envelope">
        <div className="red-packet-opening__reverse" />
        <div className="red-packet-opening__insert" />
        <div className="red-packet-opening__pocket" />
        <div className="red-packet-opening__flap">
          <span className="red-packet-opening__seal" />
        </div>
        <div className="red-packet-opening__foil">
          <span />
          <span />
          <span />
          <span />
        </div>
      </div>
    </div>
  );
};
