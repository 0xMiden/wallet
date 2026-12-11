import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket } from 'lib/perps/types';
import { HistoryAction, navigate } from 'lib/woozie';

import { PerpsPositionDetail } from '../PerpsPositionDetail';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
let mockAlertLocation = { pathname: '', search: '' };
jest.mock('lib/woozie', () => ({
  HistoryAction: { Replace: 'replacestate' },
  goBack: jest.fn(),
  navigate: jest.fn()
}));
jest.mock('screens/alerts/useAlertLocation', () => ({ useAlertLocation: () => mockAlertLocation }));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: {
    open?: boolean;
    onOpenChange?: (nextOpen: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div>
        {children}
        <button type="button" onClick={() => onOpenChange?.(false)}>
          Dismiss drawer
        </button>
      </div>
    ) : null,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

let mockCloseOnly = false;
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => ({
    closeOnly: mockCloseOnly,
    snapshot: { network: 'mainnet', status: 'ready', config: null, derived: null, lastFetch: null },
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
    infoClient: {},
    exchangeClient: { placeOrder: jest.fn(), updateIsolatedMargin: jest.fn() },
    refreshSnapshot: mockRefreshSnapshot
  })
}));

const BTC_MARKET: PerpsMarket = {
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
};

describe('PerpsPositionDetail', () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = jest.fn();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockCloseOnly = false;
    mockAlertLocation = { pathname: '', search: '' };
    usePerpsStore.setState({
      markets: [BTC_MARKET],
      mids: { BTC: '98000' },
      feedStale: false,
      slippageBps: 50,
      burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
      activeBurnerIndex: 0,
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x1111111111111111111111111111111111111111',
          userRole: 'user',
          activated: true,
          accountValueUsd: '600',
          withdrawableUsd: '400',
          spotUsdcUsd: '0',
          clearinghouse: {
            marginSummary: { accountValue: '600', totalNtlPos: '980', totalRawUsd: '600', totalMarginUsed: '100' },
            crossMarginSummary: { accountValue: '600', totalNtlPos: '980', totalRawUsd: '600', totalMarginUsed: '100' },
            crossMaintenanceMarginUsed: '10',
            withdrawable: '400',
            time: 1,
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  coin: 'BTC',
                  szi: '0.01',
                  leverage: { type: 'isolated', value: 10 },
                  entryPx: '95000',
                  positionValue: '980',
                  unrealizedPnl: '30',
                  returnOnEquity: '0.30',
                  liquidationPx: '86000',
                  marginUsed: '100',
                  maxLeverage: 40,
                  cumFunding: { allTime: '-2.5', sinceOpen: '-1.25', sinceChange: '-1.25' }
                }
              }
            ]
          },
          openOrders: [],
          updatedAt: 1
        }
      }
    });
  });

  it('displays position telemetry, Margin/Close/Reverse/TP-SL/Share actions, and opens drawers', () => {
    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByText('+$30.00')).toBeInTheDocument();
    expect(screen.getByTestId('perps-position-close-btn')).not.toBeDisabled();
    expect(screen.getByTestId('perps-position-reverse-btn')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('perps-position-close-btn'));
    expect(screen.getByTestId('perps-close-drawer-submit')).toBeInTheDocument();
  });

  it('reopens the close drawer when the same action URL is visited again', () => {
    const pathname = '/perps/position/BTC';
    const search = '?action=close';
    mockAlertLocation = { pathname, search };
    const { rerender } = render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByTestId('perps-close-drawer-submit')).toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith(pathname, HistoryAction.Replace);

    mockAlertLocation = { pathname, search: '' };
    rerender(<PerpsPositionDetail coin="BTC" />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss drawer' }));
    expect(screen.queryByTestId('perps-close-drawer-submit')).not.toBeInTheDocument();

    mockAlertLocation = { pathname, search };
    rerender(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByTestId('perps-close-drawer-submit')).toBeInTheDocument();
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('keeps an unbound legacy margin alert from targeting the currently selected burner', () => {
    const state = usePerpsStore.getState();
    const address = '0x2222222222222222222222222222222222222222';
    const burner = { ...state.burners[0]!, index: 1, address };
    usePerpsStore.setState({
      activeBurnerIndex: 1,
      burners: [...state.burners, burner],
      burnerSnapshots: {
        ...state.burnerSnapshots,
        1: { ...state.burnerSnapshots[0]!, burnerIndex: 1, address }
      }
    });
    mockAlertLocation = { pathname: '/perps/position/BTC', search: '?action=add-margin&alertId=evt_old_margin' };
    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByTestId('perps-position-margin-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-margin-drawer-submit')).not.toBeInTheDocument();
  });

  it('disables Reverse in Close-Only Safe Mode while keeping Close enabled', () => {
    mockCloseOnly = true;
    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByTestId('perps-position-reverse-btn')).toBeDisabled();
    expect(screen.getByTestId('perps-position-close-btn')).not.toBeDisabled();
  });

  it('shows the missing position without trading actions when there is no trading address', () => {
    usePerpsStore.setState({ burners: [], burnerSnapshots: {} });

    render(<PerpsPositionDetail coin="BTC" />);

    expect(screen.getByText('perpsPositionNotFound:{"coin":"BTC"}')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-position-close-btn')).not.toBeInTheDocument();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
  });

  it('shows a losing cross-margin short in command view and keeps Close available on a stale feed', () => {
    const snapshot = usePerpsStore.getState().burnerSnapshots[0]!;
    const clearinghouse = snapshot.clearinghouse!;
    const assetPosition = clearinghouse.assetPositions[0]!;
    usePerpsStore.setState({
      activeBurnerIndex: 99,
      feedStale: true,
      mids: {},
      burnerSnapshots: {
        0: {
          ...snapshot,
          clearinghouse: {
            ...clearinghouse,
            assetPositions: [
              {
                ...assetPosition,
                position: {
                  ...assetPosition.position,
                  szi: '-0.01',
                  leverage: { type: 'cross', value: 10 },
                  liquidationPx: null,
                  unrealizedPnl: '-30',
                  returnOnEquity: '-0.3',
                  cumFunding: undefined
                }
              }
            ]
          }
        }
      }
    });

    render(
      <FlowPresentationProvider value="command">
        <PerpsPositionDetail coin="BTC" />
      </FlowPresentationProvider>
    );

    expect(screen.getByText('perpsShort 10x')).toBeInTheDocument();
    expect(screen.getByText('-$30.00')).toBeInTheDocument();
    expect(screen.getAllByText('perpsNoLiqRisk').length).toBeGreaterThan(0);
    expect(screen.getByText('+$0.00')).toBeInTheDocument();
    expect(screen.getByTestId('perps-position-share-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-position-margin-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('perps-position-reverse-btn')).toBeDisabled();
    expect(screen.getByTestId('perps-position-close-btn')).toBeEnabled();
    expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
  });

  it('refreshes active burner snapshot on mount so position PnL and telemetry stay current under shared PerpsRuntimeProvider', async () => {
    render(<PerpsPositionDetail coin="BTC" />);

    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
    });
  });

  it('resolves mixed-case kPEPE mids via shared lookupPerpsMid for position health calculation', () => {
    const cur = usePerpsStore.getState();
    const curSnap = cur.burnerSnapshots[0]!;
    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, coin: 'kPEPE', markPx: '0.02' }],
      mids: { kPEPE: '0.01' },
      burnerSnapshots: {
        0: {
          ...curSnap,
          clearinghouse: {
            ...curSnap.clearinghouse!,
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  ...curSnap.clearinghouse!.assetPositions[0]!.position,
                  coin: 'KPEPE',
                  szi: '100',
                  entryPx: '0.02',
                  liquidationPx: '0.0095'
                }
              }
            ]
          }
        }
      }
    });
    render(<PerpsPositionDetail coin="KPEPE" />);
    expect(screen.getByText('perpsDistanceToLiq:{"pct":"5.0"}')).toBeInTheDocument();
  });
});
