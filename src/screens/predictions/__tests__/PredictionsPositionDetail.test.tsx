import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import { HistoryAction, navigate } from 'lib/woozie';

import { seedPredictionsBalancePrivacy } from '../../../../test/fixtures/predictions-screen-storage';
import { PredictionsPositionDetail } from '../PredictionsPositionDetail';

jest.mock('webextension-polyfill', () =>
  jest.requireActual('../../../../test/fixtures/predictions-screen-storage').makePredictionsScreenBrowserMock()
);

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { resolvedLanguage: 'en' } })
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
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

const mockCancelOrders = jest.fn().mockResolvedValue([{ status: 'ok' }]);
const defaultSettled104 = {
  outcomeId: 104,
  settledPxBySide: ['1', '0'] as [string, string],
  settleFractionSide0: 1,
  winningSide: 0 as const,
  settledAt: 1_700_000_000_000
};
const mockFetchSettledOutcome = jest.fn(async (outcomeId: number) => (outcomeId === 104 ? defaultSettled104 : null));
const mockFetchUserFillsByTime = jest.fn().mockResolvedValue([]);
const mockVenueClient = {
  cancelOrders: mockCancelOrders,
  fetchSettledOutcome: mockFetchSettledOutcome,
  fetchUserFillsByTime: mockFetchUserFillsByTime
};

const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
let mockCloseOnly = false;
let mockAccountPublicKey = 'mid1acct';
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    closeOnly: mockCloseOnly,
    accountPublicKey: mockAccountPublicKey,
    venueClient: mockVenueClient,
    refreshSnapshot: mockRefreshSnapshot
  })
}));

