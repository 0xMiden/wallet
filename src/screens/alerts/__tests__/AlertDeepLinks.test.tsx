import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { usePerpsStore } from 'lib/perps/store';
import { buildPredictionsPrefsStorageKey, usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';
import { PerpsMarketDetail } from 'screens/perps/PerpsMarketDetail';
import { PerpsPositionDetail } from 'screens/perps/PerpsPositionDetail';
import { PredictionsEventDetail } from 'screens/predictions/PredictionsEventDetail';

import { AccountMismatchBanner } from '../AccountMismatchBanner';

let mockLocation = { pathname: '/', search: '' };

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
    i18n: { resolvedLanguage: 'en' }
  })
}));
jest.mock('lib/woozie', () => ({
  HistoryAction: { Push: 'push', Replace: 'replace' },
  goBack: jest.fn(),
  navigate: jest.fn(),
  useLocation: () => mockLocation
}));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('screens/markets/RelatedMarketsSection', () => ({ RelatedMarketsSection: () => null }));
jest.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AreaChart: ({ children }: { children: React.ReactNode }) => <svg>{children}</svg>,
  Area: () => null,
  ReferenceLine: () => null,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => 'mainnet',
  getEffectiveRpcUrl: () => 'https://rpc.mainnet.miden.io'
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': tid }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={tid}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));
jest.mock(
  'lightweight-charts',
  () => ({
    CandlestickSeries: 'CandlestickSeries',
    createChart: jest.fn(() => ({
      addSeries: jest.fn(() => ({
        setData: jest.fn(),
        applyOptions: jest.fn(),
        createPriceLine: jest.fn(),
        removePriceLine: jest.fn()
      })),
      applyOptions: jest.fn(),
      timeScale: () => ({ fitContent: jest.fn() }),
      remove: jest.fn()
    }))
  }),
  { virtual: true }
);
const mockExchangeClient = { placeOrder: jest.fn(), updateIsolatedMargin: jest.fn() };
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
const mockPerpsInfoClient = {
  fetchCandleSnapshot: jest.fn().mockResolvedValue([]),
  fetchL2Book: jest.fn().mockResolvedValue(null)
};
const mockPredictionsWsConnection = {
  subscribeOutcomeCandles: jest.fn(() => jest.fn()),
  subscribeOutcomeBook: jest.fn(() => jest.fn()),
  reset: jest.fn()
};
const mockVenueClient = {
  fetchOutcomeCandles: jest.fn().mockResolvedValue([]),
  fetchMergedOrderBook: jest.fn().mockResolvedValue({
    outcomeId: 103,
    yesCoin: '#1030',
    time: 1,
    yesBids: [],
    yesAsks: [],
    noBids: [],
    noAsks: []
  }),
  getWsConnection: () => mockPredictionsWsConnection
};

jest.mock('screens/perps/usePerpsRuntime', () => ({
  usePerpsRuntime: () => ({
    closeOnly: false,
    snapshot: { network: 'mainnet', status: 'ready', config: null, derived: null, lastFetch: null },
    perpsConfig: { termsVersion: 'v1' },
    accountPublicKey: 'miden1active',
    infoClient: mockPerpsInfoClient,
    exchangeClient: mockExchangeClient,
    refreshSnapshot: mockRefreshSnapshot
  })
}));
jest.mock('screens/predictions/usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    closeOnly: false,
    predictionsConfig: { termsVersion: 'v1' },
    venueClient: mockVenueClient
  })
}));

const marginBurnerAddress = '0x1111111111111111111111111111111111111111';

function seedMarginAlert(id: string, coin: string) {
  const accountPublicKey = 'miden1active';
  const network = 'mainnet';
  const scope = buildAlertScopeKey(accountPublicKey, network);
  useAlertsStore.getState().recordInboxItem(scope, {
    id,
    notificationId: 500,
    dedupKey: id,
    kind: 'liquidation_urgent',
    category: 'perps',
    severity: 'urgent',
    accountPublicKey,
    network,
    burnerAddress: marginBurnerAddress,
    redactedTitle: 'Urgent',
    redactedBody: 'Open',
    detailedTitle: 'Margin warning',
    detailedBody: `${coin} margin low`,
    route: `/perps/position/${coin}`,
    createdAt: Date.now()
  });
  return scope;
}

