import { type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { animate, interpolate, useMotionValue, useReducedMotion } from 'framer-motion';

import { springs } from 'lib/animation';

/** The values a travelling disclosure carries, marked `data-travel` in its summary and in its rows. */
const TRAVELLERS = ['summary', 'summarySub'] as const;
/** The rows' own content waits until the travelling values are most of the way down. */
const ROWS_FADE_FROM = 0.45;
const TEXT_STYLES = ['fontSize', 'lineHeight', 'fontWeight', 'color'] as const;

type Apply = (progress: number) => void;

export interface TravellingDisclosure {
  rootRef: RefObject<HTMLDivElement>;
  headerRef: RefObject<HTMLButtonElement>;
  regionRef: RefObject<HTMLDivElement>;
  chevronRef: RefObject<HTMLSpanElement>;
  /** `closed` and `open` are at rest, laid out by CSS alone; the travellers exist only while `moving`. */
  phase: 'closed' | 'moving' | 'open';
}

const mix = (from: number, to: number, progress: number): number => from + (to - from) * progress;

/** Where a value rests, from its container's top and right edges, so its width never matters. */
const placeIn = (container: HTMLElement, value: HTMLElement) => {
  const box = container.getBoundingClientRect();
  const rect = value.getBoundingClientRect();
  return { top: rect.top - box.top, right: box.right - rect.right };
};

/** Reads both resting layouts once and returns the function that draws any point between them. */
function measure(root: HTMLElement, header: HTMLElement, region: HTMLElement): Apply {
  const padding = getComputedStyle(header);
  const paddingY = (parseFloat(padding.paddingTop) || 0) + (parseFloat(padding.paddingBottom) || 0);
  const label = header.querySelector<HTMLElement>('[data-slot="label"]')?.offsetHeight ?? 0;
  const summary = header.querySelector<HTMLElement>('[data-slot="summary"]')?.offsetHeight ?? 0;
  const closedHeader = paddingY + Math.max(label, summary);
  const openHeader = paddingY + label;
  const rows = region.firstElementChild instanceof HTMLElement ? region.firstElementChild : region;
  const rowsHeight = rows.offsetHeight;

  const travellers = TRAVELLERS.flatMap<Apply>(name => {
    const from = header.querySelector<HTMLElement>(`[data-travel="${name}"]`);
    const to = rows.querySelector<HTMLElement>(`[data-travel="${name}"]`);
    const traveller = root.querySelector<HTMLElement>(`[data-traveller="${name}"]`);
    if (!from || !to || !traveller) return [];
    const start = placeIn(root, from);
    const inRows = placeIn(rows, to);
    // The rows start under the header, which is still changing height: count from its open height.
    const end = { top: openHeader + inRows.top, right: inRows.right };
    const fromStyle = getComputedStyle(from);
    const toStyle = getComputedStyle(to);
    const text = TEXT_STYLES.filter(key => fromStyle[key] !== toStyle[key]).map(key => ({
      key,
      at: interpolate([0, 1], [fromStyle[key], toStyle[key]])
    }));
    for (const key of TEXT_STYLES) traveller.style[key] = fromStyle[key];
    return [
      progress => {
        const x = -mix(start.right, end.right, progress);
        traveller.style.transform = `translate(${x}px, ${mix(start.top, end.top, progress)}px)`;
        for (const { key, at } of text) traveller.style[key] = String(at(progress));
      }
    ];
  });

  return progress => {
    header.style.height = `${mix(closedHeader, openHeader, progress)}px`;
    region.style.height = `${Math.max(0, rowsHeight * progress)}px`;
    rows.style.opacity = String(Math.min(1, Math.max(0, (progress - ROWS_FADE_FROM) / (1 - ROWS_FADE_FROM))));
    for (const draw of travellers) draw(progress);
  };
}

/**
 * Opens a disclosure as one move: a single spring drives the header's height, the rows' height, the
 * chevron and the summary's values, which slide into the rows that hold them and back again. Nothing
 * mounts or unmounts mid-move, so the page below never jumps, and a tap halfway turns it round with
 * its speed kept. Instant under reduced motion.
 */
export function useTravellingDisclosure(open: boolean): TravellingDisclosure {
  const reduce = useReducedMotion();
  const progress = useMotionValue(open ? 1 : 0);
  const [phase, setPhase] = useState<TravellingDisclosure['phase']>(open ? 'open' : 'closed');
  const shownRef = useRef(open);
  const rootRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLButtonElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const chevronRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const turn = (value: number) => {
      if (chevronRef.current) chevronRef.current.style.transform = `rotate(${180 * value}deg)`;
    };
    turn(progress.get());
    return progress.on('change', turn);
  }, [progress]);

  // Layout effects, so the travellers are in place before the browser paints the new state.
  useLayoutEffect(() => {
    if (shownRef.current === open) return;
    shownRef.current = open;
    if (reduce) {
      progress.jump(open ? 1 : 0);
      setPhase(open ? 'open' : 'closed');
    } else {
      setPhase('moving');
    }
  }, [open, progress, reduce]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const header = headerRef.current;
    const region = regionRef.current;
    if (phase !== 'moving' || !root || !header || !region) return;
    const draw = measure(root, header, region);
    draw(progress.get());
    const unsubscribe = progress.on('change', draw);
    const controls = animate(progress, open ? 1 : 0, {
      ...(open ? springs.morphExpand : springs.morphCollapse),
      restDelta: 0.001,
      onComplete: () => setPhase(open ? 'open' : 'closed')
    });
    return () => {
      controls.stop();
      unsubscribe();
      // Back to the resting layout, which CSS owns.
      header.style.height = '';
      region.style.height = '';
      if (region.firstElementChild instanceof HTMLElement) region.firstElementChild.style.opacity = '';
    };
  }, [open, phase, progress]);

  return { rootRef, headerRef, regionRef, chevronRef, phase };
}
