import fs from 'fs';
import path from 'path';

type SheetModule = typeof import('./sheet');

const originalCSS = window.CSS;
/** sheet.ts solves its curves at import, so each engine loads its own copy. */
const loadSheet = (supportsLinear: boolean): SheetModule => {
  Object.defineProperty(window, 'CSS', {
    value: { supports: () => supportsLinear },
    configurable: true,
    writable: true
  });
  let sheet!: SheetModule;
  jest.isolateModules(() => {
    sheet = require('./sheet');
  });
  Object.defineProperty(window, 'CSS', { value: originalCSS, configurable: true, writable: true });
  return sheet;
};

const { sheetMotion, sheetMotionVars, sheetKeyframesCss, installSheetKeyframes } = loadSheet(true);

/** The `linear(a,b,c,...)` stops, as numbers. */
const stops = (easing: string): number[] => {
  const match = /^linear\(([^)]*)\)$/.exec(easing);
  if (!match) throw new Error(`not a linear() easing: ${easing}`);
  return match[1]!.split(',').map(Number);
};

describe('sheet motion', () => {
  it('emits the open as a compositor-runnable linear() easing', () => {
    const curve = sheetMotion.open;
    expect(curve.easing).toMatch(/^linear\(/);
    expect(stops(curve.easing).every(Number.isFinite)).toBe(true);
    // Starts at the sheet's offscreen position and lands exactly on rest.
    expect(stops(curve.easing)[0]).toBeCloseTo(0, 4);
    expect(stops(curve.easing).at(-1)).toBe(1);
  });

  it('opens without passing its resting edge', () => {
    // Past 1 would be past the resting edge: the sheet decelerates into place instead of bouncing.
    const peak = Math.max(...stops(sheetMotion.open.easing));
    expect(peak).toBeLessThanOrEqual(1);
  });

  it('closes on an ease-out tween: it leaves at speed and eases off, never gathering speed', () => {
    // A spring from rest accelerates on the way out; an exit starts fast instead.
    expect(sheetMotion.close.easing).toBe('cubic-bezier(0.25, 0.46, 0.45, 0.94)');
  });

  it('settles quickly enough to read as snappy, and closes faster than it opens', () => {
    expect(sheetMotion.open.durationMs).toBeLessThan(500);
    expect(sheetMotion.close.durationMs).toBeLessThan(sheetMotion.open.durationMs);
  });

  it('publishes both curves as the custom properties main.css reads', () => {
    expect(sheetMotionVars).toEqual({
      '--sheet-open-duration': `${sheetMotion.open.durationMs}ms`,
      '--sheet-open-easing': sheetMotion.open.easing,
      '--sheet-close-duration': `${sheetMotion.close.durationMs}ms`,
      '--sheet-close-easing': sheetMotion.close.easing
    });
  });
});

// An engine that cannot parse linear() drops the declaration, so the sheet would lose its curve;
// it keeps vaul's own cubic-bezier instead.
describe('sheet motion without linear() support', () => {
  it('uses the cubic-bezier fallback for both curves', () => {
    const fallback = loadSheet(false).sheetMotion;
    expect(fallback.open.easing).toMatch(/^cubic-bezier\(/);
    expect(fallback.close.easing).toMatch(/^cubic-bezier\(/);
  });

  // The keyframes need no linear(), so the duration they span is the sampled spring's in every
  // engine; only the easing vars (overlay fade, drag-release snap-back) fall back.
  it('keeps the sampled spring durations, which the keyframes span, in every engine', () => {
    const fallback = loadSheet(false);
    expect(fallback.sheetMotion.open.durationMs).toBe(sheetMotion.open.durationMs);
    expect(fallback.sheetMotion.close.durationMs).toBe(sheetMotion.close.durationMs);
    expect(fallback.sheetMotionVars['--sheet-open-duration']).toBe(sheetMotionVars['--sheet-open-duration']);
    expect(fallback.sheetMotionVars['--sheet-close-duration']).toBe(sheetMotionVars['--sheet-close-duration']);
    expect(fallback.sheetKeyframesCss()).toBe(sheetKeyframesCss());
  });
});

/**
 * The stops of one `@keyframes` block: the property each animates, and the `--initial-transform`
 * multiplier it moves the sheet by.
 */
const keyframeStops = (css: string, name: string): { offset: number; property: string; factor: number }[] => {
  const block = new RegExp(`@keyframes ${name}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css)?.[1] ?? '';
  const factor = String.raw`calc\(var\(--initial-transform, 100%\) \* (-?[\d.]+)\)`;
  return [
    ...block.matchAll(
      new RegExp(
        String.raw`([\d.]+)%\s*\{\s*(?:transform:\s*translate3d\(0,\s*${factor}, 0\)|translate:\s*0 ${factor});\s*\}`,
        'g'
      )
    )
  ].map(m => ({
    offset: Number(m[1]),
    property: m[2] === undefined ? 'translate' : 'transform',
    factor: Number(m[2] ?? m[3])
  }));
};

/** Every stop of a block, parsed or not, so a stop the parser misses cannot pass unseen. */
const stopCount = (css: string, name: string): number =>
  (new RegExp(`@keyframes ${name}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css)?.[1] ?? '').match(/%\s*\{/g)?.length ?? 0;

describe('sheet keyframes', () => {
  it('opens from offscreen to rest without passing the resting edge', () => {
    const open = keyframeStops(sheetKeyframesCss(), 'miden-sheet-open');
    expect(open).toHaveLength(stopCount(sheetKeyframesCss(), 'miden-sheet-open'));
    expect(open.every(stop => stop.property === 'transform')).toBe(true);
    expect(open[0]).toEqual({ offset: 0, property: 'transform', factor: 1 });
    expect(open.at(-1)).toEqual({ offset: 100, property: 'transform', factor: 0 });
    // A negative factor would be past the resting edge; the open spring never gets there.
    expect(Math.min(...open.map(stop => stop.factor))).toBeGreaterThanOrEqual(0);
    expect(open.map(stop => stop.offset)).toEqual([...open.map(stop => stop.offset)].sort((a, b) => a - b));
  });

  // vaul's closeDrawer only flips data-state, so a sheet dragged down keeps its inline
  // `transform: translate3d(0, Ypx, 0)`. The close animates the individual `translate`, which
  // composes with that inline transform instead of replacing it.
  it('closes on translate, from 0 to fully offscreen, leaving the inline transform alone', () => {
    const block = /@keyframes miden-sheet-close\s*\{([\s\S]*?)\n\}/.exec(sheetKeyframesCss())?.[1] ?? '';
    // Two stops; the sheet's own ease-out timing function runs between them.
    expect(block.match(/%\s*\{/g)).toHaveLength(2);
    expect(block).toContain('0% { translate: 0 0; }');
    expect(block).toContain('100% { translate: 0 var(--initial-transform, 100%); }');
    expect(block).not.toContain('transform:');
  });

  it('starts a dragged close where the finger left the sheet', () => {
    // The used position is the inline drag transform's Y plus the animated translate's Y, and the
    // translate starts at 0, so a dragged sheet leaves from where the finger let go.
    expect(sheetKeyframesCss()).toContain('0% { translate: 0 0; }');
  });

  it('is sampled densely enough to read as the spring, not a few straight segments', () => {
    expect(keyframeStops(sheetKeyframesCss(), 'miden-sheet-open').length).toBeGreaterThan(30);
  });

  it('installs one style element however many sheets ask', () => {
    installSheetKeyframes();
    installSheetKeyframes();
    const styles = document.head.querySelectorAll('#miden-sheet-keyframes');
    expect(styles).toHaveLength(1);
    expect(styles[0]!.textContent).toBe(sheetKeyframesCss());
    styles[0]!.remove();
  });

  it('installs sheet keyframes on the page document when a caller passes another document', () => {
    const other = document.implementation.createHTMLDocument('sheet');
    const install: (doc?: Document) => void = installSheetKeyframes;
    install(other);

    expect(document.getElementById('miden-sheet-keyframes')?.textContent).toBe(sheetKeyframesCss());
    expect(other.getElementById('miden-sheet-keyframes')).toBeNull();
    document.getElementById('miden-sheet-keyframes')?.remove();
  });
});

describe('main.css sheet rules', () => {
  // jsdom resolves no cascade, so the rules are read as text.
  const css = fs.readFileSync(path.resolve(__dirname, '../../main.css'), 'utf8');
  const ruleFor = (state: string): string =>
    new RegExp(`\\[data-slot='drawer-content'\\]\\[data-state='${state}'\\]\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';

  it('points a bottom sheet at the open keyframes with linear timing between the sampled stops', () => {
    const rule = ruleFor('open');
    expect(rule).toMatch(/animation-name:\s*miden-sheet-open;/);
    expect(rule).toMatch(/animation-timing-function:\s*linear;/);
  });

  it('points a closing sheet at the close keyframes, leaving its ease-out timing in place', () => {
    const rule = ruleFor('closed');
    expect(rule).toMatch(/animation-name:\s*miden-sheet-close;/);
    // The closed-state rule above sets `--sheet-close-easing`; a `linear` here would flatten it.
    expect(rule).not.toMatch(/animation-timing-function/);
  });

  it('outranks vaul’s own four-attribute bottom rule, which is injected after this stylesheet', () => {
    const selector =
      /(\[data-vaul-drawer\][^{]*\[data-slot='drawer-content'\]\[data-state='open'\])\s*\{/.exec(css)?.[1] ?? '';
    // vaul: [data-vaul-drawer][data-vaul-snap-points=false][data-vaul-drawer-direction=bottom][data-state=open]
    expect(selector.match(/\[/g)?.length).toBeGreaterThan(4);
  });
});
