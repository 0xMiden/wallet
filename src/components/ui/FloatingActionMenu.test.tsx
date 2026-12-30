import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { IconName } from 'app/icons/v2';

import { FloatingActionMenu } from './FloatingActionMenu';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));

const onSend = jest.fn();
const onSwap = jest.fn();
const onTap = jest.fn();

const setup = (tap?: { label: string; onTap: typeof onTap }) =>
  render(
    <FloatingActionMenu
      label="Quick actions"
      closeLabel="Close"
      tap={tap}
      holdHint="Hold for quick actions"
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

const holdButton = () => {
  jest.useFakeTimers();
  const button = screen.getByTestId('quick-actions-button');
  fireEvent(button, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  act(() => {
    jest.advanceTimersByTime(400);
  });
  fireEvent.pointerUp(button);
  fireEvent.click(button);
  jest.useRealTimers();
};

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

  it('has nothing on a hold when a tap opens the menu', () => {
    expect(screen.getByRole('button', { name: 'Quick actions' })).not.toHaveAttribute('title');
    holdButton();
    // The release still counts as the tap.
    expect(screen.getByTestId('quick-actions-menu')).toBeInTheDocument();
  });
});

describe('FloatingActionMenu with something else on its tap', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setup({ label: 'Bread helps', onTap });
  });

  it('hands the button to what the tap opens, and names itself after it', () => {
    const button = screen.getByRole('button', { name: 'Bread helps' });
    expect(button).toHaveAttribute('title', 'Hold for quick actions');
    fireEvent.click(button);
    expect(onTap).toHaveBeenCalledWith(button);
    expect(screen.queryByTestId('quick-actions-menu')).toBeNull();
  });

  it('opens the menu on a hold, and keeps it open through the release', () => {
    holdButton();
    expect(screen.getByTestId('quick-actions-menu')).toHaveAttribute('data-state', 'open');
    expect(onTap).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('quick-action-send'));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('clears visibility hidden left on action slots when reopening', () => {
    holdButton();
    const icon = screen.getByTestId('quick-action-send').querySelector<HTMLElement>('[data-slot="icon"]');
    if (!icon) throw new Error('missing icon slot');
    icon.style.visibility = 'hidden';
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    holdButton();
    expect(icon.style.visibility).toBe('');
  });
});
