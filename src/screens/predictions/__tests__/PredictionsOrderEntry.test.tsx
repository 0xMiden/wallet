import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { computeMaxBuyShares, computeOrderReservationUsd, computeOutcomeMarketLimitCap } from 'lib/predictions/math';
import { usePredictionsStore } from 'lib/predictions/store';
import { useRewardsStore } from 'lib/rewards/store';
import { navigate } from 'lib/woozie';

import { PredictionsOrderEntry } from '../PredictionsOrderEntry';

let mockOrderSearch = '?side=0&action=buy';
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, unknown>) =>
      vars && ('needed' in vars || 'available' in vars || 'amount' in vars) ? `${k}:${JSON.stringify(vars)}` : k,
    i18n: { resolvedLanguage: 'en' }
  })
}));
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  goBack: jest.fn(),
  useLocation: () => ({ pathname: '/predictions/trade/101', search: mockOrderSearch })
}));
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
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockPlaceOrder = jest.fn().mockResolvedValue({ status: 'ok' });
const mockApproveBuilderFee = jest.fn().mockResolvedValue(undefined);
const mockFetchMergedOrderBook = jest.fn().mockResolvedValue({
  outcomeId: 101,
  yesCoin: '#1010',
  time: 1,
  yesBids: [{ px: '0.58', sz: '50', n: 1 }],
  yesAsks: [{ px: '0.6', sz: '200', n: 2 }],
  noBids: [{ px: '0.4', sz: '200', n: 2 }],
  noAsks: [{ px: '0.42', sz: '50', n: 1 }]
});
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
const mockUnsubOrderBook = jest.fn();
const mockSubscribeOutcomeBook = jest.fn(() => mockUnsubOrderBook);
const mockVenueClient = {
  fetchMergedOrderBook: mockFetchMergedOrderBook,
  placeOrder: mockPlaceOrder,
  approveBuilderFee: mockApproveBuilderFee,
  getWsConnection: () => ({
    subscribeOutcomeBook: mockSubscribeOutcomeBook,
    reset: jest.fn()
  })
};

const BASE_RUNTIME_CONFIG = {
  venue: 'hyperliquid-hip4' as const,
  apiUrl: 'https://api.example',
  wsBaseUrl: 'wss://ws.example',
  isTestnet: true,
  platforms: { ios: true, android: true, extension: true, desktop: true },
  maxBuilderFeeBps: 10,
  builderAddress: '0x2222222222222222222222222222222222222222' as const,
  minOrderNotionalUsd: 10,
  termsVersion: '1'
};

let mockRuntime: any = {
  closeOnly: false,
  predictionsConfig: BASE_RUNTIME_CONFIG,
  accountPublicKey: 'mid1acct',
  venueClient: mockVenueClient,
  refreshSnapshot: mockRefreshSnapshot
};
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => mockRuntime
}));

