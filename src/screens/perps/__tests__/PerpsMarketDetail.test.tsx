import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { HIDE_BALANCES_STORAGE_KEY } from 'lib/markets/hooks';
import { resolveWatchlistEntries } from 'lib/markets/selectors';
import { EMPTY_METRIC_DASH } from 'lib/markets/sparkline';
import { buildWatchlistStorageKey, useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { encryptAndSaveMany } from 'lib/miden/back/safe-storage';
import { preloadStorage, putToStorage } from 'lib/miden/front/storage';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { usePerpsStore } from 'lib/perps/store';
import type { CandleBar, CandleInterval, L2BookSnapshot, PerpsMarket } from 'lib/perps/types';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { goBack, HistoryAction, navigate } from 'lib/woozie';

import { PerpsMarketDetail } from '../PerpsMarketDetail';

jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => false }));

const mockCreatePriceLine = jest.fn(() => ({}));
jest.mock(
  'lightweight-charts',
  () => ({
    CandlestickSeries: 'CandlestickSeries',
    ColorType: { Solid: 'solid' },
    createChart: jest.fn(() => ({
      addSeries: jest.fn(() => ({
        setData: jest.fn(),
        createPriceLine: mockCreatePriceLine,
        removePriceLine: jest.fn()
      })),
      applyOptions: jest.fn(),
      timeScale: () => ({ fitContent: jest.fn() }),
      resize: jest.fn(),
      remove: jest.fn()
    }))
  }),
  { virtual: true }
);

jest.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="recharts-container">{children}</div>
  ),
  AreaChart: ({ children, data }: { children: React.ReactNode; data: { time: number; close: number }[] }) => (
    <svg data-testid="recharts-area-chart" data-candles={JSON.stringify(data)}>
      {children}
    </svg>
  ),
  Area: () => null,
  ReferenceLine: () => null,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
let mockAlertRoute = { pathname: '', search: '' };
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/', historyPosition: 0 }),
  navigate: jest.fn(),
  useLocation: () => ({ historyPosition: 0, ...mockAlertRoute }),
  goBack: jest.fn()
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));

const mockFetchCandleSnapshot = jest.fn();
const mockFetchL2Book = jest.fn();
const mockUnsubscribeCandles = jest.fn();
const mockSubscribeCandles = jest.fn(
  (_coin: string, _interval: CandleInterval, _handler: (payload: unknown) => void) => mockUnsubscribeCandles
);
let mockRuntime = {
  closeOnly: false,
  snapshot: { network: 'mainnet', status: 'ready' as const, config: null, derived: null, lastFetch: null },
  perpsConfig: {
    apiUrl: 'https://api.hyperliquid.xyz',
    wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
    isTestnet: false,
    platforms: { ios: true, android: true, extension: true, desktop: true },
    maxBuilderFeeBps: 0,
    maxLeverage: 40,
    termsVersion: 'v1'
  },
  accountPublicKey: 'mid1acct',
  infoClient: {
    fetchCandleSnapshot: mockFetchCandleSnapshot,
    fetchL2Book: mockFetchL2Book
  },
  subscribeCandles: mockSubscribeCandles,
  exchangeClient: {},
  refreshSnapshot: jest.fn().mockResolvedValue(undefined)
};

jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => mockRuntime
}));

const BTC_MARKET: PerpsMarket = {
  assetIndex: 0,
  coin: 'BTC',
  szDecimals: 4,
  maxLeverage: 40,
  onlyIsolated: false,
  markPx: '95000',
  oraclePx: '94980',
  midPx: '95000',
  prevDayPx: '92000',
  change24hPct: 3.26,
  dayNtlVlm: '1000000000',
  openInterest: '500000000',
  fundingRate: '0.000125',
  nextFundingTime: 1_700_003_600_000
};

