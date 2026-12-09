import React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';

import { navigate } from 'lib/woozie';

import { CommandDock } from './CommandDock';

let mockCanOpenPerps = false;
let mockCanOpenPredictions = false;
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/perps/use-perps-availability', () => ({
  usePerpsAvailability: () => ({ canOpenPerps: mockCanOpenPerps })
}));
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => ({ canOpenPredictions: mockCanOpenPredictions })
}));

beforeEach(() => {
  mockCanOpenPerps = false;
  mockCanOpenPredictions = false;
  jest.clearAllMocks();
});

test('moves a single decorative selection pill without replacing dock buttons', () => {
  const { rerender } = render(<CommandDock activeAction="receive" />);
  const receive = screen.getByRole('button', { name: 'receive' });
  const send = screen.getByRole('button', { name: 'send' });
  expect(within(receive).getByTestId('command-dock-highlight')).toHaveAttribute('aria-hidden', 'true');
  rerender(<CommandDock activeAction="send" />);
  expect(screen.getByRole('button', { name: 'send' })).toBe(send);
  expect(screen.getAllByTestId('command-dock-highlight')).toHaveLength(1);
  expect(within(send).getByTestId('command-dock-highlight')).toBeInTheDocument();
  expect(send).toHaveAttribute('aria-current', 'page');
  expect(receive).not.toHaveAttribute('aria-current');
  rerender(<CommandDock />);
  expect(screen.queryByTestId('command-dock-highlight')).not.toBeInTheDocument();
});

test('the five Command shortcuts show decorative icons and retain their original routes', () => {
  render(<CommandDock />);
  const dock = within(screen.getByRole('navigation', { name: 'commandActions' }));
  expect(dock.getAllByRole('button')).toHaveLength(5);
  for (const [name, path] of [
    ['send', '/send'],
    ['receive', '/receive'],
    ['swap', '/swap'],
    ['earn', '/earn'],
    ['commandBridge', '/bridge/deposit']
  ]) {
    const button = dock.getByRole('button', { name });
    expect(button.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    fireEvent.click(button);
    expect(navigate).toHaveBeenLastCalledWith(path);
  }
});

test('shows the Perps shortcut as the 6th dock button with max-w-[34rem] when Perps is enabled', () => {
  mockCanOpenPerps = true;
  render(<CommandDock activeAction="perps" />);
  const nav = screen.getByRole('navigation', { name: 'commandActions' });
  expect(nav).toHaveClass('max-w-[34rem]');
  const dock = within(nav);
  expect(dock.getAllByRole('button')).toHaveLength(6);

  const perpsButton = dock.getByRole('button', { name: 'perps' });
  expect(perpsButton).toHaveAttribute('aria-current', 'page');
  fireEvent.click(perpsButton);
  expect(navigate).toHaveBeenLastCalledWith('/perps');
});

test('widens Command dock to max-w-[44rem] only when all 7 actions including Predictions are shown', () => {
  mockCanOpenPerps = true;
  mockCanOpenPredictions = true;
  render(<CommandDock activeAction="predictions" />);
  const nav = screen.getByRole('navigation', { name: 'commandActions' });
  expect(nav).toHaveClass('max-w-[44rem]');
  const dock = within(nav);
  expect(dock.getAllByRole('button')).toHaveLength(7);

  const predButton = dock.getByRole('button', { name: 'commandPredictions' });
  expect(predButton).toHaveAttribute('aria-current', 'page');
  fireEvent.click(predButton);
  expect(navigate).toHaveBeenLastCalledWith('/predictions');
});
