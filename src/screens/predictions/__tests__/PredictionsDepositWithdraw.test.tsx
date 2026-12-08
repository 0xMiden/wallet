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
let mockHasHardwareProtector: boolean | null = true;
jest.mock('app/hooks/useHardwareProtector', () => ({
  useHardwareProtector: () => ({ hasHardwareProtector: mockHasHardwareProtector })
}));

let mockTransferRows: Array<Record<string, unknown>> = [];
jest.mock('lib/miden/repo', () => ({
  predictionsTransfers: {
    where: () => ({
      equals: () => ({
        reverse: () => ({
          sortBy: async () => mockTransferRows
        })
      })
    })
  }
}));

let mockWalletBalances: Array<{ tokenId: string; balance: number; metadata?: { symbol?: string } }> | undefined;
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (s: { balances?: Record<string, typeof mockWalletBalances> }) => unknown) =>
    selector({
      balances: mockWalletBalances !== undefined ? { mid1acct: mockWalletBalances } : undefined
    })
}));

jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: {
    open: boolean;
    onOpenChange?: (next: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div>
        <button type="button" data-testid="drawer-dismiss-trigger" onClick={() => onOpenChange?.(false)} />
        {children}
      </div>
    ) : null,
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockSyncTransfers = jest.fn().mockResolvedValue(false);
jest.mock('lib/predictions/use-predictions-exposure-bootstrap', () => ({
  syncActivePredictionsTransfers: (...args: unknown[]) => mockSyncTransfers(...args)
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

const mockUsdClassTransfer = jest.fn().mockResolvedValue(undefined);
let mockAdapters: Array<Omit<typeof mockAdapter, 'rail'> & { rail: 'near-intents' | 'usdcx-cctp' }> = [mockAdapter];
let mockCloseOnly = false;
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    closeOnly: mockCloseOnly,
    snapshot: { status: 'ready', network: 'testnet', config: null, derived: null, lastFetch: null },
    predictionsConfig: { termsVersion: '1', isTestnet: true },
    accountPublicKey: 'mid1acct',
    venueClient: { usdClassTransfer: mockUsdClassTransfer },
    fundingAdapters: mockAdapters,
    refreshSnapshot: jest.fn().mockResolvedValue(undefined)
  })
}));

describe('PredictionsDeposit & PredictionsWithdraw', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHasHardwareProtector = true;
    mockTransferRows = [];
    mockWalletBalances = undefined;
    mockAdapters = [mockAdapter];
    mockCloseOnly = false;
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

  it('keeps deposit slider interactive after dismissing terms and reopens onboarding on swipe', async () => {
    act(() => {
      usePredictionsStore.setState({ acceptedTermsVersion: undefined });
    });
    render(<PredictionsDeposit />);

    expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('drawer-dismiss-trigger'));
    await waitFor(() => expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument());

    await waitFor(() => expect(mockQuoteDeposit).toHaveBeenCalled());
    const submit = screen.getByTestId('predictions-deposit-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument();
    expect(mockExecuteDeposit).not.toHaveBeenCalled();
  });

  it('caps deposit against Miden USDC balance including empty-match 0 balance and supports Max + rail switch', async () => {
    // Loaded wallet with only MIDEN -> returns 0 available and blocks $50 deposit
    mockWalletBalances = [{ tokenId: 'miden-native', balance: 100, metadata: { symbol: 'MIDEN' } }];
    const { rerender } = render(<PredictionsDeposit />);
    expect(screen.getByTestId('predictions-deposit-available')).toBeInTheDocument();
    expect(screen.getByText('predictionsInsufficientWalletUsdc')).toBeInTheDocument();
    await waitFor(() => expect(mockQuoteDeposit).toHaveBeenCalled());
    expect(screen.getByTestId('predictions-deposit-submit')).toBeDisabled();

    // Update to $75.432 USDCx and test Max button + alternate rail pill
    const mockCctpAdapter = {
      ...mockAdapter,
      rail: 'usdcx-cctp' as const,
      quoteDeposit: jest.fn().mockResolvedValue({
        rail: 'usdcx-cctp' as const,
        direction: 'deposit' as const,
        inputAmountUsd: '75.43',
        feeUsd: '0.025',
        activationFeeUsd: '1',
        estimatedNetUsd: '74.405',
        estimatedSeconds: 90
      })
    };
    mockWalletBalances = [{ tokenId: 'usdcx-faucet', balance: 75.439, metadata: { symbol: 'USDCx' } }];
    mockAdapters = [mockAdapter, mockCctpAdapter];
    rerender(<PredictionsDeposit />);

    const maxBtn = screen.getByTestId('predictions-deposit-max');
    fireEvent.click(maxBtn);
    expect(screen.getByTestId('predictions-deposit-amount')).toHaveValue('75.43');
    fireEvent.click(screen.getByText('predictionsFundingRailCctp'));
    await waitFor(() => expect(mockCctpAdapter.quoteDeposit).toHaveBeenCalled());
  });

  it('handles software password withdrawal drawer, failure clearing, Perp sweep, and 429 transfer sync recovery', async () => {
    const { PredictionsError } = await import('lib/predictions/errors');
    mockHasHardwareProtector = false;
    mockTransferRows = [
      {
        id: 'wd-1',
        accountId: 'mid1acct',
        burnerIndex: 0,
        rail: 'near-intents',
        direction: 'withdraw',
        status: 'submitted',
        amountUsd: '25',
        createdAt: 1,
        updatedAt: 1
      }
    ];

    // Pre-existing submitted withdraw is returned, wait: start empty so swipe is enabled!
    const activeRow = mockTransferRows[0];
    mockTransferRows = [];
    render(<PredictionsWithdraw />);

    const input = screen.getByTestId('predictions-withdraw-amount');
    fireEvent.change(input, { target: { value: '25' } });
    await waitFor(() => expect(mockQuoteWithdraw).toHaveBeenCalled());

    const submit = screen.getByTestId('predictions-withdraw-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    // Opens software password drawer
    const pwInput = screen.getByTestId('predictions-withdraw-password');
    expect(pwInput).toBeInTheDocument();
    const confirmBtn = screen.getByTestId('predictions-withdraw-auth-confirm');
    expect(confirmBtn).toBeDisabled();

    // Wrong password rejects -> clears password & shows error inside drawer
    mockExecuteWithdraw.mockRejectedValueOnce(new Error('Invalid password'));
    fireEvent.change(pwInput, { target: { value: 'bad-pass' } });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(mockExecuteWithdraw).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(pwInput).toHaveValue(''));

    // 429 RATE_LIMITED error -> syncs transfers, loads active withdraw row, closes auth drawer
    mockTransferRows = [activeRow!];
    mockExecuteWithdraw.mockRejectedValueOnce(new PredictionsError('RATE_LIMITED', 'predictionsWithdrawFailed', '429'));
    fireEvent.change(pwInput, { target: { value: 'good-pass' } });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(mockSyncTransfers).toHaveBeenCalledWith('mid1acct'));
    await waitFor(() => expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument());
    expect(screen.getByText('predictionsWithdrawInFlightTitle')).toBeInTheDocument();

    // Perp -> Spot manual sweep CTA works
    fireEvent.click(screen.getByText('predictionsSweepPerpCta'));
    await waitFor(() =>
      expect(mockUsdClassTransfer).toHaveBeenCalledWith('testnet', 'mid1acct', 0, expect.any(String), '15', false)
    );
  });
});
