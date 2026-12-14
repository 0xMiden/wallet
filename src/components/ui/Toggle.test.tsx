import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { hapticSelection } from 'lib/mobile/haptics';

import { Toggle } from './Toggle';

jest.mock('lib/mobile/haptics', () => ({ hapticSelection: jest.fn() }));

describe('Toggle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders an accessible Radix switch with accent fill when checked and fires haptic on toggle', () => {
    const onCheckedChange = jest.fn();
    const { rerender } = render(
      <Toggle checked={false} onCheckedChange={onCheckedChange} accent="perps" aria-label="Reduce-only" />
    );

    const sw = screen.getByRole('switch', { name: 'Reduce-only' });
    expect(sw).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(sw);
    expect(hapticSelection).toHaveBeenCalledTimes(1);
    expect(onCheckedChange).toHaveBeenCalledWith(true);

    rerender(<Toggle checked={true} onCheckedChange={onCheckedChange} accent="perps" aria-label="Reduce-only" />);
    expect(screen.getByRole('switch', { name: 'Reduce-only' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('switch', { name: 'Reduce-only' }).firstElementChild).toHaveClass('bg-accent-perps');
  });

  it('does not toggle when disabled', () => {
    const onCheckedChange = jest.fn();
    render(<Toggle checked={false} onCheckedChange={onCheckedChange} disabled aria-label="Disabled toggle" />);

    const sw = screen.getByRole('switch', { name: 'Disabled toggle' });
    expect(sw).toBeDisabled();
    fireEvent.click(sw);
    expect(onCheckedChange).not.toHaveBeenCalled();
    expect(hapticSelection).not.toHaveBeenCalled();
  });
});
