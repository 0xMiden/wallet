import React from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { makeWatchlistKey, useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { hapticSelection } from 'lib/mobile/haptics';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import { beginFlow } from 'lib/telemetry';
import { navigate } from 'lib/woozie';

import { PerpsRoot } from '../PerpsRoot';

jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => false }));

const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
const mockCancelOrders = jest.fn().mockResolvedValue({});

let mockRuntimeState = {
  closeOnly: false,
  perpsConfig: {
    apiUrl: 'https://api.hyperliquid.xyz',
    wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
    isTestnet: false,
    platforms: { ios: true, android: true, extension: true, desktop: true },
    maxBuilderFeeBps: 0,
    maxLeverage: 40,
    termsVersion: '2026-12-01'
  },
  accountPublicKey: 'mid1acct',
  refreshSnapshot: mockRefreshSnapshot,
  exchangeClient: { cancelOrders: mockCancelOrders }
};

jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => mockRuntimeState
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/telemetry', () => ({
  beginFlow: jest.fn(() => ({ complete: jest.fn(), cancel: jest.fn(), fail: jest.fn(), step: jest.fn() }))
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div data-testid="drawer">
        <button type="button" data-testid="drawer-dismiss-trigger" onClick={() => onOpenChange?.(false)} />
        {children}
      </div>
    ) : null,
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

