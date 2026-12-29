import React, { CSSProperties, FC, useId } from 'react';

import { ReactComponent as BreadLogo } from 'app/icons/brand/new-bread.svg';
import { cn } from 'lib/ui/util';

/** A thin ring that runs through the app's own action colours, on the edge of its positioned parent. */
export const BreadRing: FC = () => {
  const gradientId = useId();
  return (
    <svg viewBox="0 0 40 40" fill="none" aria-hidden="true" className="absolute inset-0 size-full">
      <linearGradient id={gradientId} x1="20" y1="0" x2="20" y2="40" gradientUnits="userSpaceOnUse">
        <stop offset="0.05" stopColor="var(--card-green)" />
        <stop offset="0.5" stopColor="var(--card-blue)" />
        <stop offset="0.95" stopColor="var(--card-orange)" />
      </linearGradient>
      <circle
        cx="20"
        cy="20"
        r="19.25"
        stroke={`url(#${gradientId})`}
        strokeWidth="2"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
};

export interface BreadMarkProps {
  /** Sizes the mark; the logo inside follows it. */
  className?: string;
  style?: CSSProperties;
  /** False where the ring is drawn on its own, so it can stay while the logo leaves. */
  ring?: boolean;
}

/** The Bread logo in its ring. */
export const BreadMark: FC<BreadMarkProps> = ({ className, style, ring = true }) => (
  <span aria-hidden="true" className={cn('relative grid shrink-0 place-items-center', className)} style={style}>
    {ring && <BreadRing />}
    <BreadLogo className="size-[55%]" />
  </span>
);