const CANDLES: CandleBar[] = [
  {
    t: 1_700_000_000_000,
    T: 1_700_003_600_000,
    s: 'BTC',
    i: '1h',
    o: '94000',
    h: '95200',
    l: '93800',
    c: '95000',
    v: '1200',
    n: 50
  },
  {
    t: 1_700_003_600_000,
    T: 1_700_007_200_000,
    s: 'BTC',
    i: '1h',
    o: '95000',
    h: '95500',
    l: '94900',
    c: '95100',
    v: '900',
    n: 40
  }
];

const L2_BOOK: L2BookSnapshot = {
  coin: 'BTC',
  time: 1_700_003_600_000,
  levels: [[{ px: '94990', sz: '1.5', n: 3 }], [{ px: '95010', sz: '2.0', n: 4 }]]
};

function setWideViewport(wide: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: jest.fn().mockImplementation((query: string) => ({
      matches: query.includes('560') ? wide : false,
      media: query,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn()
    }))
  });
}

function setOpenPosition(szi: string) {
  const marginSummary = { accountValue: '1000', totalNtlPos: '1540', totalRawUsd: '1000', totalMarginUsed: '100' };
  usePerpsStore.setState({
    burnerSnapshots: {
      0: {
        burnerIndex: 0,
        address: '0x1111111111111111111111111111111111111111',
        userRole: 'user',
        activated: true,
        accountValueUsd: '1000',
        withdrawableUsd: '700',
        spotUsdcUsd: '0',
        openOrders: [],
        updatedAt: 0,
        clearinghouse: {
          marginSummary,
          crossMarginSummary: marginSummary,
          crossMaintenanceMarginUsed: '10',
          withdrawable: '700',
          time: 0,
          assetPositions: [
            {
              type: 'oneWay',
              position: {
                coin: 'BTC',
                szi,
                leverage: { type: 'cross', value: 10 },
                entryPx: '95000',
                positionValue: '1540.25',
                unrealizedPnl: '1030.5',
                returnOnEquity: '0.25',
                liquidationPx: null,
                marginUsed: '100',
                maxLeverage: 40
              }
            }
          ]
        }
      }
    }
  });
}

