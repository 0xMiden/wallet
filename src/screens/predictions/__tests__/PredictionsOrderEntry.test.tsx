import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { computeMaxBuyShares, computeOrderReservationUsd, computeOutcomeMarketLimitCap } from 'lib/predictions/math';
import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { PredictionsOrderEntry } from '../PredictionsOrderEntry';

let mockSearch = '?side=0&action=buy';
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { resolvedLanguage: 'en' } })
}));
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  goBack: jest.fn(),
  useLocation: () => ({ pathname: '/predictions/trade/101', search: mockSearch })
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
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
const mockVenueClient = {
  fetchMergedOrderBook: jest.fn().mockResolvedValue({
    outcomeId: 101,
    yesCoin: '#1010',
    time: 1,
    yesBids: [{ px: '0.58', sz: '50', n: 1 }],
    yesAsks: [{ px: '0.6', sz: '200', n: 2 }],
    noBids: [{ px: '0.4', sz: '200', n: 2 }],
    noAsks: [{ px: '0.42', sz: '50', n: 1 }]
  }),
  placeOrder: mockPlaceOrder,
  approveBuilderFee: jest.fn().mockResolvedValue(undefined),
  getWsConnection: () => ({
    subscribeOutcomeBook: () => () => {},
    reset: jest.fn()
  })
};

let mockRuntime = {
  closeOnly: false,
  predictionsConfig: {
    venue: 'hyperliquid-hip4' as const,
    apiUrl: 'https://api.example',
    wsBaseUrl: 'wss://ws.example',
    isTestnet: true,
    platforms: { ios: true, android: true, extension: true, desktop: true },
    maxBuilderFeeBps: 10,
    builderAddress: '0x2222222222222222222222222222222222222222' as const,
    minOrderNotionalUsd: 1,
    termsVersion: '1'
  },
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
    mockSearch = '?side=0&action=buy';
    mockRuntime = { ...mockRuntime, closeOnly: false };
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

  it('locks Close-Only mode to Sell with null builder fee even for buy query', async () => {
    mockRuntime = { ...mockRuntime, closeOnly: true };
    render(<PredictionsOrderEntry outcomeId={101} />);

    fireEvent.click(screen.getByTestId('predictions-max-shares-btn'));
    expect(screen.getByTestId('predictions-shares-input')).toHaveValue(30);

    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(mockPlaceOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        isBuy: false,
        shares: '30',
        closeOnly: true,
        builder: null
      })
    );
  });
});