describe('PredictionsOrderEntry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockOrderSearch = '?side=0&action=buy';
    mockRuntime = {
      closeOnly: false,
      predictionsConfig: BASE_RUNTIME_CONFIG,
      accountPublicKey: 'mid1acct',
      venueClient: mockVenueClient,
      refreshSnapshot: mockRefreshSnapshot
    };
    mockFetchMergedOrderBook.mockResolvedValue({
      outcomeId: 101,
      yesCoin: '#1010',
      time: 1,
      yesBids: [{ px: '0.58', sz: '50', n: 1 }],
      yesAsks: [{ px: '0.6', sz: '200', n: 2 }],
      noBids: [{ px: '0.4', sz: '200', n: 2 }],
      noAsks: [{ px: '0.42', sz: '50', n: 1 }]
    });
    act(() => {
      usePredictionsStore.setState({
        acceptedTermsVersion: '1',
        slippageBps: 500,
        builderFeeConsentedBps: 10,
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0,
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '50',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }],
            holdings: [
              {
                outcomeId: 101,
                side: 0,
                encoding: 1010,
                balanceCoin: '+1010',
                coin: '#1010',
                assetId: 100_001_010,
                shares: '30',
                holdShares: '0',
                availableShares: '30',
                markPx: '0.6',
                marketValueUsd: '18'
              }
            ],
            openOrders: [],
            updatedAt: 1
          }
        },
        markets: [
          {
            venue: 'hyperliquid-hip4',
            outcomeId: 101,
            title: 'Will ETH stay above $4k?',
            shortLabel: 'ETH > $4k',
            description: 'Binary',
            category: 'crypto',
            sideSpecs: [
              {
                side: 0,
                label: 'Yes',
                shortLabel: 'Yes',
                encoding: 1010,
                coin: '#1010',
                balanceCoin: '+1010',
                assetId: 100_001_010
              },
              {
                side: 1,
                label: 'No',
                shortLabel: 'No',
                encoding: 1011,
                coin: '#1011',
                balanceCoin: '+1011',
                assetId: 100_001_011
              }
            ],
            yesPx: '0.6',
            noPx: '0.4',
            prevYesPx: '0.55',
            change24hPct: 5,
            dayNtlVlm: '100000',
            midPx: '0.6',
            markPx: '0.6',
            settled: false
          }
        ],
        orderBooks: {}
      });
    });
  });

  it('computes Spot-reservation-accurate Max shares (with slippage cap + builder fee) and submits cleanly', async () => {
    render(<PredictionsOrderEntry outcomeId={101} />);

    fireEvent.click(screen.getByTestId('predictions-max-shares-btn'));

    const capPx = computeOutcomeMarketLimitCap('0.6', true, 500);
    const expectedMax = computeMaxBuyShares('50', capPx, 10);
    expect(computeOrderReservationUsd(expectedMax, capPx, 10).lte(50)).toBe(true);
    expect(screen.getByTestId('predictions-shares-input')).toHaveValue(expectedMax);

    const submit = screen.getByTestId('predictions-order-submit');
    expect(submit).toBeEnabled();
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(mockPlaceOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        outcomeId: 101,
        side: 0,
        isBuy: true,
        shares: String(expectedMax),
        closeOnly: false
      })
    );
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('locks Close-Only mode to Sell with null builder fee even for sub-$10 exits', async () => {
    mockRuntime = { ...mockRuntime, closeOnly: true };
    render(<PredictionsOrderEntry outcomeId={101} />);

    fireEvent.click(screen.getByText('25%'));
    expect(screen.getByTestId('predictions-shares-input')).toHaveValue(7);

    // 7 shares * $0.58 = $4.06 < $10 minNotionalUsd, yet Close-Only sell MUST stay enabled!
    expect(screen.getByTestId('predictions-order-submit')).toBeEnabled();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(mockPlaceOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        isBuy: false,
        shares: '7',
        closeOnly: true,
        builder: null
      })
    );
  });

  it('enforces $10 min notional on buys, restores initialPx across side toggles, approves builder fee, and localizes errors', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.64';
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    render(<PredictionsOrderEntry outcomeId={101} />);

    // 10 * $0.60 = $6 < $10 -> blocks buy with min notional error
    expect(screen.getByText('predictionsBelowMinNotionalError')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-order-submit')).toBeDisabled();

    // Limit mode starts at initialPx 64¢, switches to No (40¢), and restores 64¢ on Yes toggle back
    const priceInput = screen.getByTestId('predictions-limit-price-input');
    expect(priceInput).toHaveValue(64);
    fireEvent.click(screen.getByTestId('predictions-side-no'));
    await waitFor(() => expect(priceInput).toHaveValue(40));
    fireEvent.click(screen.getByTestId('predictions-side-yes'));
    await waitFor(() => expect(priceInput).toHaveValue(64));

    // Manual edit persists across side toggles
    fireEvent.change(priceInput, { target: { value: '67' } });
    fireEvent.click(screen.getByTestId('predictions-side-no'));
    await waitFor(() => expect(priceInput).toHaveValue(40));
    fireEvent.click(screen.getByTestId('predictions-side-yes'));
    await waitFor(() => expect(priceInput).toHaveValue(67));

    // Select 25 shares * 67¢ = $16.75 -> approves builder fee first, then places order & localizes error on rejection
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
    mockPlaceOrder.mockRejectedValueOnce(new Error('HTTP 504 gateway timeout (raw English failure)'));
    const submit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('predictionsOrderSubmitFailed')).toBeInTheDocument());
    expect(screen.queryByText(/raw English failure/)).not.toBeInTheDocument();
  });

  it('blocks market order when order book is empty', async () => {
    mockFetchMergedOrderBook.mockResolvedValueOnce({
      outcomeId: 101,
      yesCoin: '#1010',
      time: 1,
      yesBids: [],
      yesAsks: [],
      noBids: [],
      noAsks: []
    });
    render(<PredictionsOrderEntry outcomeId={101} />);
    await waitFor(() => expect(screen.getByText('predictionsEmptyBookTitle')).toBeInTheDocument());
    expect(screen.getByTestId('predictions-order-submit')).toBeDisabled();
  });

  it('rounds needed reservation UP and available cash DOWN across sub-cent insufficient-balance boundaries', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.50';
    mockRuntime = {
      ...mockRuntime,
      predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 1 }
    };
    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        slippageBps: 0,
        burnerSnapshots: {
          0: { ...snap, spotUsdcUsd: '9.999', spotUsdcAvailableUsd: '9.999' }
        }
      });
    });

    render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });

    await waitFor(() => expect(screen.getByText('predictionsInsufficientSpotTitle')).toBeInTheDocument());
    expect(screen.getByText(/"needed":"\$10\.01"/)).toBeInTheDocument();
    expect(screen.getByText(/"available":"\$9\.99"/)).toBeInTheDocument();
    expect(screen.getByText(/"amount":"\$9\.99"/)).toBeInTheDocument();
    expect(screen.getByText('$10.01')).toBeInTheDocument();
  });

  it('clamps extreme initialPx bounds, locks same-tick double submit, isolates post-commit refresh errors, and aborts stale account-switch/unmount writes', async () => {
    // Low & high sub-cent initialPx clamp cleanly to [1, 99] on initial mount
    mockOrderSearch = '?side=0&action=buy&px=0.004';
    const lowView = render(<PredictionsOrderEntry outcomeId={101} />);
    expect(screen.getByTestId('predictions-limit-price-input')).toHaveValue(1);
    expect(screen.queryByText('predictionsInvalidLimitPrice')).not.toBeInTheDocument();
    lowView.unmount();

    mockOrderSearch = '?side=0&action=buy&px=0.996';
    const highView = render(<PredictionsOrderEntry outcomeId={101} />);
    expect(screen.getByTestId('predictions-limit-price-input')).toHaveValue(99);
    expect(screen.queryByText('predictionsInvalidLimitPrice')).not.toBeInTheDocument();
    highView.unmount();

    // Synchronous double detail-0 clicks on SwipeToConfirm submit once + isolate refreshSnapshot rejection
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    let resolvePlace!: (res: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlace = resolve;
        })
    );
    mockRefreshSnapshot.mockRejectedValueOnce(new Error('snapshot down'));

    const submitView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });
    fireEvent.click(submit, { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePlace({ status: 'ok' });
      await Promise.resolve();
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    expect(screen.queryByText('predictionsOrderSubmitFailed')).not.toBeInTheDocument();
    submitView.unmount();

    // Switching accountPublicKey mid-flight while approveBuilderFee is pending blocks builder consent/placeOrder writes
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    let resolveApprove!: () => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveApprove = resolve;
        })
    );
    const switchView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit2 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit2).toBeEnabled());
    fireEvent.click(submit2, { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1other' };
    switchView.rerender(<PredictionsOrderEntry outcomeId={101} />);
    await act(async () => {
      resolveApprove();
      await Promise.resolve();
    });
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    switchView.unmount();

    // Unmounting while placeOrder is pending skips refreshSnapshot and navigate
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 10 });
    });
    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1acct' };
    let resolveUnmountPlace!: (res: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveUnmountPlace = resolve;
        })
    );
    const unmountView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit3 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit3).toBeEnabled());
    fireEvent.click(submit3, { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    unmountView.unmount();

    await act(async () => {
      resolveUnmountPlace({ status: 'ok' });
      await Promise.resolve();
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    // Switching activeBurner while approveBuilderFee is pending blocks builder consent, placeOrder, refreshSnapshot, and navigate
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState(prev => ({
        ...prev,
        burners: [
          { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
          { index: 1, address: '0x3333333333333333333333333333333333333333', alias: 'Alt', createdAt: 2 }
        ],
        activeBurnerIndex: 0,
        burnerSnapshots: {
          ...prev.burnerSnapshots,
          1: {
            ...prev.burnerSnapshots[0]!,
            burnerIndex: 1,
            address: '0x3333333333333333333333333333333333333333'
          }
        },
        builderFeeConsentedBps: 0,
        builderFeeConsentedByAddress: {}
      }));
    });
    let resolveBurnerApprove!: () => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveBurnerApprove = resolve;
        })
    );
    const burnerApproveView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit4 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit4).toBeEnabled());
    fireEvent.click(submit4, { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });
    await act(async () => {
      resolveBurnerApprove();
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    burnerApproveView.unmount();

    // Switching activeBurner while placeOrder is pending skips refreshSnapshot and navigate
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 0, builderFeeConsentedBps: 10 });
    });
    let resolveBurnerPlace!: (res: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveBurnerPlace = resolve;
        })
    );
    const burnerPlaceView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit5 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit5).toBeEnabled());
    fireEvent.click(submit5, { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });
    await act(async () => {
      resolveBurnerPlace({ status: 'ok' });
      await Promise.resolve();
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    burnerPlaceView.unmount();

    // Switching activeBurner while refreshSnapshot is pending suppresses navigate, and rejection while stale suppresses error UI
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 0, builderFeeConsentedBps: 10 });
    });
    let resolveBurnerRefresh!: () => void;
    mockRefreshSnapshot.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveBurnerRefresh = resolve;
        })
    );
    const burnerRefreshView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit6 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit6).toBeEnabled());
    fireEvent.click(submit6, { detail: 0 });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledTimes(1));
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });
    await act(async () => {
      resolveBurnerRefresh();
      await Promise.resolve();
    });
    expect(navigate).not.toHaveBeenCalled();
    burnerRefreshView.unmount();

    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({
        activeBurnerIndex: 0,
        builderFeeConsentedBps: 0,
        builderFeeConsentedByAddress: {}
      });
    });
    let rejectBurnerApprove!: (err: Error) => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectBurnerApprove = reject;
        })
    );
    const burnerErrView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit7 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit7).toBeEnabled());
    fireEvent.click(submit7, { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });
    await act(async () => {
      rejectBurnerApprove(new Error('network blip'));
      await Promise.resolve();
    });
    expect(screen.queryByText('predictionsOrderSubmitFailed')).toBeNull();
    burnerErrView.unmount();
  });

  it.each([false, true])('invalidates pending builder approval on deactivation (resumed: %s)', async resume => {
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    let resolveApprove!: () => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveApprove = resolve;
        })
    );
    const page = (active: boolean) => (
      <PageActiveContext.Provider value={active}>
        <PredictionsOrderEntry outcomeId={101} />
      </PageActiveContext.Provider>
    );
    const { rerender } = render(page(true));
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

    rerender(page(false));
    if (resume) rerender(page(true));
    await act(async () => {
      resolveApprove();
    });

    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('unsubscribes L2 orderBook WS on pageActive=false and re-fetches plus re-subscribes on resume (F33)', async () => {
    const { rerender, unmount } = render(
      <PageActiveContext.Provider value={true}>
        <PredictionsOrderEntry outcomeId={101} />
      </PageActiveContext.Provider>
    );

    await waitFor(() => expect(mockFetchMergedOrderBook).toHaveBeenCalledTimes(1));
    expect(mockSubscribeOutcomeBook).toHaveBeenCalledTimes(1);
    expect(mockUnsubOrderBook).not.toHaveBeenCalled();

    rerender(
      <PageActiveContext.Provider value={false}>
        <PredictionsOrderEntry outcomeId={101} />
      </PageActiveContext.Provider>
    );
    expect(mockUnsubOrderBook).toHaveBeenCalledTimes(1);

    rerender(
      <PageActiveContext.Provider value={true}>
        <PredictionsOrderEntry outcomeId={101} />
      </PageActiveContext.Provider>
    );
    await waitFor(() => expect(mockFetchMergedOrderBook).toHaveBeenCalledTimes(2));
    expect(mockSubscribeOutcomeBook).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('approves ceiling fee while passing seasonal discounted fee on buy, hides pill on sell & maxBuilderFeeBps=0', async () => {
    const prevConfig = mockRuntime.predictionsConfig;
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    try {
      // 1. maxBuilderFeeBps = 0 hides fee pill completely
      mockRuntime = { ...mockRuntime, predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 0 } };
      act(() => {
        useRewardsStore.setState({
          state: { feeTierId: 'gold', tierId: 'gold' } as any,
          eligibility: { isMainnet: true } as any
        });
      });
      const vZero = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.queryByTestId('predictions-fee-tier-pill')).not.toBeInTheDocument();
      vZero.unmount();

      // 1b. maxBuilderFeeBps > 0 WITHOUT builderAddress hides fee pill & omits builder
      mockRuntime = {
        ...mockRuntime,
        predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 5, builderAddress: undefined }
      };
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();
      (navigate as jest.Mock).mockClear();

      const vNoAddr = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.queryByTestId('predictions-fee-tier-pill')).not.toBeInTheDocument();
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          isBuy: true,
          builder: null
        })
      );
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      vNoAddr.unmount();

      // 2. maxBuilderFeeBps = 10 + Gold (-60%) -> approves ceiling 10 bps, submits effective 4 bps, shows pill
      mockRuntime = { ...mockRuntime, predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 10 } };
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();

      const vGold = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.getByTestId('predictions-fee-tier-pill')).toHaveTextContent('-60%');
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() =>
        expect(mockApproveBuilderFee).toHaveBeenCalledWith(
          'testnet',
          'mid1acct',
          0,
          expect.any(String),
          BASE_RUNTIME_CONFIG.builderAddress,
          10
        )
      );
      await waitFor(() =>
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({
            isBuy: true,
            builder: { address: BASE_RUNTIME_CONFIG.builderAddress, feeBps: 4 }
          })
        )
      );
      vGold.unmount();

      // 3. action === 'sell' hides fee pill and omits builder cleanly
      mockOrderSearch = '?side=0&action=sell&px=0.60';
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();
      (navigate as jest.Mock).mockClear();

      const vSell = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.queryByTestId('predictions-fee-tier-pill')).not.toBeInTheDocument();
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          isBuy: false,
          closeOnly: false,
          builder: null
        })
      );
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      vSell.unmount();

      // 4. Obsidian with obsidianOmitsBuilder omits builder AND skips approveBuilderFee on unconsented burner
      mockOrderSearch = '?side=0&action=buy';
      mockRuntime.snapshot = { config: { rewards: { enabled: true, obsidianOmitsBuilder: true } } };
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
        useRewardsStore.setState({
          state: { feeTierId: 'obsidian', tierId: 'obsidian' } as any,
          eligibility: { isMainnet: true } as any
        });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();

      const vObs = render(<PredictionsOrderEntry outcomeId={101} />);
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() =>
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({
            isBuy: true,
            builder: null
          })
        )
      );
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      vObs.unmount();
    } finally {
      delete mockRuntime.snapshot;
      mockRuntime = { ...mockRuntime, predictionsConfig: prevConfig };
      useRewardsStore.getState().resetMemory();
    }
  });

  const renderPredictionsPage = (active: boolean) => (
    <PageActiveContext.Provider value={active}>
      <PredictionsOrderEntry outcomeId={101} />
    </PageActiveContext.Provider>
  );

  const armPredictionShares = async () => {
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    await waitFor(() => expect(screen.getByTestId('predictions-order-submit')).toBeEnabled());
  };

  it('dispatches no approval or order when the page is already inactive', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    render(renderPredictionsPage(false));
    await armPredictionShares();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    expect(mockApproveBuilderFee).not.toHaveBeenCalled();
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('passes the submission signal to the forced post-order refresh', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    render(<PredictionsOrderEntry outcomeId={101} />);
    await armPredictionShares();
    await act(async () => {
      fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0, expect.any(AbortSignal), { force: true }));
    expect(mockRefreshSnapshot.mock.calls.at(-1)?.[1].aborted).toBe(false);
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('stops consent, placement, refresh, navigation, and errors when approval is invalidated by page inactivity', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    let resolveApprove!: () => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveApprove = resolve;
        })
    );
    const { rerender } = render(renderPredictionsPage(true));
    await armPredictionShares();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
    rerender(renderPredictionsPage(false));
    rerender(renderPredictionsPage(true));
    await act(async () => {
      resolveApprove();
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsOrderSubmitFailed')).not.toBeInTheDocument();
  });

  it('keeps the next pre-placeOrder submission locked when an older approval settles', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    mockApproveBuilderFee
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveSecond = resolve;
          })
      );
    const { rerender } = render(renderPredictionsPage(true));
    await armPredictionShares();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

    rerender(renderPredictionsPage(false));
    rerender(renderPredictionsPage(true));
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsOrderSubmitFailed')).not.toBeInTheDocument();
    expect(screen.getByTestId('flow-spinner')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    expect(mockApproveBuilderFee).toHaveBeenCalledTimes(2);
    expect(mockPlaceOrder).not.toHaveBeenCalled();

    await act(async () => {
      resolveSecond();
    });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument());
  });

  it('holds a dispatched order across deactivation and lets the next owner submit after the venue responds', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    let resolvePlace!: (value: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlace = resolve;
        })
    );
    const { rerender } = render(renderPredictionsPage(true));
    await armPredictionShares();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));

    rerender(renderPredictionsPage(false));
    rerender(renderPredictionsPage(true));
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('flow-spinner')).toBeInTheDocument();

    await act(async () => {
      resolvePlace({ status: 'ok' });
      await Promise.resolve();
    });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsOrderSubmitFailed')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument());

    let resolveNext!: (value: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveNext = resolve;
        })
    );
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('flow-spinner')).toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(2);
    expect(mockApproveBuilderFee).not.toHaveBeenCalled();
    expect(screen.getByTestId('flow-spinner')).toBeInTheDocument();

    await act(async () => {
      resolveNext({ status: 'ok' });
    });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0, expect.any(AbortSignal), { force: true }));
    expect(navigate).toHaveBeenCalledWith('/predictions');
    await waitFor(() => expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument());
  });
});
