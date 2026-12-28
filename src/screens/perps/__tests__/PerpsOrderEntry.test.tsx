import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { putToStorage } from 'lib/miden/front/storage';
import { PERPS_PREFS_STORAGE_KEY } from 'lib/perps/config';
import { PerpsError } from 'lib/perps/errors';
import { usePerpsStore } from 'lib/perps/store';
import type { PerpsMarket, PerpsOrderDraft } from 'lib/perps/types';
import { isMobile } from 'lib/platform';
import { useRewardsStore } from 'lib/rewards/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { reportOperation } from 'lib/telemetry/report-operation';
import { goBack, HistoryAction, navigate } from 'lib/woozie';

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
jest.mock('lib/miden/back/safe-storage', () => ({
  ...jest.requireActual<typeof import('lib/miden/back/safe-storage')>('lib/miden/back/safe-storage'),
  readVaultMarkerFingerprint: jest.fn().mockResolvedValue('synthetic-order-vault-fingerprint')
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
const mockReportUserVisibleError = jest.fn();
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual<typeof import('lib/telemetry/user-visible-error')>('lib/telemetry/user-visible-error'),
  reportUserVisibleError: (...args: unknown[]) => mockReportUserVisibleError(...args)
}));
jest.mock('lib/platform', () => ({
  ...jest.requireActual<typeof import('lib/platform')>('lib/platform'),
  isMobile: jest.fn(() => false)
}));

let mockKeyboardOpen = false;
let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));
jest.mock('lib/mobile/keyboard-inset', () => ({
  useKeyboardOpen: () => mockKeyboardOpen
}));

jest.mock('../FundingSourceDrawer', () => ({
  FundingSourceDrawer: ({ open }: { open: boolean }) => (open ? <div data-testid="mock-funding-drawer" /> : null)
}));

const mockEnsureAgentApproved = jest.fn().mockResolvedValue('0xagent');
const mockUpdateLeverage = jest.fn().mockResolvedValue({});
const mockApproveBuilderFee = jest.fn().mockResolvedValue({ ok: true });
const mockPlaceOrder = jest.fn();
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);

