import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import { beginFlow } from 'lib/telemetry';
import { navigate } from 'lib/woozie';

import { PerpsRoot } from '../PerpsRoot';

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
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) =>
    open ? <div data-testid="drawer">{children}</div> : null,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

describe('PerpsRoot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRuntimeState.closeOnly = false;
    usePerpsStore.setState({
      loaded: true,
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
                  positionValue: '980',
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
    usePerpsStore.setState({ loaded: false });
    render(<PerpsRoot />);
    expect(screen.getByTestId('perps-root-loading')).toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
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

  it('shows onboarding until acceptedTermsVersion matches config.termsVersion', () => {
    usePerpsStore.setState({ acceptedTermsVersion: undefined });
    render(<PerpsRoot />);
    expect(screen.getByTestId('perps-onboarding')).toBeInTheDocument();
  });

  it('begins perps telemetry flow, filters markets, opens switcher/orders/settings, and navigates to market/position', () => {
    render(<PerpsRoot />);

    expect(beginFlow).toHaveBeenCalledWith('perps');
    expect(screen.getByTestId('perps-equity-value')).toHaveTextContent('$500.00');

    fireEvent.click(screen.getByTestId('perps-market-row-ETH'));
    expect(navigate).toHaveBeenCalledWith('/perps/market/ETH');

    fireEvent.click(screen.getByTestId('perps-position-row-BTC'));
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

  it('filters markets by search, volume, and absolute funding rate', () => {
    const [btc, eth] = usePerpsStore.getState().markets;
    usePerpsStore.setState({ markets: [btc!, { ...eth!, fundingRate: '-0.0002' }] });
    render(<PerpsRoot />);

    fireEvent.click(screen.getByText('perpsMarketFilterVolume'));
    expect(screen.getAllByTestId(/^perps-market-row-/)[0]).toHaveAttribute('data-testid', 'perps-market-row-BTC');

    fireEvent.click(screen.getByText('perpsMarketFilterFunding'));
    expect(screen.getAllByTestId(/^perps-market-row-/)[0]).toHaveAttribute('data-testid', 'perps-market-row-ETH');

    const search = screen.getByTestId('perps-market-search');
    fireEvent.change(search, { target: { value: ' bTc ' } });
    expect(screen.getByTestId('perps-market-row-BTC')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-market-row-ETH')).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'unknown' } });
    expect(screen.getByText('perpsNoMarketsMatch')).toBeInTheDocument();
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

    expect(screen.getByTestId('perps-equity-value')).toHaveTextContent('$0.00');
    expect(screen.getByText('perpsDefaultAddressName:{"num":1}')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-open-orders-trigger')).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^perps-position-row-/)).not.toBeInTheDocument();
  });
});
