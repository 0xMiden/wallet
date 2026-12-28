import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';

import { hapticLight } from 'lib/mobile/haptics';

import { PullToRefresh, type PullToRefreshProps } from './PullToRefresh';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

const at = (clientY: number, clientX = 50) => ({ touches: [{ clientX, clientY }] });

function setup(props: Partial<PullToRefreshProps> = {}) {
  const onRefresh = jest.fn(() => Promise.resolve());
  render(
    <PullToRefresh enabled onRefresh={onRefresh} label="Loading" data-testid="scroller" {...props}>
      {props.children ?? <p>page</p>}
    </PullToRefresh>
  );
  const scroller = screen.getByTestId('scroller');
  const spokes = () =>
    [...scroller.querySelectorAll('rect')].map(spoke => Math.round(Number(spoke.getAttribute('opacity')) * 100));
  const pageAt = () => screen.getByText('page').parentElement?.style.transform;
  return { onRefresh, scroller, spokes, pageAt };
}

const DARK = new Array<number>(8).fill(0);
const LIT = new Array<number>(8).fill(85);

describe('PullToRefresh', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });
  afterEach(() => jest.useRealTimers());

  it('lights the spokes one after another as the page comes down', () => {
    const { scroller, spokes } = setup();
    expect(spokes()).toEqual(DARK);

    fireEvent.touchStart(scroller, at(0));
    fireEvent.touchMove(scroller, at(70));
    const half = spokes();
    expect(half[0]).toBe(85);
    expect(half[7]).toBe(0);

    fireEvent.touchMove(scroller, at(200));
    expect(spokes()).toEqual(LIT);
  });

  it('taps once each time it becomes ready, not on every move', () => {
    const { scroller } = setup();
    fireEvent.touchStart(scroller, at(0));
    fireEvent.touchMove(scroller, at(200));
    fireEvent.touchMove(scroller, at(220));
    expect(hapticLight).toHaveBeenCalledTimes(1);

    fireEvent.touchMove(scroller, at(60));
    fireEvent.touchMove(scroller, at(200));
    expect(hapticLight).toHaveBeenCalledTimes(2);
  });

  it('waits open and spinning for the refresh, then closes', async () => {
    let finish = () => {};
    const onRefresh = jest.fn(() => new Promise<void>(resolve => (finish = resolve)));
    const { scroller, spokes, pageAt } = setup({ onRefresh });
    fireEvent.touchStart(scroller, at(0));
    fireEvent.touchMove(scroller, at(200));
    fireEvent.touchEnd(scroller);

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(pageAt()).toBe('translateY(58px)');
    expect(scroller.querySelector('svg')).toHaveClass('animate-spin');
    expect(screen.getByText('Loading')).toBeInTheDocument();

    // A second pull while it runs does nothing.
    fireEvent.touchStart(scroller, at(0));
    fireEvent.touchMove(scroller, at(200));
    fireEvent.touchEnd(scroller);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    await act(async () => jest.advanceTimersByTime(5000));
    expect(pageAt()).toBe('translateY(58px)');

    await act(async () => finish());
    expect(pageAt()).toBe('translateY(0px)');
    expect(scroller.querySelector('svg')).not.toHaveClass('animate-spin');
    expect(spokes()).toEqual(DARK);
    expect(screen.queryByText('Loading')).toBeNull();
  });

  it('shows a refresh that answers at once for long enough to be seen', async () => {
    const { scroller, pageAt } = setup();
    fireEvent.touchStart(scroller, at(0));
    fireEvent.touchMove(scroller, at(200));
    fireEvent.touchEnd(scroller);
    await act(async () => jest.advanceTimersByTime(600));
    expect(pageAt()).toBe('translateY(58px)');
    await act(async () => jest.advanceTimersByTime(200));
    expect(pageAt()).toBe('translateY(0px)');
  });

  it('closes without refreshing when let go early, or pushed back up', () => {
    const { scroller, onRefresh, pageAt, spokes } = setup();
    fireEvent.touchStart(scroller, at(100));
    fireEvent.touchMove(scroller, at(160));
    fireEvent.touchEnd(scroller);
    expect(pageAt()).toBe('translateY(0px)');
    expect(spokes()).toEqual(DARK);

    fireEvent.touchStart(scroller, at(100));
    fireEvent.touchMove(scroller, at(300));
    fireEvent.touchMove(scroller, at(90));
    fireEvent.touchEnd(scroller);
    expect(pageAt()).toBe('translateY(0px)');
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('waits for a finger to choose a direction', () => {
    const { scroller, spokes } = setup();
    fireEvent.touchStart(scroller, at(100));
    fireEvent.touchMove(scroller, at(100));
    fireEvent.touchMove(scroller, at(99, 52));
    fireEvent.touchMove(scroller, at(300));
    expect(spokes()).toEqual(LIT);
  });

  it('leaves sideways moves, moves up and a scrolled page alone', () => {
    const { scroller, pageAt } = setup();
    fireEvent.touchStart(scroller, at(0));
    fireEvent.touchMove(scroller, at(20, 200));
    fireEvent.touchMove(scroller, at(200));
    expect(pageAt()).toBe('translateY(0px)');

    fireEvent.touchStart(scroller, at(100));
    fireEvent.touchMove(scroller, at(80));
    fireEvent.touchMove(scroller, at(300));
    expect(pageAt()).toBe('translateY(0px)');

    scroller.scrollTop = 40;
    fireEvent.touchStart(scroller, at(0));
    fireEvent.touchMove(scroller, at(200));
    expect(pageAt()).toBe('translateY(0px)');
  });

  it('ignores a swipe on a sheet that the page opened', () => {
    const { scroller, onRefresh } = setup({ children: createPortal(<p>sheet</p>, document.body) });
    const sheet = screen.getByText('sheet');
    expect(scroller).not.toContainElement(sheet);
    fireEvent.touchStart(sheet, at(0));
    fireEvent.touchMove(sheet, at(300));
    fireEvent.touchEnd(sheet);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(scroller.querySelector('rect')).toHaveAttribute('opacity', '0');
  });

  it('is a plain scroller when off', () => {
    render(
      <PullToRefresh enabled={false} onRefresh={jest.fn()} label="Loading" data-testid="off">
        <p>other</p>
      </PullToRefresh>
    );
    expect(screen.getByTestId('off').querySelector('svg')).toBeNull();
  });
});
