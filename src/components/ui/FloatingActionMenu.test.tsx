import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { IconName } from 'app/icons/v2';

import { FloatingActionMenu } from './FloatingActionMenu';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));

const onSend = jest.fn();
const onSwap = jest.fn();
const onHold = jest.fn();

const setup = () =>
  render(
    <FloatingActionMenu
      label="Quick actions"
      closeLabel="Close"
      onHold={onHold}
      actions={[
        { id: 'send', label: 'Send', icon: IconName.Send, tone: 'text-action-send', onSelect: onSend },
        {
          id: 'swap',
          label: 'Swap',
          icon: IconName.Convert,
          tone: 'text-action-swap',
          disabled: true,
          onSelect: onSwap
        }
      ]}
    />
  );

const menuGone = () => waitFor(() => expect(screen.queryByTestId('quick-actions-menu')).toBeNull());

describe('FloatingActionMenu', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setup();
  });

  it('opens on a tap, runs the action picked and closes', async () => {
    fireEvent.click(screen.getByTestId('quick-actions-button'));
    fireEvent.click(screen.getByTestId('quick-action-send'));
    expect(onSend).toHaveBeenCalledTimes(1);
    await menuGone();
  });

  it('does not run a disabled action', () => {
    fireEvent.click(screen.getByTestId('quick-actions-button'));
    fireEvent.click(screen.getByTestId('quick-action-swap'));
    expect(onSwap).not.toHaveBeenCalled();
    expect(screen.getByTestId('quick-actions-menu')).toBeInTheDocument();
  });

  it('closes from its button, and comes back when that is tapped again on the way out', async () => {
    fireEvent.click(screen.getByTestId('quick-actions-button'));
    fireEvent.click(screen.getByTestId('quick-actions-close'));
    fireEvent.click(screen.getByTestId('quick-actions-close'));
    await waitFor(() => expect(screen.getByTestId('quick-actions-menu')).toHaveAttribute('data-state', 'open'));
    fireEvent.click(screen.getByTestId('quick-actions-close'));
    await menuGone();
  });

  it('hands the button to what a hold opens, without opening the menu', () => {
    jest.useFakeTimers();
    const button = screen.getByTestId('quick-actions-button');
    fireEvent(button, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    act(() => {
      jest.advanceTimersByTime(400);
    });
    fireEvent.pointerUp(button);
    fireEvent.click(button);
    jest.useRealTimers();
    expect(onHold).toHaveBeenCalledWith(button);
    expect(screen.queryByTestId('quick-actions-menu')).toBeNull();
  });
});
