import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { SwipeToConfirm } from './SwipeToConfirm';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));

function sendPointer(knob: HTMLSpanElement, type: string, clientX: number, timeStamp: number) {
  const event = new MouseEvent(type, { bubbles: true, clientX });
  Object.defineProperties(event, {
    isPrimary: { value: true },
    pointerId: { value: 1 },
    timeStamp: { value: timeStamp }
  });
  fireEvent(knob, event);
}

function renderSwipe() {
  const onConfirm = jest.fn();
  const view = render(<SwipeToConfirm label="Swipe to swap" onConfirm={onConfirm} />);
  const button = screen.getByRole('button');
  const knob = button.querySelector<HTMLSpanElement>('span[aria-hidden="true"]')!;
  const animation = { cancel: jest.fn(), finished: Promise.resolve() };
  Object.defineProperty(button, 'clientWidth', { value: 208 });
  Object.defineProperties(knob, {
    offsetWidth: { value: 48 },
    setPointerCapture: { value: jest.fn() },
    animate: { value: jest.fn(() => animation) }
  });
  return { ...view, knob, onConfirm, animation };
}

describe('SwipeToConfirm', () => {
  it('does not confirm a flick whose last movement is already stale', () => {
    const { knob, onConfirm } = renderSwipe();
    sendPointer(knob, 'pointerdown', 0, 10);
    sendPointer(knob, 'pointermove', 90, 20);
    sendPointer(knob, 'pointerup', 90, 121);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it.each<[string, number, number, number]>([
    ['a quick release', 90, 20, 30],
    ['a release exactly at the flick limit', 90, 20, 120],
    ['a full slow drag', 140, 400, 600]
  ])('confirms once after %s', (_label, distance, movementTime, releaseTime) => {
    const { knob, onConfirm } = renderSwipe();
    sendPointer(knob, 'pointerdown', 0, 10);
    sendPointer(knob, 'pointermove', distance, movementTime);
    sendPointer(knob, 'pointerup', distance, releaseTime);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('cancels the glide already playing when a new drag starts', () => {
    const { knob, animation } = renderSwipe();
    sendPointer(knob, 'pointerdown', 0, 10);
    sendPointer(knob, 'pointermove', 12, 20);
    sendPointer(knob, 'pointerup', 12, 30);
    expect(knob.animate).toHaveBeenCalledTimes(1);

    sendPointer(knob, 'pointerdown', 0, 40);
    expect(animation.cancel).toHaveBeenCalled();
  });

  it('cancels the active glide on unmount', () => {
    const { knob, animation, unmount } = renderSwipe();
    sendPointer(knob, 'pointerdown', 0, 10);
    sendPointer(knob, 'pointercancel', 0, 20);
    unmount();
    expect(animation.cancel).toHaveBeenCalled();
  });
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
});
