import { act } from '@testing-library/react';

import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';

import en from '../../../../public/_locales/en/en.json';

const texts = new Map(Object.entries(en));

/** The English text of a key, so that a test reads what the user reads. A key without a text fails the test. */
export const translate = (key: string, values: Record<string, string | number> = {}): string => {
  const text = texts.get(key);
  if (text === undefined) throw new Error(`No text for ${key}`);
  return Object.entries(values).reduce((result, [name, value]) => result.replaceAll(`$${name}$`, String(value)), text);
};

export const CROWD: PrivateBridgeCrowdPoint[] = [
  { hours: 1, typical: 3, quiet: 1 },
  { hours: 6, typical: 17, quiet: 4 },
  { hours: 12, typical: 49, quiet: 13 },
  { hours: 24, typical: 154, quiet: 33 },
  { hours: 48, typical: 185, quiet: 56 },
  { hours: 72, typical: 201, quiet: 187 }
];

export const CHART = { width: 388, height: 300 };
/** The horizontal place of an hour in the chart, for a chart of `CHART.width`. */
export const chartX = (hours: number) => 70 + (hours / 72) * (CHART.width - 88);

export const canvasCalls = { frames: 0 };

/** Gives jsdom a canvas, a layout and pointer capture. A frame of a picture starts with `clearRect`. */
export function installBrowser() {
  canvasCalls.frames = 0;
  const context = new Proxy(
    {},
    {
      get: (target, name) => {
        switch (name) {
          case 'getTransform':
            return () => ({ a: 1 });
          case 'clearRect':
            return () => (canvasCalls.frames += 1);
          default:
            return Reflect.get(target, name) ?? (() => {});
        }
      }
    }
  );
  const define = (target: object, name: string, value: number | object) =>
    Object.defineProperty(target, name, { configurable: true, writable: true, value });
  define(HTMLCanvasElement.prototype, 'getContext', () => context);
  define(HTMLElement.prototype, 'offsetWidth', CHART.width);
  define(HTMLElement.prototype, 'offsetHeight', CHART.height);
  define(Element.prototype, 'getBoundingClientRect', () => ({ left: 0, top: 0, ...CHART }));
  define(Element.prototype, 'setPointerCapture', () => {});
  define(globalThis, 'Path2D', class {});
  define(
    globalThis,
    'ResizeObserver',
    class {
      constructor(private readonly onSize: () => void) {}
      observe() {
        this.onSize();
      }
      disconnect() {}
    }
  );
}

/** jsdom has no PointerEvent, so a MouseEvent carries the fields that React reads. */
export function pointer(target: Element, type: string, clientX: number, pointerType = 'mouse') {
  const event = new MouseEvent(type, { bubbles: true, clientX, button: 0 });
  Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: pointerType } });
  act(() => {
    target.dispatchEvent(event);
  });
}
