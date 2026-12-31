import React, { type FC, type ReactNode, useRef } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { useHomeBeneath } from 'app/layouts/home-beneath';
import { peekSwipeBackHandoff } from 'app/layouts/swipe-back-handoff';

import { registerMobileBackHandler } from './back-handler';
import { SwipeDownPageContext, usePageSwipeDown, useStepSwipeDown, useSwipeDownToClose } from './useSwipeDownToClose';

let mockReducedMotion = false;
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isMobile: () => true }));
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReducedMotion
}));

const Host: FC<{ children?: ReactNode }> = ({ children }) => {
  const register = usePageSwipeDown(true);
  return (
    <SwipeDownPageContext.Provider value={register}>
      <p data-testid="body" />
      <button data-testid="slider" data-owns-touch="" />
      <div data-testid="pad" />
      {children}
    </SwipeDownPageContext.Provider>
  );
};

const Own: FC<Parameters<typeof useSwipeDownToClose>[0]> = props => {
  useSwipeDownToClose(props);
  return null;
};

const HomeFlag = () => <i data-testid="home-beneath">{String(useHomeBeneath())}</i>;

const Stack: FC<{ closed?: boolean; tabs?: boolean; children?: ReactNode }> = ({ closed, tabs = true, children }) => (
  <>
    <div data-page-layer="" aria-hidden="true" data-testid="beneath" style={{ transform: 'translateX(-90px)' }}>
      {tabs && <div data-tab-layout="" />}
      <div data-testid="dim" style={{ opacity: 0.08 }} />
    </div>
    <div data-page-layer="" aria-hidden={closed || undefined} data-testid="page">
      <Host>{children}</Host>
    </div>
    <div data-testid="sheet" />
    <HomeFlag />
  </>
);

const touch = (target: Element, x: number, y: number) => ({ identifier: 1, target, clientX: x, clientY: y });
const drag = (testId: string, [dx, dy]: [number, number], x = 100) => {
  const target = screen.getByTestId(testId);
  fireEvent.touchStart(target, { touches: [touch(target, x, 100)] });
  fireEvent.touchMove(target, { touches: [touch(target, x + dx, 100 + dy)] });
};
const release = (testId: string, [dx, dy]: [number, number], x = 100) => {
  const target = screen.getByTestId(testId);
  fireEvent.touchEnd(target, { touches: [], changedTouches: [touch(target, x + dx, 100 + dy)] });
};
const swipe = (testId: string, travel: [number, number], x = 100) => {
  drag(testId, travel, x);
  release(testId, travel, x);
};
const styleOf = (testId: string) => screen.getByTestId(testId).style;

