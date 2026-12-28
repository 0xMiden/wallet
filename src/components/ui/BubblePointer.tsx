import React from 'react';

import { arrow, type Middleware, type MiddlewareData, type Placement } from '@floating-ui/react';

import { cn } from 'lib/ui/util';

const POINTER_WIDTH = 26;
const POINTER_HEIGHT = 9;
/** The bubble's rounded-2xl radius: the pointer never sits on the curved corner. */
const CORNER_CLEARANCE = 16;

/** Bubble to anchor when a pointer fills the gap: the pointer, and 2px of air above its tip. */
export const POINTER_ANCHOR_GAP = 10;

export const bubblePointer = (element: React.RefObject<SVGSVGElement | null>): Middleware =>
  arrow({ element, padding: CORNER_CLEARANCE });

/** The bubble grows out of its pointer's tip. */
export const pointerOrigin = (placement: Placement, data: MiddlewareData): string =>
  `${(data.arrow?.x ?? 0) + POINTER_WIDTH / 2}px ${placement.startsWith('top') ? '100%' : '0%'}`;

export interface BubblePointerProps {
  placement: Placement;
  data: MiddlewareData;
}

/**
 * The soft point that ties a bubble to what opened it. It covers the bubble's 1px border where it
 * meets it and draws the same hairline on, so the two read as one outline. Its parent is the
 * bordered, positioned bubble, which must not clip its overflow.
 */
export const BubblePointer = React.forwardRef<SVGSVGElement, BubblePointerProps>(function BubblePointer(
  { placement, data },
  ref
) {
  return (
    <svg
      ref={ref}
      aria-hidden="true"
      data-slot="pointer"
      width={POINTER_WIDTH}
      height={POINTER_HEIGHT}
      viewBox={`0 0 ${POINTER_WIDTH} ${POINTER_HEIGHT}`}
      className={cn(
        'pointer-events-none absolute',
        placement.startsWith('top') ? 'top-full rotate-180' : 'bottom-full'
      )}
      style={{ left: data.arrow?.x }}
    >
      <path className="fill-page" d="M0 9V8.5C6 8.5 9 .5 13 .5S20 8.5 26 8.5V9Z" />
      <path className="fill-none stroke-hairline" d="M0 8.5C6 8.5 9 .5 13 .5S20 8.5 26 8.5" />
    </svg>
  );
});
