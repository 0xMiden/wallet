/* eslint-disable import/first */
import React from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { fireEvent, render, screen } from '@testing-library/react';

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({ navigate: (to: string) => mockNavigate(to) }));

jest.mock('lib/mobile/haptics', () => ({ hapticSelection: jest.fn() }));
jest.mock('lib/perps/use-perps-availability', () => ({ usePerpsAvailability: () => ({ canOpenPerps: false }) }));
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => ({ canOpenPredictions: false })
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        redPacketsTitle: 'Red Packets',
        commandBridge: 'Bridge',
        commandPredictions: 'Predictions',
        commandSearch: 'Search actions',
        commandActions: 'Actions',
        close: 'Close'
      })[key] ?? key
  })
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  IconName: {
    Search: 'search',
    Close: 'close',
    Send: 'send',
    Receive: 'receive',
    Convert: 'convert',
    Earn: 'earn',
    BridgeIn: 'bridge-in',
    Explore: 'explore',
    Perps: 'perps',
    Predictions: 'predictions'
  }
}));

jest.mock('lib/remote-config/use-feature-availability', () => {
  const actual = jest.requireActual('lib/remote-config/use-feature-availability');
  return {
    __esModule: true,
    ...actual,
    useBridgeConfigSnapshot: jest.fn(actual.useBridgeConfigSnapshot)
  };
});

import * as FeatureAvailability from 'lib/remote-config/use-feature-availability';

import { CommandPalette } from './CommandPalette';

describe('CommandPalette', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('includes Red Packets option, filters by query, and navigates to /red-packets', () => {
    const onOpenChange = jest.fn();
    render(
      <Dialog.Root open onOpenChange={onOpenChange}>
        <CommandPalette open onOpenChange={onOpenChange} container={document.body} />
      </Dialog.Root>
    );

    const option = document.getElementById('command-palette-redPackets');
    expect(option).toBeInTheDocument();
    expect(option).toHaveTextContent('Red Packets');

    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'Red' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mockNavigate).toHaveBeenCalledWith('/red-packets');
  });

  it('hides Red Packets option when features.redPackets kill-switch is false', () => {
    const snapshotMock = jest.mocked(FeatureAvailability.useBridgeConfigSnapshot);
    snapshotMock.mockReturnValue({
      network: 'testnet',
      status: 'ready',
      config: { features: { redPackets: false } } as never,
      derived: null,
      lastFetch: null
    });
    try {
      render(
        <Dialog.Root open onOpenChange={jest.fn()}>
          <CommandPalette open onOpenChange={jest.fn()} container={document.body} />
        </Dialog.Root>
      );
      expect(document.getElementById('command-palette-redPackets')).not.toBeInTheDocument();
    } finally {
      snapshotMock.mockImplementation(
        jest.requireActual<typeof FeatureAvailability>('lib/remote-config/use-feature-availability')
          .useBridgeConfigSnapshot
      );
    }
  });
});
