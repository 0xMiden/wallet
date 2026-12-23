import React, { useEffect, useRef } from 'react';

import { type MotionValue, useMotionValue, useReducedMotion } from 'framer-motion';

import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { cn } from 'lib/ui/util';

import {
  bump,
  clamp,
  CRUST,
  css,
  drawLoaf,
  easeInOut,
  lerp,
  mix,
  ORANGE,
  PAPER,
  type Pen,
  type Rgb,
  roundRect,
  span,
  write
} from './bread';
import { useBreadCanvas } from './useBreadCanvas';

export type Crowd = Pick<PrivateBridgeCrowdPoint, 'typical' | 'quiet'>;

/** The places on the rack. A larger crowd fills it. */
const SLOTS = 200;
const PAD_X = 12;
const PAD_Y = 10;
const TAG = { w: 36, h: 18 };
/** The space of the privacy level in the top right corner. */
const SIGN = { w: 100, h: 38 };
/** The end starts after a short look at the full rack. */
const END_START = 1.05;
const WAVE_SECONDS = 1.6;

interface Layout {
  loaf: number;
  rows: number;
  rowHeight: number;
  mine: { x: number; y: number };
  slots: { x: number; y: number; order: number }[];
}

type Box = { x: number; y: number; w: number; h: number };

/** Makes the shelves as wide as possible for `SLOTS` loaves. The first places are the ones around the user's loaf. */
function layoutRack(w: number, h: number, tagged: boolean, signed: boolean): Layout {
  const width = w - PAD_X * 2;
  const height = h - PAD_Y * 2;
  let layout: Layout = { loaf: 0, rows: 0, rowHeight: 0, mine: { x: 0, y: 0 }, slots: [] };
  for (let columns = 6; columns < 60 && layout.slots.length < SLOTS; columns++) {
    const cell = width / columns;
    const loaf = cell * 0.84;
    const loafHeight = loaf * 0.76;
    const rows = Math.floor(height / (loafHeight + Math.max(3.5, loaf * 0.26)));
    if (rows * columns <= SLOTS) continue;
    const rowHeight = height / rows;
    const place = (row: number, column: number) => ({
      x: PAD_X + (column + 0.5) * cell,
      y: PAD_Y + (row + 1) * rowHeight - 2
    });
    const myRow = Math.min(rows - 2, Math.round(rows * 0.56) - 1);
    const myColumn = Math.floor(columns / 2);
    const mine = place(myRow, myColumn);
    const boxes: Box[] = [];
    if (tagged) boxes.push({ x: mine.x - TAG.w / 2 - 2, y: mine.y + 1, w: TAG.w + 4, h: TAG.h + 3 });
    if (signed) boxes.push({ x: w - SIGN.w, y: 0, w: SIGN.w, h: SIGN.h });
    const covered = (x: number, y: number) =>
      boxes.some(
        box => x + loaf / 2 > box.x && x - loaf / 2 < box.x + box.w && y > box.y + 1 && y - loafHeight < box.y + box.h
      );
    const slots: Layout['slots'] = [];
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const { x, y } = place(row, column);
        if ((row === myRow && column === myColumn) || covered(x, y)) continue;
        // A fixed noise, so the edge of the crowd is not a circle.
        const noise = Math.sin(column * 12.9 + row * 78.2) * 43758.5;
        const far = Math.hypot((x - mine.x) / 1.35, y - mine.y);
        slots.push({ x, y, order: far + (noise - Math.floor(noise)) * cell * 1.1 });
      }
    }
    slots.sort((a, b) => a.order - b.order);
    layout = { loaf, rows, rowHeight, mine, slots: slots.slice(0, SLOTS) };
  }
  return layout;
}

/** Draws one loaf once, so that 200 loaves stay cheap on a phone. */
function loafStamp(pen: Pen, width: number, crust: Rgb, face: Rgb): HTMLCanvasElement {
  const ratio = pen.c.getTransform().a;
  const stamp = document.createElement('canvas');
  stamp.width = Math.ceil((width + 2) * ratio);
  stamp.height = Math.ceil((width * 0.76 + 2) * ratio);
  const c = stamp.getContext('2d');
  if (c) {
    c.scale(ratio, ratio);
    drawLoaf({ ...pen, c }, width / 2 + 1, width * 0.76 + 1, width, { crust, face });
  }
  return stamp;
}

export interface BreadRackProps {
  crowd: MotionValue<Crowd>;
  /** The word under the user's loaf. Without it, only the colour shows which one is theirs. */
  tag?: string;
  /** Keeps the top right corner free for the privacy level. */
  signed?: boolean;
  /** `blend`: the user's loaf becomes one of the crowd. `leave`: it goes out of the rack. */
  ending?: 'blend' | 'leave';
  className?: string;
  children?: React.ReactNode;
}

/**
 * The rack: one loaf for each sender in the crowd. A full loaf is there on a quiet day too, and a pale one only on a
 * typical day. The picture is decoration: the page says the same numbers in words.
 */