function seedPerpsPosition(leverageType: 'isolated' | 'cross') {
  usePerpsStore.setState({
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
        change24hPct: 3.15,
        dayNtlVlm: '1000000000',
        openInterest: '500000000',
        fundingRate: '0.0001',
        nextFundingTime: 1_700_003_600_000
      }
    ],
    mids: { BTC: '98000' },
    burners: [{ index: 0, address: marginBurnerAddress, alias: 'Main', createdAt: 1 }],
    activeBurnerIndex: 0,
    burnerSnapshots: {
      0: {
        burnerIndex: 0,
        address: marginBurnerAddress,
        userRole: 'user',
        activated: true,
        accountValueUsd: '600',
        withdrawableUsd: '400',
        spotUsdcUsd: '0',
        clearinghouse: {
          time: Date.now(),
          marginSummary: { accountValue: '600', totalNtlPos: '980', totalRawUsd: '600', totalMarginUsed: '100' },
          crossMarginSummary: { accountValue: '600', totalNtlPos: '980', totalRawUsd: '600', totalMarginUsed: '100' },
          crossMaintenanceMarginUsed: '10',
          withdrawable: '400',
          assetPositions: [
            {
              type: 'oneWay',
              position: {
                coin: 'BTC',
                szi: '0.01',
                entryPx: '95000',
                positionValue: '980',
                unrealizedPnl: '30',
                returnOnEquity: '0.3',
                liquidationPx: '86000',
                marginUsed: '100',
                maxLeverage: 40,
                leverage: { type: leverageType, value: 10 },
                cumFunding: { allTime: '0', sinceOpen: '0', sinceChange: '0' }
              }
            }
          ]
        },
        openOrders: [],
        updatedAt: Date.now()
      }
    }
  });
}

