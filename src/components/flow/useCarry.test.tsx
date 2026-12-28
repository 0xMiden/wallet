import React, { useLayoutEffect, useRef } from 'react';

import { act, render, screen } from '@testing-library/react';
import { AnimatePresence, motion } from 'framer-motion';

import { PageActiveContext } from 'app/layouts/page-active';
import type { SwipeBackHandoff } from 'app/layouts/swipe-back-handoff';

import { landCarried } from './carry';
import { useCarryPage, useCarryStep } from './useCarry';

const mockEnv: { mobile: boolean; reduce: boolean; handoff: SwipeBackHandoff | null } = {
  mobile: true,
  reduce: false,
  handoff: null
};

jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isMobile: () => mockEnv.mobile }));
jest.mock('app/layouts/swipe-back-handoff', () => ({ peekSwipeBackHandoff: () => mockEnv.handoff }));
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockEnv.reduce
}));

/** `HOLD_TTL_MS` in useCarry.ts. */
const HOLD_TTL_MS = 500;
const LONG_EXIT_S = 30;

interface Played {
  el: Element;
  keyframes: Keyframe[];
}

let played: Played[] = [];
let finish: Array<() => void> = [];
let barsShift = 0;

// Everything is drawn at the `data-top` it sits under, so a flight's ends tell which screen they came from.
const boxAt = (node: Node | null) => {
  const el = node instanceof Element ? node : node?.parentElement;
  const top = Number(el?.closest<HTMLElement>('[data-top]')?.dataset.top ?? 0);
  return new DOMRect(16, top + (el?.closest('[data-bars]') ? barsShift : 0), 200, 24);
};

beforeEach(() => {
  played = [];
  finish = [];
  barsShift = 0;
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return boxAt(this);
  });
  Range.prototype.getBoundingClientRect = function () {
    return boxAt(this.startContainer);
  };
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value(this: HTMLElement, keyframes: Keyframe[]) {
      played.push({ el: this, keyframes });
      return { finished: new Promise<void>(resolve => finish.push(resolve)), cancel: jest.fn() };
    }
  });
  document.head.innerHTML = '<style>span { font-size: 16px; }</style>';
});

afterEach(() => {
  landCarried();
  jest.useRealTimers();
  jest.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
  document.head.innerHTML = '';
  mockEnv.mobile = true;
  mockEnv.reduce = false;
  mockEnv.handoff = null;
});

const layer = () => document.querySelector<HTMLElement>('[data-carry-layer]');
const ghosts = () => document.querySelectorAll<HTMLElement>('body > [inert]');

const flush = () => act(async () => undefined);
const land = () => act(async () => finish.forEach(done => done()));

