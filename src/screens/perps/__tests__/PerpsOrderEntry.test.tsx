import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket, PerpsOrderDraft } from 'lib/perps/types';
import { reportOperation } from 'lib/telemetry/report-operation';
import { HistoryAction, navigate } from 'lib/woozie';

import { PerpsOrderEntry } from '../PerpsOrderEntry';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
let mockSearch = '';
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/', historyPosition: 0 }),
  navigate: jest.fn(),
  goBack: jest.fn(),
  useLocation: () => ({ pathname: '/perps/trade/BTC', search: mockSearch })
}));
let mockDraft: PerpsOrderDraft | undefined;
jest.mock('screens/command/command-drafts', () => ({
  useOptionalCommandDrafts: () =>
    mockDraft ? { readDraft: (action: string) => (action === 'perps' ? mockDraft : undefined) } : null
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
    mockSearch = '';
    mockDraft = undefined;
    mockRuntime.closeOnly = false;
    mockPlaceOrder.mockResolvedValue({
      ok: true,
      reconciled: false,
      statuses: [{ filled: { totalSz: '0.01', avgPx: '100000', oid: 77 } }]
    });
    usePerpsStore.setState({
      prefsHydrated: true,
      acceptedTermsVersion: 'v1',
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

  it('fails closed with PerpsOnboarding before allowing order entry when terms are unaccepted', () => {
    usePerpsStore.setState({ prefsHydrated: true, acceptedTermsVersion: undefined });
    render(<PerpsOrderEntry coin="BTC" />);

    expect(screen.getByTestId('perps-onboarding')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-order-swipe')).not.toBeInTheDocument();
  });

  it('renders loading skeleton without onboarding flash while prefsHydrated is false', () => {
    usePerpsStore.setState({ prefsHydrated: false, acceptedTermsVersion: undefined });
    render(<PerpsOrderEntry coin="BTC" />);

    expect(screen.getByTestId('perps-trade').querySelector('[data-slot="skeleton"]')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-onboarding')).not.toBeInTheDocument();
    expect(screen.queryByTestId('perps-order-swipe')).not.toBeInTheDocument();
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

    fireEvent.click(screen.getByRole('button', { name: '20x' }));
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

  it('reports an unavailable liquidation estimate and distance on an affordable cross order', () => {
    render(<PerpsOrderEntry coin="BTC" />);
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.001' } });

    expect(screen.getByTestId('perps-order-swipe')).toBeEnabled();
    const risk = within(screen.getByTestId('perps-risk-ribbon'));
    expect(risk.getByText('unavailable')).toBeInTheDocument();
    expect(risk.queryByText('perpsHealthAriaLabel: unavailable')).not.toBeInTheDocument();
    expect(risk.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(risk.queryByText('perpsNoLiqRisk')).not.toBeInTheDocument();
  });

  it.each([false, true])('hides liquidation for an unaffordable order (compact: %s)', keyboardOpen => {
    mockKeyboardOpen = keyboardOpen;
    render(<PerpsOrderEntry coin="BTC" />);

    const size = screen.getByTestId('perps-size-input');
    const risk = screen.getByTestId('perps-risk-ribbon');
    fireEvent.change(size, { target: { value: '1' } });

    expect(screen.getByText('perpsInsufficientMarginTitle')).toBeInTheDocument();
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
    expect(risk).toHaveTextContent('unavailable');
    expect(within(risk).queryByRole('progressbar')).not.toBeInTheDocument();

    fireEvent.change(size, { target: { value: '0.01' } });

    expect(risk).not.toHaveTextContent('unavailable');
    expect(within(risk).getByRole('progressbar')).toBeInTheDocument();
  });

  it('locks margin mode to isolated when market.onlyIsolated is true', () => {
    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, onlyIsolated: true }]
    });
    render(<PerpsOrderEntry coin="BTC" />);
    expect(screen.getByText('perpsOnlyIsolatedNotice')).toBeInTheDocument();
  });

  it.each([
    ['stopMarket', true],
    ['stopLimit', false]
  ] as const)('prefills a short %s and submits only once its trigger is valid', async (orderType, isMarket) => {
    mockSearch = `?side=short&orderType=${orderType}&price=101000`;
    usePerpsStore.setState({ proMode: true });
    render(<PerpsOrderEntry coin="BTC" />);

    expect(screen.getByRole('radio', { name: 'perpsShort' })).toHaveAttribute('aria-checked', 'true');
    const limitInput = screen.queryByTestId('perps-limit-price-input') as HTMLInputElement | null;
    expect(limitInput?.value).toBe(isMarket ? undefined : '101000');
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.005' } });
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();

    fireEvent.change(screen.getByTestId('perps-trigger-price-input'), { target: { value: '100000' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });

    expect(mockPlaceOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        orders: [
          expect.objectContaining({
            isBuy: false,
            size: '0.005',
            orderType: { trigger: { isMarket, triggerPx: '100000', tpsl: 'sl' } }
          })
        ],
        grouping: 'na'
      })
    );
  });

  it('restores command order fields and leaves another market untouched', () => {
    mockDraft = {
      coin: 'BTC',
      side: 'short',
      orderType: 'stopLimit',
      tif: 'Ioc',
      reduceOnly: true,
      marginMode: 'isolated',
      leverage: 5,
      size: '0.005',
      limitPrice: '101000',
      triggerPrice: '100000',
      takeProfit: '90000',
      stopLoss: '110000'
    };
    usePerpsStore.setState({ proMode: true });
    const view = render(
      <FlowPresentationProvider value="command">
        <PerpsOrderEntry coin="BTC" />
      </FlowPresentationProvider>
    );

    expect(screen.getByRole('radio', { name: 'perpsMarginIsolated' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('slider', { name: 'perpsLeverageLabel' })).toHaveAttribute('aria-valuenow', '5');
    expect(screen.getByTestId('perps-size-input')).toHaveValue('0.005');
    expect(screen.getByTestId('perps-limit-price-input')).toHaveValue('101000');
    expect(screen.getByTestId('perps-trigger-price-input')).toHaveValue('100000');
    expect(screen.getByTestId('perps-tp-input')).toHaveValue('90000');
    expect(screen.getByTestId('perps-sl-input')).toHaveValue('110000');
    expect(screen.getByRole('radio', { name: 'perpsTifIoc' })).toHaveAttribute('aria-checked', 'true');

    view.unmount();
    render(<PerpsOrderEntry coin="ETH" />);

    expect(screen.getByTestId('perps-size-input')).toHaveValue('');
    expect(screen.queryByTestId('perps-limit-price-input')).not.toBeInTheDocument();
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
  });

  it('reports unavailable margin and prevents submission when a burner snapshot has not loaded', () => {
    usePerpsStore.setState({ burnerSnapshots: {} });
    render(<PerpsOrderEntry coin="BTC" />);

    fireEvent.click(screen.getByRole('button', { name: '50%' }));
    expect(screen.getByTestId('perps-size-input')).toHaveValue('');
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    expect(screen.getByText('perpsInsufficientMarginTitle')).toBeInTheDocument();
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
    expect(mockPlaceOrder).not.toHaveBeenCalled();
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

  it('refreshes snapshot and prevents duplicate submission when multi-leg placeOrder returns partialErrors', async () => {
    const { goBack } = jest.requireMock('lib/woozie') as { goBack: jest.Mock };
    mockPlaceOrder.mockResolvedValueOnce({
      ok: true,
      reconciled: false,
      statuses: [
        { filled: { totalSz: '0.002', avgPx: '100000', oid: 88 } },
        { error: 'Reduce only order would increase position.' }
      ],
      partialErrors: [{ index: 1, error: 'Reduce only order would increase position.' }]
    });

    usePerpsStore.setState({
      markets: [
        BTC_MARKET,
        { ...BTC_MARKET, assetIndex: 1, coin: 'ETH', markPx: '3500', oraclePx: '3500', midPx: '3500' }
      ],
      mids: { BTC: '100000', ETH: '3500' }
    });
    const { rerender } = render(<PerpsOrderEntry coin="BTC" />);
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
    fireEvent.change(screen.getByTestId('perps-tp-input'), { target: { value: '110000' } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });

    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
      expect(screen.getByRole('alert')).toHaveTextContent('perpsOrderSubmitFailed');
    });
    expect(goBack).not.toHaveBeenCalled();
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);

    // Navigating to a different market resets partialSubmitted so the new market can be traded.
    rerender(<PerpsOrderEntry coin="ETH" />);
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    fireEvent.change(screen.getByTestId('perps-tp-input'), { target: { value: '' } });
    expect(screen.getByTestId('perps-order-swipe')).not.toBeDisabled();
  });

  it('disables submit for non-finite limit/trigger prices, sub-step zero-lot sizes, and sub-min-notional rounded sizes', () => {
    usePerpsStore.setState({
      proMode: true,
      markets: [{ ...BTC_MARKET, szDecimals: 2 }],
      mids: { BTC: '99000' }
    });
    render(<PerpsOrderEntry coin="BTC" />);

    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    fireEvent.click(screen.getByText('perpsOrderTypeLimit'));
    for (const invalidPrice of ['.', '95,000', 'Infinity']) {
      fireEvent.change(screen.getByTestId('perps-limit-price-input'), { target: { value: invalidPrice } });
      expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
    }

    fireEvent.click(screen.getByText('perpsOrderTypeStopMarket'));
    for (const invalidPrice of ['.', '95,000', 'Infinity']) {
      fireEvent.change(screen.getByTestId('perps-trigger-price-input'), { target: { value: invalidPrice } });
      expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
    }

    // Back to market order: reduceOnly with raw 0.005 rounds to '0' at szDecimals=2 -> disabled.
    fireEvent.click(screen.getByText('perpsOrderTypeMarket'));
    fireEvent.click(screen.getByTestId('perps-reduce-only-toggle'));
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.005' } });
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();

    // Non-reduceOnly with raw size passing $10 ($10.395 at 99000) whose quantized size ($9.90) falls below $10 min notional -> disabled.
    usePerpsStore.setState({
      markets: [{ ...BTC_MARKET, szDecimals: 4 }],
      mids: { BTC: '99000' }
    });
    fireEvent.click(screen.getByTestId('perps-reduce-only-toggle'));
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.000105' } });
    expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
  });

  it('defaults and locks margin mode to existing open isolated position and skips updateLeverage on reduceOnly and matching leverage', async () => {
    const isolatedSnap = {
      ...usePerpsStore.getState().burnerSnapshots[0]!,
      clearinghouse: {
        ...usePerpsStore.getState().burnerSnapshots[0]!.clearinghouse!,
        assetPositions: [
          {
            type: 'oneWay' as const,
            position: {
              coin: 'BTC',
              szi: '0.01',
              leverage: { type: 'isolated' as const, value: 15 },
              entryPx: '98000',
              positionValue: '1000',
              unrealizedPnl: '20',
              returnOnEquity: '0.2',
              liquidationPx: '92000',
              marginUsed: '66.67',
              maxLeverage: 50
            }
          }
        ]
      }
    };
    usePerpsStore.setState({
      proMode: true,
      markets: [
        BTC_MARKET,
        { ...BTC_MARKET, assetIndex: 1, coin: 'ETH', markPx: '3500', oraclePx: '3500', midPx: '3500' }
      ],
      mids: { BTC: '100000', ETH: '3500' },
      burnerSnapshots: { 0: isolatedSnap }
    });

    const { rerender } = render(<PerpsOrderEntry coin="BTC" />);

    const crossRadio = screen.getByRole('radio', { name: 'perpsMarginCross' });
    const isolatedRadio = screen.getByRole('radio', { name: 'perpsMarginIsolated' });
    expect(isolatedRadio).toHaveAttribute('aria-checked', 'true');
    expect(crossRadio).toBeDisabled();
    expect(isolatedRadio).toBeDisabled();
    expect(screen.getByRole('slider', { name: 'perpsLeverageLabel' })).toHaveAttribute('aria-valuenow', '15');

    // Locked while position is open: clicking Cross cannot change margin mode.
    fireEvent.click(crossRadio);
    expect(isolatedRadio).toHaveAttribute('aria-checked', 'true');

    // Limit reduceOnly close never invokes updateLeverage before placeOrder.
    fireEvent.click(screen.getByText('perpsOrderTypeLimit'));
    fireEvent.change(screen.getByTestId('perps-limit-price-input'), { target: { value: '105000' } });
    fireEvent.click(screen.getByText('perpsShort'));
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    fireEvent.click(screen.getByTestId('perps-reduce-only-toggle'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => {
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          orders: [expect.objectContaining({ coin: 'BTC', reduceOnly: true })]
        })
      );
    });
    expect(mockUpdateLeverage).not.toHaveBeenCalled();

    // Non-reduceOnly order matching existing isolated 15x skips redundant updateLeverage.
    mockPlaceOrder.mockClear();
    fireEvent.click(screen.getByTestId('perps-reduce-only-toggle'));
    fireEvent.click(screen.getByText('perpsLong'));
    fireEvent.change(screen.getByTestId('perps-limit-price-input'), { target: { value: '99000' } });
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => {
      expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
    });
    expect(mockUpdateLeverage).not.toHaveBeenCalled();

    // Increasing leverage on an open isolated position sends isCross: false (never cross).
    mockPlaceOrder.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '20x' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => {
      expect(mockUpdateLeverage).toHaveBeenCalledWith(
        'mid1acct',
        0,
        '0x1111111111111111111111111111111111111111',
        0,
        false,
        20
      );
    });

    // Navigating to ETH (no open position) unlocks margin mode and resets untouched defaults to cross 10x.
    mockUpdateLeverage.mockClear();
    mockPlaceOrder.mockClear();
    rerender(<PerpsOrderEntry coin="ETH" />);
    expect(screen.getByRole('radio', { name: 'perpsMarginCross' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'perpsMarginCross' })).not.toBeDisabled();
    expect(screen.getByRole('slider', { name: 'perpsLeverageLabel' })).toHaveAttribute('aria-valuenow', '10');

    fireEvent.change(screen.getByTestId('perps-limit-price-input'), { target: { value: '3500' } });
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    fireEvent.click(screen.getByRole('radio', { name: 'perpsMarginIsolated' }));
    expect(screen.getByRole('radio', { name: 'perpsMarginIsolated' })).toHaveAttribute('aria-checked', 'true');
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => {
      expect(mockUpdateLeverage).toHaveBeenCalledWith(
        'mid1acct',
        0,
        '0x1111111111111111111111111111111111111111',
        1,
        false,
        10
      );
    });
  });

  it('syncs margin mode and leverage when existingPosition arrives asynchronously unless leverage was user-edited', async () => {
    render(<PerpsOrderEntry coin="BTC" />);
    expect(screen.getByRole('radio', { name: 'perpsMarginCross' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('slider', { name: 'perpsLeverageLabel' })).toHaveAttribute('aria-valuenow', '10');

    act(() => {
      usePerpsStore.setState({
        burnerSnapshots: {
          0: {
            ...usePerpsStore.getState().burnerSnapshots[0]!,
            clearinghouse: {
              ...usePerpsStore.getState().burnerSnapshots[0]!.clearinghouse!,
              assetPositions: [
                {
                  type: 'oneWay',
                  position: {
                    coin: 'BTC',
                    szi: '-0.02',
                    leverage: { type: 'isolated', value: 15 },
                    entryPx: '100000',
                    positionValue: '2000',
                    unrealizedPnl: '0',
                    returnOnEquity: '0',
                    liquidationPx: '106000',
                    marginUsed: '133.33',
                    maxLeverage: 50
                  }
                }
              ]
            }
          }
        }
      });
    });

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: 'perpsMarginIsolated' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByRole('slider', { name: 'perpsLeverageLabel' })).toHaveAttribute('aria-valuenow', '15');
    });

    // User-edited leverage is preserved across subsequent snapshot polls.
    fireEvent.click(screen.getByRole('button', { name: '20x' }));
    act(() => {
      usePerpsStore.setState({
        burnerSnapshots: {
          0: {
            ...usePerpsStore.getState().burnerSnapshots[0]!,
            updatedAt: 99
          }
        }
      });
    });
    expect(screen.getByRole('slider', { name: 'perpsLeverageLabel' })).toHaveAttribute('aria-valuenow', '20');
  });

  it('computes margin preset fraction sizing with exact decimal BigNumber division instead of binary floats (C-66 / F-71)', () => {
    const decimalBtc: PerpsMarket = { ...BTC_MARKET, szDecimals: 1, markPx: '100.1' };
    usePerpsStore.setState({
      markets: [decimalBtc],
      mids: { BTC: '100.1' },
      burnerSnapshots: {
        0: {
          ...usePerpsStore.getState().burnerSnapshots[0]!,
          accountValueUsd: '100.1',
          withdrawableUsd: '100.1',
          clearinghouse: {
            marginSummary: { accountValue: '100.1', totalNtlPos: '0', totalRawUsd: '100.1', totalMarginUsed: '0' },
            crossMarginSummary: { accountValue: '100.1', totalNtlPos: '0', totalRawUsd: '100.1', totalMarginUsed: '0' },
            crossMaintenanceMarginUsed: '0',
            withdrawable: '100.1',
            assetPositions: [],
            time: 1
          }
        }
      }
    });

    render(<PerpsOrderEntry coin="BTC" />);
    // Default leverage is 10x: (100.1 * 0.75 * 10) / 100.1 === 7.5 exact (JS float produces 7.499999999999999 -> '7.4').
    fireEvent.click(screen.getByRole('button', { name: '75%' }));
    expect(screen.getByTestId('perps-size-input')).toHaveValue('7.5');

    // Free-margin subtraction (10.3 - 9.1 = 1.2 exact vs 1.1999999999999993) also avoids float truncation on 100%.
    act(() => {
      usePerpsStore.setState({
        markets: [{ ...BTC_MARKET, szDecimals: 1, markPx: '10' }],
        mids: { BTC: '10' },
        burnerSnapshots: {
          0: {
            ...usePerpsStore.getState().burnerSnapshots[0]!,
            accountValueUsd: '10.3',
            withdrawableUsd: '0',
            clearinghouse: {
              marginSummary: { accountValue: '10.3', totalNtlPos: '0', totalRawUsd: '10.3', totalMarginUsed: '9.1' },
              crossMarginSummary: {
                accountValue: '10.3',
                totalNtlPos: '0',
                totalRawUsd: '10.3',
                totalMarginUsed: '9.1'
              },
              crossMaintenanceMarginUsed: '0',
              withdrawable: '0',
              assetPositions: [],
              time: 1
            }
          }
        }
      });
    });
    fireEvent.click(screen.getByRole('button', { name: '100%' }));
    expect(screen.getByTestId('perps-size-input')).toHaveValue('1.2');
  });

  it('initializes from URL query params, validates min notional & closeOnly, and computes One-Way preview variants', () => {
    mockSearch = '?side=short&orderType=limit&price=95000';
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

    // Below min notional error (<$10 -> e.g. 0.0001 * 95000 = $9.50, valid 4-decimal lot step)
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.0001' } });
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

  it('falls back to /markets/perps on cold-open back with or without accepted terms', () => {
    usePerpsStore.setState({ prefsHydrated: true, acceptedTermsVersion: undefined });
    const first = render(<PerpsOrderEntry coin="BTC" />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/perps', HistoryAction.Replace);
    first.unmount();

    jest.clearAllMocks();
    act(() => usePerpsStore.setState({ acceptedTermsVersion: 'v1' }));
    render(<PerpsOrderEntry coin="BTC" />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/perps', HistoryAction.Replace);
  });
});