describe('PerpsMarketDetail', () => {
  beforeAll(async () => {
    Element.prototype.scrollIntoView = jest.fn();
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, ['encrypt']);
    await encryptAndSaveMany([['vault_check', true]], key);
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await putToStorage(HIDE_BALANCES_STORAGE_KEY, false);
    await preloadStorage([HIDE_BALANCES_STORAGE_KEY]);
    mockAlertRoute = { pathname: '', search: '' };
    setWideViewport(false);
    mockRuntime.closeOnly = false;
    mockRuntime.subscribeCandles = mockSubscribeCandles;
    mockFetchCandleSnapshot.mockResolvedValue(CANDLES);
    mockFetchL2Book.mockResolvedValue(L2_BOOK);
    usePerpsStore.setState({
      proMode: false,
      prefsHydrated: true,
      acceptedTermsVersion: 'v1',
      markets: [BTC_MARKET],
      mids: { BTC: '95123' },
      burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
      activeBurnerIndex: 0,
      burnerSnapshots: {}
    });
  });

  it.each([
    { state: 'loaded', markets: [BTC_MARKET] },
    { state: 'cold', markets: [] }
  ])('keeps a starred $state market in Watchlist without a live catalog', ({ state, markets }) => {
    const wallet = useWalletStore.getState();
    try {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
      usePerpsStore.setState({ markets });
      useMarketsWatchlistStore.setState({
        items: [],
        recentSearches: [],
        hydrated: true,
        storageKey: buildWatchlistStorageKey('mid1acct', getEffectiveNetworkName())
      });

      render(<PerpsMarketDetail coin="BTC" />);
      fireEvent.click(screen.getByTestId('perps-detail-watchlist-btn'));

      expect(useMarketsWatchlistStore.getState().isWatchlisted('perps', 'BTC')).toBe(true);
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
        expect.objectContaining({ title: 'marketsPerpTicker:{"coin":"BTC"}', route: '/perps/market/BTC' })
      ]);
      const snapshot = useMarketsWatchlistStore.getState().items[0]?.snapshot;
      expect(snapshot).toMatchObject({ title: 'marketsPerpTicker:{"coin":"BTC"}' });
      expect(snapshot?.priceText).toBe(state === 'cold' ? undefined : '$95,000.00');
      expect(snapshot?.subtitle).toBe(
        state === 'cold' ? 'marketsVenuePerp' : 'marketsMaxLeverageBadge:{"leverage":40} marketsVenuePerp'
      );
    } finally {
      useWalletStore.setState({ status: wallet.status, currentAccount: wallet.currentAccount });
    }
  });

  it('groups position PnL and masks the position amounts when balances are hidden', async () => {
    setOpenPosition('0.016');
    render(<PerpsMarketDetail coin="BTC" />);
    const position = within(screen.getByTestId('perps-market-open-position-card'));
    expect(position.getByText('$1,540.25')).toBeVisible();
    expect(position.getByText('+$1,030.50')).toBeVisible();

    try {
      await act(() => putToStorage(HIDE_BALANCES_STORAGE_KEY, true));
      expect(position.getAllByText('••••••')).toHaveLength(2);
      expect(position.queryByText('$1,540.25')).not.toBeInTheDocument();
      expect(position.queryByText('+$1,030.50')).not.toBeInTheDocument();
    } finally {
      await act(() => putToStorage(HIDE_BALANCES_STORAGE_KEY, false));
    }
  });

  it.each(['NaN', 'Infinity', '0'])('omits the market position banner for invalid size %s', async szi => {
    setOpenPosition(szi);
    render(<PerpsMarketDetail coin="BTC" />);

    await screen.findByTestId('recharts-area-chart');
    expect(screen.queryByTestId('perps-market-open-position-card')).not.toBeInTheDocument();
  });

  it('replaces the Perps alert entry before opening the trade', () => {
    mockAlertRoute = { pathname: '/perps/market/BTC', search: '?action=trade&side=short' };
    render(<PerpsMarketDetail coin="BTC" />);
    expect(navigate).toHaveBeenNthCalledWith(1, '/perps/market/BTC', HistoryAction.Replace);
    expect(navigate).toHaveBeenNthCalledWith(2, '/perps/trade/BTC?side=short');
  });

  it('renders Simple Mode AreaChart and reloads candles when interval changes', async () => {
    render(<PerpsMarketDetail coin="BTC" />);

    await waitFor(() => {
      expect(mockFetchCandleSnapshot).toHaveBeenCalledWith(
        'BTC',
        '1h',
        expect.any(Number),
        expect.any(Number),
        expect.any(Object)
      );
    });

    expect(screen.getByTestId('perps-simple-chart')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-order-book')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('perpsInterval15m'));
    });

    await waitFor(() => {
      expect(mockFetchCandleSnapshot).toHaveBeenCalledWith(
        'BTC',
        '15m',
        expect.any(Number),
        expect.any(Number),
        expect.any(Object)
      );
    });
  });

  it('merges live candles over delayed history and keeps the same chart during updates', async () => {
    let finishHistory!: (bars: CandleBar[]) => void;
    mockFetchCandleSnapshot.mockReturnValueOnce(
      new Promise<CandleBar[]>(resolve => {
        finishHistory = resolve;
      })
    );
    render(<PerpsMarketDetail coin="BTC" />);

    await waitFor(() => expect(mockSubscribeCandles).toHaveBeenCalledWith('BTC', '1h', expect.any(Function)));
    const onCandles = mockSubscribeCandles.mock.calls[0]![2];
    const first = CANDLES[0]!;
    const second = CANDLES[1]!;
    act(() => onCandles([{ ...second, c: 95_200 }]));
    const chart = screen.getByTestId('recharts-area-chart');
    const currentCandles = () => JSON.parse(chart.getAttribute('data-candles')!);
    expect(currentCandles()).toEqual([{ time: second.t, close: 95_200 }]);

    await act(async () => finishHistory(CANDLES));
    expect(currentCandles()).toEqual([
      { time: first.t, close: 95_000 },
      { time: second.t, close: 95_200 }
    ]);

    const nextTime = second.T + 1;
    act(() => onCandles({ ...second, t: nextTime, T: nextTime + 3_599_999, c: '95300' }));
    expect(screen.getByTestId('recharts-area-chart')).toBe(chart);
    expect(currentCandles()).toEqual([
      { time: first.t, close: 95_000 },
      { time: second.t, close: 95_200 },
      { time: nextTime, close: 95_300 }
    ]);
  });

  it('discards obsolete candle frames when the interval or feed changes', async () => {
    const candle = CANDLES[0]!;
    mockFetchCandleSnapshot.mockResolvedValue([]);
    const { rerender, unmount } = render(<PerpsMarketDetail coin="BTC" />);
    await waitFor(() => expect(mockSubscribeCandles).toHaveBeenCalledWith('BTC', '1h', expect.any(Function)));
    const oldInterval = mockSubscribeCandles.mock.calls[0]![2];
    const oldSignal = mockFetchCandleSnapshot.mock.calls[0]![4] as AbortSignal;

    fireEvent.click(screen.getByText('perpsInterval15m'));
    await waitFor(() => expect(mockSubscribeCandles).toHaveBeenCalledWith('BTC', '15m', expect.any(Function)));
    expect(oldSignal.aborted).toBe(true);
    expect(mockUnsubscribeCandles).toHaveBeenCalledTimes(1);
    const oldFeed = mockSubscribeCandles.mock.calls[1]![2];
    const replacementUnsubscribe = jest.fn();
    const replacementSubscribe = jest.fn().mockReturnValue(replacementUnsubscribe);
    mockRuntime.subscribeCandles = replacementSubscribe;
    rerender(<PerpsMarketDetail coin="BTC" />);

    await waitFor(() => expect(replacementSubscribe).toHaveBeenCalledWith('BTC', '15m', expect.any(Function)));
    expect(mockUnsubscribeCandles).toHaveBeenCalledTimes(2);
    const currentFeed = replacementSubscribe.mock.calls[0]![2];
    act(() => {
      oldInterval(candle);
      oldFeed({ ...candle, i: '15m' });
      currentFeed([
        { ...candle, i: '15m', s: 'ETH' },
        { ...candle, i: '15m', c: 'NaN' }
      ]);
    });
    expect(screen.queryByTestId('recharts-area-chart')).not.toBeInTheDocument();

    act(() => currentFeed({ ...candle, i: '15m', c: '94050' }));
    const chart = screen.getByTestId('recharts-area-chart');
    act(() => oldFeed({ ...candle, i: '15m' }));
    expect(screen.getByTestId('recharts-area-chart')).toBe(chart);
    expect(chart).toHaveAttribute('data-candles', JSON.stringify([{ time: candle.t, close: 94_050 }]));
    unmount();
    expect(replacementUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it('renders Pro Mode tabbed view below 560px and navigates with pre-filled limit price on order book tap', async () => {
    usePerpsStore.setState({ proMode: true });
    render(<PerpsMarketDetail coin="BTC" />);

    await waitFor(() => {
      expect(mockFetchL2Book).toHaveBeenCalledWith('BTC', undefined, expect.any(Object));
    });

    expect(screen.queryByTestId('perps-pro-split')).not.toBeInTheDocument();
    expect(screen.getByTestId('perps-pro-tabs')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('perpsOrderBookTab'));
    });

    const bidButton = await screen.findByText('94990');
    fireEvent.click(bidButton);
    expect(navigate).toHaveBeenCalledWith('/perps/trade/BTC?side=long&orderType=limit&price=94990');
  });

  it('can exit Pro Mode directly from the narrow order book', async () => {
    const wallet = useWalletStore.getState();
    try {
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
      usePerpsStore.setState({ proMode: true });
      render(<PerpsMarketDetail coin="BTC" />);
      expect(screen.getAllByTestId('perps-market-pro-toggle')).toHaveLength(1);

      await act(async () => {
        fireEvent.click(screen.getByText('perpsOrderBookTab'));
      });
      expect(screen.queryByTestId('perps-market-pro-toggle')).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-market-pro-toggle'));
      });

      expect(screen.getByTestId('perps-simple-chart')).toBeInTheDocument();
    } finally {
      useWalletStore.setState({ status: wallet.status, currentAccount: wallet.currentAccount });
    }
  });

  it('renders 62/38 split layout in Pro Mode at >= 560px', async () => {
    setWideViewport(true);
    usePerpsStore.setState({ proMode: true });
    render(<PerpsMarketDetail coin="BTC" />);

    await waitFor(() => {
      expect(screen.getByTestId('perps-pro-split')).toBeInTheDocument();
    });
    expect(screen.getByTestId('perps-order-book')).toBeInTheDocument();
    expect(screen.getByTestId('perps-candlestick-chart')).toBeInTheDocument();
  });

  it('disables Long/Short actions when Close-Only Safe Mode is active', async () => {
    mockRuntime.closeOnly = true;
    render(<PerpsMarketDetail coin="BTC" />);

    expect(await screen.findByTestId('perps-close-only-banner')).toBeInTheDocument();
    expect(screen.getByTestId('perps-open-long-cta')).toBeDisabled();
    expect(screen.getByTestId('perps-open-short-cta')).toBeDisabled();
  });

  it('resolves mixed-case kPEPE mids via shared lookupPerpsMid in market detail view', async () => {
    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, coin: 'kPEPE', markPx: '100' }],
      mids: { kPEPE: '123.45' }
    });
    render(<PerpsMarketDetail coin="KPEPE" />);
    await waitFor(() => {
      expect(mockFetchCandleSnapshot).toHaveBeenCalled();
    });
    expect(screen.getByText(/\$123\.45/)).toBeInTheDocument();
  });

  it('resumes the pending detail trade only after hydrated onboarding consent', () => {
    usePerpsStore.setState({ prefsHydrated: false, acceptedTermsVersion: undefined });
    render(<PerpsMarketDetail coin="BTC" />);
    fireEvent.click(screen.getByTestId('perps-open-long-cta'));
    expect(screen.queryByTestId('perps-onboarding')).not.toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith('/perps/trade/BTC?side=long');
    jest.mocked(navigate).mockClear();

    act(() => {
      usePerpsStore.setState({ prefsHydrated: true, acceptedTermsVersion: undefined });
    });
    fireEvent.click(screen.getByTestId('perps-open-short-cta'));
    expect(screen.getByTestId('perps-onboarding')).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('perps-onboarding-consent'));
    fireEvent.click(screen.getByTestId('perps-onboarding-continue'));

    expect(navigate).toHaveBeenCalledWith('/perps/trade/BTC?side=short');
    expect(screen.getByTestId('perps-onboarding-drawer')).toHaveAttribute('data-state', 'closed');
  });

  it('falls back to /markets/perps on cold-open back', () => {
    render(<PerpsMarketDetail coin="BTC" />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenCalledWith('/markets/perps', HistoryAction.Replace);
    expect(goBack).not.toHaveBeenCalled();
  });

  it('renders neutral pill tone for sub-threshold and NaN 24h deltas', () => {
    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, prevDayPx: '0', change24hPct: 0.05 }]
    });
    const { rerender } = render(<PerpsMarketDetail coin="BTC" />);
    const smallPosPill = screen.getByText('+0.05%').parentElement!;
    expect(smallPosPill.className).toContain('bg-fill');
    expect(smallPosPill.className).not.toContain('bg-positive-tint');
    expect(smallPosPill.className).not.toContain('bg-negative-tint');

    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, prevDayPx: '0', change24hPct: -0.05 }]
    });
    rerender(<PerpsMarketDetail coin="BTC" />);
    const smallNegPill = screen.getByText('-0.05%').parentElement!;
    expect(smallNegPill.className).toContain('bg-fill');
    expect(smallNegPill.className).not.toContain('bg-positive-tint');
    expect(smallNegPill.className).not.toContain('bg-negative-tint');

    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, prevDayPx: '0', change24hPct: Number.NaN }]
    });
    rerender(<PerpsMarketDetail coin="BTC" />);
    const nanPill = screen.getByText(EMPTY_METRIC_DASH).parentElement!;
    expect(nanPill.className).toContain('bg-fill');
    expect(nanPill.className).not.toContain('bg-positive-tint');
    expect(nanPill.className).not.toContain('bg-negative-tint');
  });

  it('disables opening orders while a market is missing and tolerates an unavailable candle response', async () => {
    mockFetchCandleSnapshot.mockRejectedValueOnce(new Error('Candles unavailable'));
    render(<PerpsMarketDetail coin="UNKNOWN" />);

    await act(async () => {
      expect(mockFetchCandleSnapshot).toHaveBeenCalledWith(
        'UNKNOWN',
        '1h',
        expect.any(Number),
        expect.any(Number),
        expect.any(AbortSignal)
      );
    });
    expect(screen.getByTestId('perps-market-price')).toHaveTextContent('$0.00');
    expect(screen.getByText('perpsChartEmpty')).toBeInTheDocument();
    expect(screen.getByTestId('perps-open-long-cta')).toBeDisabled();
    expect(screen.getByTestId('perps-open-short-cta')).toBeDisabled();
  });

  it('toggles Pro Mode in the command flow and displays entry and liquidation levels', async () => {
    const wallet = useWalletStore.getState();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
    try {
      usePerpsStore.setState({
        mids: {},
        prefsHydrated: true,
        acceptedTermsVersion: '1',
        proMode: false,
        markets: [{ ...BTC_MARKET, change24hPct: -2, fundingRate: 'unavailable' }],
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            accountValueUsd: '500',
            withdrawableUsd: '450',
            spotUsdcUsd: '0',
            clearinghouse: {
              marginSummary: { accountValue: '500', totalNtlPos: '1000', totalRawUsd: '500', totalMarginUsed: '50' },
              crossMarginSummary: {
                accountValue: '500',
                totalNtlPos: '1000',
                totalRawUsd: '500',
                totalMarginUsed: '50'
              },
              crossMaintenanceMarginUsed: '1',
              withdrawable: '450',
              time: 1,
              assetPositions: [
                {
                  type: 'oneWay',
                  position: {
                    coin: 'BTC',
                    szi: '0.01',
                    leverage: { type: 'cross', value: 10 },
                    entryPx: '94000',
                    positionValue: '950',
                    unrealizedPnl: '10',
                    returnOnEquity: '0.1',
                    liquidationPx: '85000',
                    marginUsed: '50',
                    maxLeverage: 40
                  }
                }
              ]
            },
            openOrders: [],
            updatedAt: 1
          }
        }
      });
      render(
        <FlowPresentationProvider value="command">
          <PerpsMarketDetail coin="BTC" />
        </FlowPresentationProvider>
      );

      expect(screen.getByTestId('perps-market-price')).toHaveTextContent('$95,000.00');
      expect(screen.getByText('-2.00%')).toBeInTheDocument();
      expect(screen.getByText('perpsFundingRate').parentElement).toHaveTextContent(EMPTY_METRIC_DASH);

      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-market-pro-toggle'));
      });
      expect(await screen.findByTestId('perps-candlestick-chart')).toBeInTheDocument();
      await waitFor(() => {
        expect(mockCreatePriceLine).toHaveBeenCalledWith(expect.objectContaining({ price: 94000 }));
        expect(mockCreatePriceLine).toHaveBeenCalledWith(expect.objectContaining({ price: 85000 }));
      });
    } finally {
      useWalletStore.setState({ status: wallet.status, currentAccount: wallet.currentAccount });
    }
  });
});