describe('PerpsRoot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRuntimeState.closeOnly = false;
    usePerpsStore.setState({
      loaded: true,
      prefsHydrated: true,
      burnerLoadError: null,
      acceptedTermsVersion: '2026-12-01',
      activeBurnerIndex: 0,
      burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x1111111111111111111111111111111111111111',
          userRole: 'user',
          activated: true,
          accountValueUsd: '500.00',
          withdrawableUsd: '320.00',
          spotUsdcUsd: '0',
          clearinghouse: {
            marginSummary: {
              accountValue: '500.00',
              totalNtlPos: '1000',
              totalRawUsd: '500',
              totalMarginUsed: '180.00'
            },
            crossMarginSummary: {
              accountValue: '500.00',
              totalNtlPos: '1000',
              totalRawUsd: '500',
              totalMarginUsed: '180.00'
            },
            crossMaintenanceMarginUsed: '25',
            withdrawable: '320.00',
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  coin: 'BTC',
                  szi: '0.01',
                  leverage: { type: 'cross', value: 10 },
                  entryPx: '95000',
                  positionValue: '1234.56789',
                  unrealizedPnl: '25.5',
                  returnOnEquity: '0.25',
                  liquidationPx: '70000',
                  marginUsed: '98',
                  maxLeverage: 40
                }
              }
            ],
            time: 1_700_000_000_000
          },
          openOrders: [{ coin: 'BTC', side: 'B', limitPx: '90000', sz: '0.01', oid: 7, timestamp: 1, origSz: '0.01' }],
          updatedAt: 1
        }
      },
      markets: [
        {
          assetIndex: 0,
          coin: 'BTC',
          szDecimals: 4,
          maxLeverage: 40,
          onlyIsolated: false,
          markPx: '98000',
          oraclePx: '98000',
          midPx: '98000',
          prevDayPx: '95000',
          change24hPct: 3.16,
          dayNtlVlm: '1200000000',
          openInterest: '600000000',
          fundingRate: '0.00012',
          nextFundingTime: 1_700_003_600_000
        },
        {
          assetIndex: 1,
          coin: 'ETH',
          szDecimals: 3,
          maxLeverage: 25,
          onlyIsolated: false,
          markPx: '3500',
          oraclePx: '3500',
          midPx: '3500',
          prevDayPx: '3600',
          change24hPct: -2.78,
          dayNtlVlm: '500000000',
          openInterest: '200000000',
          fundingRate: '-0.00005',
          nextFundingTime: 1_700_003_600_000
        }
      ],
      mids: {},
      feedStale: false
    });
  });

  it('shows skeleton instead of $0.00 when store is not yet loaded', () => {
    usePerpsStore.setState({ loaded: false, prefsHydrated: false, acceptedTermsVersion: undefined });
    render(<PerpsRoot />);
    expect(screen.getByTestId('perps-root-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-enable-banner')).not.toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
  });

  it('waits for burner discovery before showing the enable banner', () => {
    usePerpsStore.setState({
      loaded: false,
      prefsHydrated: true,
      acceptedTermsVersion: undefined,
      burners: [],
      burnerSnapshots: {}
    });
    const { rerender } = render(<PerpsRoot />);

    expect(screen.getByTestId('perps-root-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-enable-banner')).not.toBeInTheDocument();

    act(() => usePerpsStore.setState({ loaded: true }));
    rerender(<PerpsRoot />);
    expect(screen.getByTestId('perps-enable-banner')).toBeInTheDocument();
  });

  it('renders localized unavailability state instead of infinite skeleton or onboarding when burnerLoadError is set', () => {
    usePerpsStore.setState({ loaded: false, acceptedTermsVersion: undefined, burnerLoadError: 'no-evm-key' });
    const { rerender } = render(<PerpsRoot />);

    expect(screen.getByTestId('perps-root-unavailable')).toHaveTextContent('perpsUnavailableNoEvmKey');
    expect(screen.queryByTestId('perps-root-loading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('perps-onboarding')).not.toBeInTheDocument();

    act(() => {
      usePerpsStore.setState({ burnerLoadError: 'load-failed' });
    });
    rerender(<PerpsRoot />);
    expect(screen.getByTestId('perps-root-unavailable')).toHaveTextContent('perpsBurnerLoadFailed');
  });

  it('allows browsing markets with an inline enable banner and opens onboarding drawer when triggered', () => {
    usePerpsStore.setState({ loaded: true, acceptedTermsVersion: undefined, burners: [], burnerSnapshots: {} });
    render(<PerpsRoot />);
    expect(screen.getByTestId('perps-enable-banner')).toBeInTheDocument();
    expect(screen.getByTestId('perps-market-row-ETH')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('perps-enable-trigger'));
    expect(screen.getByTestId('perps-onboarding-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('perps-onboarding')).toBeInTheDocument();
  });

  it('stays on Markets when enabling Perps after dismissing a quick trade', () => {
    usePerpsStore.setState({
      acceptedTermsVersion: undefined,
      burners: [],
      burnerSnapshots: {},
      hasAnyExposure: false,
      hasRestoredBurners: false
    });
    render(<PerpsRoot />);

    fireEvent.click(screen.getByTestId('perps-quick-trade-BTC'));
    expect(screen.getByTestId('perps-onboarding')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('drawer-dismiss-trigger'));
    expect(screen.queryByTestId('perps-onboarding')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('perps-enable-trigger'));
    fireEvent.click(screen.getByTestId('perps-onboarding-consent'));
    fireEvent.click(screen.getByTestId('perps-onboarding-continue'));

    expect(navigate).not.toHaveBeenCalled();
  });

  it('resumes the quick trade when Perps consent is accepted directly', () => {
    usePerpsStore.setState({ acceptedTermsVersion: undefined });
    render(<PerpsRoot />);

    fireEvent.click(screen.getByTestId('perps-quick-trade-BTC'));
    fireEvent.click(screen.getByTestId('perps-onboarding-consent'));
    fireEvent.click(screen.getByTestId('perps-onboarding-continue'));
    expect(navigate).toHaveBeenCalledWith('/perps/trade/BTC?side=long');
  });

  it('begins perps telemetry flow, filters markets, opens switcher/orders/settings, and navigates to market/position', () => {
    render(<PerpsRoot />);

    expect(beginFlow).toHaveBeenCalledWith('perps');
    expect(screen.getByTestId('perps-equity-value')).toHaveTextContent('$500.00');

    fireEvent.click(screen.getByTestId('perps-market-row-ETH'));
    expect(navigate).toHaveBeenCalledWith('/perps/market/ETH');

    const positionRow = screen.getByTestId('perps-position-row-BTC');
    expect(screen.getByTitle('$1,234.56789')).toHaveTextContent('$1,234.57');
    fireEvent.click(positionRow);
    expect(navigate).toHaveBeenCalledWith('/perps/position/BTC');
  });

  it('renders Close-Only Safe Mode banner, disables Deposit & new markets, and leaves Withdraw/Positions/Orders active', () => {
    mockRuntimeState.closeOnly = true;
    render(<PerpsRoot />);

    expect(screen.getByTestId('perps-close-only-banner')).toBeInTheDocument();
    expect(screen.getByTestId('perps-action-deposit')).toBeDisabled();
    expect(screen.getByTestId('perps-action-withdraw')).toBeEnabled();
    expect(screen.getByTestId('perps-position-row-BTC')).toBeEnabled();
    expect(screen.getByTestId('perps-open-orders-trigger')).toBeEnabled();
    expect(screen.getByTestId('perps-market-row-ETH')).toBeDisabled();
  });

  it('resets filter and scroll position on markets-tab-reset without standalone header or search', () => {
    const scrollToSpy = jest.fn();
    render(
      <div className="overflow-y-auto" data-testid="perps-scroll-host">
        <PerpsRoot />
      </div>
    );
    Object.defineProperty(screen.getByTestId('perps-scroll-host'), 'scrollTo', { value: scrollToSpy });

    expect(screen.queryByTestId('perps-market-search')).not.toBeInTheDocument();
    expect(screen.getByTestId('perps-settings-trigger')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('perps-filter-watchlist'));
    expect(screen.queryByTestId('perps-market-row-ETH')).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new CustomEvent('markets-tab-reset'));
    });

    expect(screen.getByTestId('perps-filter-all')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('perps-market-row-ETH')).toBeInTheDocument();
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('shows the starred Perps market and hides unstarred markets in the watchlist filter', () => {
    const watched = useMarketsWatchlistStore.getState().items;
    try {
      useMarketsWatchlistStore.setState({
        items: [{ key: makeWatchlistKey('perps', 'BTC'), kind: 'perps', id: 'BTC', addedAt: 1 }]
      });
      render(<PerpsRoot />);

      fireEvent.click(screen.getByTestId('perps-filter-watchlist'));

      expect(screen.getByTestId('perps-market-row-BTC')).toBeInTheDocument();
      expect(screen.queryByTestId('perps-market-row-ETH')).not.toBeInTheDocument();
    } finally {
      useMarketsWatchlistStore.setState({ items: watched });
    }
  });

  it('plays a selection haptic only when the user changes the market filter', () => {
    render(<PerpsRoot />);
    const all = screen.getByTestId('perps-filter-all');
    const volume = screen.getByTestId('perps-filter-volume');

    fireEvent.click(all);
    expect(hapticSelection).not.toHaveBeenCalled();

    fireEvent.click(volume);
    expect(volume).toHaveAttribute('aria-selected', 'true');
    expect(hapticSelection).toHaveBeenCalledTimes(1);

    fireEvent.click(volume);
    act(() => window.dispatchEvent(new CustomEvent('markets-tab-reset')));
    expect(all).toHaveAttribute('aria-selected', 'true');
    expect(hapticSelection).toHaveBeenCalledTimes(1);
  });

  it('keeps portfolio card, switcher, settings, and Withdraw/History visible when needsOnboarding is true with exposure or prior terms', () => {
    usePerpsStore.setState({ loaded: true, prefsHydrated: true, acceptedTermsVersion: undefined });
    render(<PerpsRoot />);

    expect(screen.queryByTestId('perps-enable-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('perps-equity-value')).toHaveTextContent('$500.00');
    expect(screen.getByTestId('perps-burner-switcher-trigger')).toBeInTheDocument();
    expect(screen.getByTestId('perps-settings-trigger')).toBeInTheDocument();
    expect(screen.getByTestId('perps-action-withdraw')).toBeInTheDocument();
    expect(screen.getByTestId('perps-action-history')).toBeInTheDocument();

    // Deposit still routes through onboarding when terms are not yet accepted
    fireEvent.click(screen.getByTestId('perps-action-deposit'));
    expect(screen.getByTestId('perps-onboarding')).toBeInTheDocument();
  });

  it('keeps portfolio card visible when unactivated single burner has exposure, restored burners, multiple burners, or prior terms', () => {
    const baseUnactivatedSnapshot: PerpsBurnerAccountSnapshot = {
      burnerIndex: 0,
      address: '0x1111111111111111111111111111111111111111',
      userRole: 'user',
      activated: false,
      accountValueUsd: '0.00',
      withdrawableUsd: '0.00',
      spotUsdcUsd: '0',
      clearinghouse: null,
      openOrders: [],
      updatedAt: 1
    };

    const cases: Array<Partial<ReturnType<typeof usePerpsStore.getState>>> = [
      { hasAnyExposure: true },
      { hasRestoredBurners: true },
      {
        burners: [
          { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
          { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Alt', createdAt: 2 }
        ]
      },
      { acceptedTermsVersion: '2025-01-01' }
    ];

    for (const override of cases) {
      usePerpsStore.setState({
        loaded: true,
        prefsHydrated: true,
        acceptedTermsVersion: undefined,
        hasAnyExposure: false,
        hasRestoredBurners: false,
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        burnerSnapshots: { 0: baseUnactivatedSnapshot },
        ...override
      });
      const { unmount } = render(<PerpsRoot />);
      expect(screen.queryByTestId('perps-enable-banner')).not.toBeInTheDocument();
      expect(screen.getByTestId('perps-equity-value')).toBeInTheDocument();
      unmount();
    }
  });

  it('waits for seeded Burner #0 snapshot before showing enable banner or portfolio card', () => {
    usePerpsStore.setState({
      loaded: true,
      prefsHydrated: true,
      acceptedTermsVersion: undefined,
      hasAnyExposure: false,
      hasRestoredBurners: false,
      burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
      burnerSnapshots: {}
    });
    const { rerender } = render(<PerpsRoot />);

    expect(screen.getByTestId('perps-equity-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-enable-banner')).not.toBeInTheDocument();

    act(() =>
      usePerpsStore.setState({
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: false,
            accountValueUsd: '0.00',
            withdrawableUsd: '0.00',
            spotUsdcUsd: '0',
            clearinghouse: null,
            openOrders: [],
            updatedAt: 1
          }
        }
      })
    );
    rerender(<PerpsRoot />);
    expect(screen.getByTestId('perps-enable-banner')).toBeInTheDocument();

    act(() =>
      usePerpsStore.setState({
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            accountValueUsd: '10.00',
            withdrawableUsd: '10.00',
            spotUsdcUsd: '10',
            clearinghouse: null,
            openOrders: [],
            updatedAt: 2
          }
        }
      })
    );
    rerender(<PerpsRoot />);
    expect(screen.queryByTestId('perps-enable-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('perps-equity-value')).toHaveTextContent('$10.00');
  });

  it('reorders markets on column sort and resets stale sort when switching filters', () => {
    const [btcMarket, ethMarket] = usePerpsStore.getState().markets;
    usePerpsStore.setState({
      markets: [
        ethMarket!,
        btcMarket!,
        {
          assetIndex: 2,
          coin: 'SOL',
          szDecimals: 2,
          maxLeverage: 20,
          onlyIsolated: false,
          markPx: '200',
          oraclePx: '200',
          midPx: '200',
          prevDayPx: '188',
          change24hPct: 6.5,
          dayNtlVlm: '2500000000',
          openInterest: '150000000',
          fundingRate: '0.00002',
          nextFundingTime: 1_700_003_600_000
        }
      ]
    });

    render(<PerpsRoot />);

    const rowCoins = () =>
      screen
        .getAllByTestId(/^perps-market-row-/)
        .map(el => el.getAttribute('data-testid')?.replace('perps-market-row-', ''));
    const headerSort = (testId: string) => screen.getByTestId(testId).closest('[role="columnheader"]');

    // Default input order starts with ETH
    expect(rowCoins()).toEqual(['ETH', 'BTC', 'SOL']);
    expect(headerSort('perps-sort-price')).toHaveAttribute('aria-sort', 'none');

    // Price descending moves BTC ($98k) to index 0
    fireEvent.click(screen.getByTestId('perps-sort-price'));
    expect(rowCoins()).toEqual(['BTC', 'ETH', 'SOL']);
    expect(headerSort('perps-sort-price')).toHaveAttribute('aria-sort', 'descending');

    // Switching to Volume filter resets stale price sort to 24h volume descending (SOL 2.5B first)
    fireEvent.click(screen.getByTestId('perps-filter-volume'));
    expect(rowCoins()).toEqual(['SOL', 'BTC', 'ETH']);
    expect(headerSort('perps-sort-price')).toHaveAttribute('aria-sort', 'none');

    // Return to All default order, sort by 24h change, then reset via Funding filter (BTC 0.00012 first)
    fireEvent.click(screen.getByTestId('perps-filter-all'));
    expect(rowCoins()).toEqual(['ETH', 'BTC', 'SOL']);

    fireEvent.click(screen.getByTestId('perps-sort-change'));
    expect(rowCoins()).toEqual(['SOL', 'BTC', 'ETH']);
    expect(headerSort('perps-sort-change')).toHaveAttribute('aria-sort', 'descending');

    fireEvent.click(screen.getByTestId('perps-filter-funding'));
    expect(rowCoins()).toEqual(['BTC', 'ETH', 'SOL']);
    expect(headerSort('perps-sort-change')).toHaveAttribute('aria-sort', 'none');
  });

  it.each([{ column: 'price' }, { column: 'oi' }])(
    'sorts $column in both directions using the displayed live mids',
    ({ column }) => {
      usePerpsStore.setState({ mids: { BTC: '1', ETH: '1000' } });
      render(<PerpsRoot />);
      const rowOrder = () => screen.getAllByTestId(/^perps-market-row-/).map(row => row.dataset.testid);

      fireEvent.click(screen.getByTestId(`perps-sort-${column}`));
      expect(rowOrder()).toEqual(['perps-market-row-ETH', 'perps-market-row-BTC']);

      act(() => {
        usePerpsStore.setState({ mids: { ETH: '10' } });
      });
      expect(rowOrder()).toEqual(['perps-market-row-BTC', 'perps-market-row-ETH']);
      expect(screen.getByTestId('perps-market-row-BTC')).toHaveTextContent('$98,000.00');

      fireEvent.click(screen.getByTestId(`perps-sort-${column}`));
      expect(rowOrder()).toEqual(['perps-market-row-ETH', 'perps-market-row-BTC']);
    }
  );

  it('keeps non-finite and missing values behind finite rows across filters and ascending/descending sorts', () => {
    const template = usePerpsStore.getState().markets[0]!;
    usePerpsStore.setState({
      markets: [
        {
          ...template,
          assetIndex: 10,
          coin: 'CCC',
          markPx: 'Infinity',
          oraclePx: '100',
          midPx: '100',
          prevDayPx: '0',
          change24hPct: undefined as unknown as number,
          dayNtlVlm: 'invalid',
          openInterest: 'bad',
          fundingRate: 'bad'
        },
        {
          ...template,
          assetIndex: 11,
          coin: 'BBB',
          markPx: '100',
          oraclePx: '100',
          midPx: '100',
          prevDayPx: '0',
          change24hPct: undefined as unknown as number,
          dayNtlVlm: '1000000',
          openInterest: '5',
          fundingRate: '-0.0001'
        },
        {
          ...template,
          assetIndex: 12,
          coin: 'AAA',
          markPx: '200',
          oraclePx: '200',
          midPx: '200',
          prevDayPx: '100',
          change24hPct: undefined as unknown as number,
          dayNtlVlm: '2000000',
          openInterest: '10',
          fundingRate: '0.0002'
        }
      ]
    });

    render(<PerpsRoot />);

    const rowCoins = () =>
      screen
        .getAllByTestId(/^perps-market-row-/)
        .map(el => el.getAttribute('data-testid')?.replace('perps-market-row-', ''));

    fireEvent.click(screen.getByTestId('perps-filter-volume'));
    expect(rowCoins()).toEqual(['AAA', 'BBB', 'CCC']);

    fireEvent.click(screen.getByTestId('perps-filter-funding'));
    expect(rowCoins()).toEqual(['AAA', 'BBB', 'CCC']);

    fireEvent.click(screen.getByTestId('perps-filter-all'));
    fireEvent.click(screen.getByTestId('perps-sort-price'));
    expect(rowCoins()).toEqual(['AAA', 'BBB', 'CCC']);
    fireEvent.click(screen.getByTestId('perps-sort-price'));
    expect(rowCoins()).toEqual(['BBB', 'AAA', 'CCC']);

    fireEvent.click(screen.getByTestId('perps-sort-change'));
    expect(rowCoins()[0]).toBe('AAA');
    fireEvent.click(screen.getByTestId('perps-sort-change'));
    expect(rowCoins()[0]).toBe('AAA');

    fireEvent.click(screen.getByTestId('perps-sort-oi'));
    expect(rowCoins()).toEqual(['AAA', 'BBB', 'CCC']);
    fireEvent.click(screen.getByTestId('perps-sort-oi'));
    expect(rowCoins()).toEqual(['BBB', 'AAA', 'CCC']);
  });

  it('filters markets by volume and sorts by absolute funding rate', () => {
    const [btc, eth] = usePerpsStore.getState().markets;
    usePerpsStore.setState({ markets: [btc!, { ...eth!, fundingRate: '-0.0002' }] });
    render(<PerpsRoot />);

    fireEvent.click(screen.getByText('perpsMarketFilterVolume'));
    expect(screen.getAllByTestId(/^perps-market-row-/)[0]).toHaveAttribute('data-testid', 'perps-market-row-BTC');

    fireEvent.click(screen.getByText('perpsMarketFilterFunding'));
    expect(screen.getAllByTestId(/^perps-market-row-/)[0]).toHaveAttribute('data-testid', 'perps-market-row-ETH');
  });

  it('shows stale feed and distinguishes a losing short from closed positions', () => {
    const snapshot = usePerpsStore.getState().burnerSnapshots[0]!;
    const clearinghouse = snapshot.clearinghouse!;
    const [position] = clearinghouse.assetPositions;
    usePerpsStore.setState({
      feedStale: true,
      activeBurnerIndex: 99,
      burnerSnapshots: {
        0: {
          ...snapshot,
          clearinghouse: {
            ...clearinghouse,
            assetPositions: [
              { ...position!, position: { ...position!.position, szi: '-0.01', unrealizedPnl: '-25.5' } },
              { ...position!, position: { ...position!.position, coin: 'ETH', szi: '0' } }
            ]
          }
        }
      }
    });
    render(<PerpsRoot />);

    expect(screen.getByTestId('perps-stale-feed-banner')).toBeInTheDocument();
    expect(screen.getByTestId('perps-position-row-BTC')).toHaveTextContent('perpsShort 10x');
    expect(screen.getByTestId('perps-position-row-BTC')).toHaveTextContent('-$25.50');
    expect(screen.queryByTestId('perps-position-row-ETH')).not.toBeInTheDocument();
  });

  it('has an empty portfolio before any burner snapshot is available', () => {
    usePerpsStore.setState({ burners: [], burnerSnapshots: {} });
    render(<PerpsRoot />);

    expect(screen.getByTestId('perps-equity-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-equity-value')).not.toBeInTheDocument();
    expect(screen.getByText('perpsDefaultAddressName:{"num":1}')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-open-orders-trigger')).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^perps-position-row-/)).not.toBeInTheDocument();
  });

  it('floors equity and withdrawable USD down so $4.646032 displays as $4.64 rather than $4.65', () => {
    const snapshot = usePerpsStore.getState().burnerSnapshots[0]!;
    usePerpsStore.setState({
      burnerSnapshots: {
        0: { ...snapshot, accountValueUsd: '4.646032', withdrawableUsd: '4.646032' }
      }
    });
    render(<PerpsRoot />);

    expect(within(screen.getByTestId('perps-equity-value')).getByText('$4.64')).toHaveAttribute('title', '$4.646032');
    const flooredNodes = screen.getAllByText('$4.64');
    expect(flooredNodes.length).toBeGreaterThanOrEqual(2);
    for (const node of flooredNodes) {
      expect(node).toHaveAttribute('title', '$4.646032');
    }
    expect(screen.queryByText('$4.65')).not.toBeInTheDocument();
  });
});
