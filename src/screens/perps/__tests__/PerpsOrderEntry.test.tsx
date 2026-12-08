import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket } from 'lib/perps/types';
import { reportOperation } from 'lib/telemetry/report-operation';

import { PerpsOrderEntry } from '../PerpsOrderEntry';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
let mockLocationSearch = '';
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  goBack: jest.fn(),
  useLocation: () => ({ pathname: '/perps/trade/BTC', search: mockLocationSearch })
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/telemetry/report-operation', () => ({
  reportOperation: jest.fn()
}));
jest.mock('lib/telemetry', () => ({
  classifyError: jest.fn(() => 'unknown')
}));

let mockKeyboardOpen = false;
jest.mock('lib/mobile/keyboard-inset', () => ({
  useKeyboardOpen: () => mockKeyboardOpen
}));

jest.mock('../FundingSourceDrawer', () => ({
  FundingSourceDrawer: ({ open }: { open: boolean }) => (open ? <div data-testid="mock-funding-drawer" /> : null)
}));

const mockEnsureAgentApproved = jest.fn().mockResolvedValue('0xagent');
const mockUpdateLeverage = jest.fn().mockResolvedValue({});
const mockPlaceOrder = jest.fn();
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);

const mockRuntime = {
  closeOnly: false,
  snapshot: { network: 'mainnet', status: 'ready' as const, config: null, derived: null, lastFetch: null },
  perpsConfig: {
    apiUrl: 'https://api.hyperliquid.xyz',
    wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
    isTestnet: false,
    platforms: { ios: true, android: true, extension: true, desktop: true },
    maxBuilderFeeBps: 0,
    maxLeverage: 20,
    termsVersion: 'v1'
  },
  accountPublicKey: 'mid1acct',
  infoClient: {},
  exchangeClient: {
    ensureAgentApproved: mockEnsureAgentApproved,
    updateLeverage: mockUpdateLeverage,
    placeOrder: mockPlaceOrder
  },
  refreshSnapshot: mockRefreshSnapshot
};

jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => mockRuntime
}));

const BTC_MARKET: PerpsMarket = {
  assetIndex: 0,
  coin: 'BTC',
  szDecimals: 4,
  maxLeverage: 50,
  onlyIsolated: false,
  markPx: '100000',
  oraclePx: '100000',
  midPx: '100000',
  prevDayPx: '98000',
  change24hPct: 2.04,
  dayNtlVlm: '1000000000',
  openInterest: '500000000',
  fundingRate: '0.0001',
  nextFundingTime: 1_700_003_600_000
};

