/**
 * The bread of the private bridge, drawn on a canvas. One loaf is one private note, and the orange loaf is the note of
 * the user. The bread keeps its colours in both themes, as an icon does. All other colours are theme tokens.
 */

export type Rgb = readonly [number, number, number];

/** What a picture gets from the canvas on each frame. */
export interface Pen {
  c: CanvasRenderingContext2D;
  w: number;
  h: number;
  theme: BreadTheme;
}

export interface BreadTheme {
  page: Rgb;
  fill: Rgb;
  ink: Rgb;
  shelf: Rgb;
  font: string;
}

/** The loaf in a box of 48 by 38: the crust, and the cut face on its right side. */
export const LOAF_CRUST =
  'M11 1.5h23c7 0 13 3 13 9.5 0 3.5-1.8 6-4.5 7.3V32c0 2.8-2 5-4.8 5H9c-2.8 0-5-2.2-5-5V18.3C1.800 17 .5 14.500.5 11.500.5 5.500 5 1.500 11 1.500Z';
export const LOAF_FACE =
  'M27 5h8c5 0 8.500 2 8.500 6 0 3-1.800 4.600-4.500 5.300V31.500c0 1.300-.8 2-2 2H25c-1.300 0-2-.8-2-2V16.300c-2.500-.8-3.500-2.800-3.500-5C19.500 7.300 22.500 5 27 5Z';

const hex = (value: string): Rgb => {
  const part = (at: number) => parseInt(value.slice(at, at + 2), 16) || 0;
  return [part(1), part(3), part(5)];
};

export const CRUST_COLOR = '#d9ab7a';
export const PAPER_COLOR = '#fff6ea';
export const ORANGE = hex('#e77537');
export const CRUST = hex(CRUST_COLOR);
export const PAPER = hex(PAPER_COLOR);
const CRUMB = hex('#f1d3a8');
const WHITE = '#ffffff';
const COIN_BLUE = '#2775ca';

export const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
export const lerp = (from: number, to: number, part: number) => from + (to - from) * part;
/** How much of the time from `start` to `end` is over at `time`: 0 to 1. */
export const span = (time: number, start: number, end: number) => clamp((time - start) / (end - start), 0, 1);
export const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
export const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);
export const easeOutBack = (x: number) => 1 + 2.70158 * Math.pow(x - 1, 3) + 1.70158 * Math.pow(x - 1, 2);
/** Up and down again between 0 and 1. */
export const bump = (x: number) => (x > 0 && x < 1 ? Math.sin(x * Math.PI) : 0);

export const mix = (a: Rgb, b: Rgb, part: number): Rgb => [
  lerp(a[0], b[0], part),
  lerp(a[1], b[1], part),
  lerp(a[2], b[2], part)
];
export const css = ([r, g, b]: Rgb) => `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;

/** Reads the colours and the font of the wallet at `element`. */
export function readTheme(element: Element): BreadTheme {
  const style = getComputedStyle(element);
  const token = (name: string) => hex(style.getPropertyValue(name).trim());
  const page = token('--ds-page');
  return {
    page,
    fill: token('--ds-fill'),
    ink: token('--ds-ink'),
    shelf: hex(page[0] > 127 ? '#e0d9cf' : '#4a443e'),
    font: style.fontFamily
  };
}

export function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radius: number) {
  const r = Math.min(radius, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
  c.fill();
}

export function disc(c: CanvasRenderingContext2D, x: number, y: number, radius: number) {
  c.beginPath();
  c.arc(x, y, Math.max(0, radius), 0, Math.PI * 2);
}

interface WriteOptions {
  size: number;
  weight?: number;
  align?: CanvasTextAlign;
  baseline?: CanvasTextBaseline;
}

export function write(
  { c, theme }: Pen,
  text: string,
  x: number,
  y: number,
  { size, weight = 700, align = 'center', baseline = 'middle' }: WriteOptions
) {
  c.font = `${weight} ${size}px ${theme.font}`;
  c.textAlign = align;
  c.textBaseline = baseline;
  c.fillText(text, x, y);
}

/** A dollar coin. `x` and `y` are its centre. */
export function drawCoin(pen: Pen, x: number, y: number, radius: number, alpha = 1) {
  const { c } = pen;
  c.save();
  c.globalAlpha = alpha;
  c.fillStyle = COIN_BLUE;
  disc(c, x, y, radius);
  c.fill();
  c.strokeStyle = WHITE;
  c.lineWidth = radius * 0.13;
  disc(c, x, y, radius * 0.74);
  c.stroke();
  c.fillStyle = WHITE;
  write(pen, '$', x, y + radius * 0.06, { size: radius * 1.15, weight: 900 });
  c.restore();
}

export interface LoafOptions {
  crust?: Rgb;
  face?: Rgb;
  /** How much paper covers the cut face: 0 is open, 1 is covered. */
  paper?: number;
  /** The size of the coin in an open face. */
  coin?: number;
  alpha?: number;
  squash?: number;
  turn?: number;
}

let loafPaths: { crust: Path2D; face: Path2D } | undefined;

/** One loaf. `x` is its centre and `y` is the shelf that it stands on. */
export function drawLoaf(pen: Pen, x: number, y: number, width: number, options: LoafOptions = {}) {
  const { crust = CRUST, face = PAPER, paper = 1, coin = 0, alpha = 1, squash = 0, turn = 0 } = options;
  const { c } = pen;
  const scale = width / 48;
  if (scale <= 0) return;
  loafPaths ??= { crust: new Path2D(LOAF_CRUST), face: new Path2D(LOAF_FACE) };
  c.save();
  c.globalAlpha = alpha;
  c.translate(x, y);
  c.rotate(turn);
  c.scale(scale * (1 + squash * 0.14), scale * (1 - squash * 0.14));
  c.translate(-24, -37);
  c.fillStyle = css(crust);
  c.fill(loafPaths.crust);
  if (paper < 1) {
    c.fillStyle = css(CRUMB);
    c.fill(loafPaths.face);
    if (coin > 0) drawCoin(pen, 31, 20.5, 9.5 * coin, alpha);
  }
  if (paper > 0) {
    c.clip(loafPaths.face);
    c.fillStyle = css(face);
    c.fillRect(17, 4, 28, 31 * paper);
    if (paper < 1) {
      c.fillStyle = css(mix(face, crust, 0.35));
      c.fillRect(17, 2.6 + 31 * paper, 28, 1.4);
    }
  }
  c.restore();
}