function Step({ name, top }: { name: string; top: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useCarryStep(ref);
  return (
    <div ref={ref} data-testid={name} data-top={top}>
      <span data-carry="amount">0.5</span>
      <p>{name} note</p>
      <div data-flow-footer>
        <button>Continue</button>
      </div>
    </div>
  );
}

function Page({ top }: { top: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useCarryPage(ref);
  return (
    <div ref={ref} data-testid="page" data-top={top}>
      <span data-carry="amount">0.5</span>
    </div>
  );
}

const TOPS = { first: 300, second: 100 };

function Flow({ step, exit = 0.01 }: { step: 'first' | 'second' | null; exit?: number }) {
  return (
    <AnimatePresence mode="wait" initial={false}>
      {step && (
        <motion.div key={step} exit={{ opacity: 0 }} transition={{ duration: exit }}>
          <Step name={step} top={TOPS[step]} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// The bars a flow hides come back, and push its step down, in the commit that covers it.
function Bars({ shown, children }: React.PropsWithChildren<{ shown: boolean }>) {
  useLayoutEffect(() => {
    barsShift = shown ? 40 : 0;
  }, [shown]);
  return <div data-bars="">{children}</div>;
}

/** A step under a pushed page. A page on its way out is no longer `open` but still `mounted`. */
function Stack({ open, mounted = open }: { open: boolean; mounted?: boolean }) {
  return (
    <>
      <Bars shown={open}>
        <PageActiveContext.Provider value={!open}>
          <Step name="step" top={300} />
        </PageActiveContext.Provider>
      </Bars>
      {mounted && <Page top={100} />}
    </>
  );
}

const valueIn = (testId: string) => screen.getByTestId(testId).querySelector('span');

/** The heights the copy in flight starts and ends at. */
function flight(): string[] {
  const copy = played.find(({ el }) => el.parentElement === layer() && el.tagName === 'SPAN');
  const ends = [copy?.keyframes[0], copy?.keyframes[copy.keyframes.length - 1]];
  return ends.map(frame => /, (-?[\d.]+px)\)/.exec(String(frame?.transform))?.[1] ?? 'none');
}

describe('useCarryStep in a flow whose steps swap', () => {
  const holdTimers = () => jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'performance'] });

  it('pictures a leaving step where it stands and hides the real one', () => {
    const { rerender } = render(<Flow step="first" exit={LONG_EXIT_S} />);
    const root = screen.getByTestId('first');
    expect(ghosts()).toHaveLength(0);
    holdTimers();
    rerender(<Flow step="second" exit={LONG_EXIT_S} />);

    expect(ghosts()).toHaveLength(1);
    expect(ghosts()[0]).toHaveTextContent('first note');
    expect(ghosts()[0]).toHaveAttribute('aria-hidden', 'true');
    expect(ghosts()[0]).toHaveStyle({ pointerEvents: 'none', top: '300px' });
    expect(root.style.visibility).toBe('hidden');
    act(() => jest.advanceTimersByTime(HOLD_TTL_MS));
  });

  it('hands the picture and the values to the next step, and leaves nothing behind once they land', async () => {
    const { rerender } = render(<Flow step="first" />);
    rerender(<Flow step="second" />);
    const ghost = ghosts()[0] ?? null;
    await screen.findByTestId('second');

    expect(ghost).not.toBeNull();
    expect(layer()).toContainElement(ghost);
    expect(ghosts()).toHaveLength(0);
    expect(ghost?.querySelector('span')?.style.visibility).toBe('hidden');
    expect(flight()).toEqual(['300px', '100px']);
    expect(valueIn('second')?.style.opacity).toBe('0');

    await land();
    expect(layer()).toBeNull();
    expect(valueIn('second')?.style.opacity).toBe('');
    expect(screen.getByTestId('second').style.visibility).toBe('');
  });

  it('carries the footer button on from its last place and fades in only what is around it', async () => {
    const { rerender } = render(<Flow step="first" />);
    rerender(<Flow step="second" />);
    const second = await screen.findByTestId('second');
    const framesOf = (selector: string) =>
      played.filter(({ el }) => el === second.querySelector(selector)).map(({ keyframes }) => keyframes);

    expect(framesOf('button')[0]?.[0]).toMatchObject({ translate: '0 200px' });
    expect(framesOf('[data-flow-footer]')).toEqual([]);
    expect(framesOf('p')).toEqual([[{ opacity: 0 }, { opacity: 1 }]]);
  });

  it('lets go of the picture and shows the step again when nothing takes over', () => {
    const { rerender } = render(<Flow step="first" exit={LONG_EXIT_S} />);
    const root = screen.getByTestId('first');
    holdTimers();
    rerender(<Flow step={null} exit={LONG_EXIT_S} />);

    act(() => jest.advanceTimersByTime(HOLD_TTL_MS - 1));
    expect(ghosts()).toHaveLength(1);
    expect(root.style.visibility).toBe('hidden');

    act(() => jest.advanceTimersByTime(1));
    expect(ghosts()).toHaveLength(0);
    expect(root).toBeInTheDocument();
    expect(root.style.visibility).toBe('');
  });
});

describe('useCarryPage over a step', () => {
  async function openPage() {
    const { rerender } = render(<Stack open={false} />);
    rerender(<Stack open />);
    await land();
    played = [];
    return rerender;
  }

  it("takes the step's values from where they stood before the bars moved them", async () => {
    const { rerender } = render(<Stack open={false} />);
    rerender(<Stack open />);

    expect(flight()).toEqual(['300px', '100px']);
    expect(valueIn('page')?.style.opacity).toBe('0');

    await land();
    expect(layer()).toBeNull();
    expect(valueIn('page')?.style.opacity).toBe('');
    expect(valueIn('step')?.style.opacity).toBe('');
  });

  it('flies them back to where the step rests once the bars are hidden again', async () => {
    const rerender = await openPage();
    rerender(<Stack open={false} mounted />);
    await flush();

    expect(flight()).toEqual(['100px', '300px']);
    expect(valueIn('step')?.style.opacity).toBe('0');
    await land();
    expect(layer()).toBeNull();
    expect(valueIn('step')?.style.opacity).toBe('');
  });

  it('flies nothing back after a swipe, which already moved the page away', async () => {
    const rerender = await openPage();
    mockEnv.handoff = { leavingX: 400, leavingEndX: 400, coveredX: 0, dim: 0, duration: 0 };
    rerender(<Stack open={false} mounted />);
    await flush();

    expect(played).toHaveLength(0);
    expect(layer()).toBeNull();
  });
});

describe.each([
  ['under reduced motion', { reduce: true }],
  ['off mobile', { mobile: false }]
])('%s', (_name, env) => {
  beforeEach(() => {
    Object.assign(mockEnv, env);
  });

  it('swaps steps without a picture or a flight', async () => {
    const { rerender } = render(<Flow step="first" />);
    const first = screen.getByTestId('first');
    rerender(<Flow step="second" />);
    expect(ghosts()).toHaveLength(0);
    expect(first.style.visibility).toBe('');
    await screen.findByTestId('second');
    expect(layer()).toBeNull();
    expect(played).toHaveLength(0);
  });

  it('opens and closes a page without a flight', async () => {
    const { rerender } = render(<Stack open={false} />);
    rerender(<Stack open />);
    await flush();
    rerender(<Stack open={false} mounted />);
    await flush();
    expect(layer()).toBeNull();
    expect(played).toHaveLength(0);
  });
});