describe('swipe down to close', () => {
  let unregisterBack: () => void;
  const back = jest.fn(() => true);
  beforeEach(() => {
    mockReducedMotion = false;
    back.mockClear();
    unregisterBack = registerMobileBackHandler(back, { tier: 'root' });
    jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
    // jsdom drops `touch-action`.
    const computed = window.getComputedStyle.bind(window);
    jest.spyOn(window, 'getComputedStyle').mockImplementation(el => {
      const style = computed(el);
      const touchAction = el.getAttribute('data-testid') === 'pad' ? 'none' : 'auto';
      return Object.assign(style, { touchAction });
    });
  });
  afterEach(() => {
    unregisterBack();
    jest.restoreAllMocks();
  });

  it('goes back on a swipe past a quarter of the page, with no opt-in', () => {
    render(<Stack />);
    swipe('body', [5, 300]);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string, [number, number], number]>([
    ['a short swipe', 'body', [0, 100], 100],
    ['a sideways swipe', 'body', [300, 40], 100],
    ['a swipe up', 'body', [0, -300], 100],
    ['a swipe from the back edge', 'body', [0, 300], 10],
    ['a touch on a control that owns it', 'slider', [0, 300], 100],
    ['a touch on a control that takes every drag', 'pad', [0, 300], 100],
    ['a touch in a sheet', 'sheet', [0, 300], 100]
  ])('leaves the page as it was for %s', (_what, testId, travel, x) => {
    render(<Stack />);
    swipe(testId, travel, x);
    expect(back).not.toHaveBeenCalled();
    expect(styleOf('page').transform).toBe('');
    expect(styleOf('beneath').transform).toBe('translateX(-90px)');
    expect(styleOf('dim').opacity).toBe('0.08');
    expect(document.body).not.toHaveAttribute('data-page-card');
  });

  it('leaves scrolled content to its scroller', () => {
    render(<Stack />);
    screen.getByTestId('page').scrollTop = 40;
    swipe('body', [0, 300]);
    expect(back).not.toHaveBeenCalled();
  });

  it('follows the finger as a card over the page beneath, already in place', () => {
    render(<Stack />);
    drag('body', [0, 200]);
    expect(styleOf('page').transform).toBe('translateY(192px)');
    expect(styleOf('beneath').transform).toBe('translateX(0px)');
    expect(Number(styleOf('dim').opacity)).toBeCloseTo(0.152);
    expect(document.body).toHaveAttribute('data-page-card');
    release('body', [0, 200]);
  });

  it('puts everything back when the page unmounts in the middle of a drag', () => {
    const { rerender } = render(<Stack />);
    drag('body', [0, 200]);
    rerender(<div />);
    expect(document.body).not.toHaveAttribute('data-page-card');
    expect(document.body.querySelector('.bg-pure-black')).toBeNull();
  });

  it('has no swipe on a page that takes a back itself, until the page says when it may close', () => {
    const unregister = registerMobileBackHandler(() => true, { tier: 'page' });
    const onClose = jest.fn();
    const { rerender } = render(<Stack />);
    swipe('body', [0, 300]);
    rerender(
      <Stack>
        <Own onClose={onClose} enabled={false} />
      </Stack>
    );
    swipe('body', [0, 300]);
    expect(onClose).not.toHaveBeenCalled();
    rerender(
      <Stack>
        <Own onClose={onClose} />
      </Stack>
    );
    swipe('body', [0, 300]);
    expect(onClose).toHaveBeenCalledTimes(1);
    unregister();
  });

  it('hands the pages over at rest, so the return plays no slide of its own', async () => {
    const view = render(<Stack />);
    back.mockImplementationOnce(() => {
      view.rerender(<Stack closed />);
      return true;
    });
    swipe('body', [0, 300]);
    expect(peekSwipeBackHandoff()).toMatchObject({ coveredX: 0, dim: 0, duration: 0 });
    await waitFor(() => expect(document.body).not.toHaveAttribute('data-page-card'));
    expect(styleOf('beneath').transform).toBe('translateX(0px)');
  });

  it('brings the page back when the close is refused', async () => {
    render(<Stack />);
    swipe('body', [0, 300]);
    expect(back).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(styleOf('page').transform).toBe(''), { timeout: 2000 });
    expect(styleOf('beneath').transform).toBe('translateX(-90px)');
    expect(document.body).not.toHaveAttribute('data-page-card');
  });

  it('uncovers Home for a close that lands there, and stays put when Home is not beneath', () => {
    const onClose = jest.fn();
    const own = <Own onClose={onClose} returnsHome />;
    const { rerender } = render(<Stack>{own}</Stack>);
    drag('body', [0, 100]);
    expect(screen.getByTestId('home-beneath')).toHaveTextContent('true');
    expect(document.body).toHaveAttribute('data-page-card-home');
    release('body', [0, 100]);
    expect(screen.getByTestId('home-beneath')).toHaveTextContent('false');

    rerender(<Stack tabs={false}>{own}</Stack>);
    drag('body', [0, 300]);
    expect(styleOf('page').transform).toBe('');
    release('body', [0, 300]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('moves nothing under reduced motion, and still closes', () => {
    mockReducedMotion = true;
    render(<Stack />);
    drag('body', [0, 300]);
    expect(styleOf('page').transform).toBe('');
    release('body', [0, 300]);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('closes once, after the page has left the screen', async () => {
    let finish = () => {};
    const animate = jest.fn(() => ({
      finished: new Promise<void>(resolve => (finish = resolve)),
      cancel: jest.fn()
    }));
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
    jest.spyOn(Promise, 'all').mockImplementation(() => new Promise(resolve => (finish = () => resolve([]))));
    render(<Stack />);
    swipe('body', [0, 300]);
    expect(styleOf('page').transform).toBe('translateY(860px)');
    swipe('body', [0, 300]);
    expect(back).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(back).toHaveBeenCalledTimes(1);
    Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  });

  it('lifts the whole Home page for a step inside it, over Home', () => {
    const onClose = jest.fn();
    const Step = () => {
      const ref = useRef<HTMLDivElement>(null);
      useStepSwipeDown(ref, onClose);
      return (
        <div ref={ref}>
          <p data-testid="step" />
        </div>
      );
    };
    render(
      <div data-page-layer="">
        <div data-home-page="send" data-testid="pane">
          <Step />
        </div>
        <div data-testid="dim" style={{ opacity: 0 }} />
        <HomeFlag />
      </div>
    );
    drag('step', [0, 300]);
    expect(styleOf('pane').transform).toBe('translateY(292px)');
    expect(screen.getByTestId('home-beneath')).toHaveTextContent('true');
    release('step', [0, 300]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('settles a caught card when a second touch aborts before axis lock', async () => {
    render(<Stack />);
    drag('body', [0, 120]);
    release('body', [0, 120]);
    const page = screen.getByTestId('body');
    fireEvent.touchStart(page, { touches: [touch(page, 100, 100)] });
    // Second finger arrives before moving past AXIS_LOCK_PX.
    fireEvent.touchStart(page, {
      touches: [touch(page, 100, 100), { identifier: 2, target: page, clientX: 150, clientY: 150 }]
    });
    await waitFor(() => expect(styleOf('page').transform).toBe(''), { timeout: 2000 });
    expect(document.body).not.toHaveAttribute('data-page-card');
  });

  it('keeps closing locked until a refused close finishes returning', async () => {
    const animate = jest.fn(() => ({ finished: new Promise<void>(() => {}), cancel: jest.fn() }));
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
    // Use real instant close fallback so we test wait/refusal locking via lift count.
    Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    render(<Stack />);
    swipe('body', [0, 300]);
    expect(back).toHaveBeenCalledTimes(1);
    // Refused close is waiting; a new drag must not hijack or corrupt the card.
    drag('body', [0, 200]);
    expect(styleOf('page').transform).toBe('translateY(860px)');
    await waitFor(() => expect(styleOf('page').transform).toBe(''), { timeout: 2000 });
    expect(document.body).not.toHaveAttribute('data-page-card');
  });

  it('invokes the latest onClose handler updated mid-drag', () => {
    const first = jest.fn();
    const second = jest.fn();
    const { rerender } = render(
      <Stack>
        <Own onClose={first} />
      </Stack>
    );
    drag('body', [0, 300]);
    rerender(
      <Stack>
        <Own onClose={second} />
      </Stack>
    );
    release('body', [0, 300]);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
