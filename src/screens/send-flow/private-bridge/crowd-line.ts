import { useEffect, useRef, useState, type RefObject } from 'react';

import { MAX_PRIVATE_BRIDGE_HOURS, type PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';

import { clamp, lerp } from './bread';

export const MIN_HOURS = 1;
export const MAX_HOURS = MAX_PRIVATE_BRIDGE_HOURS;
export const toHours = (value: number) => clamp(Math.round(value), MIN_HOURS, MAX_HOURS);

type Series = 'typical' | 'quiet';

/** The crowd from the start to the longest wait: it starts at zero and stays flat after the last measured hour. */
export function crowdLine(crowd: readonly PrivateBridgeCrowdPoint[]): PrivateBridgeCrowdPoint[] {
  const last = crowd.at(-1) ?? { hours: 0, typical: 0, quiet: 0 };
  const line = [{ hours: 0, typical: 0, quiet: 0 }, ...crowd];
  return last.hours < MAX_HOURS ? [...line, { ...last, hours: MAX_HOURS }] : line;
}

/** The height of a drawn line at `hours`. Not rounded, so that a mark on the line moves smoothly. */
export function lineAt(line: readonly PrivateBridgeCrowdPoint[], hours: number, series: Series): number {
  const after = line.findIndex(point => point.hours >= hours);
  const next = line[after];
  const before = line[after - 1];
  if (!next || !before) return next?.[series] ?? line.at(-1)?.[series] ?? 0;
  return lerp(before[series], next[series], (hours - before.hours) / (next.hours - before.hours));
}

/** The SVG path of one line. */
export const pathOf = (
  line: readonly PrivateBridgeCrowdPoint[],
  series: Series,
  x: (hours: number) => number,
  y: (count: number) => number
): string =>
  line
    .map((point, index) => `${index ? 'L' : 'M'}${x(point.hours).toFixed(1)} ${y(point[series]).toFixed(1)}`)
    .join('');

/** The size of an element, in its own pixels. Zero until it is measured. */
export function useSize<T extends HTMLElement>(): { ref: RefObject<T>; w: number; h: number } {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const observer = new ResizeObserver(() => setSize({ w: element.offsetWidth, h: element.offsetHeight }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, ...size };
}
