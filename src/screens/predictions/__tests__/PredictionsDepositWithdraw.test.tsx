import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { PredictionsDeposit } from '../PredictionsDeposit';
import { PredictionsWithdraw } from '../PredictionsWithdraw';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn(), goBack: jest.fn() }));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('components/flow/FlowPresentation', () => ({
  useFlowPresentation: () => 'mobile',
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn(),
  useCommandWorkbenchSlots: (footer: React.ReactNode) => footer
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticSelection: jest.fn()
}));
jest.mock('app/hooks/useHardwareProtector', () => ({
  useHardwareProtector: () => ({ hasHardwareProtector: true })
}));
jest.mock('lib/miden/repo', () => ({
  predictionsTransfers: {
    where: () => ({
      equals: () => ({
        reverse: () => ({
          sortBy: async () => []
        })
      })
    })
  }
}));
jest.mock('lib/predictions/use-predictions-exposure-bootstrap', () => ({
  syncActivePredictionsTransfers: jest.fn().mockResolvedValue(false)
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockQuoteDeposit = jest.fn().mockResolvedValue({
  rail: 'near-intents',
  direction: 'deposit',
  inputAmountUsd: '50',
  feeUsd: '0.25',
  activationFeeUsd: '0',
  estimatedNetUsd: '49.75',
  estimatedSeconds: 30
});
const mockExecuteDeposit = jest.fn().mockResolvedValue({ transfer: { id: 'tx-dep-1' } });
const mockQuoteWithdraw = jest.fn().mockResolvedValue({
  rail: 'near-intents',
  direction: 'withdraw',
  inputAmountUsd: '25',
  feeUsd: '0.1',
  activationFeeUsd: '0',
  estimatedNetUsd: '24.9',
  estimatedSeconds: 30
});
const mockExecuteWithdraw = jest.fn().mockResolvedValue({ transfer: { id: 'tx-wd-1' } });

const mockAdapter = {
  rail: 'near-intents' as const,
  isAvailable: () => true,
  getMinWithdrawUsd: () => 2,
  quoteDeposit: mockQuoteDeposit,
  executeDeposit: mockExecuteDeposit,
  quoteWithdraw: mockQuoteWithdraw,
  executeWithdraw: mockExecuteWithdraw,
  pollTransferStatus: jest.fn()
};

jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    closeOnly: false,
    snapshot: { status: 'ready', network: 'testnet', config: null, derived: null, lastFetch: null },
    predictionsConfig: { termsVersion: '1', isTestnet: true },
    accountPublicKey: 'mid1acct',
    venueClient: { usdClassTransfer: jest.fn().mockResolvedValue(undefined) },
    fundingAdapters: [mockAdapter],
    refreshSnapshot: jest.fn().mockResolvedValue(undefined)
  })
}));

describe('PredictionsDeposit & PredictionsWithdraw', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({
        acceptedTermsVersion: '1',
        slippageBps: 500,
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0,
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '40',
            perpWithdrawableUsd: '15',
            perpAccountValueUsd: '15',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [],
            updatedAt: 1
          }
        }
      });
    });
  });

  it('quotes and executes Spot-first deposit via SwipeToConfirm', async () => {
    render(<PredictionsDeposit />);

    await waitFor(() => expect(mockQuoteDeposit).toHaveBeenCalled());
    expect(screen.getByText('$49.75')).toBeInTheDocument();

    const submit = screen.getByTestId('predictions-deposit-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() => expect(mockExecuteDeposit).toHaveBeenCalledTimes(1));
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('validates minimum withdrawal and submits hardware-authorized withdrawal from combined Spot+Perp balance', async () => {
    render(<PredictionsWithdraw />);

    const input = screen.getByTestId('predictions-withdraw-amount');
    fireEvent.change(input, { target: { value: '1' } });
    expect(screen.getByText('predictionsWithdrawMinError')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '25' } });
    await waitFor(() => expect(mockQuoteWithdraw).toHaveBeenCalled());

    const submit = screen.getByTestId('predictions-withdraw-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() => expect(mockExecuteWithdraw).toHaveBeenCalledTimes(1));
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });
});
