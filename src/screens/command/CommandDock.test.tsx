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

test('the six Command shortcuts including Markets keep max-w-[38rem] and retain their routes', () => {
  render(<CommandDock />);
  const nav = screen.getByRole('navigation', { name: 'commandActions' });
  expect(nav).toHaveClass('max-w-[38rem]');
  const dock = within(nav);
  expect(dock.getAllByRole('button')).toHaveLength(6);
  for (const [name, path] of [
    ['send', '/send'],
    ['receive', '/receive'],
    ['swap', '/swap'],
    ['earn', '/earn'],
    ['markets', '/markets'],
    ['commandBridge', '/bridge/deposit']
  ]) {
    const button = dock.getByRole('button', { name });
    expect(button.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    fireEvent.click(button);
    expect(navigate).toHaveBeenLastCalledWith(path);
  }
});

test.each(['markets', 'perps', 'predictions'] as const)(
  'highlights the Markets dock button when activeAction is %s',
  activeAction => {
    render(<CommandDock activeAction={activeAction} />);
    const dock = within(screen.getByRole('navigation', { name: 'commandActions' }));
    const marketsButton = dock.getByRole('button', { name: 'markets' });
    expect(marketsButton).toHaveAttribute('aria-current', 'page');
  }
);