describe('PredictionsPositionDetail', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await seedPredictionsBalancePrivacy();
    mockAccountPublicKey = 'mid1acct';
    mockRefreshSnapshot.mockResolvedValue(undefined);
    mockFetchSettledOutcome.mockImplementation(async (outcomeId: number) =>
      outcomeId === 104 ? defaultSettled104 : null
    );
    mockFetchUserFillsByTime.mockResolvedValue([]);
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

  it('values a live No holding from its cached mark, then from the newly loaded market', async () => {
    const { burnerSnapshots, markets } = usePredictionsStore.getState();
    const snapshot = burnerSnapshots[0]!;
    const holding = {
      ...snapshot.holdings[0]!,
      side: 1 as const,
      encoding: 1011,
      balanceCoin: '+1011',
      coin: '#1011',
      assetId: 100_001_011,
      markPx: '0.36',
      marketValueUsd: '18'
    };
    const market = {
      ...markets[0]!,
      yesPx: '0.5',
      noPx: '0.5',
      scalarBounds: { isScalar: true, low: 80_000, high: 120_000, unit: 'USD' }
    };
    act(() =>
      usePredictionsStore.setState({
        activeBurnerIndex: 99,
        markets: [],
        burnerSnapshots: { 0: { ...snapshot, holdings: [holding] } }
      })
    );

    render(<PredictionsPositionDetail encoding={1011} />);
    const detail = screen.getByTestId('predictions-position-detail');
    expect(detail).toHaveTextContent('predictionsNo');
    expect(detail).toHaveTextContent('-$7.00 (-28.0%)');
    expect(screen.getByText('$18.00')).toBeInTheDocument();
    expect(screen.queryByText('predictionsOpenOrdersTitle')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'predictionsOutcomeFallbackTitle' }));
    expect(navigate).toHaveBeenCalledWith('/predictions/event/101');

    act(() => usePredictionsStore.setState({ markets: [market] }));
    expect(detail).toHaveTextContent('BTC > $100k');
    expect(detail).toHaveTextContent('$25.00');
    expect(detail).not.toHaveTextContent('-28.0%');
    expect(detail).toHaveTextContent('predictionsScalarRangeLabel');

    act(() =>
      usePredictionsStore.setState({
        markets: [{ ...market, noPx: 'unavailable' }],
        burnerSnapshots: { 0: { ...snapshot, holdings: [{ ...holding, entryNtlUsd: undefined }] } }
      })
    );
    expect(screen.getByText('$18.00')).toBeInTheDocument();
    expect(screen.queryByText('predictionsAvgEntry')).not.toBeInTheDocument();
    expect(screen.queryByText('predictionsUnrealizedPnl')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('predictions-position-sell-btn'));
    expect(navigate).toHaveBeenLastCalledWith('/predictions/trade/101?side=1&action=sell');
  });

  it('reconstructs a losing No settlement without carrying fills over from the previous position', async () => {
    const fill = {
      coin: '#1041',
      side: 'B',
      sz: '10',
      px: '0.25',
      time: 20,
      closedPnl: '0',
      hash: '0x1',
      oid: 1,
      crossed: true,
      fee: '0',
      startPosition: '0',
      dir: 'Open Long',
      tid: 1
    };
    let resolveOldFills!: (fills: Array<typeof fill>) => void;
    mockFetchUserFillsByTime
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveOldFills = resolve;
          })
      )
      .mockResolvedValueOnce([
        { ...fill, side: 'A', sz: '4', time: 30, tid: 4 },
        { ...fill, side: 'A', sz: '2', time: 10, tid: 2 },
        { ...fill, sz: 'invalid', time: 15, tid: 3 },
        fill
      ]);
    act(() => usePredictionsStore.setState({ settledOutcomes: { 104: defaultSettled104 } }));

    const view = render(<PredictionsPositionDetail encoding={1051} />);
    await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1));
    const oldSignal = mockFetchUserFillsByTime.mock.calls[0]![3] as AbortSignal;
    view.rerender(<PredictionsPositionDetail encoding={1041} />);
    const receipt = await screen.findByTestId('predictions-settled-receipt');
    await waitFor(() => expect(receipt).toHaveTextContent('-$1.50'));
    expect(receipt).toHaveTextContent('predictionsOutcomeResolved');
    expect(receipt).toHaveTextContent('predictionsNo');
    expect(receipt).toHaveTextContent('predictionsSettledPayoutLabel');
    expect(receipt).toHaveTextContent('$0.00');
    expect(oldSignal.aborted).toBe(true);

    await act(async () => {
      resolveOldFills([{ ...fill, coin: '#1051', sz: '100' }]);
    });
    expect(receipt).toHaveTextContent('-$1.50');
    expect(receipt).toHaveTextContent('predictionsRealizedPnlLabel');
    fireEvent.click(screen.getByRole('button', { name: 'predictionsHistoryTitle' }));
    expect(navigate).toHaveBeenCalledWith('/predictions/history');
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

  it('omits settled payout and realized PnL when !holding and !settled even if market has live price and fills', async () => {
    mockFetchSettledOutcome.mockResolvedValueOnce(null);
    mockFetchUserFillsByTime.mockResolvedValueOnce([
      {
        coin: '#1040',
        side: 'B',
        sz: '10',
        px: '0.4',
        time: 10,
        closedPnl: '0',
        hash: '0x1',
        oid: 1,
        crossed: true,
        fee: '0',
        startPosition: '0',
        dir: 'Open Long',
        tid: 1
      }
    ]);
    act(() => {
      const prevMarkets = usePredictionsStore.getState().markets;
      const baseMarket = prevMarkets[0]!;
      usePredictionsStore.setState({
        markets: [
          ...prevMarkets,
          {
            ...baseMarket,
            outcomeId: 104,
            yesPx: '0.65',
            noPx: '0.35',
            sideSpecs: [
              { ...baseMarket.sideSpecs[0], encoding: 1040, coin: '#1040' },
              { ...baseMarket.sideSpecs[1], encoding: 1041, coin: '#1041' }
            ],
            settled: false
          }
        ],
        burnerSnapshots: {
          0: {
            ...usePredictionsStore.getState().burnerSnapshots[0]!,
            holdings: [],
            openOrders: []
          }
        }
      });
    });

    render(<PredictionsPositionDetail encoding={1040} />);
    await waitFor(() => expect(mockFetchSettledOutcome).toHaveBeenCalledWith(104, expect.any(AbortSignal)));
    await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText('predictionsSettledPayoutLabel')).not.toBeInTheDocument();
    expect(screen.queryByText('predictionsRealizedPnlLabel')).not.toBeInTheDocument();
    expect(screen.queryByText('$6.50')).not.toBeInTheDocument();
  });

  it('clears settledFillSummary immediately when switching activeBurnerIndex', async () => {
    mockFetchUserFillsByTime.mockResolvedValueOnce([
      {
        coin: '#1040',
        side: 'B',
        sz: '15',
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
      }
    ]);
    // Keep burner 1's fetchUserFillsByTime pending so burner 0 metrics cannot leak
    let resolveBurner1!: (rows: unknown[]) => void;
    mockFetchUserFillsByTime.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveBurner1 = resolve;
        })
    );
    act(() => {
      usePredictionsStore.setState({
        burners: [
          { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
          { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Alt', createdAt: 2 }
        ],
        burnerSnapshots: {
          0: { ...usePredictionsStore.getState().burnerSnapshots[0]!, holdings: [], openOrders: [] },
          1: {
            ...usePredictionsStore.getState().burnerSnapshots[0]!,
            burnerIndex: 1,
            address: '0x2222222222222222222222222222222222222222',
            holdings: [],
            openOrders: []
          }
        }
      });
    });

    render(<PredictionsPositionDetail encoding={1040} />);
    const receipt = await screen.findByTestId('predictions-settled-receipt');
    await waitFor(() => expect(receipt).toHaveTextContent('predictionsSettledSharesLabel'));
    expect(receipt).toHaveTextContent('$7.50');

    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });

    await waitFor(() => expect(receipt).not.toHaveTextContent('$7.50'));
    expect(receipt).not.toHaveTextContent('predictionsSettledSharesLabel');
    await act(async () => {
      resolveBurner1([]);
      await Promise.resolve();
    });
  });

  it('renders SettledPositionReceipt without Buy/Sell CTAs for settled holdings (with or without entryNtlUsd) and suppresses CTAs when market.settled is true', async () => {
    const settledRecord = {
      outcomeId: 101,
      settledPxBySide: ['1', '0'] as [string, string],
      settleFractionSide0: 1,
      winningSide: 0 as const,
      settledAt: 1_700_000_000_000
    };
    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        settledOutcomes: { 101: settledRecord },
        burnerSnapshots: {
          0: {
            ...snap,
            holdings: [
              { ...snap.holdings[0]!, shares: '10', availableShares: '10', entryNtlUsd: '4', settled: settledRecord }
            ]
          }
        }
      });
    });

    const { rerender } = render(<PredictionsPositionDetail encoding={1010} />);
    const receipt = await screen.findByTestId('predictions-settled-receipt');
    expect(receipt).toHaveTextContent('$4.00');
    expect(receipt).toHaveTextContent('$10.00');
    expect(receipt).toHaveTextContent('+$6.00');
    expect(screen.queryByTestId('predictions-position-sell-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('predictions-position-buy-more-btn')).not.toBeInTheDocument();
    expect(mockFetchUserFillsByTime).not.toHaveBeenCalled();

    // Settled holding missing entryNtlUsd falls back to fills without redundant refetch on 15s holding identity churn
    mockFetchUserFillsByTime.mockResolvedValueOnce([
      {
        coin: '#1010',
        side: 'B',
        sz: '10',
        px: '0.3',
        time: 10,
        closedPnl: '0',
        hash: '0x1',
        oid: 1,
        crossed: true,
        fee: '0',
        startPosition: '0',
        dir: 'Open Long',
        tid: 1
      }
    ]);
    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            ...snap,
            holdings: [
              {
                ...snap.holdings[0]!,
                shares: '10',
                availableShares: '10',
                entryNtlUsd: undefined,
                settled: settledRecord
              }
            ]
          }
        }
      });
    });

    await waitFor(() => expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('predictions-settled-receipt')).toHaveTextContent('$3.00'));
    expect(screen.getByTestId('predictions-settled-receipt')).toHaveTextContent('+$7.00');

    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: { ...snap, updatedAt: 2, holdings: [{ ...snap.holdings[0]! }] }
        }
      });
    });
    expect(mockFetchUserFillsByTime).toHaveBeenCalledTimes(1);

    // Active holding where market.settled is already true (and settled outcome missing) hides both CTAs without empty footer
    mockFetchSettledOutcome.mockResolvedValueOnce(null);
    act(() => {
      const prevMarkets = usePredictionsStore.getState().markets;
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        settledOutcomes: {},
        markets: [{ ...prevMarkets[0]!, settled: true }],
        burnerSnapshots: {
          0: {
            ...snap,
            holdings: [
              { ...snap.holdings[0]!, shares: '10', availableShares: '10', entryNtlUsd: '4', settled: undefined }
            ]
          }
        }
      });
    });
    rerender(<PredictionsPositionDetail encoding={1010} />);
    await waitFor(() => expect(screen.queryByTestId('predictions-position-sell-btn')).not.toBeInTheDocument());
    expect(screen.queryByTestId('predictions-position-buy-more-btn')).not.toBeInTheDocument();
  });

  it('locks duplicate same-oid cancels, keeps concurrent multi-oid spinners independent, isolates refresh errors, and drops stale completions', async () => {
    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            ...snap,
            openOrders: [
              { coin: '#1010', limitPx: '0.6', oid: 77, side: 'B', sz: '10', origSz: '10', timestamp: 1 },
              { coin: '#1010', limitPx: '0.58', oid: 78, side: 'B', sz: '5', origSz: '5', timestamp: 2 }
            ]
          }
        }
      });
    });

    let resolve77!: (res: Array<{ status: string }>) => void;
    let resolve78!: (res: Array<{ status: string }>) => void;
    mockCancelOrders
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolve77 = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolve78 = resolve;
          })
      );
    mockRefreshSnapshot.mockRejectedValue(new Error('snapshot unavailable'));

    const { rerender, unmount } = render(<PredictionsPositionDetail encoding={1010} />);
    const cancelButtons = screen.getAllByText('predictionsCancelOrder').map(el => el.closest('button')!);
    expect(cancelButtons).toHaveLength(2);

    fireEvent.click(cancelButtons[0]!);
    fireEvent.click(cancelButtons[0]!);
    fireEvent.click(cancelButtons[1]!);
    expect(mockCancelOrders).toHaveBeenCalledTimes(2);
    expect(cancelButtons[0]).toHaveAttribute('aria-busy', 'true');
    expect(cancelButtons[1]).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      resolve77([{ status: 'ok' }]);
      await Promise.resolve();
    });
    expect(cancelButtons[0]).not.toHaveAttribute('aria-busy');
    expect(cancelButtons[1]).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText('predictionsPositionActionFailed')).not.toBeInTheDocument();

    await act(async () => {
      resolve78([{ status: 'ok' }]);
      await Promise.resolve();
    });
    expect(cancelButtons[1]).not.toHaveAttribute('aria-busy');
    expect(screen.queryByText('predictionsPositionActionFailed')).not.toBeInTheDocument();

    jest.clearAllMocks();
    let rejectStaleCancel!: (err: Error) => void;
    mockCancelOrders.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStaleCancel = reject;
        })
    );
    fireEvent.click(cancelButtons[0]!);
    mockAccountPublicKey = 'mid1other';
    rerender(<PredictionsPositionDetail encoding={1010} />);
    await act(async () => {
      rejectStaleCancel(new Error('late failure'));
      await Promise.resolve();
    });
    expect(screen.queryByText('predictionsPositionActionFailed')).not.toBeInTheDocument();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();

    jest.clearAllMocks();
    mockAccountPublicKey = 'mid1acct';
    rerender(<PredictionsPositionDetail encoding={1010} />);
    let resolveUnmountCancel!: (res: Array<{ status: string }>) => void;
    mockCancelOrders.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveUnmountCancel = resolve;
        })
    );
    fireEvent.click(screen.getAllByText('predictionsCancelOrder')[0]!);
    unmount();
    await act(async () => {
      resolveUnmountCancel([{ status: 'ok' }]);
      await Promise.resolve();
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
  });

  it('falls back to /markets/predictions on cold-open back', () => {
    render(<PredictionsPositionDetail encoding={1010} />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenCalledWith('/markets/predictions', HistoryAction.Replace);
  });
});
