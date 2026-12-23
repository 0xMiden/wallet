import { useCallback, useEffect, useRef, type RefObject } from 'react';

import { cancelFrame, frame, type FrameData } from 'framer-motion';

import { usePageActive } from 'app/layouts/page-active';

import { type Pen, readTheme } from './bread';

/** Draws one frame. `seconds` is the time since the last frame. True while the picture still moves. */
export type Paint = (pen: Pen, seconds: number) => boolean;

const MAX_FRAME_MS = 34;
const MAX_PIXEL_RATIO = 3;

/**
 * Runs `paint` on Framer Motion's frame loop. The loop stops when the picture stops, and while the page is not active.
 * `wake` starts it again after a change. A new size and a new theme wake it too.
 */
export function useBreadCanvas(paint: Paint): { canvasRef: RefObject<HTMLCanvasElement>; wake: () => void } {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const latest = useRef(paint);
  latest.current = paint;
  const start = useRef<(() => void) | null>(null);
  const active = usePageActive();

  useEffect(() => {
    const canvas = canvasRef.current;
    const c = canvas?.getContext('2d');
    if (!canvas || !c || !active) return undefined;
    let theme = readTheme(canvas);
    let running = false;
    const stop = () => {
      running = false;
      cancelFrame(tick);
    };
    const tick = ({ delta }: FrameData) => {
      const w = canvas.offsetWidth;
      const h = canvas.offsetHeight;
      if (!w || !h) {
        stop();
        return;
      }
      const ratio = Math.min(MAX_PIXEL_RATIO, window.devicePixelRatio || 1);
      if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
        canvas.width = Math.round(w * ratio);
        canvas.height = Math.round(h * ratio);
      }
      c.setTransform(ratio, 0, 0, ratio, 0, 0);
      c.clearRect(0, 0, w, h);
      if (!latest.current({ c, w, h, theme }, Math.min(MAX_FRAME_MS, delta) / 1000)) stop();
    };
    const run = () => {
      if (running) return;
      running = true;
      frame.update(tick, true);
    };
    start.current = run;
    const size = new ResizeObserver(run);
    size.observe(canvas);
    const look = new MutationObserver(() => {
      theme = readTheme(canvas);
      run();
    });
    look.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    run();
    return () => {
      start.current = null;
      stop();
      size.disconnect();
      look.disconnect();
    };
  }, [active]);

  return { canvasRef, wake: useCallback(() => start.current?.(), []) };
}
