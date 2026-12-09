import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { PERPS_HYPERCORE_ACTIVATION_FEE_USD } from 'lib/perps/config';
import type { PerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { usePerpsStore } from 'lib/perps/store';

import { FundingSourceDrawer } from '../FundingSourceDrawer';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockAdapter = {
  rail: 'near-intents' as const,
  isAvailable: jest.fn(() => true),
  quoteDeposit: jest.fn(),
  executeDeposit: jest.fn(),
  quoteWithdraw: jest.fn(),
  executeWithdraw: jest.fn(),
  pollTransferStatus: jest.fn()
} satisfies PerpsFundingAdapter;

jest.mock('lib/perps/funding/default-adapters', () => ({
  buildDefaultPerpsFundingAdapters: () => [mockAdapter]
}));

const baseRuntimeProps = {
  open: true,
  onOpenChange: jest.fn(),
  accountPublicKey: 'mid1acct',
  burnerIndex: 0,
  burnerAddress: '0x1111111111111111111111111111111111111111' as const,
  burnerActivated: false,
  slippageBps: 50,
  snapshot: {
    network: 'mainnet',
    status: 'ready' as const,
    config: null,
    derived: null,
    lastFetch: null
  },
  exchangeClient: {} as never,
  infoClient: {} as never,
  initialAmountUsd: '50'
};

describe('FundingSourceDrawer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAdapter.isAvailable.mockReturnValue(true);
    mockAdapter.quoteDeposit.mockResolvedValue({
      rail: 'near-intents',
      direction: 'deposit',
      inputAmountUsd: '50',
      feeUsd: '0.25',
      activationFeeUsd: String(PERPS_HYPERCORE_ACTIVATION_FEE_USD),
      estimatedNetUsd: '48.75',
      estimatedSeconds: 20
    });
    mockAdapter.executeDeposit.mockResolvedValue({
      transfer: {
        id: 'tx-1',
        accountId: 'mid1acct',
        burnerIndex: 0,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '50',
        feeUsd: '0.25',
        expectedNetUsd: '48.75',
        createdAt: 1,
        updatedAt: 1
      }
    });
  });

  it('quotes primary adapter, shows $1.00 activation fee warning for unactivated burner, and submits deposit', async () => {
    usePerpsStore.setState({ hydratedAccountPublicKey: 'mid1acct', hasActiveTransfers: false, burnerSnapshots: {} });
    let activeWhenOnFundedCalled = false;
    const onFunded = jest.fn(() => {
      activeWhenOnFundedCalled = usePerpsStore.getState().hasActiveTransfers && usePerpsStore.getState().hasAnyExposure;
    });
    render(<FundingSourceDrawer {...baseRuntimeProps} onFunded={onFunded} />);

    await waitFor(() => {
      expect(mockAdapter.quoteDeposit).toHaveBeenCalledWith(
        expect.objectContaining({
          amountUsd: '50',
          burnerActivated: false
        })
      );
    });

    expect(screen.getByText('perpsFundingRailNear')).toBeInTheDocument();
    expect(screen.getByText('perpsUnactivatedFeeNotice')).toBeInTheDocument();
    expect(screen.getByText('-$1.00')).toBeInTheDocument();
    expect(screen.getByText('$48.75')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-quick-fund-submit'));
    });

    await waitFor(() => {
      expect(mockAdapter.executeDeposit).toHaveBeenCalled();
      expect(onFunded).toHaveBeenCalled();
    });
    expect(activeWhenOnFundedCalled).toBe(true);
  });

  it('displays quote failures via ErrorLine', async () => {
    mockAdapter.quoteDeposit.mockRejectedValueOnce(new Error('quote timeout'));
    render(<FundingSourceDrawer {...baseRuntimeProps} />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('perpsFundingQuoteFailed');
    });
  });
});
