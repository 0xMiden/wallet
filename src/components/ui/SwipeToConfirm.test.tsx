import React from 'react';

import { createEvent, fireEvent, render, screen } from '@testing-library/react';

import { hapticLight, hapticMedium } from 'lib/mobile/haptics';

import { SwipeToConfirm } from './SwipeToConfirm';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));

describe('SwipeToConfirm', () => {
  it('is a button named by its action', () => {
    render(<SwipeToConfirm label="Swipe to swap" onConfirm={jest.fn()} />);

    expect(screen.getByRole('button', { name: 'Swipe to swap' })).toBeInTheDocument();
  });

  it('does not confirm on a tap of the track', () => {
    const onConfirm = jest.fn();
    render(<SwipeToConfirm label="Swipe to swap" onConfirm={onConfirm} />);

    fireEvent.click(screen.getByRole('button'), { detail: 1 });

    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('confirms once on a keyboard press, which carries no pointer', () => {
    const onConfirm = jest.fn();
    render(<SwipeToConfirm label="Swipe to swap" onConfirm={onConfirm} />);

    fireEvent.click(screen.getByRole('button'), { detail: 0 });
    fireEvent.click(screen.getByRole('button'), { detail: 0 });

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('does nothing while disabled', () => {
    const onConfirm = jest.fn();
    render(<SwipeToConfirm label="Swipe to swap" onConfirm={onConfirm} disabled />);

    fireEvent.click(screen.getByRole('button'), { detail: 0 });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('button')).toBeDisabled();
  });

  describe('drag', () => {
    // jsdom lays nothing out: give the track and knob their phone sizes, so the knob travels 304px
    // (360 - 48 - 2 * 4) and confirming takes 80% of that.
    const sizes = { clientWidth: 360, offsetWidth: 48 };
    const originals = {
      clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth'),
      offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth'),
      setPointerCapture: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'setPointerCapture')
    };
    beforeAll(() => {
      for (const [name, value] of Object.entries(sizes)) {
        Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value });
      }
      Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: jest.fn() });
    });
    afterAll(() => {
      for (const [name, descriptor] of Object.entries(originals)) {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
      }
    });

    const knob = () => screen.getByRole('button').querySelector('span[aria-hidden="true"]')!;
    const at = (clientX: number, timeStamp: number, pointerId = 1) => {
      const init = { clientX, pointerId, isPrimary: pointerId === 1 };
      return { init, timeStamp };
    };
    const send = (
      type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel',
      point: ReturnType<typeof at>
    ) => {
      // jsdom has no PointerEvent, so the pointer fields are set on the plain event it builds.
      const event = createEvent[type](knob());
      for (const [name, value] of Object.entries({ ...point.init, timeStamp: point.timeStamp })) {
        Object.defineProperty(event, name, { value });
      }
      fireEvent(knob(), event);
    };

    it('confirms a live flick past 40% of the track', () => {
      const onConfirm = jest.fn();
      render(<SwipeToConfirm label="Swipe to swap" onConfirm={onConfirm} />);

      send('pointerDown', at(0, 1));
      send('pointerMove', at(150, 100));
      send('pointerUp', at(150, 110));

      expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('does not take a flick that stopped before the release: a fast partial drag held still springs back', () => {
      const onConfirm = jest.fn();
      render(<SwipeToConfirm label="Swipe to swap" onConfirm={onConfirm} />);

      send('pointerDown', at(0, 1));
      send('pointerMove', at(150, 100));
      send('pointerUp', at(150, 700));

      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('confirms once on a release past 80% of the track', () => {
      const onConfirm = jest.fn();
      render(<SwipeToConfirm label="Swipe to swap" onConfirm={onConfirm} />);

      send('pointerDown', at(0, 1));
      send('pointerMove', at(260, 2000));
      send('pointerUp', at(260, 3000));

      expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('ignores another pointer lifting or cancelling while the first one holds the knob', () => {
      const onConfirm = jest.fn();
      render(<SwipeToConfirm label="Swipe to swap" onConfirm={onConfirm} />);

      send('pointerDown', at(0, 1));
      send('pointerMove', at(260, 2000));
      // A mouse is primary too: its press must not restart the drag.
      send('pointerDown', { init: { clientX: 0, pointerId: 3, isPrimary: true }, timeStamp: 2010 });
      send('pointerMove', at(0, 2050, 2));
      send('pointerUp', at(260, 2100, 2));
      send('pointerCancel', at(260, 2200, 2));
      expect(onConfirm).not.toHaveBeenCalled();

      send('pointerUp', at(260, 3000));
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('supports haptic={false} without firing light or medium haptics on drag and confirm', () => {
      jest.clearAllMocks();
      const onConfirm = jest.fn();
      render(<SwipeToConfirm label="Swipe to trade" accent="perps" haptic={false} onConfirm={onConfirm} />);

      expect(screen.getByRole('button')).toHaveClass('bg-accent-perps');

      send('pointerDown', at(0, 1));
      send('pointerMove', at(260, 2000));
      send('pointerUp', at(260, 3000));

      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(hapticLight).not.toHaveBeenCalled();
      expect(hapticMedium).not.toHaveBeenCalled();
    });
  });
});
