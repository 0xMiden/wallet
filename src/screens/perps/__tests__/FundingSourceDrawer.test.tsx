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
let mockPathname = '/perps/market/BTC';
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  useLocation: () => ({ pathname: mockPathname })
}));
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
    mockPathname = '/perps/market/BTC';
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

  it('retries a failed quick-fund quote without changing the amount or submitting a deposit', async () => {
    render(<FundingSourceDrawer {...baseRuntimeProps} />);
    const amount = screen.getByTestId('perps-quick-fund-amount');
    const submit = screen.getByTestId('perps-quick-fund-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    mockAdapter.quoteDeposit.mockClear();

    const fetchQuote = mockAdapter.quoteDeposit.getMockImplementation()!;
    let finishQuote!: () => void;
    mockAdapter.quoteDeposit.mockRejectedValueOnce(new Error('quote timeout')).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => {
        finishQuote = resolve;
      });
      return fetchQuote();
    });
    fireEvent.change(amount, { target: { value: '37' } });

    expect(await screen.findByRole('alert')).toHaveTextContent('perpsFundingQuoteFailed');
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));

    expect(amount).toHaveValue('37');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'calculatingQuote' })).toBeVisible();
    expect(submit).toBeDisabled();
    expect(submit).toHaveAttribute('aria-busy', 'true');
    await act(async () => finishQuote());

    expect(screen.queryByRole('status', { name: 'calculatingQuote' })).not.toBeInTheDocument();
    expect(submit).toBeEnabled();
    expect(submit).not.toHaveAttribute('aria-busy');
    expect(mockAdapter.quoteDeposit).toHaveBeenCalledTimes(2);
    expect(mockAdapter.quoteDeposit).toHaveBeenLastCalledWith(expect.objectContaining({ amountUsd: '37' }));
    expect(mockAdapter.executeDeposit).not.toHaveBeenCalled();
  });

  it('synchronously disables Submit while re-quoting after amount/burner/snapshot edits and avoids re-quoting unchanged snapshot wrappers (C-69)', async () => {
    let resolveQuote2!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    let resolveQuote3!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    mockAdapter.quoteDeposit
      .mockResolvedValueOnce({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '50',
        feeUsd: '0.25',
        activationFeeUsd: String(PERPS_HYPERCORE_ACTIVATION_FEE_USD),
        estimatedNetUsd: '48.75',
        estimatedSeconds: 20
      })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveQuote2 = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveQuote3 = resolve;
          })
      );

    const { rerender } = render(<FundingSourceDrawer {...baseRuntimeProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('perps-quick-fund-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$48.75')).toBeInTheDocument();
    expect(mockAdapter.quoteDeposit).toHaveBeenCalledTimes(1);

    // Editing amountUsd immediately disables Submit and clears stale quote while pending.
    fireEvent.change(screen.getByTestId('perps-quick-fund-amount'), { target: { value: '75' } });
    expect(screen.getByTestId('perps-quick-fund-submit')).toBeDisabled();
    expect(screen.queryByText('$48.75')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('perps-quick-fund-submit'));
    expect(mockAdapter.executeDeposit).not.toHaveBeenCalled();

    await waitFor(() => expect(typeof resolveQuote2).toBe('function'));
    await act(async () => {
      resolveQuote2({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '75',
        feeUsd: '0.35',
        activationFeeUsd: String(PERPS_HYPERCORE_ACTIVATION_FEE_USD),
        estimatedNetUsd: '73.65',
        estimatedSeconds: 20
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-quick-fund-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$73.65')).toBeInTheDocument();

    // Recreating snapshot wrapper with identical values must NOT trigger an extra quoteDeposit or clear the quote.
    rerender(
      <FundingSourceDrawer
        {...baseRuntimeProps}
        snapshot={{
          ...baseRuntimeProps.snapshot
        }}
      />
    );
    expect(mockAdapter.quoteDeposit).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('perps-quick-fund-submit')).not.toBeDisabled();

    // Changing burnerActivated immediately disables Submit until the new quote resolves.
    rerender(<FundingSourceDrawer {...baseRuntimeProps} burnerActivated={true} />);
    expect(screen.getByTestId('perps-quick-fund-submit')).toBeDisabled();
    expect(screen.queryByText('$73.65')).not.toBeInTheDocument();

    await waitFor(() => expect(typeof resolveQuote3).toBe('function'));
    await act(async () => {
      resolveQuote3({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '75',
        feeUsd: '0.35',
        activationFeeUsd: '0',
        estimatedNetUsd: '74.65',
        estimatedSeconds: 20
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-quick-fund-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$74.65')).toBeInTheDocument();

    // Semantic snapshot changes (e.g., geo/config) invalidate the quote and re-quote.
    let resolveQuote4!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    mockAdapter.quoteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveQuote4 = resolve;
        })
    );
    rerender(
      <FundingSourceDrawer
        {...baseRuntimeProps}
        burnerActivated={true}
        snapshot={{
          ...baseRuntimeProps.snapshot,
          geo: {
            state: 'ready',
            network: 'mainnet',
            version: 9,
            allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true }
          }
        }}
      />
    );
    expect(screen.getByTestId('perps-quick-fund-submit')).toBeDisabled();
    await waitFor(() => expect(typeof resolveQuote4).toBe('function'));
    await act(async () => {
      resolveQuote4({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '75',
        feeUsd: '0.30',
        activationFeeUsd: '0',
        estimatedNetUsd: '74.70',
        estimatedSeconds: 20
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-quick-fund-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$74.70')).toBeInTheDocument();

    // Closing and reopening with the same initialAmountUsd invalidates the previous quote while the fresh quote is pending.
    let resolveQuote5!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    mockAdapter.quoteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveQuote5 = resolve;
        })
    );
    rerender(<FundingSourceDrawer {...baseRuntimeProps} burnerActivated={true} open={false} />);
    rerender(<FundingSourceDrawer {...baseRuntimeProps} burnerActivated={true} open={true} />);
    expect(screen.getByTestId('perps-quick-fund-submit')).toBeDisabled();
    expect(screen.queryByText('$74.70')).not.toBeInTheDocument();
    await waitFor(() => expect(typeof resolveQuote5).toBe('function'));
    await act(async () => {
      resolveQuote5({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '50',
        feeUsd: '0.25',
        activationFeeUsd: '0',
        estimatedNetUsd: '49.75',
        estimatedSeconds: 20
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-quick-fund-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$49.75')).toBeInTheDocument();

    // Quote rejection shows error, and editing amount clears the error immediately while pending.
    mockAdapter.quoteDeposit.mockRejectedValueOnce(new Error('quote error'));
    fireEvent.change(screen.getByTestId('perps-quick-fund-amount'), { target: { value: '60' } });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('perpsFundingQuoteFailed');
    });
    let resolveQuote6!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    mockAdapter.quoteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveQuote6 = resolve;
        })
    );
    fireEvent.change(screen.getByTestId('perps-quick-fund-amount'), { target: { value: '65' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(typeof resolveQuote6).toBe('function'));
  });

  it('navigates to /generating-transaction/:txId with safe returnPath when executeDeposit returns midenTxId', async () => {
    const { navigate } = jest.requireMock('lib/woozie') as { navigate: jest.Mock };
    mockAdapter.executeDeposit.mockResolvedValueOnce({
      transfer: {
        id: 'tx-nav-1',
        accountId: 'mid1acct',
        burnerIndex: 0,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '50',
        feeUsd: '0.25',
        expectedNetUsd: '48.75',
        midenTxId: 'miden/tx-1',
        createdAt: 1,
        updatedAt: 1
      }
    });

    const onOpenChange = jest.fn();
    const first = render(<FundingSourceDrawer {...baseRuntimeProps} onOpenChange={onOpenChange} />);
    await waitFor(() => expect(screen.getByTestId('perps-quick-fund-submit')).toBeEnabled());

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-quick-fund-submit'));
    });

    await waitFor(() => {
      expect(mockAdapter.executeDeposit).toHaveBeenCalledWith(
        expect.objectContaining({ returnPath: '/perps/market/BTC' })
      );
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(navigate).toHaveBeenCalledWith('/generating-transaction/miden%2Ftx-1');
    });
    first.unmount();

    jest.clearAllMocks();
    mockPathname = '/perps/deposit';
    mockAdapter.executeDeposit.mockResolvedValueOnce({
      transfer: {
        id: 'tx-nav-2',
        accountId: 'mid1acct',
        burnerIndex: 0,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '50',
        feeUsd: '0.25',
        expectedNetUsd: '48.75',
        midenTxId: 'miden-tx-2',
        createdAt: 1,
        updatedAt: 1
      }
    });
    const second = render(<FundingSourceDrawer {...baseRuntimeProps} onOpenChange={onOpenChange} />);
    await waitFor(() => expect(second.getByTestId('perps-quick-fund-submit')).toBeEnabled());
    await act(async () => {
      fireEvent.click(second.getByTestId('perps-quick-fund-submit'));
    });
    await waitFor(() => {
      expect(mockAdapter.executeDeposit).toHaveBeenCalledWith(expect.objectContaining({ returnPath: undefined }));
      expect(navigate).toHaveBeenCalledWith('/generating-transaction/miden-tx-2');
    });
  });

  it('floors fractional estimatedNetUsd down with an exact title tooltip', async () => {
    mockAdapter.quoteDeposit.mockResolvedValueOnce({
      rail: 'near-intents',
      direction: 'deposit',
      inputAmountUsd: '5.5',
      feeUsd: '0.853968',
      activationFeeUsd: '0',
      estimatedNetUsd: '4.646032',
      estimatedSeconds: 20
    });

    render(<FundingSourceDrawer {...baseRuntimeProps} initialAmountUsd="5.5" onOpenChange={jest.fn()} />);

    const estimatedNet = await screen.findByText('$4.64');
    expect(estimatedNet).toHaveAttribute('title', '$4.646032');
    expect(screen.queryByText('$4.65')).not.toBeInTheDocument();
  });
});
