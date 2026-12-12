import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { useAlertsStore } from 'lib/alerts/store';
import { resolveWatchlistEntries } from 'lib/markets/selectors';
import { buildWatchlistStorageKey, useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { HistoryAction, navigate } from 'lib/woozie';

import { seedPredictionsBalancePrivacy } from '../../../../test/fixtures/predictions-screen-storage';
import { PredictionsEventDetail } from '../PredictionsEventDetail';

jest.mock('webextension-polyfill', () =>
  jest.requireActual('../../../../test/fixtures/predictions-screen-storage').makePredictionsScreenBrowserMock()
);

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { resolvedLanguage: 'en' } })
}));
let mockAlertRoute = { pathname: '', search: '' };
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/', historyPosition: 0 }),
  navigate: jest.fn(),
  useLocation: () => ({ historyPosition: 0, ...mockAlertRoute }),
  goBack: jest.fn()
}));
let mockPresentation: 'mobile' | 'command' = 'mobile';
jest.mock('components/flow/FlowPresentation', () => ({
  ...jest.requireActual<typeof import('components/flow/FlowPresentation')>('components/flow/FlowPresentation'),
  useFlowPresentation: () => mockPresentation,
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn(),
  useCommandWorkbenchSlots: (footer: React.ReactNode) => footer
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
const mockCreatePriceLine = jest.fn();
jest.mock(
  'lightweight-charts',
  () => ({
    CandlestickSeries: 'CandlestickSeries',
    createChart: jest.fn(() => ({
      addSeries: jest.fn(() => ({
        setData: jest.fn(),
        applyOptions: jest.fn(),
        createPriceLine: mockCreatePriceLine,
        removePriceLine: jest.fn()
      })),
      applyOptions: jest.fn(),
      timeScale: () => ({ fitContent: jest.fn() }),
      remove: jest.fn()
    }))
  }),
  { virtual: true }
);
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockUnsubCandle = jest.fn();
const mockUnsubBook = jest.fn();
const mockSubscribeOutcomeCandles = jest.fn(() => mockUnsubCandle);
const mockSubscribeOutcomeBook = jest.fn(() => mockUnsubBook);
const mockVenueClient = {
  fetchOutcomeCandles: jest.fn().mockResolvedValue([]),
  fetchMergedOrderBook: jest.fn().mockResolvedValue({
    outcomeId: 103,
    yesCoin: '#1030',
    time: 1,
    yesBids: [{ px: '0.45', sz: '20', n: 1 }],
    yesAsks: [{ px: '0.47', sz: '25', n: 1 }],
    noBids: [{ px: '0.53', sz: '25', n: 1 }],
    noAsks: [{ px: '0.55', sz: '20', n: 1 }]
  }),
  getWsConnection: () => ({
    subscribeOutcomeCandles: mockSubscribeOutcomeCandles,
    subscribeOutcomeBook: mockSubscribeOutcomeBook,
    reset: jest.fn()
  })
};

let mockCloseOnly = false;
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    closeOnly: mockCloseOnly,
    predictionsConfig: { termsVersion: '1' },
    venueClient: mockVenueClient
  })
}));

