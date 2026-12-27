import React, { useRef } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { peekSwipeBackHandoff } from 'app/layouts/swipe-back-handoff';

import { useSwipeDownToClose } from './useSwipeDownToClose';

jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isMobile: () => true }));

const Page = ({
  onClose,
  enabled,
  takeOver
}: {
  onClose: () => boolean | void;
  enabled?: boolean;
  takeOver?: () => boolean;
}) => {
  const ref = useRef<HTMLDivElement>(null);
  useSwipeDownToClose(ref, onClose, enabled, takeOver);
  return (
    <>
      <div ref={ref} data-testid="page">
        <p data-testid="body" />
        <button data-testid="slider" data-owns-touch="" />
      </div>
      <div data-testid="sheet" />
    </>
  );
};

const swipe = (testId: string, [dx, dy]: [number, number], { x = 100, end = 'touchEnd' as const } = {}) => {
  const target = screen.getByTestId(testId);
  const at = (clientX: number, clientY: number) => ({ identifier: 1, target, clientX, clientY });
  fireEvent.touchStart(target, { touches: [at(x, 100)] });
  fireEvent.touchMove(target, { touches: [at(x + dx, 100 + dy)] });
  fireEvent[end](target, { touches: [], changedTouches: [at(x + dx, 100 + dy)] });
};

describe('useSwipeDownToClose', () => {
  beforeEach(() => {
    jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
  });
  afterEach(() => jest.restoreAllMocks());

  it('closes on a swipe down past a quarter of the page', () => {
    const onClose = jest.fn();
    render(<Page onClose={onClose} />);
    swipe('body', [5, 300]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string, [number, number], number]>([
    ['a short swipe', 'body', [0, 100], 100],
    ['a sideways swipe', 'body', [300, 40], 100],
    ['a swipe up', 'body', [0, -300], 100],
    ['a swipe from the back edge', 'body', [0, 300], 10],
    ['a touch on a control that owns it', 'slider', [0, 300], 100],
    ['a touch in a sheet', 'sheet', [0, 300], 100]
  ])('leaves the page open for %s', (_what, testId, travel, x) => {
    const onClose = jest.fn();
    render(<Page onClose={onClose} />);
    swipe(testId, travel, { x });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('page').style.transform).toBe('');
  });

  it('leaves scrolled content to its scroller, and does nothing while disabled', () => {
    const onClose = jest.fn();
    const { rerender } = render(<Page onClose={onClose} />);
    screen.getByTestId('page').scrollTop = 40;
    swipe('body', [0, 300]);
    screen.getByTestId('page').scrollTop = 0;
    rerender(<Page onClose={onClose} enabled={false} />);
    swipe('body', [0, 300]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('puts the page back when the close is refused', () => {
    render(<Page onClose={() => undefined} />);
    swipe('body', [0, 300]);
    expect(screen.getByTestId('page').style.transform).toBe('');
  });

  describe('with motion', () => {
    const animate = jest.fn(() => ({ finished: Promise.resolve(), cancel: jest.fn() }));
    beforeEach(() => {
      animate.mockClear();
      Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
    });
    afterEach(() => Reflect.deleteProperty(HTMLElement.prototype, 'animate'));

    it('leaves the page where the finger let go when the owner takes over a closing swipe', async () => {
      const onClose = jest.fn(() => true);
      const takeOver = jest.fn(() => true);
      const { rerender } = render(<Page onClose={onClose} takeOver={takeOver} />);
      swipe('body', [0, 300]);
      expect(takeOver).toHaveBeenCalledTimes(1);
      expect(animate).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('page').style.transform).toBe('translateY(300px)');

      rerender(<Page onClose={onClose} takeOver={() => false} />);
      swipe('body', [0, 300]);
      expect(animate).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });

    it('does not ask the owner about a swipe too short to close', () => {
      const takeOver = jest.fn(() => true);
      render(<Page onClose={jest.fn()} takeOver={takeOver} />);
      swipe('body', [0, 100]);
      expect(takeOver).not.toHaveBeenCalled();
    });

    it('keeps a page whose close is on its way where the swipe left it', async () => {
      const onClose = jest.fn(() => true);
      render(<Page onClose={onClose} />);
      swipe('body', [0, 300]);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('page').style.transform).toBe('translateY(480px)');
    });
  });

  describe('over another page', () => {
    const renderPushed = (onClose: () => void) =>
      render(
        <>
          <div data-page-layer="" aria-hidden="true" data-testid="beneath" style={{ transform: 'translateX(-90px)' }}>
            <div data-testid="dim" style={{ opacity: 0.2 }} />
          </div>
          <div data-page-layer="">
            <Page onClose={onClose} />
          </div>
        </>
      );
    afterEach(() => window.history.replaceState(null, '', '/'));

    it('returns to the page at rest, so it does not slide in from the side as well', () => {
      renderPushed(() => window.history.replaceState(null, '', '/#/closed'));
      swipe('body', [0, 300]);
      expect(screen.getByTestId('beneath').style.transform).toBe('translateX(0px)');
      expect(screen.getByTestId('dim').style.opacity).toBe('0');
      expect(peekSwipeBackHandoff()).toMatchObject({ coveredX: 0, dim: 0, duration: 0 });
    });

    it('puts the page beneath back when the close is refused', () => {
      renderPushed(() => undefined);
      swipe('body', [0, 300]);
      expect(screen.getByTestId('beneath').style.transform).toBe('translateX(-90px)');
      expect(screen.getByTestId('dim').style.opacity).toBe('0.2');
    });
  });
});