describe('PerpsOrderEntry', () => {
  beforeAll(() => {
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    Element.prototype.scrollIntoView = jest.fn();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockKeyboardOpen = false;
    mockLocationSearch = '';
    mockPlaceOrder.mockResolvedValue({
      ok: true,
      reconciled: false,
      statuses: [{ filled: { totalSz: '0.01', avgPx: '100000', oid: 77 } }]
    });
    usePerpsStore.setState({
      proMode: false,
      slippageBps: 50,
      feedStale: false,
      markets: [BTC_MARKET],
      mids: { BTC: '100000' },
      burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
      activeBurnerIndex: 0,
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x1111111111111111111111111111111111111111',
          userRole: 'user',
          activated: true,
          accountValueUsd: '500',
          withdrawableUsd: '500',
          spotUsdcUsd: '0',
          clearinghouse: {
            marginSummary: { accountValue: '500', totalNtlPos: '0', totalRawUsd: '500', totalMarginUsed: '0' },
            crossMarginSummary: { accountValue: '500', totalNtlPos: '0', totalRawUsd: '500', totalMarginUsed: '0' },
            crossMaintenanceMarginUsed: '0',
            withdrawable: '500',
            assetPositions: [],
            time: 1
          },
          openOrders: [],
          updatedAt: 1
        }
      }
    });
  });

  it('caps leverage slider, computes One-Way net preview, validates SL vs Liq, and places order via SwipeToConfirm', async () => {
    usePerpsStore.setState({
      proMode: true,
      burnerSnapshots: {
        0: {
          ...usePerpsStore.getState().burnerSnapshots[0]!,
          clearinghouse: {
            marginSummary: { accountValue: '500', totalNtlPos: '1000', totalRawUsd: '500', totalMarginUsed: '100' },
            crossMarginSummary: {
              accountValue: '500',
              totalNtlPos: '1000',
              totalRawUsd: '500',
              totalMarginUsed: '100'
            },
            crossMaintenanceMarginUsed: '10',
            withdrawable: '400',
            time: 1,
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  coin: 'BTC',
                  szi: '0.01',
                  leverage: { type: 'cross', value: 10 },
                  entryPx: '98000',
                  positionValue: '1000',
                  unrealizedPnl: '20',
                  returnOnEquity: '0.2',
                  liquidationPx: '50000',
                  marginUsed: '100',
                  maxLeverage: 50
                }
              }
            ]
          }
        }
      }
    });

    render(<PerpsOrderEntry coin="BTC" />);

    expect(screen.getByTestId('perps-risk-ribbon')).toHaveAttribute('data-compact', 'false');

    fireEvent.click(screen.getByText('perpsShort'));
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.005' } });

    expect(screen.getByTestId('perps-one-way-preview')).toBeInTheDocument();

    // SL inside liquidation for short (> est liq) warns
    fireEvent.change(screen.getByTestId('perps-sl-input'), { target: { value: '999999' } });
    expect(screen.getByText('perpsErrorSlPastLiquidation')).toBeInTheDocument();

    // Clear invalid SL so order can submit
    fireEvent.change(screen.getByTestId('perps-sl-input'), { target: { value: '' } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });

    await waitFor(() => {
      expect(mockUpdateLeverage).toHaveBeenCalled();
      expect(mockPlaceOrder).toHaveBeenCalled();
      expect(reportOperation).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'perps_order', result: 'completed' })
      );
    });
  });

  it('compacts risk ribbon when keyboard is open and surfaces -$1.00 warning for unactivated burner', () => {
    mockKeyboardOpen = true;
    usePerpsStore.setState({
      burnerSnapshots: {
        0: {
          ...usePerpsStore.getState().burnerSnapshots[0]!,
          activated: false,
          userRole: 'missing',
          accountValueUsd: '0',
          withdrawableUsd: '0'
        }
      }
    });

    render(<PerpsOrderEntry coin="BTC" />);

    expect(screen.getByTestId('perps-risk-ribbon')).toHaveAttribute('data-compact', 'true');
    expect(screen.getByText('perpsUnactivatedFeeNotice')).toBeInTheDocument();
  });

  it('blocks non-reduceOnly opens when feedStale is true, while permitting reduceOnly closes', () => {
    usePerpsStore.setState({ proMode: true, feedStale: true });
    render(<PerpsOrderEntry coin="BTC" />);

    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    expect(screen.getByText('perpsStaleOpenBlocked')).toBeInTheDocument();
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();

    fireEvent.click(screen.getByTestId('perps-reduce-only-toggle'));
    expect(screen.getByTestId('perps-order-swipe')).not.toBeDisabled();
  });

  it('shows quick-fund CTA when required margin exceeds available margin and opens FundingSourceDrawer', () => {
    render(<PerpsOrderEntry coin="BTC" />);
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '1' } }); // $100,000 / 10x = $10,000 > $500

    const fundBtn = screen.getByTestId('perps-open-quick-fund');
    fireEvent.click(fundBtn);
    expect(screen.getByTestId('mock-funding-drawer')).toBeInTheDocument();
  });

  it('locks margin mode to isolated when market.onlyIsolated is true', () => {
    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, onlyIsolated: true }]
    });
    render(<PerpsOrderEntry coin="BTC" />);
    expect(screen.getByText('perpsOnlyIsolatedNotice')).toBeInTheDocument();
  });

  it('reports errored telemetry and renders ErrorLine when placeOrder rejects', async () => {
    mockPlaceOrder.mockRejectedValueOnce(new Error('rejected'));
    render(<PerpsOrderEntry coin="BTC" />);
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('perpsOrderSubmitFailed');
      expect(reportOperation).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'perps_order', result: 'errored', errorKind: 'unknown' })
      );
    });
  });

  it('forwards builder only when builderFeeConsentedBps meets perpsConfig.maxBuilderFeeBps', async () => {
    const builderAddress = '0x3333333333333333333333333333333333333333';
    const prevConfig = mockRuntime.perpsConfig;
    (mockRuntime as { perpsConfig: typeof prevConfig & { builderAddress?: string } }).perpsConfig = {
      ...prevConfig,
      maxBuilderFeeBps: 5,
      builderAddress
    };

    try {
      usePerpsStore.setState({ builderFeeConsentedBps: 0 });
      const { unmount } = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });

      await waitFor(() => {
        expect(mockPlaceOrder).toHaveBeenCalledWith(expect.objectContaining({ builder: null }));
      });

      unmount();
      mockPlaceOrder.mockClear();

      usePerpsStore.setState({ builderFeeConsentedBps: 5 });
      render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });

      await waitFor(() => {
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({ builder: { address: builderAddress, feeBps: 5 } })
        );
      });
    } finally {
      mockRuntime.perpsConfig = prevConfig;
    }
  });

  it('initializes from URL query params, validates min notional & closeOnly, and computes One-Way preview variants', () => {
    mockLocationSearch = '?side=short&orderType=limit&price=95000';
    usePerpsStore.setState({
      proMode: true,
      burnerSnapshots: {
        0: {
          ...usePerpsStore.getState().burnerSnapshots[0]!,
          clearinghouse: {
            marginSummary: { accountValue: '500', totalNtlPos: '1000', totalRawUsd: '500', totalMarginUsed: '100' },
            crossMarginSummary: {
              accountValue: '500',
              totalNtlPos: '1000',
              totalRawUsd: '500',
              totalMarginUsed: '100'
            },
            crossMaintenanceMarginUsed: '10',
            withdrawable: '500',
            time: 1,
            assetPositions: [
              {
                type: 'oneWay',
                position: {
                  coin: 'BTC',
                  szi: '0.01',
                  leverage: { type: 'cross', value: 10 },
                  entryPx: '98000',
                  positionValue: '1000',
                  unrealizedPnl: '20',
                  returnOnEquity: '0.2',
                  liquidationPx: '50000',
                  marginUsed: '100',
                  maxLeverage: 50
                }
              }
            ]
          }
        }
      }
    });

    const { rerender } = render(<PerpsOrderEntry coin="BTC" />);
    expect(screen.getByTestId('perps-limit-price-input')).toHaveValue('95000');

    // Reduce -> Close -> Flip -> Increase One-Way preview strings
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.005' } });
    expect(screen.getByTestId('perps-one-way-preview')).toHaveTextContent('perpsOneWayEffectReduce');

    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    expect(screen.getByTestId('perps-one-way-preview')).toHaveTextContent('perpsOneWayEffectClose');

    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.02' } });
    expect(screen.getByTestId('perps-one-way-preview')).toHaveTextContent('perpsOneWayEffectFlip');

    fireEvent.click(screen.getByText('perpsLong'));
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.005' } });
    expect(screen.getByTestId('perps-one-way-preview')).toHaveTextContent('perpsOneWayEffectIncrease');

    // Below min notional error (<$10 -> e.g. 0.00001 * 95000 = $0.95)
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.00001' } });
    expect(screen.getByText(/perpsMinNotionalError/)).toBeInTheDocument();
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();

    // Margin presets populate size & closeOnly disables swipe
    fireEvent.click(screen.getByRole('button', { name: '25%' }));
    expect((screen.getByTestId('perps-size-input') as HTMLInputElement).value).not.toBe('');

    const prevCloseOnly = mockRuntime.closeOnly;
    mockRuntime.closeOnly = true;
    try {
      rerender(<PerpsOrderEntry coin="BTC" />);
      expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
    } finally {
      mockRuntime.closeOnly = prevCloseOnly;
    }
  });

  it('submits limit with TIF, stopMarket, stopLimit, and market orders with attached TP/SL legs', async () => {
    usePerpsStore.setState({ proMode: true });
    render(<PerpsOrderEntry coin="BTC" />);

    // Market order with both TP & SL attaches grouping normalTpsl + 3 legs
    fireEvent.click(screen.getByText('perpsMarginIsolated'));
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
    fireEvent.change(screen.getByTestId('perps-tp-input'), { target: { value: '110000' } });
    fireEvent.change(screen.getByTestId('perps-sl-input'), { target: { value: '95000' } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => {
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          grouping: 'normalTpsl',
          orders: expect.arrayContaining([
            expect.objectContaining({ reduceOnly: false }),
            expect.objectContaining({
              reduceOnly: true,
              orderType: expect.objectContaining({ trigger: expect.objectContaining({ tpsl: 'tp' }) })
            }),
            expect.objectContaining({
              reduceOnly: true,
              orderType: expect.objectContaining({ trigger: expect.objectContaining({ tpsl: 'sl' }) })
            })
          ])
        })
      );
    });

    // Limit with TIF Ioc & cleared TP/SL
    mockPlaceOrder.mockClear();
    fireEvent.change(screen.getByTestId('perps-tp-input'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('perps-sl-input'), { target: { value: '' } });
    fireEvent.click(screen.getByText('perpsOrderTypeLimit'));
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled(); // missing limit price
    fireEvent.change(screen.getByTestId('perps-limit-price-input'), { target: { value: '99500' } });
    fireEvent.click(screen.getByText('perpsTifIoc'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => {
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          orders: [expect.objectContaining({ orderType: { limit: { tif: 'Ioc' } } })]
        })
      );
    });

    // Stop Market
    mockPlaceOrder.mockClear();
    fireEvent.click(screen.getByText('perpsOrderTypeStopMarket'));
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled(); // missing trigger price
    fireEvent.change(screen.getByTestId('perps-trigger-price-input'), { target: { value: '97000' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => {
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          orders: [
            expect.objectContaining({
              orderType: expect.objectContaining({ trigger: expect.objectContaining({ isMarket: true }) })
            })
          ]
        })
      );
    });

    // Stop Limit
    mockPlaceOrder.mockClear();
    fireEvent.click(screen.getByText('perpsOrderTypeStopLimit'));
    fireEvent.change(screen.getByTestId('perps-limit-price-input'), { target: { value: '96500' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => {
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          orders: [
            expect.objectContaining({
              orderType: expect.objectContaining({ trigger: expect.objectContaining({ isMarket: false }) })
            })
          ]
        })
      );
    });
  });
});
