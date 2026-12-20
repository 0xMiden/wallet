import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { AppEnvProvider, WindowType } from 'app/env';
import { isExtension, isMobile } from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { getPlatformUnlockSupport } from 'lib/platform-auth/capabilities';
import { VAULT_KEY_PASSWORD_STORAGE_KEY } from 'lib/platform-auth/types';
import { getPlatformCredential } from 'lib/platform-auth/webauthn';
import { buildPredictionsPrefsStorageKey, usePredictionsStore } from 'lib/predictions/store';
import { WalletStatus } from 'lib/shared/types';
import { HistoryAction, navigate } from 'lib/woozie';

import { PredictionsDeposit } from '../PredictionsDeposit';
import { PredictionsWithdraw } from '../PredictionsWithdraw';

jest.mock('webextension-polyfill', () =>
  jest.requireActual('../../../../test/fixtures/predictions-screen-storage').makePredictionsScreenBrowserMock()
);

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, unknown>) => (vars?.amount !== undefined ? `${k}:${String(vars.amount)}` : k)
  })
}));

let mockNativeAssetId: string | null = null;
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => mockNativeAssetId
}));
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/', historyPosition: 0 }),
  navigate: jest.fn(),
  goBack: jest.fn()
}));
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
jest.mock('lib/platform', () => {
  const actual = jest.requireActual<typeof import('lib/platform')>('lib/platform');
  return {
    ...actual,
    isMobile: jest.fn(() => false),
    isExtension: jest.fn(() => actual.isExtension())
  };
});
jest.mock('lib/platform-auth/capabilities', () => ({
  getPlatformUnlockSupport: jest.fn(async () => false)
}));
jest.mock('lib/platform-auth/webauthn', () => ({
  getPlatformCredential: jest.fn()
}));
let mockHasHardwareProtector: boolean | null = true;
jest.mock('app/hooks/useHardwareProtector', () => ({
  useHardwareProtector: () => ({ hasHardwareProtector: mockHasHardwareProtector })
}));

let mockTransferRows: Array<Record<string, unknown>> = [];
let mockListTransfersImpl: (() => Promise<Array<Record<string, unknown>>>) | null = null;
jest.mock('lib/miden/repo', () => ({
  predictionsTransfers: {
    where: () => ({
      equals: () => ({
        reverse: () => ({
          sortBy: async () => (mockListTransfersImpl ? mockListTransfersImpl() : mockTransferRows)
        })
      })
    })
  }
}));

const mockReadyWalletStatus = WalletStatus.Ready;
let mockPlatformUnlock: jest.Mock | undefined;
let mockWalletBalances: Array<{ tokenId: string; balance: number; metadata?: { symbol?: string } }> | undefined;
let mockWalletBalancesByAccount:
  | Record<string, Array<{ tokenId: string; balance: number; metadata?: { symbol?: string } }> | undefined>
  | undefined;
jest.mock('lib/store', () => {
  const getState = () => ({
    status: mockReadyWalletStatus,
    currentAccount: { publicKey: mockAccountPublicKey },
    ...(mockPlatformUnlock ? { platformUnlock: mockPlatformUnlock } : {}),
    balances:
      mockWalletBalancesByAccount ??
      (mockWalletBalances !== undefined ? { [mockAccountPublicKey || 'mid1acct']: mockWalletBalances } : undefined)
  });
  return {
    useWalletStore: Object.assign((selector: (state: ReturnType<typeof getState>) => unknown) => selector(getState()), {
      getState
    })
  };
});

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
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
let mockAdapters: Array<
  Omit<typeof mockAdapter, 'rail' | 'getMinWithdrawUsd'> & {
    rail: 'near-intents' | 'usdcx-cctp';
    getMinWithdrawUsd?: () => number;
  }
> = [mockAdapter];
let mockCloseOnly = false;
let mockAccountPublicKey = 'mid1acct';
let mockPredictionsConfig: { termsVersion: string; isTestnet: boolean } | null = { termsVersion: '1', isTestnet: true };
let mockRemoteConfig: Record<string, unknown> | null = null;
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    closeOnly: mockCloseOnly,
    snapshot: { status: 'ready', network: 'testnet', config: mockRemoteConfig, derived: null, lastFetch: null },
    predictionsConfig: mockPredictionsConfig,
    accountPublicKey: mockAccountPublicKey,
    venueClient: { usdClassTransfer: mockUsdClassTransfer },
    fundingAdapters: mockAdapters,
    refreshSnapshot: mockRefreshSnapshot
  })
}));

const PREFS_SCOPE = { accountPublicKey: 'mid1acct', networkScope: 'testnet' };
const PREFS_KEY = buildPredictionsPrefsStorageKey(PREFS_SCOPE.accountPublicKey, PREFS_SCOPE.networkScope);