const mockRuntime: any = {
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
    approveBuilderFee: mockApproveBuilderFee,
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
    mockRewardsUiEnabled = false;
    jest.mocked(isMobile).mockReturnValue(false);
    mockKeyboardOpen = false;
    mockSearch = '';
    mockDraft = undefined;
    mockRuntime.closeOnly = false;
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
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

  it.each([
    {
      step: 'ensure_agent_approved',
      setup: () => mockEnsureAgentApproved.mockRejectedValueOnce(new Error('agent_not_initialized 0xdeadbeef $42000')),
      expectedCode: 'agent_unapproved',
      needsBuilder: false,
      reduceOnly: false
    },
    {
      step: 'update_leverage',
      setup: () =>
        mockUpdateLeverage.mockRejectedValueOnce(new Error('429 rate limit mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe')),
      expectedCode: 'rate_limited',
      needsBuilder: false,
      reduceOnly: false
    },
    {
      step: 'approve_builder_fee',
      setup: () =>
        mockApproveBuilderFee.mockRejectedValueOnce(
          new PerpsError('UNKNOWN', 'perpsErrorUnknown', 'User rejected signature 0xabcdef', false)
        ),
      expectedCode: 'user_rejected',
      needsBuilder: true,
      reduceOnly: false
    },
    {
      step: 'place_order',
      setup: () => mockPlaceOrder.mockRejectedValueOnce(new Error('Insufficient margin for order $12345.67')),
      expectedCode: 'insufficient_margin',
      needsBuilder: false,
      reduceOnly: true
    },
    {
      step: 'partial_errors',
      setup: () =>
        mockPlaceOrder.mockResolvedValueOnce({
          ok: true,
          reconciled: false,
          statuses: [{ error: 'stale oracle price 0xdeadbeef' }],
          partialErrors: [{ index: 0, error: 'stale oracle price 0xdeadbeef' }]
        }),
      expectedCode: 'stale_price',
      needsBuilder: false,
      reduceOnly: true
    }
  ] as const)(
    'reports closed $step diagnostics and $expectedCode on perpsOrderSubmitFailed',
    async ({ step, setup, expectedCode, needsBuilder, reduceOnly }) => {
      mockReportUserVisibleError.mockClear();
      const prevConfig = mockRuntime.perpsConfig;
      jest.useFakeTimers();
      try {
        if (needsBuilder) {
          (mockRuntime as { perpsConfig: typeof prevConfig & { builderAddress?: string } }).perpsConfig = {
            ...prevConfig,
            maxBuilderFeeBps: 5,
            builderAddress: '0x3333333333333333333333333333333333333333'
          };
          usePerpsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
        }
        setup();
        if (reduceOnly) {
          usePerpsStore.setState({ proMode: true });
        }
        render(<PerpsOrderEntry coin="BTC" />);
        fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
        if (reduceOnly) {
          fireEvent.click(screen.getByTestId('perps-reduce-only-toggle'));
        }
        await act(async () => {
          fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
        });
        await act(async () => {
          jest.advanceTimersByTime(1000);
        });
        expect(screen.getByRole('alert')).toHaveTextContent('perpsOrderSubmitFailed');
        expect(mockReportUserVisibleError).toHaveBeenCalledWith('perpsOrderSubmitFailed', 'inline', {
          kind: 'perps_order_submit',
          perpsOrderSubmitOrigin: step,
          perpsOrderErrorCode: expectedCode
        });
      } finally {
        mockRuntime.perpsConfig = prevConfig;
        jest.useRealTimers();
      }
    }
  );

  it('falls back to unknown error code when a thrown error object throws on message access', async () => {
    mockReportUserVisibleError.mockClear();
    const hostileError = Object.create(null);
    jest.useFakeTimers();
    try {
      mockPlaceOrder.mockRejectedValueOnce(hostileError);
      render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      expect(screen.getByRole('alert')).toHaveTextContent('perpsOrderSubmitFailed');
      expect(mockReportUserVisibleError).toHaveBeenCalledWith('perpsOrderSubmitFailed', 'inline', {
        kind: 'perps_order_submit',
        perpsOrderSubmitOrigin: 'place_order',
        perpsOrderErrorCode: 'unknown'
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps unknown code for unclassifiable PerpsError UNKNOWN messages', async () => {
    mockReportUserVisibleError.mockClear();
    const prevConfig = mockRuntime.perpsConfig;
    jest.useFakeTimers();
    try {
      (mockRuntime as { perpsConfig: typeof prevConfig & { builderAddress?: string } }).perpsConfig = {
        ...prevConfig,
        maxBuilderFeeBps: 5,
        builderAddress: '0x3333333333333333333333333333333333333333'
      };
      usePerpsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      mockApproveBuilderFee.mockRejectedValueOnce(
        new PerpsError('UNKNOWN', 'perpsErrorUnknown', 'unrecognized local failure', false)
      );
      render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      expect(screen.getByRole('alert')).toHaveTextContent('perpsOrderSubmitFailed');
      expect(mockReportUserVisibleError).toHaveBeenCalledWith('perpsOrderSubmitFailed', 'inline', {
        kind: 'perps_order_submit',
        perpsOrderSubmitOrigin: 'approve_builder_fee',
        perpsOrderErrorCode: 'unknown'
      });
    } finally {
      mockRuntime.perpsConfig = prevConfig;
      jest.useRealTimers();
    }
  });

  it('reports prepare_order when local quantization throws before placeOrder', async () => {
    mockReportUserVisibleError.mockClear();
    jest.useFakeTimers();
    try {
      usePerpsStore.setState({
        proMode: true,
        markets: [{ ...BTC_MARKET, markPx: '0' }],
        mids: {}
      });
      render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      fireEvent.click(screen.getByTestId('perps-reduce-only-toggle'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
      expect(mockPlaceOrder).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent('perpsOrderSubmitFailed');
      expect(mockReportUserVisibleError).toHaveBeenCalledWith('perpsOrderSubmitFailed', 'inline', {
        kind: 'perps_order_submit',
        perpsOrderSubmitOrigin: 'prepare_order',
        perpsOrderErrorCode: 'unknown'
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('approves ceiling builder fee on first non-reduceOnly order, persists consent, and skips re-approval once consented', async () => {
    const builderAddress = '0x3333333333333333333333333333333333333333';
    const prevConfig = mockRuntime.perpsConfig;
    (mockRuntime as { perpsConfig: typeof prevConfig & { builderAddress?: string } }).perpsConfig = {
      ...prevConfig,
      maxBuilderFeeBps: 5,
      builderAddress
    };

    try {
      await putToStorage(PERPS_PREFS_STORAGE_KEY, { acceptedTermsVersion: 'v1' });
      await usePerpsStore.getState().hydratePrefs();
      const { unmount } = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });

      await waitFor(() => {
        expect(mockApproveBuilderFee).toHaveBeenCalledWith(
          'mainnet',
          'mid1acct',
          0,
          '0x1111111111111111111111111111111111111111',
          builderAddress,
          5
        );
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({ builder: { address: builderAddress, feeBps: 5 } })
        );
      });
      expect(usePerpsStore.getState().builderFeeConsentedByAddress['0x1111111111111111111111111111111111111111']).toBe(
        5
      );

      unmount();
      await usePerpsStore.getState().hydratePrefs();
      mockPlaceOrder.mockClear();
      mockApproveBuilderFee.mockClear();

      render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });

      await waitFor(() => {
        expect(mockApproveBuilderFee).not.toHaveBeenCalled();
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({ builder: { address: builderAddress, feeBps: 5 } })
        );
      });
    } finally {
      mockRuntime.perpsConfig = prevConfig;
      useRewardsStore.getState().resetMemory();
    }
  });

  it('hides perps-fee-tier-pill by default while still submitting discounted builder fee', async () => {
    const builderAddress = '0x3333333333333333333333333333333333333333';
    const prevConfig = mockRuntime.perpsConfig;
    try {
      (mockRuntime as { perpsConfig: typeof prevConfig & { builderAddress?: string } }).perpsConfig = {
        ...prevConfig,
        maxBuilderFeeBps: 5,
        builderAddress
      };
      usePerpsStore.setState({
        builderFeeConsentedBps: 5,
        builderFeeConsentedByAddress: { '0x1111111111111111111111111111111111111111': 5 }
      });
      useRewardsStore.setState({
        state: { feeTierId: 'gold', tierId: 'gold' } as any,
        eligibility: { isMainnet: true } as any
      });
      mockPlaceOrder.mockClear();

      const view = render(<PerpsOrderEntry coin="BTC" />);
      expect(screen.queryByTestId('perps-fee-tier-pill')).not.toBeInTheDocument();

      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });
      await waitFor(() => {
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({ builder: { address: builderAddress, feeBps: 2 } })
        );
      });
      view.unmount();
    } finally {
      mockRuntime.perpsConfig = prevConfig;
      useRewardsStore.getState().resetMemory();
    }
  });

  it('applies seasonal tier builder fee discount, omits pill at maxBuilderFeeBps=0, and omits builder on normalTpsl', async () => {
    mockRewardsUiEnabled = true;
    const builderAddress = '0x3333333333333333333333333333333333333333';
    const prevConfig = mockRuntime.perpsConfig;
    try {
      // 1. maxBuilderFeeBps=0 hides fee-tier pill completely even at Gold tier
      useRewardsStore.setState({
        state: { feeTierId: 'gold', tierId: 'gold' } as any,
        eligibility: { isMainnet: true } as any
      });
      const zeroView = render(<PerpsOrderEntry coin="BTC" />);
      expect(screen.queryByTestId('perps-fee-tier-pill')).not.toBeInTheDocument();
      zeroView.unmount();

      // 2. maxBuilderFeeBps=5 + Gold (-60%) -> feeBps: 2, renders pill, updates estFeeBn
      (mockRuntime as { perpsConfig: typeof prevConfig & { builderAddress?: string } }).perpsConfig = {
        ...prevConfig,
        maxBuilderFeeBps: 5,
        builderAddress
      };
      usePerpsStore.setState({
        builderFeeConsentedBps: 5,
        builderFeeConsentedByAddress: { '0x1111111111111111111111111111111111111111': 5 }
      });
      mockPlaceOrder.mockClear();
      const goldView = render(<PerpsOrderEntry coin="BTC" />);
      expect(screen.getByTestId('perps-fee-tier-pill')).toHaveTextContent('-60%');

      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.002' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });
      await waitFor(() => {
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({ builder: { address: builderAddress, feeBps: 2 } })
        );
      });

      // 3. normalTpsl (TP set) hides pill & omits builder completely
      mockPlaceOrder.mockClear();
      fireEvent.change(screen.getByTestId('perps-tp-input'), { target: { value: '105000' } });
      expect(screen.queryByTestId('perps-fee-tier-pill')).not.toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });
      await waitFor(() => {
        expect(mockPlaceOrder).toHaveBeenCalledWith(expect.objectContaining({ grouping: 'normalTpsl', builder: null }));
      });
      goldView.unmount();
    } finally {
      mockRewardsUiEnabled = false;
      mockRuntime.perpsConfig = prevConfig;
      useRewardsStore.getState().resetMemory();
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
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0, expect.any(AbortSignal));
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
    for (const invalidPrice of ['.', 'Infinity', '0']) {
      fireEvent.change(screen.getByTestId('perps-limit-price-input'), { target: { value: invalidPrice } });
      expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
    }
    expect(screen.getByTestId('perps-limit-price-input')).toHaveValue('0');

    fireEvent.click(screen.getByText('perpsOrderTypeStopMarket'));
    for (const invalidPrice of ['.', 'Infinity', '0']) {
      fireEvent.change(screen.getByTestId('perps-trigger-price-input'), { target: { value: invalidPrice } });
      expect(screen.getByTestId('perps-order-swipe')).toBeDisabled();
    }
    expect(screen.getByTestId('perps-trigger-price-input')).toHaveValue('0');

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

  it('omits builder AND skips L1 approveBuilderFee on an unconsented burner when Obsidian waives builder fee', async () => {
    const prevPerpsConfig = mockRuntime.perpsConfig;
    const prevSnapshot = mockRuntime.snapshot;
    mockRuntime.perpsConfig = {
      ...prevPerpsConfig,
      maxBuilderFeeBps: 5,
      builderAddress: '0x2222222222222222222222222222222222222222'
    };
    mockRuntime.snapshot = {
      ...prevSnapshot,
      config: {
        rewards: { enabled: true, obsidianOmitsBuilder: true }
      }
    };
    act(() => {
      usePerpsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      useRewardsStore.setState({
        state: { feeTierId: 'obsidian', tierId: 'obsidian' } as any,
        eligibility: { isMainnet: true } as any
      });
    });
    mockApproveBuilderFee.mockClear();
    mockPlaceOrder.mockClear();

    try {
      render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      });
      await waitFor(() =>
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({
            builder: null
          })
        )
      );
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
    } finally {
      mockRuntime.perpsConfig = prevPerpsConfig;
      mockRuntime.snapshot = prevSnapshot;
      useRewardsStore.getState().resetMemory();
    }
  });

  it.each([false, true])('invalidates pending agent approval on deactivation (resumed: %s)', async resume => {
    let resolveAgent!: (address: string) => void;
    mockEnsureAgentApproved.mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          resolveAgent = resolve;
        })
    );
    const page = (active: boolean) => (
      <PageActiveContext.Provider value={active}>
        <PerpsOrderEntry coin="BTC" />
      </PageActiveContext.Provider>
    );
    const { rerender } = render(page(true));
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    await waitFor(() => expect(mockEnsureAgentApproved).toHaveBeenCalledTimes(1));

    rerender(page(false));
    if (resume) rerender(page(true));
    await act(async () => {
      resolveAgent('0xagent');
    });

    expect(mockUpdateLeverage).not.toHaveBeenCalled();
    expect(mockApproveBuilderFee).not.toHaveBeenCalled();
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
  });

  it('aborts stale Perps consent, placement, refresh, navigation, and errors across unmount, account switch, and burner switch during approveBuilderFee', async () => {
    const prevPerpsConfig = mockRuntime.perpsConfig;
    const prevAccount = mockRuntime.accountPublicKey;
    mockRuntime.perpsConfig = {
      ...prevPerpsConfig,
      maxBuilderFeeBps: 5,
      builderAddress: '0x2222222222222222222222222222222222222222'
    };

    try {
      // 1. Unmount while approveBuilderFee is pending blocks consent write, placeOrder, refresh, goBack, and stale error updates
      let resolveApproveUnmount!: () => void;
      mockApproveBuilderFee.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveApproveUnmount = resolve;
          })
      );
      act(() => {
        usePerpsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      const vUnmount = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
      vUnmount.unmount();

      await act(async () => {
        resolveApproveUnmount();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(usePerpsStore.getState().builderFeeConsentedByAddress).toEqual({});
      expect(mockPlaceOrder).not.toHaveBeenCalled();
      expect(mockRefreshSnapshot).not.toHaveBeenCalled();
      expect(goBack).not.toHaveBeenCalled();

      // 2. Switching accountPublicKey while approveBuilderFee rejects/resolves stops stale continuation and error state updates
      jest.clearAllMocks();
      let resolveApproveAccount!: () => void;
      mockApproveBuilderFee.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveApproveAccount = resolve;
          })
      );
      act(() => {
        usePerpsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      const vAccount = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

      mockRuntime.accountPublicKey = 'mid1other';
      vAccount.rerender(<PerpsOrderEntry coin="BTC" />);
      await act(async () => {
        resolveApproveAccount();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(usePerpsStore.getState().builderFeeConsentedByAddress).toEqual({});
      expect(mockPlaceOrder).not.toHaveBeenCalled();
      expect(goBack).not.toHaveBeenCalled();
      vAccount.unmount();

      // 3. Switching active burner while approveBuilderFee is pending blocks consent write and placeOrder on stale burner
      jest.clearAllMocks();
      mockRuntime.accountPublicKey = prevAccount;
      let resolveApproveBurner!: () => void;
      mockApproveBuilderFee.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveApproveBurner = resolve;
          })
      );
      act(() => {
        usePerpsStore.setState(prev => ({
          ...prev,
          burners: [
            { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
            { index: 1, address: '0x3333333333333333333333333333333333333333', alias: 'Alt', createdAt: 2 }
          ],
          activeBurnerIndex: 0,
          burnerSnapshots: {
            ...prev.burnerSnapshots,
            1: {
              ...prev.burnerSnapshots[0]!,
              burnerIndex: 1,
              address: '0x3333333333333333333333333333333333333333'
            }
          },
          builderFeeConsentedBps: 0,
          builderFeeConsentedByAddress: {}
        }));
      });
      const vBurner = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 1 });
      });
      await act(async () => {
        resolveApproveBurner();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(usePerpsStore.getState().builderFeeConsentedByAddress).toEqual({});
      expect(mockPlaceOrder).not.toHaveBeenCalled();
      expect(goBack).not.toHaveBeenCalled();
      vBurner.unmount();

      // 4. Rejecting approveBuilderFee after account change must not render stale submit error on new account
      jest.clearAllMocks();
      let rejectApprove!: (err: Error) => void;
      mockApproveBuilderFee.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectApprove = reject;
          })
      );
      act(() => {
        usePerpsStore.setState({
          burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
          activeBurnerIndex: 0,
          builderFeeConsentedBps: 0,
          builderFeeConsentedByAddress: {}
        });
      });
      const vErr = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
      mockRuntime.accountPublicKey = 'mid1other';
      vErr.rerender(<PerpsOrderEntry coin="BTC" />);
      await act(async () => {
        rejectApprove(new Error('network blip'));
        await Promise.resolve();
      });
      expect(screen.queryByText('perpsOrderSubmitFailed')).toBeNull();
      vErr.unmount();

      // 5. Unmount/account-switch during ensureAgentApproved, updateLeverage, placeOrder, partialErrors, and refreshSnapshot stops continuation
      jest.clearAllMocks();
      let resolveAgent!: (val: string) => void;
      mockEnsureAgentApproved.mockImplementationOnce(() => new Promise(r => (resolveAgent = r)));
      const vAgent = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockEnsureAgentApproved).toHaveBeenCalledTimes(1));
      vAgent.unmount();
      await act(async () => {
        resolveAgent('0xagent');
        await Promise.resolve();
      });
      expect(mockUpdateLeverage).not.toHaveBeenCalled();

      jest.clearAllMocks();
      let resolveLev!: (val: object) => void;
      mockUpdateLeverage.mockImplementationOnce(() => new Promise(r => (resolveLev = r)));
      const vLev = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockUpdateLeverage).toHaveBeenCalledTimes(1));
      vLev.unmount();
      await act(async () => {
        resolveLev({});
        await Promise.resolve();
      });
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      expect(mockPlaceOrder).not.toHaveBeenCalled();

      jest.clearAllMocks();
      act(() => {
        usePerpsStore.setState({ builderFeeConsentedBps: 5, builderFeeConsentedByAddress: {} });
      });
      let resolvePartial!: (res: any) => void;
      mockPlaceOrder.mockImplementationOnce(() => new Promise(r => (resolvePartial = r)));
      const vPartial = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
      vPartial.unmount();
      await act(async () => {
        resolvePartial({ ok: false, partialErrors: [{ error: 'partial' }] });
        await Promise.resolve();
      });
      expect(mockRefreshSnapshot).not.toHaveBeenCalled();

      jest.clearAllMocks();
      let resolvePlaceOk!: (res: any) => void;
      mockPlaceOrder.mockImplementationOnce(() => new Promise(r => (resolvePlaceOk = r)));
      const vPlaceOk = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
      vPlaceOk.unmount();
      await act(async () => {
        resolvePlaceOk({ ok: true, statuses: [{ filled: { totalSz: '0.01', avgPx: '100000', oid: 88 } }] });
        await Promise.resolve();
      });
      expect(mockRefreshSnapshot).not.toHaveBeenCalled();

      jest.clearAllMocks();
      let resolveRefresh!: () => void;
      mockRefreshSnapshot.mockImplementationOnce(() => new Promise<void>(r => (resolveRefresh = r)));
      const vRef = render(<PerpsOrderEntry coin="BTC" />);
      fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledTimes(1));
      const refreshSignal: AbortSignal = mockRefreshSnapshot.mock.calls[0]?.[1];
      expect(refreshSignal.aborted).toBe(false);
      vRef.unmount();
      expect(refreshSignal.aborted).toBe(true);
      await act(async () => {
        resolveRefresh();
        await Promise.resolve();
      });
      expect(goBack).not.toHaveBeenCalled();
    } finally {
      mockRuntime.perpsConfig = prevPerpsConfig;
      mockRuntime.accountPublicKey = prevAccount;
    }
  });

  const renderPerpsPage = (active: boolean) => (
    <PageActiveContext.Provider value={active}>
      <PerpsOrderEntry coin="BTC" />
    </PageActiveContext.Provider>
  );

  const armPerpsSize = () => {
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
  };

  it('dispatches no approval, leverage, or order when the page is already inactive', () => {
    render(renderPerpsPage(false));
    armPerpsSize();
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    expect(mockEnsureAgentApproved).not.toHaveBeenCalled();
    expect(mockUpdateLeverage).not.toHaveBeenCalled();
    expect(mockApproveBuilderFee).not.toHaveBeenCalled();
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(reportOperation).not.toHaveBeenCalled();
  });

  it('stops leverage, consent, placement, navigation, and errors when the page goes inactive before placeOrder', async () => {
    const prevPerpsConfig = mockRuntime.perpsConfig;
    mockRuntime.perpsConfig = {
      ...prevPerpsConfig,
      maxBuilderFeeBps: 5,
      builderAddress: '0x2222222222222222222222222222222222222222'
    };
    try {
      let resolveLeverage!: (value: object) => void;
      mockUpdateLeverage.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveLeverage = resolve;
          })
      );
      const leverageView = render(renderPerpsPage(true));
      armPerpsSize();
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockUpdateLeverage).toHaveBeenCalledTimes(1));
      leverageView.rerender(renderPerpsPage(false));
      leverageView.rerender(renderPerpsPage(true));
      await act(async () => {
        resolveLeverage({});
        await Promise.resolve();
      });
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      expect(mockPlaceOrder).not.toHaveBeenCalled();
      expect(mockRefreshSnapshot).not.toHaveBeenCalled();
      expect(goBack).not.toHaveBeenCalled();
      expect(screen.queryByText('perpsOrderSubmitFailed')).not.toBeInTheDocument();
      expect(reportOperation).not.toHaveBeenCalledWith(expect.objectContaining({ result: 'completed' }));
      leverageView.unmount();

      jest.clearAllMocks();
      act(() => {
        usePerpsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      let resolveApprove!: () => void;
      mockApproveBuilderFee.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveApprove = resolve;
          })
      );
      const approveView = render(renderPerpsPage(true));
      armPerpsSize();
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
      await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
      approveView.rerender(renderPerpsPage(false));
      approveView.rerender(renderPerpsPage(true));
      await act(async () => {
        resolveApprove();
        await Promise.resolve();
      });
      expect(usePerpsStore.getState().builderFeeConsentedByAddress).toEqual({});
      expect(mockPlaceOrder).not.toHaveBeenCalled();
      expect(mockRefreshSnapshot).not.toHaveBeenCalled();
      expect(goBack).not.toHaveBeenCalled();
      expect(screen.queryByText('perpsOrderSubmitFailed')).not.toBeInTheDocument();
      expect(reportOperation).not.toHaveBeenCalledWith(expect.objectContaining({ result: 'completed' }));
      approveView.unmount();
    } finally {
      mockRuntime.perpsConfig = prevPerpsConfig;
    }
  });

  it('passes the submission signal to the partial-error refresh and the successful-order refresh', async () => {
    const successView = render(<PerpsOrderEntry coin="BTC" />);
    armPerpsSize();
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0, expect.any(AbortSignal)));
    expect(mockRefreshSnapshot.mock.calls.at(-1)?.[1].aborted).toBe(false);
    successView.unmount();

    mockPlaceOrder.mockResolvedValueOnce({ ok: false, partialErrors: [{ error: 'partial' }] });
    mockRefreshSnapshot.mockClear();
    const partialView = render(<PerpsOrderEntry coin="BTC" />);
    armPerpsSize();
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0, expect.any(AbortSignal)));
    expect(mockRefreshSnapshot.mock.calls.at(-1)?.[1].aborted).toBe(false);
    partialView.unmount();
  });

  it('keeps the next pre-placeOrder submission locked when an older one settles', async () => {
    let resolveFirst!: (agent: string) => void;
    let resolveSecond!: (agent: string) => void;
    mockEnsureAgentApproved
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            resolveSecond = resolve;
          })
      );
    const { rerender } = render(renderPerpsPage(true));
    armPerpsSize();
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    await waitFor(() => expect(mockEnsureAgentApproved).toHaveBeenCalledTimes(1));

    rerender(renderPerpsPage(false));
    rerender(renderPerpsPage(true));
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    await waitFor(() => expect(mockEnsureAgentApproved).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveFirst('0xagent');
      await Promise.resolve();
    });
    expect(mockUpdateLeverage).not.toHaveBeenCalled();
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
    expect(screen.queryByText('perpsOrderSubmitFailed')).not.toBeInTheDocument();
    expect(reportOperation).not.toHaveBeenCalled();
    expect(screen.getByTestId('perps-order-swipe')).toHaveAttribute('aria-busy', 'true');

    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    expect(mockEnsureAgentApproved).toHaveBeenCalledTimes(2);
    expect(mockPlaceOrder).not.toHaveBeenCalled();

    await act(async () => {
      resolveSecond('0xagent');
    });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('perps-order-swipe')).not.toHaveAttribute('aria-busy', 'true'));
  });

  it('holds the dispatched order across deactivation and lets the next owner submit after the venue responds', async () => {
    let resolvePlace!: (value: { ok: boolean; statuses: Array<Record<string, unknown>> }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlace = resolve;
        })
    );
    const { rerender } = render(renderPerpsPage(true));
    armPerpsSize();
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    const leverageCalls = mockUpdateLeverage.mock.calls.length;

    rerender(renderPerpsPage(false));
    rerender(renderPerpsPage(true));
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
    expect(mockUpdateLeverage).toHaveBeenCalledTimes(leverageCalls);
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(screen.getByTestId('perps-order-swipe')).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      resolvePlace({ ok: true, statuses: [{ filled: { totalSz: '0.01', avgPx: '100000', oid: 91 } }] });
      await Promise.resolve();
    });
    expect(reportOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'perps_order', result: 'completed' })
    );
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
    expect(mockUpdateLeverage).toHaveBeenCalledTimes(leverageCalls);
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
    expect(screen.queryByText('perpsOrderSubmitFailed')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('perps-order-swipe')).not.toHaveAttribute('aria-busy', 'true'));

    let resolveNext!: (value: { ok: boolean; statuses: Array<Record<string, unknown>> }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveNext = resolve;
        })
    );
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('perps-order-swipe')).toHaveAttribute('aria-busy', 'true');
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('perps-order-swipe')).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      resolveNext({ ok: true, statuses: [{ filled: { totalSz: '0.01', avgPx: '100000', oid: 92 } }] });
    });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0, expect.any(AbortSignal)));
    await waitFor(() => expect(screen.getByTestId('perps-order-swipe')).not.toHaveAttribute('aria-busy', 'true'));
  });

  it('records a venue partial error after deactivation without publishing, navigating, or showing an error', async () => {
    let resolvePartial!: (value: { ok: boolean; partialErrors: Array<{ error: string }> }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePartial = resolve;
        })
    );
    const { rerender } = render(renderPerpsPage(true));
    armPerpsSize();
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    rerender(renderPerpsPage(false));
    rerender(renderPerpsPage(true));
    fireEvent.click(screen.getByTestId('perps-order-swipe'), { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePartial({ ok: false, partialErrors: [{ error: 'partial' }] });
      await Promise.resolve();
    });
    expect(reportOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'perps_order', result: 'errored' })
    );
    expect(reportOperation).not.toHaveBeenCalledWith(expect.objectContaining({ result: 'completed' }));
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
    expect(screen.queryByText('perpsOrderSubmitFailed')).not.toBeInTheDocument();
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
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

  it('renders a normal confirmation button on Chrome/desktop and submits on pointer click', async () => {
    let resolvePlace!: (value: { ok: boolean; statuses: Array<Record<string, unknown>> }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlace = resolve;
        })
    );
    render(<PerpsOrderEntry coin="BTC" />);
    const submit = screen.getByTestId('perps-order-swipe');
    expect(submit).toHaveAccessibleName('perpsOpenLongCta:{"coin":"BTC"}');
    fireEvent.click(screen.getByText('perpsShort'));
    expect(submit).toHaveAccessibleName('perpsOpenShortCta:{"coin":"BTC"}');

    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit, { detail: 1 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(submit).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument();

    await act(async () => {
      resolvePlace({ ok: true, statuses: [{ filled: { totalSz: '0.01', avgPx: '100000', oid: 99 } }] });
    });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalled());
  });

  it('keeps SwipeToConfirm on mobile, ignores taps, and confirms on keyboard submit', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    let resolvePlace!: (value: { ok: boolean; statuses: Array<Record<string, unknown>> }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlace = resolve;
        })
    );
    render(<PerpsOrderEntry coin="BTC" />);
    const submit = screen.getByTestId('perps-order-swipe');
    expect(submit).toHaveAccessibleName('perpsSwipeLong');
    fireEvent.click(screen.getByText('perpsShort'));
    expect(submit).toHaveAccessibleName('perpsSwipeShort');

    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.01' } });
    fireEvent.click(submit, { detail: 1 });
    expect(mockPlaceOrder).not.toHaveBeenCalled();

    fireEvent.click(submit, { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(submit).toHaveAccessibleName('perpsSwipeSubmitting');
    expect(screen.getByTestId('flow-spinner')).toBeInTheDocument();

    await act(async () => {
      resolvePlace({ ok: true, statuses: [{ filled: { totalSz: '0.01', avgPx: '100000', oid: 100 } }] });
    });
    await waitFor(() => expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument());
  });

  it('suppresses post-submit margin warning and keeps liquidation telemetry intact while refreshing and exiting', async () => {
    let resolveRefresh!: () => void;
    mockRefreshSnapshot.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          const current = usePerpsStore.getState().burnerSnapshots[0]!;
          act(() => {
            usePerpsStore.setState({
              burnerSnapshots: {
                0: {
                  ...current,
                  withdrawableUsd: '200',
                  clearinghouse: {
                    ...current.clearinghouse!,
                    withdrawable: '200',
                    marginSummary: {
                      accountValue: '500',
                      totalNtlPos: '3000',
                      totalRawUsd: '500',
                      totalMarginUsed: '300'
                    }
                  }
                }
              }
            });
          });
          resolveRefresh = resolve;
        })
    );

    render(<PerpsOrderEntry coin="BTC" />);
    fireEvent.change(screen.getByTestId('perps-size-input'), { target: { value: '0.03' } });

    const submit = screen.getByTestId('perps-order-swipe');
    const risk = within(screen.getByTestId('perps-risk-ribbon'));
    expect(submit).toBeEnabled();
    expect(risk.getByRole('progressbar')).toBeInTheDocument();
    expect(risk.queryByText('unavailable')).not.toBeInTheDocument();

    fireEvent.click(submit, { detail: 0 });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledTimes(1));

    expect(submit).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText('perpsInsufficientMarginTitle')).not.toBeInTheDocument();
    expect(risk.getByRole('progressbar')).toBeInTheDocument();
    expect(risk.queryByText('unavailable')).not.toBeInTheDocument();

    await act(async () => {
      resolveRefresh();
    });
    await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(submit).not.toHaveAttribute('aria-busy', 'true'));
    expect(screen.queryByText('perpsInsufficientMarginTitle')).not.toBeInTheDocument();
    expect(risk.getByRole('progressbar')).toBeInTheDocument();
    expect(risk.queryByText('unavailable')).not.toBeInTheDocument();
    expect(submit).toBeDisabled();
  });
});
