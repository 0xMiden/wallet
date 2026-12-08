import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { PredictionsHomeStrip } from '../PredictionsHomeStrip';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));

let mockAvail = {
  configResolved: true,
  tradeAvailable: true,
  closeOnly: false,
  canOpenPredictions: true
};
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => mockAvail
}));

describe('PredictionsHomeStrip', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAvail = {
      configResolved: true,
      tradeAvailable: true,
      closeOnly: false,
      canOpenPredictions: true
    };
    act(() => {
      usePredictionsStore.setState({
        loaded: false,
        exposureChecking: false,
        hasAnyExposure: false,
        hasActiveTransfers: false,
        totalExposureUsd: 0,
        burnerSnapshots: {}
      });
    });
  });

  it('never flashes $0.00 on portfolio strip when exposure exists before snapshot load and renders skeleton', () => {
    act(() => {
      usePredictionsStore.setState({
        loaded: false,
        exposureChecking: true,
        hasAnyExposure: true
      });
    });

    render(<PredictionsHomeStrip variant="portfolio" />);
    expect(screen.getByTestId('predictions-home-strip-skeleton')).toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
  });

  it('renders exposure total + P&L and navigates on click', () => {
    act(() => {
      usePredictionsStore.setState({
        loaded: true,
        exposureChecking: false,
        hasAnyExposure: true,
        totalExposureUsd: 142.5,
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '50',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '92.5',
            clearinghouse: null,
            spotBalances: [],
            openOrders: [],
            updatedAt: 1,
            holdings: [
              {
                outcomeId: 101,
                side: 0,
                encoding: 1010,
                balanceCoin: '+1010',
                coin: '#1010',
                assetId: 100_001_010,
                shares: '100',
                holdShares: '0',
                availableShares: '100',
                markPx: '0.925',
                entryNtlUsd: '70',
                marketValueUsd: '92.5'
              }
            ]
          }
        }
      });
    });

    render(<PredictionsHomeStrip variant="portfolio" />);
    const strip = screen.getByTestId('predictions-home-strip');
    expect(strip).toHaveTextContent('$142.50');
    expect(strip).toHaveTextContent('+$22.50');
    fireEvent.click(strip);
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('shows compact discovery row only when unexposed & tradeAvailable', () => {
    render(<PredictionsHomeStrip variant="discovery" />);
    const card = screen.getByTestId('predictions-discovery-strip');
    fireEvent.click(card);
    expect(navigate).toHaveBeenCalledWith('/predictions');

    act(() => {
      usePredictionsStore.setState({ hasAnyExposure: true, loaded: true });
    });
    const { container } = render(<PredictionsHomeStrip variant="discovery" />);
    expect(container).toBeEmptyDOMElement();
  });
});
