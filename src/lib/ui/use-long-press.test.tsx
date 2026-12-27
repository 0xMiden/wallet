import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { useLongPress } from './use-long-press';

jest.mock('lib/mobile/haptics', () => ({ hapticMedium: jest.fn() }));

const onHold = jest.fn();
const onTap = jest.fn();

const Control = () => {
  const { handlers } = useLongPress(onHold, onTap);
  return <button type="button" {...handlers} />;
};

// jsdom has no PointerEvent, so fireEvent.pointerDown drops `button`; a MouseEvent of that type keeps it.
const pressDown = () =>
  fireEvent(screen.getByRole('button'), new MouseEvent('pointerdown', { bubbles: true, button: 0 }));

const holdDown = () => {
  pressDown();
  act(() => {
    jest.advanceTimersByTime(400);
  });
};

describe('useLongPress', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    render(<Control />);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('takes a short press as a tap', () => {
    const button = screen.getByRole('button');
    pressDown();
    fireEvent.pointerUp(button);
    fireEvent.click(button);
    expect(onTap).toHaveBeenCalledTimes(1);
    expect(onHold).not.toHaveBeenCalled();
  });

  it('does not count the click a hold ends with as a tap', () => {
    const button = screen.getByRole('button');
    holdDown();
    fireEvent.pointerUp(button);
    fireEvent.click(button);
    expect(onHold).toHaveBeenCalledTimes(1);
    expect(onTap).not.toHaveBeenCalled();
  });

  it('takes the next press when the hold was released elsewhere and made no click', () => {
    holdDown();
    expect(onHold).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(document.body);
    act(() => {
      jest.advanceTimersByTime(400);
    });
    fireEvent.click(screen.getByRole('button'));
    expect(onTap).toHaveBeenCalledTimes(1);
  });
});