export const BreadRack: React.FC<BreadRackProps> = ({ crowd, tag, signed = false, ending, className, children }) => {
  const reduce = useReducedMotion();
  const loaves = useRef(Array.from({ length: SLOTS }, () => ({ size: 0, speed: 0, solid: 0 })));
  const filled = useRef(ending === undefined);
  const time = useRef(0);
  const cache = useRef<{ key: string; layout: Layout; full: HTMLCanvasElement; pale: HTMLCanvasElement } | null>(null);

  /** Moves each loaf to its place. True while one still moves. */
  const settle = (seconds: number): boolean => {
    const { typical, quiet } = crowd.get();
    let moving = false;
    const instant = reduce || !filled.current;
    filled.current = true;
    loaves.current.forEach((loaf, index) => {
      // The user is one of the crowd and has an own place.
      const size = index < Math.round(typical) - 1 ? 1 : 0;
      const solid = index < Math.round(quiet) - 1 ? 1 : 0;
      if (instant) {
        Object.assign(loaf, { size, solid, speed: 0 });
        return;
      }
      if (loaf.size !== size || loaf.speed !== 0) {
        loaf.speed += ((size - loaf.size) * 260 - loaf.speed * (size ? 19 : 30)) * seconds;
        loaf.size += loaf.speed * seconds;
        if (Math.abs(size - loaf.size) < 0.004 && Math.abs(loaf.speed) < 0.05) Object.assign(loaf, { size, speed: 0 });
        moving = true;
      }
      if (loaf.solid !== solid) {
        loaf.solid += clamp(solid - loaf.solid, -seconds * 5, seconds * 5);
        moving = true;
      }
    });
    return moving;
  };

  const { canvasRef, wake } = useBreadCanvas((pen, seconds) => {
    const { c, w, h, theme } = pen;
    const moving = settle(seconds);
    time.current = reduce ? Infinity : time.current + seconds;
    const end = ending ? time.current - END_START : 0;
    const wave = ending === 'blend' && end > 0 && end < WAVE_SECONDS ? lerp(-60, w + 60, end / 1.4) : -999;
    const hidden = ending === 'blend' ? span(end, 0.63, 0.93) : 0;
    const stay = ending === 'leave' ? 1 - easeInOut(span(end, 0, 0.6)) : 1;

    const key = [w, h, css(theme.page), pen.c.getTransform().a].join();
    if (cache.current?.key !== key) {
      const layout = layoutRack(w, h, tag !== undefined, signed);
      cache.current = {
        key,
        layout,
        full: loafStamp(pen, layout.loaf, CRUST, PAPER),
        pale: loafStamp(pen, layout.loaf, mix(CRUST, theme.fill, 0.5), mix(PAPER, theme.fill, 0.4))
      };
    }
    const { layout, full, pale } = cache.current;
    const { loaf, rows, rowHeight, mine, slots } = layout;
    const loafHeight = loaf * 0.76;
    const hop = (x: number) => -bump((wave - x) / 70 + 0.5) * loafHeight * 0.42;

    c.fillStyle = css(theme.shelf);
    for (let row = 1; row <= rows; row++) roundRect(c, PAD_X - 4, PAD_Y + row * rowHeight - 2, w - PAD_X * 2 + 8, 2, 1);
    slots.forEach(({ x, y }, index) => {
      const { size, solid } = loaves.current[index] ?? { size: 0, solid: 0 };
      if (size < 0.02) return;
      const scale = 0.55 + 0.45 * size;
      const width = (loaf + 2) * scale;
      const height = (loafHeight + 2) * scale;
      const top = y - height + scale - (1 - size) * loafHeight * 0.5 + hop(x);
      const alpha = clamp(size * 3, 0, 1);
      if (solid < 1) {
        c.globalAlpha = alpha;
        c.drawImage(pale, x - width / 2, top, width, height);
      }
      if (solid > 0) {
        c.globalAlpha = alpha * solid;
        c.drawImage(full, x - width / 2, top, width, height);
      }
    });
    c.globalAlpha = 1;
    if (stay > 0.01) {
      const y = mine.y - (1 - stay) * loafHeight * 1.2 + hop(mine.x);
      drawLoaf(pen, mine.x, y, loaf * 1.06, { crust: mix(ORANGE, CRUST, hidden), alpha: stay });
      if (tag !== undefined) {
        c.fillStyle = css(ORANGE);
        roundRect(c, mine.x - TAG.w / 2, mine.y + 2, TAG.w, TAG.h, 5);
        c.fillStyle = '#ffffff';
        write(pen, tag, mine.x, mine.y + 2.5 + TAG.h / 2, { size: 12, weight: 800 });
      }
    }
    return moving || (ending !== undefined && end < WAVE_SECONDS);
  });

  useEffect(() => crowd.on('change', wake), [crowd, wake]);

  return (
    <div className={cn('relative w-full shrink-0 overflow-hidden rounded-2xl bg-fill', RACK_HEIGHT, className)}>
      <canvas ref={canvasRef} aria-hidden="true" className="block h-full w-full font-heading" />
      {children}
    </div>
  );
};

/** Lower on a short screen, such as the extension popup. */
const RACK_HEIGHT = 'h-28 [@media(min-height:700px)]:h-[206px]';

/** A rack whose crowd does not follow a drag. */
export const StillRack: React.FC<Omit<BreadRackProps, 'crowd'> & { crowd: Crowd }> = ({ crowd, ...props }) => {
  const { typical, quiet } = crowd;
  const value = useMotionValue(crowd);
  useEffect(() => value.set({ typical, quiet }), [value, typical, quiet]);
  return <BreadRack crowd={value} {...props} />;
};