describe('Alert Deep-Links & Account Mismatch Banner', () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = jest.fn();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockLocation = { pathname: '/', search: '' };
    useAlertsStore.getState().reset();
    useAlertsStore.setState({ hydrated: true });
    usePerpsStore.setState({ acceptedTermsVersion: 'v1', prefsHydrated: true });
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: {
        publicKey: 'miden1active',
        name: 'Active Wallet',
        isPublic: false,
        type: WalletType.OnChain,
        hdIndex: 0,
        authScheme: 'ecdsa'
      },
      accounts: [
        {
          publicKey: 'miden1active',
          name: 'Active Wallet',
          isPublic: false,
          type: WalletType.OnChain,
          hdIndex: 0,
          authScheme: 'ecdsa'
        },
        {
          publicKey: 'miden1other999',
          name: 'Trading Vault',
          isPublic: false,
          type: WalletType.OnChain,
          hdIndex: 1,
          authScheme: 'ecdsa'
        }
      ]
    });
  });

  it.each(['market', 'position'] as const)(
    'waits for a covered Perps %s alert page to become active',
    async surface => {
      seedPerpsPosition('cross');
      const { markets } = usePerpsStore.getState();
      usePerpsStore.setState({ markets: [] });
      const isMarket = surface === 'market';
      const Detail = isMarket ? PerpsMarketDetail : PerpsPositionDetail;
      const pathname = `/perps/${surface}/BTC`;
      const eventId = `evt-covered-perps-${surface}`;
      const scope = seedMarginAlert(eventId, 'BTC');
      mockLocation = {
        pathname,
        search: isMarket ? `?action=trade&side=short&alertId=${eventId}` : `?action=add-margin&alertId=${eventId}`
      };
      const page = (active: boolean) => (
        <PageActiveContext.Provider value={active}>
          <Detail coin="BTC" />
        </PageActiveContext.Provider>
      );

      const view = render(page(false));
      await act(async () => usePerpsStore.setState({ markets }));
      expect(navigate).not.toHaveBeenCalled();
      expect(screen.queryByTestId('cross-margin-rescue-drawer')).toBeNull();
      const inboxItem = () => useAlertsStore.getState().inboxByScope[scope]?.find(item => item.id === eventId);
      expect(inboxItem()).toMatchObject({ id: eventId });
      expect(inboxItem()?.readAt).toBeUndefined();

      view.rerender(page(true));
      const navigation = isMarket ? [[pathname, 'replace'], ['/perps/trade/BTC?side=short']] : [[pathname, 'replace']];
      await waitFor(() => expect(jest.mocked(navigate).mock.calls).toEqual(navigation));
      expect(Boolean(screen.queryByTestId('cross-margin-rescue-drawer'))).toBe(!isMarket);
      expect(inboxItem()?.readAt).toEqual(expect.any(Number));
      view.rerender(page(true));
      expect(jest.mocked(navigate).mock.calls).toEqual(navigation);
    }
  );

  it.each(['market', 'position'] as const)('creates a Perps %s alert from its actual mark quote', async surface => {
    seedPerpsPosition('cross');
    usePerpsStore.setState(state => ({
      markets: [{ ...state.markets[0]!, midPx: '100', markPx: '102' }],
      mids: { BTC: '100' }
    }));
    const Detail = surface === 'market' ? PerpsMarketDetail : PerpsPositionDetail;
    render(<Detail coin="BTC" />);
    fireEvent.click(screen.getByTestId(`perps-${surface}-alert-bell`));
    const drawer = within(await screen.findByTestId('quick-alert-drawer'));
    const liveQuote = drawer.queryByText('$102.00')?.textContent;
    fireEvent.change(drawer.getByTestId('quick-alert-target-input'), { target: { value: '101' } });
    fireEvent.click(drawer.getByTestId('quick-alert-save-btn'));

    const rule = useAlertsStore.getState().rulesByScope[buildAlertScopeKey('miden1active', 'mainnet')]?.[0];
    expect(rule?.params).toMatchObject({ direction: 'below', targetPrice: '101', priceBasis: 'mark' });
    expect(liveQuote).toBe('$102.00');
  });

  it('passes the exact alert ID to Deposit for the verified cross-margin burner', async () => {
    seedPerpsPosition('cross');
    usePerpsStore.setState(state => ({
      burners: [
        ...state.burners,
        { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Selected', createdAt: 2 }
      ],
      activeBurnerIndex: 1
    }));
    seedMarginAlert('alert-cross-margin', 'BTC');
    mockLocation = { pathname: '/perps/position/BTC', search: '?action=add-margin&alertId=alert-cross-margin' };

    render(<PerpsPositionDetail coin="BTC" />);

    await waitFor(() => expect(screen.getByTestId('cross-margin-rescue-drawer')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('cross-margin-deposit-btn'));
    expect(navigate).toHaveBeenLastCalledWith({
      pathname: '/perps/deposit',
      state: { alertId: 'alert-cross-margin' }
    });
  });

  it('opens isolated margin modal on isolated position with ?action=add-margin and marks alert read', async () => {
    seedPerpsPosition('isolated');
    const scope = seedMarginAlert('alert-pos-1', 'BTC');
    mockLocation = { pathname: '/perps/position/BTC', search: '?action=add-margin&alertId=alert-pos-1' };

    render(<PerpsPositionDetail coin="BTC" />);

    await waitFor(() => expect(screen.getByRole('heading', { name: /perpsMarginDrawerTitle/ })).toBeInTheDocument());
    expect(useAlertsStore.getState().inboxByScope[scope]?.[0]?.readAt).toBeDefined();
    expect(navigate).toHaveBeenCalledWith('/perps/position/BTC', 'replace');
  });

  it('opens ClosePositionDrawer on ?action=close and EditTpSlDrawer on ?action=tpsl', async () => {
    seedPerpsPosition('cross');
    mockLocation = { pathname: '/perps/position/BTC', search: '?action=close' };
    const { rerender } = render(<PerpsPositionDetail coin="BTC" />);
    await waitFor(() => expect(screen.getByRole('heading', { name: /perpsCloseDrawerTitle/ })).toBeInTheDocument());

    mockLocation = { pathname: '/perps/position/BTC', search: '?action=tpsl' };
    rerender(<PerpsPositionDetail coin="BTC" />);
    await waitFor(() => expect(screen.getByRole('heading', { name: /perpsTpSlDrawerTitle/ })).toBeInTheDocument());
  });

  it('routes ?action=trade&side=1 on PredictionsEventDetail to trade ticket for NO side', async () => {
    const market: PredictionOutcomeMarket = {
      venue: 'hyperliquid-hip4',
      outcomeId: 103,
      questionId: 10,
      title: 'Will ETH reach $5k?',
      shortLabel: 'ETH > $5k',
      description: 'Resolves YES if ETH exceeds $5,000.',
      category: 'crypto',
      yesPx: '0.45',
      noPx: '0.55',
      prevYesPx: '0.42',
      midPx: '0.45',
      markPx: '0.45',
      change24hPct: 7.1,
      dayNtlVlm: '12000',
      closeTime: Date.now() + 86_400_000,
      settled: false,
      sideSpecs: [
        { side: 0, label: 'Yes', shortLabel: 'Yes', encoding: 0, coin: '#1030', balanceCoin: '#1030', assetId: 1030 },
        { side: 1, label: 'No', shortLabel: 'No', encoding: 1, coin: '#1031', balanceCoin: '#1031', assetId: 1031 }
      ],
      scalarBounds: undefined
    };
    const prefsScopeKey = buildPredictionsPrefsStorageKey('miden1active', 'mainnet');
    usePredictionsStore.setState({
      markets: [market],
      acceptedTermsVersion: 'v1',
      prefsScopeKey,
      prefsHydratedScopeKey: prefsScopeKey
    });
    mockLocation = { pathname: '/predictions/event/103', search: '?action=trade&side=1' };

    render(<PredictionsEventDetail eventId={103} />);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions/trade/103?side=1&action=buy'));
  });

  it('shows and dismisses AccountMismatchBanner when pendingMismatchAccount differs from active account', () => {
    useAlertsStore.getState().setPendingMismatchAccount('miden1other999');
    render(<AccountMismatchBanner />);

    const banner = screen.getByTestId('alerts-account-mismatch-banner');
    expect(banner).toBeInTheDocument();
    expect(banner.textContent).toContain('Trading Vault');

    fireEvent.click(screen.getByTestId('alerts-dismiss-mismatch-btn'));
    expect(useAlertsStore.getState().pendingMismatchAccount).toBeNull();
    expect(screen.queryByTestId('alerts-account-mismatch-banner')).toBeNull();
  });

  it('routes ?action=trade&alertId=... on PerpsMarketDetail to trade flow and marks alert read', async () => {
    seedPerpsPosition('cross');
    const scope = buildAlertScopeKey('miden1active', 'mainnet');
    useAlertsStore.getState().recordInboxItem(scope, {
      id: 'alert-mkt-1',
      notificationId: 501,
      dedupKey: 'dm1',
      kind: 'price_target',
      category: 'perps',
      severity: 'normal',
      network: 'mainnet',
      redactedTitle: 'Bread Alert',
      redactedBody: 'Safe',
      detailedTitle: 'BTC-PERP crossed above 98000',
      detailedBody: 'Target hit',
      route: '/perps/market/BTC',
      createdAt: Date.now()
    });
    mockLocation = { pathname: '/perps/market/BTC', search: '?action=trade&alertId=alert-mkt-1' };

    render(<PerpsMarketDetail coin="BTC" />);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/perps/trade/BTC'));
    expect(useAlertsStore.getState().inboxByScope[scope]?.[0]?.readAt).toBeDefined();
  });

  it('resolves mixed-case Hyperliquid coins like kPEPE case-insensitively across PerpsPositionDetail and PerpsMarketDetail', async () => {
    usePerpsStore.setState({
      markets: [
        {
          coin: 'kPEPE',
          assetIndex: 9,
          szDecimals: 0,
          maxLeverage: 10,
          markPx: '0.025',
          midPx: '0.025',
          prevDayPx: '0.024',
          change24hPct: 4.2,
          openInterest: '500000',
          fundingRate: '0.0001'
        } as any
      ],
      mids: { kPEPE: '0.025' },
      burners: [{ index: 0, address: marginBurnerAddress, isSelected: true } as any],
      activeBurnerIndex: 0,
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: marginBurnerAddress,
          clearinghouse: {
            assetPositions: [
              {
                position: {
                  coin: 'kPEPE',
                  szi: '1000',
                  entryPx: '0.022',
                  liquidationPx: '0.015',
                  unrealizedPnl: '3.0',
                  returnOnEquity: '0.12',
                  marginUsed: '5.0',
                  cumFunding: { sinceOpen: '0.01' },
                  leverage: { type: 'isolated', value: 5 }
                }
              }
            ]
          }
        } as any
      }
    });

    seedMarginAlert('alert-pos-kpepe', 'kPEPE');
    mockLocation = { pathname: '/perps/position/KPEPE', search: '?action=add-margin&alertId=alert-pos-kpepe' };
    render(<PerpsPositionDetail coin="KPEPE" />);
    await waitFor(() => expect(screen.getByRole('heading', { name: /perpsMarginDrawerTitle/ })).toBeInTheDocument());

    mockLocation = { pathname: '/perps/market/KPEPE', search: '?action=trade' };
    render(<PerpsMarketDetail coin="KPEPE" />);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/perps/trade/kPEPE'));
  });
});