describe('PredictionsDeposit & PredictionsWithdraw', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const actualPlatform = jest.requireActual<typeof import('lib/platform')>('lib/platform');
    jest.mocked(isExtension).mockImplementation(() => actualPlatform.isExtension());
    jest.mocked(getPlatformUnlockSupport).mockResolvedValue(false);
    jest.mocked(getPlatformCredential).mockReset();
    mockPlatformUnlock = undefined;
    jest.mocked(isMobile).mockReturnValue(false);
    mockHasHardwareProtector = true;
    mockTransferRows = [];
    mockListTransfersImpl = null;
    mockWalletBalances = undefined;
    mockWalletBalancesByAccount = undefined;
    mockNativeAssetId = null;
    mockAdapters = [mockAdapter];
    mockCloseOnly = false;
    mockAccountPublicKey = 'mid1acct';
    mockPredictionsConfig = { termsVersion: '1', isTestnet: true };
    mockRemoteConfig = null;
    mockExecuteDeposit.mockResolvedValue({ transfer: { id: 'tx-dep-1' } });
    mockExecuteWithdraw.mockResolvedValue({ transfer: { id: 'tx-wd-1' } });
    mockSyncTransfers.mockResolvedValue(false);
    mockRefreshSnapshot.mockResolvedValue(undefined);
    mockUsdClassTransfer.mockResolvedValue(undefined);
    act(() => {
      usePredictionsStore.setState({
        sessionEpoch: 0,
        acceptedTermsVersion: '1',
        prefsScopeKey: PREFS_KEY,
        prefsHydratedScopeKey: PREFS_KEY,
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

  it.each([
    ['deposit', PredictionsDeposit, mockQuoteDeposit, mockExecuteDeposit],
    ['withdraw', PredictionsWithdraw, mockQuoteWithdraw, mockExecuteWithdraw]
  ] as const)(
    'opens %s without initiating a quote for a prefilled amount',
    async (direction, Screen, quote, execute) => {
      render(<Screen />);
      await act(async () => {});

      expect(screen.getByTestId(`predictions-${direction}-amount`)).toHaveValue('');
      expect(screen.getByTestId(`predictions-${direction}-submit`)).toBeDisabled();
      expect(quote).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['deposit', PredictionsDeposit, mockQuoteDeposit, mockExecuteDeposit, '$49.75'],
    ['withdraw', PredictionsWithdraw, mockQuoteWithdraw, mockExecuteWithdraw, '$24.90']
  ] as const)('retries a failed %s quote with the entered amount', async (direction, Screen, quote, execute, net) => {
    render(<Screen />);
    await act(async () => {});
    quote.mockClear();
    quote.mockRejectedValueOnce(new Error('quote unavailable'));
    const amount = screen.getByTestId(`predictions-${direction}-amount`);
    fireEvent.change(amount, { target: { value: '17' } });
    await waitFor(() => expect(quote).toHaveBeenLastCalledWith(expect.objectContaining({ amountUsd: '17' })));
    await screen.findByText('predictionsFundingQuoteFailed');
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    expect(amount).toHaveValue('17');
    await screen.findByText(net);
    expect(screen.getByTestId(`predictions-${direction}-quote`)).toHaveTextContent(net);
    expect(quote).toHaveBeenCalledTimes(2);
    expect(quote).toHaveBeenLastCalledWith(expect.objectContaining({ amountUsd: '17' }));
    expect(screen.queryByText('predictionsFundingQuoteFailed')).not.toBeInTheDocument();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['deposit', PredictionsDeposit, mockQuoteDeposit],
    ['withdraw', PredictionsWithdraw, mockQuoteWithdraw]
  ] as const)(
    'shows pending %s quote progress until error, retry, or clearing the amount',
    async (direction, Screen, quote) => {
      let rejectQuote!: (error: Error) => void;
      let resolveRetry!: (value: { rail: string; feeUsd: string; estimatedNetUsd: string }) => void;
      quote.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectQuote = reject;
          })
      );
      quote.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveRetry = resolve;
          })
      );
      render(<Screen />);
      const amount = screen.getByTestId(`predictions-${direction}-amount`);
      const progress = () => screen.queryByRole('status', { name: 'calculatingQuote' });
      expect(progress()).not.toBeInTheDocument();

      fireEvent.change(amount, { target: { value: '20' } });
      expect(progress()).toBeInTheDocument();
      await act(async () => rejectQuote(new Error('quote unavailable')));
      expect(progress()).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'retry' }));
      expect(amount).toHaveValue('20');
      expect(progress()).toBeInTheDocument();

      fireEvent.change(amount, { target: { value: '' } });
      expect(progress()).not.toBeInTheDocument();
      await act(async () => resolveRetry({ rail: 'near-intents', feeUsd: '0.1', estimatedNetUsd: '19.90' }));
      expect(screen.queryByTestId(`predictions-${direction}-quote`)).not.toBeInTheDocument();
    }
  );

  it.each([
    ['deposit', PredictionsDeposit, mockQuoteDeposit, mockExecuteDeposit, 'predictionsFundingQuoteFailed'],
    ['withdraw', PredictionsWithdraw, mockQuoteWithdraw, mockExecuteWithdraw, 'predictionsFundingQuoteFailed']
  ] as const)(
    'ignores a stale %s quote after the current amount fails to quote',
    async (direction, Screen, quote, execute, error) => {
      let resolveStale!: (value: {
        rail: string;
        feeUsd: string;
        activationFeeUsd: string;
        estimatedNetUsd: string;
      }) => void;
      quote.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveStale = resolve;
          })
      );
      quote.mockRejectedValueOnce(new Error('quote unavailable'));
      quote.mockResolvedValueOnce({
        rail: 'near-intents',
        feeUsd: '0.25',
        activationFeeUsd: '0',
        estimatedNetUsd: '34.75'
      });

      render(<Screen />);
      const amount = screen.getByTestId(`predictions-${direction}-amount`);
      const submit = screen.getByTestId(`predictions-${direction}-submit`);
      fireEvent.change(amount, { target: { value: '20' } });
      await waitFor(() => expect(quote).toHaveBeenCalledTimes(1));
      fireEvent.change(amount, { target: { value: '30' } });
      await screen.findByText(error);
      expect(quote).toHaveBeenLastCalledWith(expect.objectContaining({ amountUsd: '30' }));
      expect(submit).toBeDisabled();

      await act(async () => {
        resolveStale({ rail: 'near-intents', feeUsd: '0.25', activationFeeUsd: '1', estimatedNetUsd: '19.75' });
      });
      expect(screen.queryByText('$19.75')).not.toBeInTheDocument();
      expect(submit).toBeDisabled();
      fireEvent.click(submit, { detail: 0 });
      expect(execute).not.toHaveBeenCalled();

      fireEvent.change(amount, { target: { value: '35' } });
      await screen.findByText('$34.75');
      expect(screen.queryByText(error)).not.toBeInTheDocument();
      expect(submit).toBeEnabled();
    }
  );

  describe.each([
    ['deposit', PredictionsDeposit, mockQuoteDeposit],
    ['withdraw', PredictionsWithdraw, mockQuoteWithdraw]
  ] as const)('%s funding prerequisites', (flow, Screen, quote) => {
    it('stays disabled without an active account even with a burner and adapter', async () => {
      mockAccountPublicKey = '';
      const listTransfers = jest.fn().mockResolvedValue([]);
      mockListTransfersImpl = listTransfers;

      render(<Screen />);
      const amount = screen.getByTestId(`predictions-${flow}-amount`);
      await act(async () => {
        fireEvent.change(amount, { target: { value: '20' } });
      });

      expect(amount).toHaveValue('20');
      expect(screen.getByTestId(`predictions-${flow}-submit`)).toBeDisabled();
      expect(listTransfers).not.toHaveBeenCalled();
      expect(quote).not.toHaveBeenCalled();
    });

    it('stays disabled without a funding route even with an active account and burner', async () => {
      mockAdapters = [];
      const listTransfers = jest.fn().mockResolvedValue([]);
      mockListTransfersImpl = listTransfers;

      render(<Screen />);
      const amount = screen.getByTestId(`predictions-${flow}-amount`);
      await act(async () => {
        fireEvent.change(amount, { target: { value: '20' } });
      });

      expect(amount).toHaveValue('20');
      expect(listTransfers).toHaveBeenCalled();
      expect(quote).not.toHaveBeenCalled();
      expect(screen.getByTestId(`predictions-${flow}-submit`)).toBeDisabled();
    });
  });

  it.each([
    ['deposit with a valid amount', 'deposit', PredictionsDeposit, mockQuoteDeposit, 0],
    ['withdrawal with zero available funds', 'withdraw', PredictionsWithdraw, mockQuoteWithdraw, 1]
  ] as const)('keeps %s disabled without a burner', async (_case, flow, Screen, quote, insufficientFundsMessages) => {
    const listTransfers = jest.fn().mockResolvedValue([]);
    mockListTransfersImpl = listTransfers;
    act(() => {
      usePredictionsStore.setState({ burners: [], burnerSnapshots: {} });
    });

    render(<Screen />);
    const amount = screen.getByTestId(`predictions-${flow}-amount`);
    await act(async () => {
      fireEvent.change(amount, { target: { value: '20' } });
    });

    expect(amount).toHaveValue('20');
    expect(screen.getByTestId(`predictions-${flow}-submit`)).toBeDisabled();
    expect(listTransfers).toHaveBeenCalled();
    expect(quote).not.toHaveBeenCalled();
    expect(screen.queryAllByText('predictionsInsufficientSpotTitle')).toHaveLength(insufficientFundsMessages);
  });

  it('uses the available CCTP deposit route and fallback burner when the default choices are absent', async () => {
    const quoteDeposit = jest.fn().mockResolvedValue({
      rail: 'usdcx-cctp',
      direction: 'deposit',
      inputAmountUsd: '50',
      feeUsd: '0.2',
      activationFeeUsd: '0',
      estimatedNetUsd: '49.8',
      estimatedSeconds: 90
    });
    mockAdapters = [{ ...mockAdapter, rail: 'usdcx-cctp', quoteDeposit }];
    mockPredictionsConfig = null;
    mockNativeAssetId = 'cctp-faucet';
    mockWalletBalances = [{ tokenId: 'cctp-faucet', balance: 80 }];
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 9, acceptedTermsVersion: 'v1' });
    });

    const view = render(<PredictionsDeposit />);
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '50' } });
    expect(screen.getByTestId('predictions-deposit-available')).toHaveTextContent('$80.00');
    await waitFor(() =>
      expect(quoteDeposit).toHaveBeenCalledWith(
        expect.objectContaining({ burnerIndex: 0, amountUsd: '50', burnerActivated: true })
      )
    );
    expect(await screen.findByText('$49.80')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-deposit-submit')).toBeEnabled();
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();
    expect(mockQuoteDeposit).not.toHaveBeenCalled();

    mockWalletBalances = [{ tokenId: 'cctp-faucet', balance: Number.NaN }];
    view.rerender(<PredictionsDeposit />);
    expect(screen.queryByTestId('predictions-deposit-max')).not.toBeInTheDocument();
    expect(mockExecuteDeposit).not.toHaveBeenCalled();
  });

  it('shows submitted and settling deposits with an awaiting-sweep label only where applicable', async () => {
    const row = { direction: 'deposit', rail: 'near-intents', burnerIndex: 0, createdAt: 1, updatedAt: 1 };
    mockTransferRows = [
      { ...row, id: 'd-submitted', status: 'submitted', amountUsd: '31' },
      {
        ...row,
        id: 'd-settling',
        status: 'settling',
        amountUsd: '22',
        substage: 'awaiting-hypercore-sweep'
      },
      { ...row, id: 'd-completed', status: 'completed', amountUsd: '19' },
      { ...row, id: 'w-settling', direction: 'withdraw', status: 'settling', amountUsd: '13' },
      { ...row, id: 'd-restored', status: 'pending', amountUsd: '11', restoredFromBackup: true }
    ];

    render(<PredictionsDeposit />);
    expect(await screen.findByText('predictionsPendingTransfers')).toBeInTheDocument();
    expect(screen.getByText('$31.00 · predictionsFundingRailNear')).toBeInTheDocument();
    expect(screen.getByText('$22.00 · predictionsFundingRailNear')).toBeInTheDocument();
    expect(screen.getAllByText('predictionsAwaitingSweep')).toHaveLength(1);
    expect(screen.queryByText('$19.00 · predictionsFundingRailNear')).not.toBeInTheDocument();
    expect(screen.queryByText('$13.00 · predictionsFundingRailNear')).not.toBeInTheDocument();
    expect(screen.queryByText('$11.00 · predictionsFundingRailNear')).not.toBeInTheDocument();
  });

  it('uses unreserved Spot funds and re-quotes on the chosen withdrawal rail', async () => {
    const quoteWithdraw = jest.fn().mockResolvedValue({
      rail: 'usdcx-cctp',
      direction: 'withdraw',
      inputAmountUsd: '13.42',
      feeUsd: '0.05',
      activationFeeUsd: '0',
      estimatedNetUsd: '13.37',
      estimatedSeconds: 45
    });
    mockAdapters = [mockAdapter, { ...mockAdapter, rail: 'usdcx-cctp', getMinWithdrawUsd: undefined, quoteWithdraw }];
    const state = usePredictionsStore.getState();
    act(() => {
      usePredictionsStore.setState({
        activeBurnerIndex: 9,
        burnerSnapshots: {
          0: { ...state.burnerSnapshots[0]!, spotUsdcAvailableUsd: '13.429', perpWithdrawableUsd: 'NaN' }
        }
      });
    });

    render(<PredictionsWithdraw />);
    fireEvent.change(screen.getByTestId('predictions-withdraw-amount'), { target: { value: '25' } });
    expect(screen.getByText('predictionsCashAvailableWithAmount:$13.42')).toBeInTheDocument();
    expect(screen.getByText('predictionsInsufficientSpotTitle')).toBeInTheDocument();
    expect(mockQuoteWithdraw).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('predictionsFundingRailCctp'));
    fireEvent.click(screen.getByTestId('predictions-withdraw-max'));
    expect(screen.getByTestId('predictions-withdraw-amount')).toHaveValue('13.42');
    await waitFor(() =>
      expect(quoteWithdraw).toHaveBeenCalledWith(expect.objectContaining({ burnerIndex: 0, amountUsd: '13.42' }))
    );
    expect(await screen.findByText('$13.37')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-withdraw-submit')).toBeEnabled();
    expect(mockExecuteWithdraw).not.toHaveBeenCalled();
  });

  it('quotes and executes Spot-first deposit via SwipeToConfirm', async () => {
    act(() => {
      usePredictionsStore.setState({ sessionEpoch: 7 });
    });
    render(<PredictionsDeposit />);
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '50' } });

    await waitFor(() => expect(mockQuoteDeposit).toHaveBeenCalled());
    expect(screen.getByText('$49.75')).toBeInTheDocument();

    const submit = screen.getByTestId('predictions-deposit-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() => expect(mockExecuteDeposit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockSyncTransfers).toHaveBeenCalledWith('mid1acct', 7));
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('validates minimum withdrawal and submits hardware-authorized withdrawal from combined Spot+Perp balance', async () => {
    render(<PredictionsWithdraw />);

    const submit = screen.getByTestId('predictions-withdraw-submit');
    const input = screen.getByTestId('predictions-withdraw-amount');
    fireEvent.change(input, { target: { value: '1' } });
    expect(screen.getByText('predictionsWithdrawMinError')).toBeInTheDocument();
    expect(submit).toBeDisabled();

    // Combined Spot (40) + Perp (15) = 55.00 via Max; overflow 56 shows error and disables submit
    fireEvent.click(screen.getByTestId('predictions-withdraw-max'));
    expect(input).toHaveValue('55.00');
    fireEvent.change(input, { target: { value: '56' } });
    expect(screen.getByText('predictionsInsufficientSpotTitle')).toBeInTheDocument();
    expect(submit).toBeDisabled();

    // Withdraw > Spot (45 <= 55 combined) succeeds with hardware auth (credential: undefined)
    fireEvent.change(input, { target: { value: '45' } });
    await waitFor(() => expect(mockQuoteWithdraw).toHaveBeenCalled());
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() =>
      expect(mockExecuteWithdraw).toHaveBeenCalledWith(
        expect.objectContaining({
          amountUsd: '45',
          burnerIndex: 0,
          credential: undefined
        })
      )
    );
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('enforces fail-closed onboarding without firing quoteDeposit until terms are accepted, and renders Skeleton while prefs hydrate', async () => {
    render(<PredictionsDeposit />);
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '50' } });
    await screen.findByTestId('predictions-deposit-quote');
    expect(mockQuoteDeposit).toHaveBeenCalledWith(expect.objectContaining({ amountUsd: '50' }));
    mockQuoteDeposit.mockClear();

    act(() => {
      usePredictionsStore.setState({ prefsHydratedScopeKey: null });
    });
    expect(screen.getByTestId('predictions-deposit-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();
    expect(mockQuoteDeposit).not.toHaveBeenCalled();

    mockPredictionsConfig = { termsVersion: '2', isTestnet: true };
    await act(async () => {
      await getStorageProvider().set({
        [PREFS_KEY]: {},
        [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'fixture-vault-binding'
      });
      await usePredictionsStore.getState().hydratePrefs(PREFS_SCOPE);
    });

    expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-deposit-submit')).not.toBeInTheDocument();
    expect(mockQuoteDeposit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('predictions-onboarding-consent'));
    expect(screen.queryByTestId('predictions-deposit-submit')).not.toBeInTheDocument();
    expect(mockQuoteDeposit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('predictions-onboarding-continue'));

    await waitFor(() => expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument());
    expect(screen.getByTestId('predictions-deposit-amount')).toHaveValue('50');
    await waitFor(() => expect(mockQuoteDeposit).toHaveBeenCalledWith(expect.objectContaining({ amountUsd: '50' })));
    expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('2');
    expect(screen.getByTestId('predictions-deposit-submit')).toBeInTheDocument();
  });

  it('caps deposit against Miden USDC balance including empty-match 0 balance and supports Max + rail switch', async () => {
    // Loaded wallet with configured faucet but only MIDEN -> returns 0 available and blocks $50 deposit
    mockNativeAssetId = 'usdcx-faucet';
    mockRemoteConfig = {
      predictions: {
        funding: {
          nearIntents: {
            midenAssets: [{ faucetId: 'usdcx-faucet' }]
          }
        }
      }
    };
    mockWalletBalances = [{ tokenId: 'miden-native', balance: 100, metadata: { symbol: 'MIDEN' } }];
    const { rerender } = render(<PredictionsDeposit />);
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '50' } });
    expect(screen.getByTestId('predictions-deposit-available')).toBeInTheDocument();
    expect(screen.getByText('predictionsInsufficientWalletUsdc')).toBeInTheDocument();
    expect(mockQuoteDeposit).not.toHaveBeenCalled();
    expect(screen.getByTestId('predictions-deposit-submit')).toBeDisabled();

    // Update to $75.439 USDCx and test Max button + alternate rail pill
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

    expect(screen.getByTestId('predictions-deposit-available')).toHaveTextContent('$75.43');
    const maxBtn = screen.getByTestId('predictions-deposit-max');
    fireEvent.click(maxBtn);
    expect(screen.getByTestId('predictions-deposit-amount')).toHaveValue('75.43');
    fireEvent.click(screen.getByText('predictionsFundingRailCctp'));
    await waitFor(() => expect(mockCctpAdapter.quoteDeposit).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText('-$0.03')).toBeInTheDocument());
    expect(screen.getByText('$74.40')).toBeInTheDocument();
  });

  it.each([
    ['deposit', PredictionsDeposit, mockQuoteDeposit, mockExecuteDeposit],
    ['withdraw', PredictionsWithdraw, mockQuoteWithdraw, mockExecuteWithdraw]
  ] as const)(
    'invalidates the %s quote on a same-network config replacement',
    async (direction, Screen, quote, execute) => {
      mockHasHardwareProtector = false;
      const config = (version: number) => ({
        version,
        predictions: { funding: { nearIntents: { serviceUrl: `https://funding-${version}.example` } } }
      });
      mockRemoteConfig = config(1);
      const { rerender } = render(<Screen />);
      const amount = screen.getByTestId(`predictions-${direction}-amount`);
      const submit = screen.getByTestId(`predictions-${direction}-submit`);
      const estimate = () => screen.queryByTestId(`predictions-${direction}-quote`);
      const password = () => screen.queryByTestId('predictions-withdraw-password');

      fireEvent.change(amount, { target: { value: '25' } });
      await waitFor(() => expect(submit).toBeEnabled());
      expect(estimate()).toBeInTheDocument();
      if (direction === 'withdraw') {
        fireEvent.click(submit, { detail: 0 });
        fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'old-password' } });
      }
      expect(screen.queryByTestId('predictions-withdraw-auth-confirm')?.hasAttribute('disabled')).toBe(
        direction === 'withdraw' ? false : undefined
      );

      let resolveQuote!: (value: { rail: string; feeUsd: string; estimatedNetUsd: string }) => void;
      mockRemoteConfig = config(2);
      quote.withImplementation(
        () =>
          new Promise(resolve => {
            resolveQuote = resolve;
          }),
        () => rerender(<Screen />)
      );

      expect(password()).not.toBeInTheDocument();
      expect(estimate()).not.toBeInTheDocument();
      expect(amount).toHaveValue('25');
      expect(submit).toBeDisabled();
      fireEvent.click(submit, { detail: 0 });
      expect(execute).not.toHaveBeenCalled();
      expect(quote).toHaveBeenLastCalledWith(
        expect.objectContaining({
          amountUsd: '25',
          snapshot: expect.objectContaining({ config: mockRemoteConfig, network: 'testnet' })
        })
      );

      await act(async () => resolveQuote({ rail: 'near-intents', feeUsd: '1', estimatedNetUsd: '24' }));
      expect(estimate()).toHaveTextContent('$24.00');
      expect(submit).toBeEnabled();
      expect(password()).not.toBeInTheDocument();
      await waitFor(() => expect(submit).not.toHaveAttribute('aria-busy', 'true'));
      if (direction === 'withdraw') fireEvent.click(submit, { detail: 0 });
      expect(password()?.getAttribute('value')).toBe(direction === 'withdraw' ? '' : undefined);
      expect(execute).not.toHaveBeenCalled();
    }
  );

  it('invalidates the deposit quote at render when the same burner activates', async () => {
    const burner = usePredictionsStore.getState().burnerSnapshots[0];
    if (!burner) throw new Error('The activation test requires a burner snapshot');
    act(() => usePredictionsStore.setState({ burnerSnapshots: { 0: { ...burner, activated: false } } }));
    const estimate = () => screen.queryByTestId('predictions-deposit-quote');
    const visibleDuringRefresh: boolean[] = [];
    let captureRefresh = false;
    render(
      <React.Profiler
        id="deposit"
        onRender={() => {
          if (captureRefresh) visibleDuringRefresh.push(Boolean(estimate()));
        }}
      >
        <PredictionsDeposit />
      </React.Profiler>
    );
    const amount = screen.getByTestId('predictions-deposit-amount');
    const submit = screen.getByTestId('predictions-deposit-submit');
    fireEvent.change(amount, { target: { value: '50' } });
    await waitFor(() => expect(submit).toBeEnabled());
    expect(estimate()).toBeInTheDocument();
    expect(mockQuoteDeposit).toHaveBeenLastCalledWith(expect.objectContaining({ burnerActivated: false }));

    let resolveQuote!: (value: { rail: string; feeUsd: string; estimatedNetUsd: string }) => void;
    mockQuoteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveQuote = resolve;
        })
    );
    captureRefresh = true;
    act(() => usePredictionsStore.setState({ burnerSnapshots: { 0: { ...burner, activated: true } } }));

    expect(visibleDuringRefresh[0]).toBe(false);
    expect(estimate()).not.toBeInTheDocument();
    expect(submit).toBeDisabled();
    expect(amount).toHaveValue('50');
    expect(mockQuoteDeposit).toHaveBeenLastCalledWith(
      expect.objectContaining({ burnerActivated: true, burnerIndex: 0 })
    );
    await act(async () => resolveQuote({ rail: 'near-intents', feeUsd: '1', estimatedNetUsd: '49' }));
    expect(estimate()).toHaveTextContent('$49.00');
    expect(submit).toBeEnabled();
    expect(mockExecuteDeposit).not.toHaveBeenCalled();
  });

  it('shows a withdrawal failure on the page after its authorization closes', async () => {
    mockHasHardwareProtector = false;
    mockRemoteConfig = { version: 1 };
    const { rerender } = render(<PredictionsWithdraw />);
    const amount = screen.getByTestId('predictions-withdraw-amount');
    const submit = screen.getByTestId('predictions-withdraw-submit');
    fireEvent.change(amount, { target: { value: '25' } });
    await waitFor(() => expect(submit).toBeEnabled());

    let rejectWithdraw!: (error: Error) => void;
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectWithdraw = reject;
        })
    );
    fireEvent.click(submit, { detail: 0 });
    fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'old-password' } });
    fireEvent.click(screen.getByTestId('predictions-withdraw-auth-confirm'));
    expect(mockExecuteWithdraw).toHaveBeenCalledTimes(1);

    mockRemoteConfig = { version: 2 };
    rerender(<PredictionsWithdraw />);
    expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument();
    expect(submit).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(submit, { detail: 0 });
    expect(mockExecuteWithdraw).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument();
    await act(async () => rejectWithdraw(new Error('Invalid password')));

    await waitFor(() => expect(screen.getByText('predictionsWithdrawFailed')).toBeVisible());
    expect(amount).toHaveValue('25');
    expect(submit).toBeEnabled();
    await waitFor(() => expect(submit).not.toHaveAttribute('aria-busy', 'true'));
    fireEvent.click(submit, { detail: 0 });
    expect(screen.getByTestId('predictions-withdraw-password')).toHaveValue('');
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();
    expect(mockExecuteWithdraw).toHaveBeenCalledTimes(1);
  });

  it('dismisses withdrawal authorization when a replacement quote fails and clears the credential', async () => {
    mockHasHardwareProtector = false;
    render(<PredictionsWithdraw />);
    const amount = screen.getByTestId('predictions-withdraw-amount');
    const submit = screen.getByTestId('predictions-withdraw-submit');

    fireEvent.change(amount, { target: { value: '25' } });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });
    fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'stale-password' } });
    expect(screen.getByTestId('predictions-withdraw-auth-confirm')).toBeEnabled();

    mockQuoteWithdraw.mockRejectedValueOnce(new Error('quote unavailable'));
    act(() => usePredictionsStore.setState({ slippageBps: 600 }));

    await screen.findByText('predictionsFundingQuoteFailed');
    expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument();
    expect(amount).toHaveValue('25');
    expect(submit).toBeDisabled();
    expect(mockExecuteWithdraw).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(submit).toBeEnabled());
    await waitFor(() => expect(submit).not.toHaveAttribute('aria-busy', 'true'));
    fireEvent.click(submit, { detail: 0 });
    expect(screen.getByTestId('predictions-withdraw-password')).toHaveValue('');
    expect(screen.getByTestId('predictions-withdraw-auth-confirm')).toBeDisabled();
    expect(mockExecuteWithdraw).not.toHaveBeenCalled();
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
    await waitFor(() =>
      expect(mockExecuteWithdraw).toHaveBeenCalledWith(expect.objectContaining({ credential: 'bad-pass' }))
    );
    await waitFor(() => expect(pwInput).toHaveValue(''));
    expect(screen.getByText('predictionsWithdrawFailed')).toBeInTheDocument();

    // 429 RATE_LIMITED error -> syncs transfers, loads active withdraw row, closes auth drawer & clears error
    mockTransferRows = [activeRow!];
    mockExecuteWithdraw.mockRejectedValueOnce(new PredictionsError('RATE_LIMITED', 'predictionsWithdrawFailed', '429'));
    fireEvent.change(pwInput, { target: { value: 'good-pass' } });
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(mockExecuteWithdraw).toHaveBeenLastCalledWith(expect.objectContaining({ credential: 'good-pass' }))
    );
    await waitFor(() => expect(mockSyncTransfers).toHaveBeenCalledWith('mid1acct', 0));
    await waitFor(() => expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument());
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();
    expect(screen.getByText('predictionsWithdrawInFlightTitle')).toBeInTheDocument();

    // Perp -> Spot manual sweep CTA works with exact burner address
    fireEvent.click(screen.getByText('predictionsSweepPerpCta'));
    await waitFor(() =>
      expect(mockUsdClassTransfer).toHaveBeenCalledWith(
        'testnet',
        'mid1acct',
        0,
        '0x1111111111111111111111111111111111111111',
        '15',
        false
      )
    );
  });

  it('routes null predictionsConfig sweep to testnet, guards active/concurrent withdraw & post-commit sync, and clears error on drawer dismiss', async () => {
    // F4: null predictionsConfig on testnet still calls usdClassTransfer('testnet', ...)
    mockPredictionsConfig = null;
    let resolveTransfers!: (rows: Array<Record<string, unknown>>) => void;
    mockListTransfersImpl = () =>
      new Promise(resolve => {
        resolveTransfers = resolve;
      });
    const { unmount } = render(<PredictionsWithdraw />);

    // F5: submit stays disabled while transfersLoaded is false
    const input = screen.getByTestId('predictions-withdraw-amount');
    fireEvent.change(input, { target: { value: '25' } });
    await waitFor(() => expect(mockQuoteWithdraw).toHaveBeenCalled());
    expect(screen.getByTestId('predictions-withdraw-submit')).toBeDisabled();

    await act(async () => {
      resolveTransfers([]);
      await Promise.resolve();
    });
    mockListTransfersImpl = null;
    await waitFor(() => expect(screen.getByTestId('predictions-withdraw-submit')).toBeEnabled());

    // F4 sweep with null predictionsConfig
    let resolveSweep!: () => void;
    mockUsdClassTransfer.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveSweep = resolve;
        })
    );
    fireEvent.click(screen.getByText('predictionsSweepPerpCta'));
    await waitFor(() =>
      expect(mockUsdClassTransfer).toHaveBeenCalledWith('testnet', 'mid1acct', 0, expect.any(String), '15', false)
    );
    // Withdraw blocked while sweep is in flight
    expect(screen.getByTestId('predictions-withdraw-submit')).toBeDisabled();
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    expect(mockExecuteWithdraw).not.toHaveBeenCalled();

    await act(async () => {
      resolveSweep();
      await Promise.resolve();
    });

    // F5: double click hardware submit invokes executeWithdraw once & post-commit sync failure still navigates
    let resolveWd!: (res: { transfer: { id: string } }) => void;
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveWd = resolve;
        })
    );
    mockSyncTransfers.mockRejectedValueOnce(new Error('dexie down'));
    mockRefreshSnapshot.mockRejectedValueOnce(new Error('snapshot down'));

    await waitFor(() => expect(screen.getByTestId('predictions-withdraw-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    expect(mockExecuteWithdraw).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveWd({ transfer: { id: 'tx-wd-2' } });
      await Promise.resolve();
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();

    unmount();

    // Non-vacuous drawer dismissal check: failed password error + typed unsubmitted password must both clear via onOpenChange(false)
    mockHasHardwareProtector = false;
    mockTransferRows = [
      {
        id: 'wd-stale',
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
    let resolveSecondTransfers!: (rows: Array<Record<string, unknown>>) => void;
    mockListTransfersImpl = () =>
      new Promise(resolve => {
        resolveSecondTransfers = resolve;
      });
    const secondView = render(<PredictionsWithdraw />);
    // Pre-existing active withdraw row shows predictionsWithdrawInFlightTitle and disables submit; empty & non-empty switch clears it
    await act(async () => {
      resolveSecondTransfers(mockTransferRows);
      await Promise.resolve();
    });
    expect(screen.getByText('predictionsWithdrawInFlightTitle')).toBeInTheDocument();

    // Switching mid1acct -> mid1other while new account query is pending MUST clear predictionsWithdrawInFlightTitle immediately
    let resolveOtherTransfers!: (rows: Array<Record<string, unknown>>) => void;
    mockListTransfersImpl = () =>
      new Promise(resolve => {
        resolveOtherTransfers = resolve;
      });
    mockAccountPublicKey = 'mid1other';
    secondView.rerender(<PredictionsWithdraw />);
    expect(screen.queryByText('predictionsWithdrawInFlightTitle')).not.toBeInTheDocument();

    // Settling mid1acct query FIRST via error, then resolving stale mid1other query later must NOT leak rows (F29 counterpart for Withdraw)
    let rejectThirdWdTransfers!: (err: Error) => void;
    mockTransferRows = [];
    mockListTransfersImpl = () =>
      new Promise((_, reject) => {
        rejectThirdWdTransfers = reject;
      });
    mockAccountPublicKey = 'mid1acct';
    secondView.rerender(<PredictionsWithdraw />);
    await act(async () => {
      rejectThirdWdTransfers(new Error('withdraw dexie err'));
      await Promise.resolve();
    });
    await act(async () => {
      resolveOtherTransfers([
        {
          id: 'wd-late-other',
          accountId: 'mid1other',
          burnerIndex: 0,
          rail: 'near-intents',
          direction: 'withdraw',
          status: 'submitted',
          amountUsd: '25',
          createdAt: 1,
          updatedAt: 1
        }
      ]);
      await Promise.resolve();
    });
    expect(screen.queryByText('predictionsWithdrawInFlightTitle')).not.toBeInTheDocument();

    // Switch back to mid1other with empty rows settled so subsequent tests start cleanly
    mockListTransfersImpl = null;
    mockAccountPublicKey = 'mid1other';
    secondView.rerender(<PredictionsWithdraw />);

    // Now test Drawer onOpenChange(false) clearing BOTH wrong-password error AND typed password on reopen
    fireEvent.change(screen.getByTestId('predictions-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => expect(screen.getByTestId('predictions-withdraw-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });

    mockExecuteWithdraw.mockRejectedValueOnce(new Error('Bad pass'));
    fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByTestId('predictions-withdraw-auth-confirm'));
    await waitFor(() => expect(screen.getByText('predictionsWithdrawFailed')).toBeInTheDocument());

    // Type password without submitting, dismiss drawer, then re-open -> BOTH password '' and cleared auth error must hold
    fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'typed-secret' } });
    fireEvent.click(screen.getByTestId('drawer-dismiss-trigger'));
    await waitFor(() => expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    expect(screen.getByTestId('predictions-withdraw-password')).toHaveValue('');
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();

    // Switching account while RATE_LIMITED withdraw error resolves must NOT call syncActivePredictionsTransfers or leak stale activeWithdraws/errors onto mid1acct (F24 & F28)
    const { PredictionsError } = await import('lib/predictions/errors');
    let rejectRateLimited!: (err: Error) => void;
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRateLimited = reject;
        })
    );
    fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'good-pass' } });
    fireEvent.click(screen.getByTestId('predictions-withdraw-auth-confirm'));

    let resolveEmptyAcctWd!: (rows: Array<Record<string, unknown>>) => void;
    mockListTransfersImpl = () =>
      new Promise(resolve => {
        resolveEmptyAcctWd = resolve;
      });
    mockAccountPublicKey = 'mid1acct';
    secondView.rerender(<PredictionsWithdraw />);
    // Switching accountPublicKey also closes open auth drawer cleanly
    expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument();
    await act(async () => {
      resolveEmptyAcctWd([]);
      await Promise.resolve();
    });

    mockSyncTransfers.mockClear();
    mockTransferRows = [
      {
        id: 'wd-old-other',
        accountId: 'mid1other',
        burnerIndex: 0,
        rail: 'near-intents',
        direction: 'withdraw',
        status: 'submitted',
        amountUsd: '25',
        createdAt: 1,
        updatedAt: 1
      }
    ];
    mockListTransfersImpl = null;
    await act(async () => {
      rejectRateLimited(new PredictionsError('RATE_LIMITED', 'predictionsWithdrawFailed', '429'));
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsWithdrawInFlightTitle')).not.toBeInTheDocument();
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('predictions-withdraw-submit')).not.toHaveAttribute('aria-busy', 'true')
    );
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-withdraw-password')).toHaveValue('');
    fireEvent.click(screen.getByTestId('drawer-dismiss-trigger'));
    await waitFor(() => expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument());

    // Same isolation check for NETWORK rejection + post-switch success on executeWithdrawWithCredential
    let rejectNetWd!: (err: Error) => void;
    mockTransferRows = [];
    mockAccountPublicKey = 'mid1other';
    secondView.rerender(<PredictionsWithdraw />);
    await waitFor(() =>
      expect(screen.getByTestId('predictions-withdraw-submit')).not.toHaveAttribute('aria-busy', 'true')
    );
    await waitFor(() => expect(screen.getByTestId('predictions-withdraw-submit')).toBeEnabled());
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectNetWd = reject;
        })
    );
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-withdraw-password')).toHaveValue('');
    fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'net-pass' } });
    fireEvent.click(screen.getByTestId('predictions-withdraw-auth-confirm'));

    mockAccountPublicKey = 'mid1acct';
    secondView.rerender(<PredictionsWithdraw />);
    mockSyncTransfers.mockClear();
    await act(async () => {
      rejectNetWd(new PredictionsError('NETWORK', 'predictionsWithdrawFailed', 'net err'));
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsWithdrawInFlightTitle')).not.toBeInTheDocument();
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('predictions-withdraw-submit')).not.toHaveAttribute('aria-busy', 'true')
    );
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    expect(screen.queryByText('predictionsWithdrawFailed')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-withdraw-password')).toHaveValue('');
    fireEvent.click(screen.getByTestId('drawer-dismiss-trigger'));
    await waitFor(() => expect(screen.queryByTestId('predictions-withdraw-password')).not.toBeInTheDocument());

    let resolveSwitchSuccessWd!: (res: { transfer: { id: string } }) => void;
    mockAccountPublicKey = 'mid1other';
    secondView.rerender(<PredictionsWithdraw />);
    await waitFor(() =>
      expect(screen.getByTestId('predictions-withdraw-submit')).not.toHaveAttribute('aria-busy', 'true')
    );
    await waitFor(() => expect(screen.getByTestId('predictions-withdraw-submit')).toBeEnabled());
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSwitchSuccessWd = resolve;
        })
    );
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'ok-pass' } });
    fireEvent.click(screen.getByTestId('predictions-withdraw-auth-confirm'));

    mockAccountPublicKey = 'mid1acct';
    secondView.rerender(<PredictionsWithdraw />);
    jest.clearAllMocks();
    await act(async () => {
      resolveSwitchSuccessWd({ transfer: { id: 'wd-late-ok' } });
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    // Same-account RATE_LIMITED withdraw syncs with captured sessionEpoch (F24)
    act(() => {
      usePredictionsStore.setState({ sessionEpoch: 11 });
    });
    mockTransferRows = [];
    mockExecuteWithdraw.mockRejectedValueOnce(new PredictionsError('RATE_LIMITED', 'predictionsWithdrawFailed', '429'));
    await waitFor(() =>
      expect(screen.getByTestId('predictions-withdraw-submit')).not.toHaveAttribute('aria-busy', 'true')
    );
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    fireEvent.change(screen.getByTestId('predictions-withdraw-password'), { target: { value: 'same-pass' } });
    fireEvent.click(screen.getByTestId('predictions-withdraw-auth-confirm'));
    await waitFor(() => expect(mockSyncTransfers).toHaveBeenCalledWith('mid1acct', 11));

    // Unmounting mid-flight before sweep completes skips post-await refreshSnapshot
    secondView.unmount();
    jest.clearAllMocks();
    mockAccountPublicKey = 'mid1acct';
    let resolveUnmountSweep!: () => void;
    mockUsdClassTransfer.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveUnmountSweep = resolve;
        })
    );
    const sweepUnmountView = render(<PredictionsWithdraw />);
    fireEvent.click(screen.getByText('predictionsSweepPerpCta'));
    sweepUnmountView.unmount();
    await act(async () => {
      resolveUnmountSweep();
      await Promise.resolve();
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
  });

  it('gates onboarding on prefs hydration, clears stale transfers & selection on account switches, fails closed without configured faucets, and isolates post-commit deposit refresh', async () => {
    // F6 + F26: never flash onboarding open when prefsScopeKey === null or while hydratePrefs is pending, even when resolving to accepted
    act(() => {
      usePredictionsStore.setState({
        acceptedTermsVersion: undefined,
        prefsScopeKey: null,
        prefsHydratedScopeKey: null
      });
    });
    const { rerender, unmount } = render(<PredictionsDeposit />);
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();

    act(() => {
      usePredictionsStore.setState({ prefsScopeKey: PREFS_KEY, prefsHydratedScopeKey: null });
    });
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();

    act(() => {
      usePredictionsStore.setState({
        sessionEpoch: 0,
        acceptedTermsVersion: '1',
        prefsHydratedScopeKey: PREFS_KEY
      });
    });
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();

    // Open onboarding cleanly only once hydrated scope finishes with missing acceptance, and close when closeOnly turns true
    act(() => {
      usePredictionsStore.setState({
        acceptedTermsVersion: undefined,
        prefsScopeKey: PREFS_KEY,
        prefsHydratedScopeKey: PREFS_KEY
      });
    });
    await waitFor(() => expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument());

    mockCloseOnly = true;
    rerender(<PredictionsDeposit />);
    await waitFor(() => expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument());
    mockCloseOnly = false;
    act(() => {
      usePredictionsStore.setState({ acceptedTermsVersion: '1' });
    });
    unmount();

    // F11: rail-specific faucet match ignores spoofed symbols when configured/native faucets exist
    mockNativeAssetId = 'real-cctp-usdcx';
    mockRemoteConfig = {
      predictions: {
        funding: {
          nearIntents: {
            midenAssets: [{ faucetId: 'real-near-usdc' }]
          }
        }
      }
    };
    const mockCctpAdapter = {
      ...mockAdapter,
      rail: 'usdcx-cctp' as const,
      quoteDeposit: jest.fn().mockResolvedValue({
        rail: 'usdcx-cctp' as const,
        direction: 'deposit' as const,
        inputAmountUsd: '50',
        feeUsd: '0.1',
        activationFeeUsd: '0',
        estimatedNetUsd: '49.9',
        estimatedSeconds: 60
      })
    };
    mockAdapters = [mockAdapter, mockCctpAdapter];
    mockWalletBalances = [
      { tokenId: 'spoofed-usdc', balance: 500, metadata: { symbol: 'USDC' } },
      { tokenId: 'real-near-usdc', balance: 12.34, metadata: { symbol: 'USDCx' } },
      { tokenId: 'real-cctp-usdcx', balance: 88.88, metadata: { symbol: 'USDCx' } }
    ];

    const view = render(<PredictionsDeposit />);
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '50' } });
    expect(screen.getByTestId('predictions-deposit-available')).toHaveTextContent('$12.34');

    fireEvent.click(screen.getByText('predictionsFundingRailCctp'));
    await waitFor(() => expect(screen.getByTestId('predictions-deposit-available')).toHaveTextContent('$88.88'));

    // Switching back to near-intents when real-near-usdc is absent rejects spoofed-usdc symbol fallback
    fireEvent.click(screen.getByText('predictionsFundingRailNear'));
    mockWalletBalances = [{ tokenId: 'spoofed-usdc', balance: 500, metadata: { symbol: 'USDC' } }];
    view.rerender(<PredictionsDeposit />);
    expect(screen.getByTestId('predictions-deposit-available')).toHaveTextContent('$0.00');
    expect(screen.getByText('predictionsInsufficientWalletUsdc')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-deposit-submit')).toBeDisabled();

    // F5: synchronous double-submit lock & post-commit sync/refresh rejection isolation
    mockWalletBalances = [{ tokenId: 'real-near-usdc', balance: 100, metadata: { symbol: 'USDC' } }];
    view.rerender(<PredictionsDeposit />);
    let resolveDep!: (res: { transfer: { id: string } }) => void;
    mockExecuteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDep = resolve;
        })
    );
    mockSyncTransfers.mockRejectedValueOnce(new Error('dexie fail'));
    mockRefreshSnapshot.mockRejectedValueOnce(new Error('refresh fail'));

    const depSubmit = screen.getByTestId('predictions-deposit-submit');
    await waitFor(() => expect(depSubmit).toBeEnabled());
    fireEvent.click(depSubmit, { detail: 0 });
    fireEvent.click(depSubmit, { detail: 0 });
    expect(mockExecuteDeposit).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveDep({ transfer: { id: 'tx-dep-2' } });
      await Promise.resolve();
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    expect(screen.queryByText('predictionsFundingSubmitFailed')).not.toBeInTheDocument();

    // F23 & F30: unconfigured remote config / missing nativeAssetId fails closed to null on BOTH usdcx-cctp and near-intents rails
    mockRemoteConfig = null;
    mockNativeAssetId = null;
    mockWalletBalances = [{ tokenId: 'spoof-usdc', balance: 500, metadata: { symbol: 'USDC' } }];
    fireEvent.click(screen.getByText('predictionsFundingRailCctp'));
    view.rerender(<PredictionsDeposit />);
    expect(screen.queryByTestId('predictions-deposit-available')).not.toBeInTheDocument();
    expect(screen.queryByTestId('predictions-deposit-max')).not.toBeInTheDocument();

    mockWalletBalances = [];
    view.rerender(<PredictionsDeposit />);
    expect(screen.queryByTestId('predictions-deposit-available')).not.toBeInTheDocument();
    expect(screen.queryByTestId('predictions-deposit-max')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('predictionsFundingRailNear'));
    mockWalletBalances = [{ tokenId: 'spoof-usdc', balance: 500, metadata: { symbol: 'USDC' } }];
    view.rerender(<PredictionsDeposit />);
    expect(screen.queryByTestId('predictions-deposit-available')).not.toBeInTheDocument();
    expect(screen.queryByTestId('predictions-deposit-max')).not.toBeInTheDocument();

    mockWalletBalances = [];
    view.rerender(<PredictionsDeposit />);
    expect(screen.queryByTestId('predictions-deposit-available')).not.toBeInTheDocument();

    // F17 + selectedBurnerIdx reset + post-await refreshSnapshot skip on non-empty account switch
    mockRemoteConfig = {
      predictions: {
        funding: {
          nearIntents: {
            midenAssets: [{ faucetId: 'real-near-usdc' }]
          }
        }
      }
    };
    mockWalletBalancesByAccount = {
      mid1acct: [{ tokenId: 'real-near-usdc', balance: 100, metadata: { symbol: 'USDC' } }],
      mid1other: [{ tokenId: 'real-near-usdc', balance: 25, metadata: { symbol: 'USDC' } }]
    };
    act(() => {
      usePredictionsStore.setState({
        burners: [
          { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
          { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Alt', createdAt: 2 }
        ]
      });
    });
    mockTransferRows = [
      {
        id: 'dep-acct-1',
        accountId: 'mid1acct',
        burnerIndex: 0,
        rail: 'near-intents',
        direction: 'deposit',
        status: 'pending',
        amountUsd: '50',
        createdAt: 1,
        updatedAt: 1
      }
    ];
    view.unmount();

    let resolveOtherDepTransfers!: (rows: Array<Record<string, unknown>>) => void;
    mockListTransfersImpl = null;
    const depView = render(<PredictionsDeposit />);
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '20' } });
    await waitFor(() => expect(screen.getByText('predictionsPendingTransfers')).toBeInTheDocument());
    expect(screen.getByTestId('predictions-deposit-available')).toHaveTextContent('$100.00');
    fireEvent.click(screen.getByText('0x2222222222222222222222222222222222222222'));
    await waitFor(() => expect(mockQuoteDeposit).toHaveBeenLastCalledWith(expect.objectContaining({ burnerIndex: 1 })));

    // Switching mid1acct -> mid1other clears pending transfers immediately while new query is pending, resets selectedBurnerIdx to 0, and stays clear on error
    mockListTransfersImpl = () =>
      new Promise(resolve => {
        resolveOtherDepTransfers = resolve;
      });
    mockAccountPublicKey = 'mid1other';
    depView.rerender(<PredictionsDeposit />);
    expect(screen.queryByText('predictionsPendingTransfers')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-deposit-available')).toHaveTextContent('$25.00');
    await waitFor(() => expect(mockQuoteDeposit).toHaveBeenLastCalledWith(expect.objectContaining({ burnerIndex: 0 })));

    // F29: Settle mid1third's rejecting query FIRST, then resolve stale resolveOtherDepTransfers AFTER mid1third settled (non-vacuous cancelled check)
    let rejectOtherDep!: (err: Error) => void;
    mockListTransfersImpl = () =>
      new Promise((_, reject) => {
        rejectOtherDep = reject;
      });
    mockAccountPublicKey = 'mid1third';
    mockWalletBalancesByAccount = {
      ...mockWalletBalancesByAccount,
      mid1third: [{ tokenId: 'real-near-usdc', balance: 60, metadata: { symbol: 'USDC' } }]
    };
    depView.rerender(<PredictionsDeposit />);
    await act(async () => {
      rejectOtherDep(new Error('dexie read err'));
      await Promise.resolve();
    });
    expect(screen.queryByText('predictionsPendingTransfers')).not.toBeInTheDocument();

    await act(async () => {
      resolveOtherDepTransfers(mockTransferRows);
      await Promise.resolve();
    });
    expect(screen.queryByText('predictionsPendingTransfers')).not.toBeInTheDocument();

    // Switching account while executeDeposit is pending (success AND RATE_LIMITED) skips syncActivePredictionsTransfers and post-commit refreshSnapshot (F24)
    mockListTransfersImpl = null;
    mockTransferRows = [];
    jest.clearAllMocks();
    let resolveStaleDep!: (res: { transfer: { id: string } }) => void;
    mockExecuteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveStaleDep = resolve;
        })
    );
    fireEvent.click(screen.getByTestId('predictions-deposit-submit'), { detail: 0 });
    mockAccountPublicKey = 'mid1acct';
    depView.rerender(<PredictionsDeposit />);
    await act(async () => {
      resolveStaleDep({ transfer: { id: 'dep-late' } });
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();

    const { PredictionsError: DepPredictionsError } = await import('lib/predictions/errors');
    let rejectStaleDepNet!: (err: Error) => void;
    mockExecuteDeposit.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStaleDepNet = reject;
        })
    );
    fireEvent.click(screen.getByTestId('predictions-deposit-submit'), { detail: 0 });
    mockAccountPublicKey = 'mid1other';
    depView.rerender(<PredictionsDeposit />);
    mockSyncTransfers.mockClear();
    await act(async () => {
      rejectStaleDepNet(new DepPredictionsError('RATE_LIMITED', 'predictionsFundingSubmitFailed', '429'));
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsFundingSubmitFailed')).not.toBeInTheDocument();

    // Same-account deposit NETWORK catch syncs with captured sessionEpoch (F24)
    act(() => {
      usePredictionsStore.setState({ sessionEpoch: 19 });
    });
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '10' } });
    mockExecuteDeposit.mockRejectedValueOnce(
      new DepPredictionsError('NETWORK', 'predictionsFundingSubmitFailed', 'net')
    );
    await waitFor(() => expect(screen.getByTestId('predictions-deposit-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('predictions-deposit-submit'), { detail: 0 });
    await waitFor(() => expect(mockSyncTransfers).toHaveBeenCalledWith('mid1other', 19));

    // F32: switch-then-unmount BEFORE executeDeposit (success & NETWORK) settles skips syncActivePredictionsTransfers
    mockSyncTransfers.mockClear();
    let resolveSwitchUnmountDep!: (res: { transfer: { id: string } }) => void;
    mockExecuteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSwitchUnmountDep = resolve;
        })
    );
    fireEvent.click(screen.getByTestId('predictions-deposit-submit'), { detail: 0 });
    mockAccountPublicKey = 'mid1third';
    depView.rerender(<PredictionsDeposit />);
    depView.unmount();
    await act(async () => {
      resolveSwitchUnmountDep({ transfer: { id: 'dep-switch-unmount' } });
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();

    let rejectSwitchUnmountDepNet!: (err: Error) => void;
    mockAccountPublicKey = 'mid1acct';
    mockExecuteDeposit.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSwitchUnmountDepNet = reject;
        })
    );
    const depNetSwitchUnmount = render(<PredictionsDeposit />);
    fireEvent.change(depNetSwitchUnmount.getByTestId('predictions-deposit-amount'), { target: { value: '20' } });
    await waitFor(() => expect(depNetSwitchUnmount.getByTestId('predictions-deposit-submit')).toBeEnabled());
    fireEvent.click(depNetSwitchUnmount.getByTestId('predictions-deposit-submit'), { detail: 0 });
    mockAccountPublicKey = 'mid1other';
    depNetSwitchUnmount.rerender(<PredictionsDeposit />);
    depNetSwitchUnmount.unmount();
    mockSyncTransfers.mockClear();
    await act(async () => {
      rejectSwitchUnmountDepNet(new DepPredictionsError('NETWORK', 'predictionsFundingSubmitFailed', 'net'));
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();

    // Same-account unmount WITHOUT account switch still calls syncActivePredictionsTransfers with capturedEpoch
    act(() => {
      usePredictionsStore.setState({ sessionEpoch: 23 });
    });
    mockAccountPublicKey = 'mid1acct';
    let resolveSameUnmountDep!: (res: { transfer: { id: string } }) => void;
    mockExecuteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSameUnmountDep = resolve;
        })
    );
    const sameUnmountDepView = render(<PredictionsDeposit />);
    fireEvent.change(sameUnmountDepView.getByTestId('predictions-deposit-amount'), { target: { value: '20' } });
    await waitFor(() => expect(sameUnmountDepView.getByTestId('predictions-deposit-submit')).toBeEnabled());
    fireEvent.click(sameUnmountDepView.getByTestId('predictions-deposit-submit'), { detail: 0 });
    sameUnmountDepView.unmount();
    await act(async () => {
      resolveSameUnmountDep({ transfer: { id: 'dep-same-unmount' } });
      await Promise.resolve();
    });
    expect(mockSyncTransfers).toHaveBeenCalledWith('mid1acct', 23);

    // F32: switch-then-unmount on PredictionsWithdraw (RATE_LIMITED & success) skips syncActivePredictionsTransfers
    mockSyncTransfers.mockClear();
    mockHasHardwareProtector = true;
    mockTransferRows = [];
    mockAccountPublicKey = 'mid1acct';
    let rejectSwitchUnmountWd!: (err: Error) => void;
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSwitchUnmountWd = reject;
        })
    );
    const wdSwitchUnmountView = render(<PredictionsWithdraw />);
    fireEvent.change(screen.getByTestId('predictions-withdraw-amount'), { target: { value: '20' } });
    await waitFor(() => expect(screen.getByTestId('predictions-withdraw-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    mockAccountPublicKey = 'mid1other';
    wdSwitchUnmountView.rerender(<PredictionsWithdraw />);
    wdSwitchUnmountView.unmount();
    await act(async () => {
      rejectSwitchUnmountWd(new DepPredictionsError('RATE_LIMITED', 'predictionsWithdrawFailed', '429'));
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();

    let resolveSwitchUnmountWdOk!: (res: { transfer: { id: string } }) => void;
    mockAccountPublicKey = 'mid1acct';
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSwitchUnmountWdOk = resolve;
        })
    );
    const wdOkSwitchUnmount = render(<PredictionsWithdraw />);
    fireEvent.change(screen.getByTestId('predictions-withdraw-amount'), { target: { value: '20' } });
    await waitFor(() => expect(wdOkSwitchUnmount.getByTestId('predictions-withdraw-submit')).toBeEnabled());
    fireEvent.click(wdOkSwitchUnmount.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    mockAccountPublicKey = 'mid1other';
    wdOkSwitchUnmount.rerender(<PredictionsWithdraw />);
    wdOkSwitchUnmount.unmount();
    mockSyncTransfers.mockClear();
    await act(async () => {
      resolveSwitchUnmountWdOk({ transfer: { id: 'wd-switch-unmount-ok' } });
      await Promise.resolve();
    });
    expect(mockSyncTransfers).not.toHaveBeenCalled();

    // Same-account unmount WITHOUT account switch on PredictionsWithdraw still forwards capturedEpoch
    act(() => {
      usePredictionsStore.setState({ sessionEpoch: 29 });
    });
    mockAccountPublicKey = 'mid1acct';
    let resolveSameUnmountWd!: (res: { transfer: { id: string } }) => void;
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSameUnmountWd = resolve;
        })
    );
    const sameUnmountWdView = render(<PredictionsWithdraw />);
    fireEvent.change(screen.getByTestId('predictions-withdraw-amount'), { target: { value: '20' } });
    await waitFor(() => expect(sameUnmountWdView.getByTestId('predictions-withdraw-submit')).toBeEnabled());
    fireEvent.click(sameUnmountWdView.getByTestId('predictions-withdraw-submit'), { detail: 0 });
    sameUnmountWdView.unmount();
    await act(async () => {
      resolveSameUnmountWd({ transfer: { id: 'wd-same-unmount' } });
      await Promise.resolve();
    });
    expect(mockSyncTransfers).toHaveBeenCalledWith('mid1acct', 29);
  });

  it('falls back to /markets/predictions on cold-open back for PredictionsDeposit and PredictionsWithdraw', () => {
    const { unmount } = render(<PredictionsDeposit />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/predictions', HistoryAction.Replace);
    unmount();

    jest.clearAllMocks();
    render(<PredictionsWithdraw />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/predictions', HistoryAction.Replace);
  });

  it('renders clickable Deposit and Withdraw buttons on Chrome/desktop and keeps SwipeToConfirm on mobile', async () => {
    let resolveDep!: (res: { transfer: { id: string } }) => void;
    mockExecuteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDep = resolve;
        })
    );
    const depDesktop = render(<PredictionsDeposit />);
    const depBtn = screen.getByTestId('predictions-deposit-submit');
    expect(depBtn).toHaveAccessibleName('predictionsDeposit');
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => expect(depBtn).toBeEnabled());
    fireEvent.click(depBtn, { detail: 1 });
    await waitFor(() => expect(mockExecuteDeposit).toHaveBeenCalledTimes(1));
    expect(depBtn).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument();
    await act(async () => {
      resolveDep({ transfer: { id: 'tx-dep-desktop' } });
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    depDesktop.unmount();

    jest.clearAllMocks();
    let resolveWd!: (res: { transfer: { id: string } }) => void;
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveWd = resolve;
        })
    );
    const wdDesktop = render(<PredictionsWithdraw />);
    const wdBtn = screen.getByTestId('predictions-withdraw-submit');
    expect(wdBtn).toHaveAccessibleName('predictionsWithdraw');
    fireEvent.change(screen.getByTestId('predictions-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => expect(wdBtn).toBeEnabled());
    fireEvent.click(wdBtn, { detail: 1 });
    await waitFor(() => expect(mockExecuteWithdraw).toHaveBeenCalledTimes(1));
    expect(wdBtn).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument();
    await act(async () => {
      resolveWd({ transfer: { id: 'tx-wd-desktop' } });
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    wdDesktop.unmount();

    jest.clearAllMocks();
    jest.mocked(isMobile).mockReturnValue(true);
    let resolveMobDep!: (res: { transfer: { id: string } }) => void;
    mockExecuteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMobDep = resolve;
        })
    );
    const depMobile = render(<PredictionsDeposit />);
    const depSwipe = screen.getByTestId('predictions-deposit-submit');
    expect(depSwipe).toHaveAccessibleName('predictionsSwipeToDeposit');
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => expect(depSwipe).toBeEnabled());
    fireEvent.click(depSwipe, { detail: 1 });
    expect(mockExecuteDeposit).not.toHaveBeenCalled();
    fireEvent.click(depSwipe, { detail: 0 });
    await waitFor(() => expect(mockExecuteDeposit).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('flow-spinner')).toBeInTheDocument();
    await act(async () => {
      resolveMobDep({ transfer: { id: 'tx-dep-mobile' } });
    });
    await waitFor(() => expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument());
    depMobile.unmount();

    jest.clearAllMocks();
    let resolveMobWd!: (res: { transfer: { id: string } }) => void;
    mockExecuteWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMobWd = resolve;
        })
    );
    render(<PredictionsWithdraw />);
    const wdSwipe = screen.getByTestId('predictions-withdraw-submit');
    expect(wdSwipe).toHaveAccessibleName('predictionsSwipeToWithdraw');
    fireEvent.change(screen.getByTestId('predictions-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => expect(wdSwipe).toBeEnabled());
    fireEvent.click(wdSwipe, { detail: 1 });
    expect(mockExecuteWithdraw).not.toHaveBeenCalled();
    fireEvent.click(wdSwipe, { detail: 0 });
    await waitFor(() => expect(mockExecuteWithdraw).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('flow-spinner')).toBeInTheDocument();
    await act(async () => {
      resolveMobWd({ transfer: { id: 'tx-wd-mobile' } });
    });
    await waitFor(() => expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument());
  });

  it('syncs active transfers and replaces route with /generating-transaction/:txId when PredictionsDeposit returns midenTxId', async () => {
    act(() => {
      usePredictionsStore.setState({ sessionEpoch: 11 });
    });
    mockExecuteDeposit.mockResolvedValueOnce({
      transfer: { id: 'tx-dep-miden', midenTxId: 'pred-tx/99' }
    });

    render(<PredictionsDeposit />);
    fireEvent.change(screen.getByTestId('predictions-deposit-amount'), { target: { value: '50' } });
    const submit = screen.getByTestId('predictions-deposit-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() => expect(mockSyncTransfers).toHaveBeenCalledWith('mid1acct', 11));
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('/generating-transaction/pred-tx%2F99', HistoryAction.Replace);
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
  });

  it('submits PredictionsWithdraw with passkey platformCredential in extension sidePanel', async () => {
    const platformCredential = { credentialId: 'AQIDBA', prfSecret: 'B'.repeat(43) };
    mockHasHardwareProtector = false;
    jest.mocked(isExtension).mockReturnValue(true);
    jest.mocked(getPlatformUnlockSupport).mockResolvedValue(true);
    jest.mocked(getPlatformCredential).mockResolvedValue(platformCredential);
    mockPlatformUnlock = jest.fn(async () => ({
      action: 'state',
      state: {
        available: true,
        hasPassword: true,
        credential: { credentialId: 'AQIDBA', prfSalt: 'A'.repeat(43), backupEligible: true }
      }
    }));
    render(
      <AppEnvProvider windowType={WindowType.SidePanel}>
        <PredictionsWithdraw />
      </AppEnvProvider>
    );
    fireEvent.change(screen.getByTestId('predictions-withdraw-amount'), { target: { value: '25' } });
    const submit = screen.getByTestId('predictions-withdraw-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    const passkeyBtn = await screen.findByTestId('predictions-withdraw-passkey-confirm');
    await act(async () => {
      fireEvent.click(passkeyBtn);
    });
    expect(getPlatformCredential).toHaveBeenCalledWith('AQIDBA', 'A'.repeat(43), expect.any(AbortSignal));
    await waitFor(() =>
      expect(mockExecuteWithdraw).toHaveBeenCalledWith(
        expect.objectContaining({
          amountUsd: '25',
          platformCredential
        })
      )
    );
  });
});
