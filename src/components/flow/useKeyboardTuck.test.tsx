import React, { useRef } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { tuckFrame, useKeyboardTuck } from './useKeyboardTuck';

let mockReduceMotion = false;
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReduceMotion
}));

const Page = () => {
  const root = useRef<HTMLDivElement>(null);
  const tucked = useKeyboardTuck(root);
  return (
    <>
      <div data-home-pane-body="true" data-testid="body">
        <div ref={root} data-testid="root" data-tucked={String(tucked)}>
          <span data-tuck="line" data-testid="line" />
          <span data-tuck="figure">
            <input data-testid="amount" />
            <span data-figure-width="" data-testid="digits" />
          </span>
          <span data-tuck="figure">
            <input data-testid="other" />
          </span>
          <button type="button">Max</button>
        </div>
      </div>
      <input data-testid="search" />
    </>
  );
};

const keyboard = async (open: boolean) => {
  await act(async () => {
    if (open) document.documentElement.dataset.keyboardOpen = 'true';
    else delete document.documentElement.dataset.keyboardOpen;
  });
};
const focus = (id: string) => act(() => screen.getByTestId(id).focus());
const tucked = () => screen.getByTestId('root').dataset.tucked;

const animate = jest.fn((_keyframes: Keyframe[]) => ({ cancel: jest.fn() }));

beforeEach(() => {
  mockReduceMotion = false;
  animate.mockClear();
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
});

afterEach(async () => {
  await keyboard(false);
  Reflect.deleteProperty(HTMLElement.prototype, 'animate');
});

describe('useKeyboardTuck', () => {
  it('tucks while the keyboard is up for a field of the page, and lets go when it leaves', async () => {
    render(<Page />);
    focus('amount');
    expect(tucked()).toBe('false');
    await keyboard(true);
    expect(tucked()).toBe('true');
    expect(animate).toHaveBeenCalledTimes(3);
    await keyboard(false);
    expect(tucked()).toBe('false');
    expect(animate).toHaveBeenCalledTimes(6);
  });

  it('stays as it is for a keyboard another field raised', async () => {
    render(<Page />);
    focus('search');
    await keyboard(true);
    expect(tucked()).toBe('false');
  });

  it('shows the whole page while it moves, then clips it again', async () => {
    jest.useFakeTimers();
    render(<Page />);
    focus('amount');
    await keyboard(true);
    expect(screen.getByTestId('body').style.overflow).toBe('visible');
    act(() => jest.runAllTimers());
    expect(screen.getByTestId('body').style.overflow).toBe('');
    jest.useRealTimers();
  });

  describe('a tap while it is tucked', () => {
    const tap = (el: HTMLElement, clientX = 0) => {
      fireEvent.pointerDown(el);
      fireEvent.click(el, { clientX });
    };
    const amount = () => screen.getByTestId('amount');
    beforeEach(async () => {
      render(<Page />);
      jest.spyOn(screen.getByTestId('digits'), 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 0, 84, 48));
      focus('amount');
      await keyboard(true);
    });

    it.each(['line', 'body'])('puts the keyboard away on the %s', id => {
      tap(screen.getByTestId(id));
      expect(amount()).not.toHaveFocus();
    });

    it('puts it away beside the figure, and keeps the caret on or near its digits', () => {
      tap(amount(), 130);
      expect(amount()).toHaveFocus();
      tap(amount(), 200);
      expect(amount()).not.toHaveFocus();
    });

    it('lets a control and the other amount have the tap', () => {
      tap(screen.getByText('Max'));
      expect(amount()).toHaveFocus();
      const other = screen.getByTestId('other');
      fireEvent.pointerDown(other);
      focus('other');
      fireEvent.click(other, { clientX: 300 });
      expect(other).toHaveFocus();
    });
  });

  it('snaps under reduced motion', async () => {
    mockReduceMotion = true;
    render(<Page />);
    focus('amount');
    await keyboard(true);
    expect(tucked()).toBe('true');
    expect(animate).not.toHaveBeenCalled();
  });
});

describe('tuckFrame', () => {
  const under = { left: 16, top: 200, height: 40, fontSize: 64 };
  const beside = { left: 256, top: 10, height: 40, fontSize: 48 };
  const at = (frame: Keyframe) => {
    const [x = NaN, y = NaN, scale = NaN] = (String(frame.transform).match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number);
    return { x, y, scale };
  };

  it('starts every part where it was drawn', () => {
    expect(at(tuckFrame('selector', true, under, beside, 0))).toEqual({ x: -240, y: 190, scale: 1 });
    expect(at(tuckFrame('figure', true, under, beside, 0)).scale).toBeCloseTo(64 / 48);
  });

  it('takes the pill right before it goes up, and down before it swings back', () => {
    const out = at(tuckFrame('selector', true, under, beside, 60));
    expect(Math.abs(out.x) / 240).toBeLessThan(0.5);
    expect(out.y / 190).toBeGreaterThan(0.8);
    const back = at(tuckFrame('selector', false, beside, under, 75));
    expect(back.x / 240).toBeGreaterThan(0.9);
    expect(Math.abs(back.y) / 190).toBeLessThan(0.6);
  });

  it('brings the pill most of the way home within 300ms', () => {
    expect(at(tuckFrame('selector', false, beside, under, 300)).x / 240).toBeLessThan(0.1);
  });

  it('hides the clear button while the pill passes', () => {
    expect(tuckFrame('clear', true, under, beside, 100).opacity).toBe(0);
    expect(tuckFrame('clear', true, under, beside, 500).opacity).toBe(1);
  });
});
