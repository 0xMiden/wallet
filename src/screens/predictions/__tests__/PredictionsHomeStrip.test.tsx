import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

import { PredictionsHomeStrip } from '../PredictionsHomeStrip';

jest.mock('webextension-polyfill', () =>
  jest.requireActual('../../../../test/fixtures/predictions-screen-storage').makePredictionsScreenBrowserMock()
);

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

    render(<PredictionsHomeStrip />);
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

    render(<PredictionsHomeStrip />);
    const strip = screen.getByTestId('predictions-home-strip');
    expect(strip).toHaveTextContent('$142.50');
    expect(strip).toHaveTextContent('+$22.50');
    fireEvent.click(strip);
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  afterEach(() => {
    delete window.sidebarWarmStrips;
  });

  it('keeps Predictions visible from warm sidebar snapshot on reopen without skeleton or flash', () => {
    const prevWallet = useWalletStore.getState();
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-warm-pred' } as never
    });
    window.sidebarWarmStrips = {
      accountId: 'acct-warm-pred',
      networkName: 'testnet',
      strips: {
        predictions: {
          totalExposureUsd: 75.5,
          positionCount: 1,
          totalUnrealizedPnl: 10.5,
          hasCostBasis: true,
          closeOnly: false
        }
      }
    };
    act(() => {
      usePredictionsStore.setState({
        loaded: false,
        exposureChecking: true,
        hasAnyExposure: false,
        hasActiveTransfers: false,
        totalExposureUsd: 0,
        burnerSnapshots: {}
      });
    });

    try {
      const { rerender, unmount } = render(<PredictionsHomeStrip reveal />);
      expect(screen.getByTestId('predictions-home-strip')).toHaveTextContent('$75.50');
      expect(screen.queryByTestId('predictions-home-strip-skeleton')).not.toBeInTheDocument();

      act(() => {
        usePredictionsStore.setState({
          loaded: true,
          exposureChecking: true,
          hasAnyExposure: false,
          burnerSnapshots: {}
        });
      });
      rerender(<PredictionsHomeStrip reveal />);
      expect(screen.getByTestId('predictions-home-strip')).toHaveTextContent('$75.50');

      // Active transfers with loaded=false while checking, or partial burner snapshots during checking:
      // must keep warm strip visible without skeleton flicker or premature clear.
      act(() => {
        usePredictionsStore.setState({
          loaded: false,
          exposureChecking: true,
          hasActiveTransfers: true,
          hasAnyExposure: true,
          burnerSnapshots: {}
        });
      });
      rerender(<PredictionsHomeStrip reveal />);
      expect(screen.getByTestId('predictions-home-strip')).toHaveTextContent('$75.50');
      expect(screen.queryByTestId('predictions-home-strip-skeleton')).not.toBeInTheDocument();

      act(() => {
        usePredictionsStore.setState({
          loaded: true,
          exposureChecking: true,
          burners: [{ index: 0, address: '0x11' } as never, { index: 1, address: '0x22' } as never],
          hasAnyExposure: false,
          burnerSnapshots: {
            0: {
              burnerIndex: 0,
              address: '0x11',
              userRole: 'user',
              activated: false,
              spotUsdcUsd: '0',
              perpWithdrawableUsd: '0',
              perpAccountValueUsd: '0',
              outcomeSharesValueUsd: '0',
              clearinghouse: null,
              spotBalances: [],
              openOrders: [],
              holdings: [],
              updatedAt: 1
            }
          }
        });
      });
      rerender(<PredictionsHomeStrip reveal />);
      expect(screen.getByTestId('predictions-home-strip')).toHaveTextContent('$75.50');
      expect(screen.queryByTestId('predictions-home-strip-skeleton')).not.toBeInTheDocument();

      act(() => {
        usePredictionsStore.setState({
          loaded: true,
          exposureChecking: false,
          hasActiveTransfers: false,
          burners: [],
          hasAnyExposure: false,
          burnerSnapshots: {}
        });
      });
      rerender(<PredictionsHomeStrip reveal />);
      expect(screen.queryByTestId('predictions-home-strip')).not.toBeInTheDocument();
      expect(window.sidebarWarmStrips).toBeUndefined();
      unmount();
    } finally {
      act(() => {
        useWalletStore.setState({ status: prevWallet.status, currentAccount: prevWallet.currentAccount });
      });
    }
  });

  it('handles closeOnly badge, plural positions, zero positions, negative PnL, and active transfers before load', () => {
    // Active transfers while !loaded triggers skeleton even without exposure
    act(() => {
      usePredictionsStore.setState({
        loaded: false,
        exposureChecking: false,
        hasAnyExposure: false,
        hasActiveTransfers: true
      });
    });
    const { rerender } = render(<PredictionsHomeStrip />);
    expect(screen.getByTestId('predictions-home-strip-skeleton')).toBeInTheDocument();

    // Unavailable & no transfers/exposure returns null
    mockAvail = { ...mockAvail, canOpenPredictions: false };
    act(() => {
      usePredictionsStore.setState({ hasActiveTransfers: false });
    });
    rerender(<PredictionsHomeStrip />);
    expect(screen.queryByTestId('predictions-home-strip-skeleton')).not.toBeInTheDocument();

    // CloseOnly + 2 holdings + net negative PnL
    mockAvail = { configResolved: true, tradeAvailable: false, closeOnly: true, canOpenPredictions: true };
    act(() => {
      usePredictionsStore.setState({
        loaded: true,
        hasAnyExposure: true,
        totalExposureUsd: 80,
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '50',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '30',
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
                shares: '50',
                holdShares: '0',
                availableShares: '50',
                markPx: '0.4',
                entryNtlUsd: '35',
                marketValueUsd: '20'
              },
              {
                outcomeId: 102,
                side: 1,
                encoding: 1021,
                balanceCoin: '+1021',
                coin: '#1021',
                assetId: 100_001_021,
                shares: '25',
                holdShares: '0',
                availableShares: '25',
                markPx: '0.4',
                entryNtlUsd: '15',
                marketValueUsd: '10'
              }
            ]
          }
        }
      });
    });
    rerender(<PredictionsHomeStrip reveal />);
    expect(screen.getByText('predictionsCloseOnlyBadge')).toBeInTheDocument();
    expect(screen.getByText('predictionsPositionsCount')).toBeInTheDocument();
    expect(screen.getByText('-$20.00')).toBeInTheDocument();

    // Rounds exposure DOWN ($80.009 -> $80.00) and preserves sub-cent signed P&L (-0.001 -> -$0.0010)
    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            ...snap,
            spotUsdcUsd: '50.009',
            outcomeSharesValueUsd: '30',
            holdings: [{ ...snap.holdings[0]!, entryNtlUsd: '20.001', marketValueUsd: '20' }]
          }
        }
      });
    });
    rerender(<PredictionsHomeStrip reveal />);
    expect(screen.getByText('$80.00')).toBeInTheDocument();
    expect(screen.getByText('-$0.0010')).toBeInTheDocument();
  });
});
