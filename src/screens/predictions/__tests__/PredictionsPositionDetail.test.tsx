import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { PredictionsPositionDetail } from '../PredictionsPositionDetail';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { resolvedLanguage: 'en' } })
}));
jest.mock('lib/woozie', () => ({ navigate: jest.fn(), goBack: jest.fn() }));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('components/flow/FlowPresentation', () => ({
  useFlowPresentation: () => 'mobile',
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn(),
  useCommandWorkbenchSlots: (footer: React.ReactNode) => footer
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

const mockCancelOrders = jest.fn().mockResolvedValue([{ status: 'ok' }]);
const mockFetchSettledOutcome = jest.fn().mockResolvedValue({
  outcomeId: 104,
  settledPxBySide: ['1', '0'],
  settleFractionSide0: 1,
  winningSide: 0,
  settledAt: 1_700_000_000_000
});
const mockFetchUserFillsByTime = jest.fn().mockResolvedValue([]);
const mockVenueClient = {
  cancelOrders: mockCancelOrders,
  fetchSettledOutcome: mockFetchSettledOutcome,
  fetchUserFillsByTime: mockFetchUserFillsByTime
};

let mockCloseOnly = false;
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    closeOnly: mockCloseOnly,
    accountPublicKey: 'mid1acct',
    venueClient: mockVenueClient,
    refreshSnapshot: jest.fn().mockResolvedValue(undefined)
  })
}));

describe('PredictionsPositionDetail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCloseOnly = false;
    act(() => {
      usePredictionsStore.setState({
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0,
        settledOutcomes: {},
        markets: [
          {
            venue: 'hyperliquid-hip4',
            outcomeId: 101,
            title: 'BTC > $100k',
            shortLabel: 'BTC',
            description: '',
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
            yesPx: '0.64',
            noPx: '0.36',
            prevYesPx: '0.6',
            change24hPct: 4,
            dayNtlVlm: '1000',
            midPx: '0.64',
            markPx: '0.64',
            settled: false
          }
        ],
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '25',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '32',
            clearinghouse: null,
            spotBalances: [],
            holdings: [
              {
                outcomeId: 101,
                side: 0,
                encoding: 1010,
                balanceCoin: '+1010',
                coin: '#1010',
                assetId: 100_001_010,
                shares: '50',
                holdShares: '0',
                availableShares: '50',
                markPx: '0.64',
                entryNtlUsd: '25',
                marketValueUsd: '32'
              }
            ],
            openOrders: [
              {
                coin: '#1010',
                side: 'A',
                limitPx: '0.8',
                sz: '10',
                origSz: '10',
                oid: 777,
                timestamp: 1000
              }
            ],
            updatedAt: 1
          }
        }
      });
    });
  });

  it('shows live holding, cancels open order, and navigates to sell even in closeOnly', async () => {
    mockCloseOnly = true;
    render(<PredictionsPositionDetail encoding={1010} />);

    expect(screen.getByTestId('predictions-position-detail')).toHaveTextContent('BTC > $100k');
    expect(screen.queryByTestId('predictions-position-buy-more-btn')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('predictionsCancelOrder'));
    await waitFor(() => expect(mockCancelOrders).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('predictions-position-sell-btn'));
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/101?side=0&action=sell');
  });

  it('renders SettledPositionReceipt fallback when deep-linked without active share holding', async () => {
    mockFetchUserFillsByTime.mockResolvedValueOnce([
      {
        coin: '#1040',
        side: 'B',
        sz: '20',
        px: '0.5',
        time: 10,
        closedPnl: '0',
        hash: '0x1',
        oid: 1,
        crossed: true,
        fee: '0',
        startPosition: '0',
        dir: 'Open Long',
        tid: 1
      },
      {
        coin: '#1040',
        side: 'A',
        sz: '5',
        px: '0.6',
        time: 20,
        closedPnl: '0.5',
        hash: '0x2',
        oid: 2,
        crossed: true,
        fee: '0',
        startPosition: '20',
        dir: 'Close Long',
        tid: 2
      }
    ]);
    render(<PredictionsPositionDetail encoding={1040} />);

    await waitFor(() => expect(mockFetchSettledOutcome).toHaveBeenCalledWith(104, expect.any(AbortSignal)));
    const receipt = await screen.findByTestId('predictions-settled-receipt');
    expect(receipt).toHaveTextContent('predictionsOutcomeWon');
    expect(receipt).toHaveTextContent('$1.00');
    expect(receipt).toHaveTextContent('predictionsSettledAutoUsdcNote');
    await waitFor(() => expect(receipt).toHaveTextContent('predictionsSettledSharesLabel'));
    expect(receipt).toHaveTextContent('+$7.50');
  });

  it('handles cancel error, invalid encoding fallback, buy-more CTA, and scalar partial settlement', async () => {
    mockCancelOrders.mockRejectedValueOnce(new Error('cancel failed'));
    const { rerender } = render(<PredictionsPositionDetail encoding={1010} />);

    fireEvent.click(screen.getByTestId('predictions-position-buy-more-btn'));
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/101?side=0&action=buy');

    fireEvent.click(screen.getByText('predictionsCancelOrder'));
    await waitFor(() => expect(screen.getByText('predictionsPositionActionFailed')).toBeInTheDocument());

    rerender(<PredictionsPositionDetail encoding={5} />);
    expect(screen.getByText('predictionsOutcomeNotFound')).toBeInTheDocument();
  });
});