describe('PredictionsEventDetail', () => {
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: jest.fn()
    });
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await seedPredictionsBalancePrivacy();
    useAlertsStore.getState().reset();
    mockAlertRoute = { pathname: '', search: '' };
    mockCloseOnly = false;
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
    mockPresentation = 'mobile';
    act(() => {
      usePredictionsStore.setState({
        prefsScopeKey: 'mid1acct:testnet',
        prefsHydratedScopeKey: 'mid1acct:testnet',
        acceptedTermsVersion: '1',
        markets: [
          {
            venue: 'hyperliquid-hip4',
            outcomeId: 103,
            title: 'BTC Scalar Event',
            shortLabel: 'Scalar',
            description: 'Resolves linearly between 80k and 120k.',
            category: 'macro',
            sideSpecs: [
              {
                side: 0,
                label: 'Yes',
                shortLabel: 'Yes',
                encoding: 1030,
                coin: '#1030',
                balanceCoin: '+1030',
                assetId: 100_001_030
              },
              {
                side: 1,
                label: 'No',
                shortLabel: 'No',
                encoding: 1031,
                coin: '#1031',
                balanceCoin: '+1031',
                assetId: 100_001_031
              }
            ],
            scalarBounds: { isScalar: true, low: 80000, high: 120000, unit: 'USD' },
            yesPx: '0.46',
            noPx: '0.54',
            prevYesPx: '0.40',
            change24hPct: 6,
            dayNtlVlm: '500000',
            midPx: '0.46',
            markPx: '0.46',
            settled: false
          }
        ],
        questionGroups: [],
        orderBooks: {},
        candles: {},
        burnerSnapshots: {}
      });
      useMarketsWatchlistStore.setState({
        items: [],
        recentSearches: [],
        hydrated: true,
        storageKey: buildWatchlistStorageKey('mid1acct', getEffectiveNetworkName())
      });
    });
  });

  it('shows an identical short label and event title only once', async () => {
    const market = usePredictionsStore.getState().markets[0]!;
    act(() => usePredictionsStore.setState({ markets: [{ ...market, shortLabel: market.title }] }));
    render(<PredictionsEventDetail eventId={103} />);
    await screen.findByText('45¢');

    expect(screen.getAllByText(market.title)).toHaveLength(1);
    expect(screen.getByRole('heading', { name: market.title })).toBeInTheDocument();
  });

  it('renders distinct book ticks without rounding away the spread or changing order prices', async () => {
    mockVenueClient.fetchMergedOrderBook.mockResolvedValueOnce({
      outcomeId: 103,
      yesCoin: '#1030',
      time: 1,
      yesBids: [{ px: '0.46999', sz: '20', n: 1 }],
      yesAsks: [
        { px: '0.47001', sz: '25', n: 1 },
        { px: '0.47002', sz: '30', n: 1 }
      ],
      noBids: [],
      noAsks: []
    });
    render(<PredictionsEventDetail eventId={103} />);
    const book = within(screen.getByTestId('predictions-order-book'));

    expect(await book.findByText('47.001¢')).toBeInTheDocument();
    expect(book.getByText('47.002¢')).toBeInTheDocument();
    expect(book.getByText('46.999¢')).toBeInTheDocument();
    expect(book.getByText('0.002¢')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-detail-buy-yes')).toHaveTextContent('46¢');
    fireEvent.click(book.getByRole('button', { name: '47.002¢ 30' }));
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/103?side=0&action=buy&px=0.47002');
  });

  it('keeps a starred event in Watchlist when the live catalog is absent', () => {
    render(<PredictionsEventDetail eventId={103} />);
    fireEvent.click(screen.getByTestId('predictions-detail-watchlist-btn'));

    expect(useMarketsWatchlistStore.getState().isWatchlisted('predictions', '103')).toBe(true);
    const { entries } = resolveWatchlistEntries({
      items: useMarketsWatchlistStore.getState().items,
      spotRows: [],
      perpsMarkets: [],
      predictionMarkets: [],
      perpsAvailable: true,
      predictionsAvailable: true,
      venueLabels: { spot: 'Spot', perps: 'Perps', predictions: 'Predictions' },
      formatPerpTitle: coin => coin,
      formatPerpLeverage: leverage => `${leverage}x`
    });
    expect(entries).toEqual([
      expect.objectContaining({ title: 'Scalar', route: '/predictions/event/103', priceLabel: '46¢' })
    ]);
  });

  it('replaces the Prediction alert action before opening the trade', () => {
    mockAlertRoute = { pathname: '/predictions/event/103', search: '?action=trade&side=1' };
    render(<PredictionsEventDetail eventId={103} />);
    expect(navigate).toHaveBeenNthCalledWith(1, '/predictions/event/103?side=1', HistoryAction.Replace);
    expect(navigate).toHaveBeenNthCalledWith(2, '/predictions/trade/103?side=1&action=buy');
  });

  it('waits for a covered Predictions alert page to become active', async () => {
    const { markets } = usePredictionsStore.getState();
    usePredictionsStore.setState({ markets: [] });
    mockAlertRoute = { pathname: '/predictions/event/103', search: '?action=trade&side=1' };
    const page = (active: boolean) => (
      <PageActiveContext.Provider value={active}>
        <PredictionsEventDetail eventId={103} />
      </PageActiveContext.Provider>
    );

    const view = render(page(false));
    await act(async () => usePredictionsStore.setState({ markets }));
    expect(navigate).not.toHaveBeenCalled();
    view.rerender(page(true));
    expect(jest.mocked(navigate).mock.calls).toEqual([
      ['/predictions/event/103?side=1', HistoryAction.Replace],
      ['/predictions/trade/103?side=1&action=buy']
    ]);
    view.rerender(page(true));
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it.each(['direct', 'onboarding', 'settled'] as const)(
    'uses the pathname outcome for a Predictions trade alert after selecting a sibling (%s)',
    async scenario => {
      const parent = { ...usePredictionsStore.getState().markets[0]!, questionId: 9, settled: scenario === 'settled' };
      const sibling = { ...parent, outcomeId: 105, title: 'Sibling B', shortLabel: 'Sibling B', settled: false };
      usePredictionsStore.setState({
        acceptedTermsVersion: scenario === 'onboarding' ? undefined : '1',
        markets: [parent, sibling],
        questionGroups: [
          {
            groupKey: 'q:9',
            questionId: 9,
            title: 'Grouped Macro',
            category: 'macro',
            outcomes: [parent, sibling],
            totalDayNtlVlm: 500100,
            settled: false
          }
        ]
      });
      mockAlertRoute = { pathname: '/predictions/event/103', search: '' };
      const view = render(<PredictionsEventDetail eventId={103} />);
      fireEvent.click(screen.getByText('Sibling B'));
      mockAlertRoute = { pathname: '/predictions/event/103', search: '?action=trade&side=1' };
      view.rerender(<PredictionsEventDetail eventId={103} />);
      if (scenario === 'onboarding') {
        fireEvent.click(await screen.findByTestId('predictions-onboarding-consent'));
        fireEvent.click(screen.getByTestId('predictions-onboarding-continue'));
      }

      expect(jest.mocked(navigate).mock.calls).toEqual(
        scenario === 'settled'
          ? []
          : [['/predictions/event/103?side=1', HistoryAction.Replace], ['/predictions/trade/103?side=1&action=buy']]
      );
    }
  );

  it.each([
    ['65', 0.65, '↑ 65%'],
    ['0.65', 0.65, '↑ 65%'],
    ['0.6543', 0.6543, '↑ 65.43%']
  ])('renders saved odds target %s with its exact chart label', async (targetProbability, price, title) => {
    const accountPublicKey = useWalletStore.getState().currentAccount?.publicKey;
    useAlertsStore.getState().addRule({
      kind: 'prediction_odds_target',
      category: 'predictions',
      network: getEffectiveNetworkName(),
      accountPublicKey,
      params: { venue: 'hyperliquid-hip4', outcomeId: 103, side: 0, direction: 'above', targetProbability }
    });
    const bar = {
      t: 1_700_000_000_000,
      T: 1_700_003_600_000,
      s: '#1030',
      i: '1h',
      o: '0.45',
      h: '0.48',
      l: '0.44',
      c: '0.46',
      v: '1',
      n: 2
    };
    mockVenueClient.fetchOutcomeCandles.mockResolvedValueOnce([bar, { ...bar, t: bar.T, T: bar.T + 3_600_000 }]);

    render(<PredictionsEventDetail eventId={103} />);

    await waitFor(() =>
      expect(mockCreatePriceLine).toHaveBeenCalledWith(
        expect.objectContaining({ price: expect.closeTo(price, 10), lineStyle: 2, title })
      )
    );
  });

  it('displays scalar implied value, chart empty message for <2 candles, order book, and Buy Yes CTA', async () => {
    render(<PredictionsEventDetail eventId={103} />);
    await screen.findByText('45¢');
    expect(screen.getByTestId('predictions-detail-probability')).toHaveTextContent('$98,400');
    expect(screen.getByTestId('predictions-scalar-implied-card')).toHaveTextContent('$80,000');
    expect(screen.getByTestId('predictions-scalar-implied-card')).toHaveTextContent('$120,000');
    const chart = await screen.findByTestId('predictions-candlestick-chart');
    expect(chart).toHaveTextContent('predictionsChartInsufficientHistory');

    const buyYes = screen.getByTestId('predictions-detail-buy-yes');
    fireEvent.click(buyYes);
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/103?side=0&action=buy');
  });

  it('switches side, interval, Rules/OrderBook tabs, multi-outcome sibling, onboarding, and CloseOnly/missing fallbacks', async () => {
    const siblingB: PredictionOutcomeMarket = {
      venue: 'hyperliquid-hip4' as const,
      outcomeId: 105,
      questionId: 9,
      title: 'Rate Cut > 50bps',
      shortLabel: '50bps',
      description: '',
      category: 'macro' as const,
      sideSpecs: [
        {
          side: 0 as const,
          label: 'Yes',
          shortLabel: 'Yes',
          encoding: 1050,
          coin: '#1050',
          balanceCoin: '+1050',
          assetId: 100_001_050
        },
        {
          side: 1 as const,
          label: 'No',
          shortLabel: 'No',
          encoding: 1051,
          coin: '#1051',
          balanceCoin: '+1051',
          assetId: 100_001_051
        }
      ],
      yesPx: '0.2',
      noPx: '0.8',
      prevYesPx: '0.2',
      change24hPct: 0,
      dayNtlVlm: '100',
      midPx: '0.2',
      markPx: '0.2',
      settled: false
    };
    act(() => {
      const m103 = usePredictionsStore.getState().markets[0]!;
      const grouped103 = { ...m103, questionId: 9 };
      usePredictionsStore.setState({
        acceptedTermsVersion: undefined,
        markets: [grouped103, siblingB],
        questionGroups: [
          {
            groupKey: 'q:9',
            questionId: 9,
            title: 'Grouped Macro',
            category: 'macro',
            outcomes: [grouped103, siblingB],
            totalDayNtlVlm: 500100,
            settled: false
          }
        ]
      });
    });

    const { rerender } = render(<PredictionsEventDetail eventId={103} />);
    await screen.findByText('45¢');

    // Switch side to No, interval to 4H, tab to Rules, sibling outcome, and click Buy with onboarding
    fireEvent.click(screen.getAllByText('No')[0]!);
    fireEvent.click(screen.getByText('4H'));
    fireEvent.click(screen.getByText('predictionsRulesTab'));
    expect(screen.getByText('predictionsResolutionRulesTitle')).toBeInTheDocument();
    expect(screen.getByText('predictionsScalarFormulaNote')).toBeInTheDocument();

    fireEvent.click(screen.getByText('50bps'));
    fireEvent.click(screen.getByTestId('predictions-detail-watchlist-btn'));
    expect(useMarketsWatchlistStore.getState().isWatchlisted('predictions', '105')).toBe(true);

    fireEvent.click(screen.getByTestId('predictions-detail-buy-no'));
    expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('predictions-onboarding-consent'));
    fireEvent.click(screen.getByTestId('predictions-onboarding-continue'));
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/105?side=1&action=buy');

    // CloseOnly footer shows Withdraw when no holding, and missing outcome renders fallback
    mockCloseOnly = true;
    rerender(<PredictionsEventDetail eventId={9999} />);
    expect(screen.getByText('predictionsOutcomeNotFound')).toBeInTheDocument();

    // Holding market value rounds DOWN instead of .toFixed(2) rounding up
    act(() => {
      usePredictionsStore.setState({
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0,
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '10',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '32.009',
            clearinghouse: null,
            spotBalances: [],
            openOrders: [],
            updatedAt: 1,
            holdings: [
              {
                outcomeId: 103,
                side: 0,
                encoding: 1030,
                balanceCoin: '+1030',
                coin: '#1030',
                assetId: 100_001_030,
                shares: '71',
                holdShares: '0',
                availableShares: '71',
                markPx: '0.45',
                entryNtlUsd: '30',
                marketValueUsd: '32.009'
              }
            ]
          }
        }
      });
    });
    rerender(<PredictionsEventDetail eventId={103} />);
    expect(screen.getByText(/\$32\.00 ·/)).toBeInTheDocument();
  });

  it('routes a settled No holding to its receipt and offers Withdraw after the holding is gone', async () => {
    const { markets } = usePredictionsStore.getState();
    const address = '0x1111111111111111111111111111111111111111';
    act(() => {
      usePredictionsStore.setState({
        markets: [{ ...markets[0]!, settled: true, scalarBounds: undefined }],
        feedStale: true,
        activeBurnerIndex: 0,
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address,
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '0',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '5',
            clearinghouse: null,
            spotBalances: [],
            openOrders: [],
            updatedAt: 1,
            holdings: [
              {
                outcomeId: 103,
                side: 1,
                encoding: 1031,
                balanceCoin: '+1031',
                coin: '#1031',
                assetId: 100_001_031,
                shares: '5',
                holdShares: '0',
                availableShares: '5',
                markPx: '1',
                marketValueUsd: '5'
              }
            ]
          }
        }
      });
    });

    render(<PredictionsEventDetail eventId={103} />);
    expect(screen.getByText('predictionsSettledBadge')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-stale-feed-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-detail-buy-no')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'predictionsWithdraw' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'predictionsManagePosition' }));
    expect(navigate).toHaveBeenCalledWith('/predictions/position/1031');

    act(() => usePredictionsStore.setState({ burnerSnapshots: {}, feedStale: false }));
    expect(screen.queryByRole('button', { name: 'predictionsManagePosition' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'predictionsWithdraw' }));
    expect(navigate).toHaveBeenLastCalledWith('/predictions/withdraw');
    await screen.findByTestId('predictions-candlestick-chart');
  });

  it('keeps the command event usable when chart history fails and routes an order-book price into the limit form', async () => {
    mockPresentation = 'command';
    let rejectHistory!: (error: Error) => void;
    mockVenueClient.fetchOutcomeCandles.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectHistory = reject;
        })
    );
    const market = usePredictionsStore.getState().markets[0]!;
    act(() =>
      usePredictionsStore.setState({
        markets: [
          {
            ...market,
            sideSpecs: [
              { ...market.sideSpecs[0]!, shortLabel: '' },
              { ...market.sideSpecs[1]!, shortLabel: '' }
            ]
          }
        ]
      })
    );

    const view = render(<PredictionsEventDetail eventId={103} />);
    expect(screen.queryByTestId('predictions-candlestick-chart')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('predictions-detail-watchlist-btn'));
    await waitFor(() => expect(useMarketsWatchlistStore.getState().isWatchlisted('predictions', '103')).toBe(true));
    expect(screen.getByTestId('predictions-detail-buy-no')).toHaveTextContent('predictionsNo');
    const price = await screen.findByRole('button', { name: '45¢ 20' });

    await act(async () => {
      rejectHistory(new Error('chart history unavailable'));
    });
    expect(await screen.findByTestId('predictions-candlestick-chart')).toHaveTextContent(
      'predictionsChartInsufficientHistory'
    );
    fireEvent.click(price);
    expect(navigate).toHaveBeenLastCalledWith('/predictions/trade/103?side=0&action=buy&px=0.45');

    mockCloseOnly = true;
    view.rerender(<PredictionsEventDetail eventId={103} />);
    expect(screen.queryByRole('button', { name: '45¢ 20' })).not.toBeInTheDocument();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes WS streams on pageActive=false and re-fetches plus re-subscribes on resume (F33)', async () => {
    const { rerender, unmount } = render(
      <PageActiveContext.Provider value={true}>
        <PredictionsEventDetail eventId={103} />
      </PageActiveContext.Provider>
    );

    await waitFor(() => expect(mockVenueClient.fetchOutcomeCandles).toHaveBeenCalledTimes(1));
    expect(mockVenueClient.fetchMergedOrderBook).toHaveBeenCalledTimes(1);
    expect(mockSubscribeOutcomeCandles).toHaveBeenCalledTimes(1);
    expect(mockSubscribeOutcomeBook).toHaveBeenCalledTimes(1);
    expect(mockUnsubCandle).not.toHaveBeenCalled();
    expect(mockUnsubBook).not.toHaveBeenCalled();

    rerender(
      <PageActiveContext.Provider value={false}>
        <PredictionsEventDetail eventId={103} />
      </PageActiveContext.Provider>
    );
    expect(mockUnsubCandle).toHaveBeenCalledTimes(1);
    expect(mockUnsubBook).toHaveBeenCalledTimes(1);

    rerender(
      <PageActiveContext.Provider value={true}>
        <PredictionsEventDetail eventId={103} />
      </PageActiveContext.Provider>
    );
    await waitFor(() => expect(mockVenueClient.fetchOutcomeCandles).toHaveBeenCalledTimes(2));
    expect(mockVenueClient.fetchMergedOrderBook).toHaveBeenCalledTimes(2);
    expect(mockSubscribeOutcomeCandles).toHaveBeenCalledTimes(2);
    expect(mockSubscribeOutcomeBook).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('defers onboarding drawer until prefsHydratedScopeKey matches prefsScopeKey', () => {
    act(() => {
      usePredictionsStore.setState({
        prefsScopeKey: 'mid1acct:testnet',
        prefsHydratedScopeKey: null,
        acceptedTermsVersion: undefined
      });
    });
    render(<PredictionsEventDetail eventId={103} />);
    fireEvent.click(screen.getByTestId('predictions-detail-buy-yes'));
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/103?side=0&action=buy');
  });

  it('falls back to /markets/predictions on cold-open back', () => {
    render(<PredictionsEventDetail eventId={103} />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenCalledWith('/markets/predictions', HistoryAction.Replace);
  });

  it('renders neutral pill tone for flat 0%, sub-threshold, and NaN 24h deltas across YES and NO sides', () => {
    const baseMarket = usePredictionsStore.getState().markets[0]!;
    act(() => {
      usePredictionsStore.setState({
        markets: [{ ...baseMarket, change24hPct: 0 }]
      });
    });

    const { rerender } = render(<PredictionsEventDetail eventId={103} />);
    const zeroPill = screen.getByText('0.0%').parentElement!;
    expect(zeroPill.className).toContain('bg-fill');
    expect(zeroPill.className).not.toContain('bg-positive-tint');
    expect(zeroPill.className).not.toContain('bg-negative-tint');

    fireEvent.click(screen.getAllByText('No')[0]!);
    const negZeroPill = screen.getByText('0.0%').parentElement!;
    expect(negZeroPill.className).toContain('bg-fill');
    expect(negZeroPill.className).not.toContain('bg-positive-tint');
    expect(negZeroPill.className).not.toContain('bg-negative-tint');

    // Sub-threshold non-zero delta (0 < |delta| < 0.1) across NO (-0.05) and YES (+0.05) must stay neutral.
    act(() => {
      usePredictionsStore.setState({
        markets: [{ ...baseMarket, change24hPct: 0.05 }]
      });
    });
    rerender(<PredictionsEventDetail eventId={103} />);
    const negSubPill = screen.getByText('-0.1%').parentElement!;
    expect(negSubPill.className).toContain('bg-fill');
    expect(negSubPill.className).not.toContain('bg-positive-tint');
    expect(negSubPill.className).not.toContain('bg-negative-tint');

    fireEvent.click(screen.getAllByText('Yes')[0]!);
    const posSubPill = screen.getByText('+0.1%').parentElement!;
    expect(posSubPill.className).toContain('bg-fill');
    expect(posSubPill.className).not.toContain('bg-positive-tint');
    expect(posSubPill.className).not.toContain('bg-negative-tint');

    act(() => {
      usePredictionsStore.setState({
        markets: [{ ...baseMarket, change24hPct: Number.NaN }]
      });
    });
    rerender(<PredictionsEventDetail eventId={103} />);
    const nanPill = screen.getByText('0.0%').parentElement!;
    expect(nanPill.className).toContain('bg-fill');
    expect(nanPill.className).not.toContain('bg-positive-tint');
    expect(nanPill.className).not.toContain('bg-negative-tint');
  });
});
