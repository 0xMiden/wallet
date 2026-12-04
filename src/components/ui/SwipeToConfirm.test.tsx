import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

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
});
