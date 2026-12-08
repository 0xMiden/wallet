import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { computeMaxBuyShares, computeOrderReservationUsd, computeOutcomeMarketLimitCap } from 'lib/predictions/math';
import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { PredictionsOrderEntry } from '../PredictionsOrderEntry';

let mockOrderSearch = '?side=0&action=buy';
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { resolvedLanguage: 'en' } })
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
const mockVenueClient = {
  fetchMergedOrderBook: mockFetchMergedOrderBook,
  placeOrder: mockPlaceOrder,
  approveBuilderFee: mockApproveBuilderFee,
  getWsConnection: () => ({
    subscribeOutcomeBook: () => () => {},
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

let mockRuntime = {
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
    mockRuntime = { ...mockRuntime, closeOnly: false, predictionsConfig: BASE_RUNTIME_CONFIG };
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
});
