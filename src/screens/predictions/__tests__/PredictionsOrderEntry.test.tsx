import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';
import { durations } from 'lib/animation';
import { isMobile } from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { VAULT_KEY_PASSWORD_STORAGE_KEY } from 'lib/platform-auth/types';
import { computeMaxBuyShares, computeOrderReservationUsd, computeOutcomeMarketLimitCap } from 'lib/predictions/math';
import { buildPredictionsPrefsStorageKey, usePredictionsStore } from 'lib/predictions/store';
import { useRewardsStore } from 'lib/rewards/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

import english from '../../../../public/_locales/en/en.json';
import { PredictionsOrderEntry } from '../PredictionsOrderEntry';

jest.mock('webextension-polyfill', () =>
  jest.requireActual('../../../../test/fixtures/predictions-screen-storage').makePredictionsScreenBrowserMock()
);

let mockOrderSearch = '?side=0&action=buy';
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, unknown>) =>
      vars &&
      ('needed' in vars ||
        'available' in vars ||
        'amount' in vars ||
        'filled' in vars ||
        'pct' in vars ||
        (k === 'predictionsInvalidLimitPrice' && ('min' in vars || 'max' in vars)))
        ? `${k}:${JSON.stringify(vars)}`
        : k,
    i18n: { resolvedLanguage: 'en' }
  })
}));
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  goBack: jest.fn(),
  useLocation: () => ({ pathname: '/predictions/trade/101', search: mockOrderSearch })
}));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('components/flow/FlowPresentation', () => ({
  useFlowPresentation: () => 'mobile',
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn(),
  useCommandWorkbenchSlots: (footer: React.ReactNode) => footer
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticSelection: jest.fn()
}));
let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));
jest.mock('lib/platform', () => ({
  ...jest.requireActual<typeof import('lib/platform')>('lib/platform'),
  isMobile: jest.fn(() => false)
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockPlaceOrder = jest.fn().mockResolvedValue({ status: 'ok' });
const mockApproveBuilderFee = jest.fn().mockResolvedValue(undefined);
const mockFetchMergedOrderBook = jest.fn().mockResolvedValue({
  outcomeId: 101,
  yesCoin: '#1010',
  time: 1,
  yesBids: [{ px: '0.58', sz: '50', n: 1 }],
  yesAsks: [{ px: '0.6', sz: '200', n: 2 }],
  noBids: [{ px: '0.4', sz: '200', n: 2 }],
  noAsks: [{ px: '0.42', sz: '50', n: 1 }]
});
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
const mockUnsubOrderBook = jest.fn();
const mockSubscribeOutcomeBook = jest.fn(() => mockUnsubOrderBook);
const mockVenueClient = {
  fetchMergedOrderBook: mockFetchMergedOrderBook,
  placeOrder: mockPlaceOrder,
  approveBuilderFee: mockApproveBuilderFee,
  getWsConnection: () => ({
    subscribeOutcomeBook: mockSubscribeOutcomeBook,
    reset: jest.fn()
  })
};

const BASE_RUNTIME_CONFIG = {
  venue: 'hyperliquid-hip4' as const,
  apiUrl: 'https://api.example',
  wsBaseUrl: 'wss://ws.example',
  isTestnet: true,
  platforms: { ios: true, android: true, extension: true, desktop: true },
  maxBuilderFeeBps: 10,
  builderAddress: '0x2222222222222222222222222222222222222222' as const,
  minOrderNotionalUsd: 10,
  termsVersion: '1'
};

let mockRuntime: any = {
  closeOnly: false,
  predictionsConfig: BASE_RUNTIME_CONFIG,
  accountPublicKey: 'mid1acct',
  venueClient: mockVenueClient,
  refreshSnapshot: mockRefreshSnapshot
};
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => mockRuntime
}));

const TEST_PREFS_SCOPE = { accountPublicKey: 'mid1acct', networkScope: 'testnet' };
const TEST_PREFS_SCOPE_KEY = buildPredictionsPrefsStorageKey(
  TEST_PREFS_SCOPE.accountPublicKey,
  TEST_PREFS_SCOPE.networkScope
);

async function hydrateUnacceptedTerms(builderFeeConsentedByAddress: Record<string, number> = {}) {
  await getStorageProvider().set({
    [TEST_PREFS_SCOPE_KEY]: { slippageBps: 500, builderFeeConsentedBps: 10, builderFeeConsentedByAddress },
    [VAULT_KEY_PASSWORD_STORAGE_KEY]: 'fixture-vault-binding'
  });
  await usePredictionsStore.getState().hydratePrefs(TEST_PREFS_SCOPE);
}

describe('PredictionsOrderEntry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(isMobile).mockReturnValue(false);
    mockOrderSearch = '?side=0&action=buy';
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
    mockRuntime = {
      closeOnly: false,
      predictionsConfig: BASE_RUNTIME_CONFIG,
      accountPublicKey: 'mid1acct',
      venueClient: mockVenueClient,
      refreshSnapshot: mockRefreshSnapshot
    };
    mockFetchMergedOrderBook.mockResolvedValue({
      outcomeId: 101,
      yesCoin: '#1010',
      time: 1,
      yesBids: [{ px: '0.58', sz: '50', n: 1 }],
      yesAsks: [{ px: '0.6', sz: '200', n: 2 }],
      noBids: [{ px: '0.4', sz: '200', n: 2 }],
      noAsks: [{ px: '0.42', sz: '50', n: 1 }]
    });
    act(() => {
      usePredictionsStore.setState({
        acceptedTermsVersion: '1',
        prefsScopeKey: TEST_PREFS_SCOPE_KEY,
        prefsHydratedScopeKey: TEST_PREFS_SCOPE_KEY,
        slippageBps: 500,
        builderFeeConsentedBps: 10,
        builderFeeConsentedByAddress: {},
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0,
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '50',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }],
            holdings: [
              {
                outcomeId: 101,
                side: 0,
                encoding: 1010,
                balanceCoin: '+1010',
                coin: '#1010',
                assetId: 100_001_010,
                shares: '30',
                holdShares: '0',
                availableShares: '30',
                markPx: '0.6',
                marketValueUsd: '18'
              }
            ],
            openOrders: [],
            updatedAt: 1
          }
        },
        markets: [
          {
            venue: 'hyperliquid-hip4',
            outcomeId: 101,
            title: 'Will ETH stay above $4k?',
            shortLabel: 'ETH > $4k',
            description: 'Binary',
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
            yesPx: '0.6',
            noPx: '0.4',
            prevYesPx: '0.55',
            change24hPct: 5,
            dayNtlVlm: '100000',
            midPx: '0.6',
            markPx: '0.6',
            settled: false
          }
        ],
        orderBooks: {}
      });
    });
  });

  it.each(['buy', 'sell'] as const)(
    'starts %s without share quantity warnings until quantity is chosen',
    async action => {
      mockOrderSearch = `?side=1&action=${action}`;
      const snapshot = usePredictionsStore.getState().burnerSnapshots[0]!;
      act(() =>
        usePredictionsStore.setState({
          burnerSnapshots: { 0: { ...snapshot, spotUsdcUsd: '0', spotBalances: [], holdings: [] } }
        })
      );
      render(<PredictionsOrderEntry outcomeId={101} />);
      await act(async () => {});

      const quantity = screen.getByTestId('predictions-shares-input');
      const submit = screen.getByTestId('predictions-order-submit');
      const warnings =
        action === 'buy'
          ? ['predictionsBelowMinNotionalError', 'predictionsInsufficientSpotTitle']
          : ['predictionsInsufficientSharesError'];
      expect(quantity).toHaveValue('');
      warnings.forEach(warning => expect(screen.queryByText(warning)).not.toBeInTheDocument());
      expect(submit).toBeDisabled();

      fireEvent.change(quantity, { target: { value: '10' } });
      warnings.forEach(warning => expect(screen.getByText(warning)).toBeInTheDocument());
      expect(submit).toBeDisabled();

      fireEvent.change(quantity, { target: { value: '' } });
      warnings.forEach(warning => expect(screen.queryByText(warning)).not.toBeInTheDocument());
      expect(mockPlaceOrder).not.toHaveBeenCalled();
    }
  );

  it('preserves exact book ticks through limit preview, edits, and order submission', async () => {
    const renderOrder = (action: 'buy' | 'sell', px: string) => {
      mockOrderSearch = `?side=0&action=${action}&px=${px}`;
      return render(<PredictionsOrderEntry outcomeId={101} />);
    };
    const submitOrder = async (isBuy: boolean, shares: string, price: string, orderCount: number) => {
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: shares } });
      const submit = screen.getByTestId('predictions-order-submit');
      expect(submit).toBeEnabled();
      fireEvent.click(submit, { detail: 0 });
      await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(orderCount));
      expect(mockPlaceOrder).toHaveBeenLastCalledWith(expect.objectContaining({ isBuy, price, shares, tif: 'Gtc' }));
      await waitFor(() => expect(navigate).toHaveBeenCalledTimes(orderCount));
    };

    const buyView = renderOrder('buy', '0.47002');
    const price = screen.getByTestId('predictions-limit-price-input');
    expect(price).toHaveValue('47.002');
    expect(price).toHaveAttribute('inputMode', 'decimal');
    expect(screen.getByText('predictionsEstFillPrice').parentElement).toHaveTextContent('47.002¢');

    fireEvent.click(screen.getByTestId('predictions-side-no'));
    expect(price).toHaveValue('40');
    fireEvent.click(screen.getByTestId('predictions-side-yes'));
    expect(price).toHaveValue('47.002');
    fireEvent.click(screen.getByRole('button', { name: '+1¢' }));
    expect(price).toHaveValue('48.002');
    fireEvent.click(screen.getByRole('button', { name: '-1¢' }));
    expect(price).toHaveValue('47.002');

    fireEvent.change(price, { target: { value: '67' } });
    fireEvent.click(screen.getByTestId('predictions-side-no'));
    fireEvent.click(screen.getByTestId('predictions-side-yes'));
    expect(price).toHaveValue('67');
    fireEvent.change(price, { target: { value: '47.002' } });
    await submitOrder(true, '25', '0.47002', 1);
    buyView.unmount();

    const sellView = renderOrder('sell', '0.47001');
    expect(screen.getByTestId('predictions-limit-price-input')).toHaveValue('47.001');
    expect(screen.getByText('predictionsEstFillPrice').parentElement).toHaveTextContent('47.001¢');
    await submitOrder(false, '1', '0.47001', 2);
    sellView.unmount();

    const lowView = renderOrder('buy', '0.0001');
    expect(screen.getByTestId('predictions-limit-price-input')).toHaveValue('0.01');
    expect(screen.getByText('predictionsEstFillPrice').parentElement).toHaveTextContent('0.01¢');
    await submitOrder(true, '100000', '0.0001', 3);
    lowView.unmount();

    renderOrder('sell', '0.9999');
    expect(screen.getByTestId('predictions-limit-price-input')).toHaveValue('99.99');
    expect(screen.getByText('predictionsEstFillPrice').parentElement).toHaveTextContent('99.99¢');
    await submitOrder(false, '1', '0.9999', 4);

    expect(english.predictionsInvalidLimitPrice).toBe('Enter a limit price between $min$ and $max$.');
  });

  it('computes Spot-reservation-accurate Max shares (with slippage cap + builder fee) and submits cleanly', async () => {
    render(<PredictionsOrderEntry outcomeId={101} />);

    fireEvent.click(screen.getByTestId('predictions-max-shares-btn'));

    const capPx = computeOutcomeMarketLimitCap('0.6', true, 500);
    const expectedMax = computeMaxBuyShares('50', capPx, 10);
    expect(computeOrderReservationUsd(expectedMax, capPx, 10).lte(50)).toBe(true);
    expect(screen.getByTestId('predictions-shares-input')).toHaveValue(String(expectedMax));

    const submit = screen.getByTestId('predictions-order-submit');
    expect(submit).toBeEnabled();
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(mockPlaceOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        outcomeId: 101,
        side: 0,
        isBuy: true,
        shares: String(expectedMax),
        closeOnly: false
      })
    );
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('locks Close-Only mode to Sell with null builder fee even for sub-$10 exits', async () => {
    mockRuntime = { ...mockRuntime, closeOnly: true };
    render(<PredictionsOrderEntry outcomeId={101} />);

    fireEvent.click(screen.getByText('25%'));
    expect(screen.getByTestId('predictions-shares-input')).toHaveValue('7');

    // 7 shares * $0.58 = $4.06 < $10 minNotionalUsd, yet Close-Only sell MUST stay enabled!
    expect(screen.getByTestId('predictions-order-submit')).toBeEnabled();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(mockPlaceOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        isBuy: false,
        shares: '7',
        closeOnly: true,
        builder: null
      })
    );
  });

  it('validates No sell quantity and limit price before submitting the selected holding', async () => {
    mockOrderSearch = '?side=1&action=sell&px=0.4';
    const { burnerSnapshots, markets } = usePredictionsStore.getState();
    const snapshot = burnerSnapshots[0]!;
    const holding = snapshot.holdings[0]!;
    act(() => {
      usePredictionsStore.setState({
        markets: [{ ...markets[0]!, scalarBounds: { isScalar: true, low: 80_000, high: 120_000, unit: 'USD' } }],
        burnerSnapshots: {
          0: {
            ...snapshot,
            holdings: [
              holding,
              {
                ...holding,
                side: 1,
                encoding: 1011,
                coin: '#1011',
                balanceCoin: '+1011',
                assetId: 100_001_011,
                shares: '5',
                availableShares: '5'
              }
            ]
          }
        }
      });
    });

    render(<PredictionsOrderEntry outcomeId={101} />);
    const submit = screen.getByTestId('predictions-order-submit');
    const quantity = screen.getByTestId('predictions-shares-input');
    fireEvent.change(quantity, { target: { value: '6' } });
    expect(screen.getByText('predictionsInsufficientSharesError')).toBeInTheDocument();
    expect(submit).toBeDisabled();

    fireEvent.click(screen.getByText('50%'));
    expect(quantity).toHaveValue('2');
    expect(screen.queryByText('predictionsInsufficientSharesError')).not.toBeInTheDocument();
    const price = screen.getByTestId('predictions-limit-price-input');
    fireEvent.change(price, { target: { value: '100' } });
    expect(screen.getByText('predictionsInvalidLimitPrice:{"min":"0.001¢","max":"99.999¢"}')).toBeInTheDocument();
    expect(submit).toBeDisabled();
    expect(mockPlaceOrder).not.toHaveBeenCalled();

    fireEvent.change(price, { target: { value: '40' } });
    expect(screen.getByText('predictionsScalarBreakeven')).toBeInTheDocument();
    expect(screen.getByText('$104,000')).toBeInTheDocument();
    expect(submit).toBeEnabled();
    fireEvent.click(submit, { detail: 0 });
    await waitFor(() =>
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          side: 1,
          isBuy: false,
          tif: 'Gtc',
          price: '0.4',
          shares: '2',
          closeOnly: false,
          builder: null
        })
      )
    );
    expect(mockApproveBuilderFee).not.toHaveBeenCalled();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
  });

  it('reviews terms and obtains builder fee consent for the active trading address before buying', async () => {
    const { burners, burnerSnapshots } = usePredictionsStore.getState();
    const second = { ...burners[0]!, index: 1, address: '0x3333333333333333333333333333333333333333' as const };
    act(() => {
      usePredictionsStore.setState({
        acceptedTermsVersion: undefined,
        prefsHydratedScopeKey: null,
        burners: [...burners, second],
        activeBurnerIndex: second.index,
        burnerSnapshots: {
          0: burnerSnapshots[0]!,
          1: { ...burnerSnapshots[0]!, burnerIndex: second.index, address: second.address }
        },
        builderFeeConsentedByAddress: { [burners[0]!.address]: 10 }
      });
    });

    await act(() => hydrateUnacceptedTerms({ [burners[0]!.address]: 10 }));
    render(<PredictionsOrderEntry outcomeId={101} />);
    expect(screen.queryByTestId('predictions-order-submit')).not.toBeInTheDocument();

    jest.useFakeTimers();
    try {
      expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument();
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      expect(mockPlaceOrder).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('predictions-onboarding-consent'));
      fireEvent.click(screen.getByTestId('predictions-onboarding-continue'));
      expect(mockPlaceOrder).not.toHaveBeenCalled();

      act(() => jest.advanceTimersByTime(durations.page * 1000));
    } finally {
      jest.useRealTimers();
    }
    fireEvent.change(await screen.findByTestId('predictions-shares-input'), { target: { value: '25' } });
    const submit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });
    await waitFor(() =>
      expect(mockApproveBuilderFee).toHaveBeenCalledWith(
        'testnet',
        'mid1acct',
        second.index,
        second.address,
        BASE_RUNTIME_CONFIG.builderAddress,
        10
      )
    );
    await waitFor(() =>
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          burnerIndex: second.index,
          burnerAddress: second.address,
          builder: { address: BASE_RUNTIME_CONFIG.builderAddress, feeBps: 10 }
        })
      )
    );
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress?.[second.address]).toBe(10);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
  });

  it('enforces $10 min notional on buys, restores initialPx across side toggles, approves builder fee, and localizes errors', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.64';
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    render(<PredictionsOrderEntry outcomeId={101} />);

    // The 10-share preset stays blocked below the $10 minimum.
    fireEvent.click(screen.getByText('10 predictionsSharesUnit'));
    expect(screen.getByText('predictionsBelowMinNotionalError')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-order-submit')).toBeDisabled();

    // Limit mode starts at initialPx 64¢, switches to No (40¢), and restores 64¢ on Yes toggle back
    const priceInput = screen.getByTestId('predictions-limit-price-input');
    expect(priceInput).toHaveValue('64');
    fireEvent.click(screen.getByTestId('predictions-side-no'));
    await waitFor(() => expect(priceInput).toHaveValue('40'));
    fireEvent.click(screen.getByTestId('predictions-side-yes'));
    await waitFor(() => expect(priceInput).toHaveValue('64'));

    // Manual edit persists across side toggles
    fireEvent.change(priceInput, { target: { value: '67' } });
    fireEvent.click(screen.getByTestId('predictions-side-no'));
    await waitFor(() => expect(priceInput).toHaveValue('40'));
    fireEvent.click(screen.getByTestId('predictions-side-yes'));
    await waitFor(() => expect(priceInput).toHaveValue('67'));

    // Select 25 shares * 67¢ = $16.75 -> approves builder fee first, then places order & localizes error on rejection
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
    mockPlaceOrder.mockRejectedValueOnce(new Error('HTTP 504 gateway timeout (raw English failure)'));
    const submit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });

    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('predictionsOrderSubmitFailed')).toBeInTheDocument());
    expect(screen.queryByText(/raw English failure/)).not.toBeInTheDocument();
  });

  it('blocks market order when order book is empty', async () => {
    mockFetchMergedOrderBook.mockResolvedValueOnce({
      outcomeId: 101,
      yesCoin: '#1010',
      time: 1,
      yesBids: [],
      yesAsks: [],
      noBids: [],
      noAsks: []
    });
    render(<PredictionsOrderEntry outcomeId={101} />);
    await waitFor(() => expect(screen.getByText('predictionsEmptyBookTitle')).toBeInTheDocument());
    expect(screen.getByTestId('predictions-order-submit')).toBeDisabled();
  });

  it('distinguishes an order larger than visible depth from one with a high estimated price drift', async () => {
    mockFetchMergedOrderBook.mockResolvedValueOnce({
      outcomeId: 101,
      yesCoin: '#1010',
      time: 1,
      yesBids: [],
      yesAsks: [
        { px: '0.5', sz: '12', n: 1 },
        { px: '0.6', sz: '10', n: 1 }
      ],
      noBids: [],
      noAsks: []
    });
    render(<PredictionsOrderEntry outcomeId={101} />);
    const shares = screen.getByTestId('predictions-shares-input');
    fireEvent.change(shares, { target: { value: '30' } });
    await screen.findByText('predictionsLowDepthTitle');
    expect(screen.getByText(/predictionsLowDepthBody:.*"filled":"22"/)).toBeInTheDocument();
    expect(screen.queryByText('predictionsHighSlippageTitle')).not.toBeInTheDocument();

    fireEvent.change(shares, { target: { value: '22' } });
    expect(screen.queryByText('predictionsLowDepthTitle')).not.toBeInTheDocument();
    expect(screen.getByText('predictionsHighSlippageTitle')).toBeInTheDocument();
    expect(screen.getByText(/predictionsHighSlippageBody:.*"pct":"9\.1"/)).toBeInTheDocument();
    expect(mockPlaceOrder).not.toHaveBeenCalled();
  });

  it('uses cached Spot cash when the balance list has no USDC row and offers the deposit route for a shortfall', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.50';
    const snapshot = usePredictionsStore.getState().burnerSnapshots[0]!;
    act(() =>
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: { ...snapshot, spotUsdcUsd: '10', spotBalances: [{ coin: 'OTHER', token: 1, total: '500', hold: '20' }] }
        }
      })
    );
    render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '30' } });
    await screen.findByText('predictionsInsufficientSpotTitle');
    expect(screen.getByText(/"available":"\$10\.00"/)).toBeInTheDocument();
    expect(screen.getByTestId('predictions-order-submit')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'predictionsDeposit' }));
    expect(navigate).toHaveBeenCalledWith('/predictions/deposit');
    expect(mockPlaceOrder).not.toHaveBeenCalled();
  });

  it('restores a sell link from the hash and caps Max at the one unreserved share', async () => {
    const previousUrl = window.location.href;
    mockOrderSearch = '';
    window.history.replaceState(null, '', '#/predictions/trade/101?side=0&action=sell&px=0.6');
    try {
      const snapshot = usePredictionsStore.getState().burnerSnapshots[0]!;
      act(() =>
        usePredictionsStore.setState({
          activeBurnerIndex: 99,
          burnerSnapshots: {
            0: { ...snapshot, holdings: [{ ...snapshot.holdings[0]!, holdShares: '29', availableShares: '1' }] }
          }
        })
      );
      render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.getByTestId('predictions-limit-price-input')).toHaveValue('60');
      expect(screen.getByText('predictionsSharesAvailableLabelOne')).toBeInTheDocument();
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '2' } });
      expect(screen.getByText('predictionsInsufficientSharesError')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('predictions-max-shares-btn'));
      expect(screen.getByTestId('predictions-shares-input')).toHaveValue('1');
      expect(screen.getByTestId('predictions-order-submit')).toBeEnabled();
      expect(mockPlaceOrder).not.toHaveBeenCalled();
      await waitFor(() => expect(mockFetchMergedOrderBook).toHaveBeenCalled());
    } finally {
      window.history.replaceState(null, '', previousUrl);
    }
  });

  it('rounds needed reservation UP and available cash DOWN across sub-cent insufficient-balance boundaries', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.50';
    mockRuntime = {
      ...mockRuntime,
      predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 1 }
    };
    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        slippageBps: 0,
        burnerSnapshots: {
          0: { ...snap, spotUsdcUsd: '9.999', spotUsdcAvailableUsd: '9.999' }
        }
      });
    });

    render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });

    await waitFor(() => expect(screen.getByText('predictionsInsufficientSpotTitle')).toBeInTheDocument());
    expect(screen.getByText(/"needed":"\$10\.01"/)).toBeInTheDocument();
    expect(screen.getByText(/"available":"\$9\.99"/)).toBeInTheDocument();
    expect(screen.getByText(/"amount":"\$9\.99"/)).toBeInTheDocument();
    expect(screen.getByText('$10.01')).toBeInTheDocument();
  });

  it('preserves extreme initialPx values, locks same-tick double submit, isolates post-commit refresh errors, and aborts stale account-switch/unmount writes', async () => {
    // Book prices near the venue limits seed their actual cents on mount.
    mockOrderSearch = '?side=0&action=buy&px=0.004';
    const lowView = render(<PredictionsOrderEntry outcomeId={101} />);
    expect(screen.getByTestId('predictions-limit-price-input')).toHaveValue('0.4');
    expect(screen.queryByText(/^predictionsInvalidLimitPrice/)).not.toBeInTheDocument();
    lowView.unmount();

    mockOrderSearch = '?side=0&action=buy&px=0.996';
    const highView = render(<PredictionsOrderEntry outcomeId={101} />);
    expect(screen.getByTestId('predictions-limit-price-input')).toHaveValue('99.6');
    expect(screen.queryByText(/^predictionsInvalidLimitPrice/)).not.toBeInTheDocument();
    highView.unmount();

    // Synchronous double detail-0 clicks on SwipeToConfirm submit once + isolate refreshSnapshot rejection
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    let resolvePlace!: (res: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlace = resolve;
        })
    );
    mockRefreshSnapshot.mockRejectedValueOnce(new Error('snapshot down'));

    const submitView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });
    fireEvent.click(submit, { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePlace({ status: 'ok' });
      await Promise.resolve();
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    expect(screen.queryByText('predictionsOrderSubmitFailed')).not.toBeInTheDocument();
    submitView.unmount();

    // Switching accountPublicKey mid-flight while approveBuilderFee is pending blocks builder consent/placeOrder writes
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    let resolveApprove!: () => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveApprove = resolve;
        })
    );
    const switchView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit2 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit2).toBeEnabled());
    fireEvent.click(submit2, { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1other' };
    switchView.rerender(<PredictionsOrderEntry outcomeId={101} />);
    await act(async () => {
      resolveApprove();
      await Promise.resolve();
    });
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    switchView.unmount();

    // Unmounting while placeOrder is pending skips refreshSnapshot and navigate
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 10 });
    });
    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1acct' };
    let resolveUnmountPlace!: (res: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveUnmountPlace = resolve;
        })
    );
    const unmountView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit3 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit3).toBeEnabled());
    fireEvent.click(submit3, { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    unmountView.unmount();

    await act(async () => {
      resolveUnmountPlace({ status: 'ok' });
      await Promise.resolve();
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    // Switching activeBurner while approveBuilderFee is pending blocks builder consent, placeOrder, refreshSnapshot, and navigate
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState(prev => ({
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
    let resolveBurnerApprove!: () => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveBurnerApprove = resolve;
        })
    );
    const burnerApproveView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit4 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit4).toBeEnabled());
    fireEvent.click(submit4, { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });
    await act(async () => {
      resolveBurnerApprove();
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    burnerApproveView.unmount();

    // Switching activeBurner while placeOrder is pending skips refreshSnapshot and navigate
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 0, builderFeeConsentedBps: 10 });
    });
    let resolveBurnerPlace!: (res: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveBurnerPlace = resolve;
        })
    );
    const burnerPlaceView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit5 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit5).toBeEnabled());
    fireEvent.click(submit5, { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });
    await act(async () => {
      resolveBurnerPlace({ status: 'ok' });
      await Promise.resolve();
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    burnerPlaceView.unmount();

    // Switching activeBurner while refreshSnapshot is pending suppresses navigate, and rejection while stale suppresses error UI
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 0, builderFeeConsentedBps: 10 });
    });
    let resolveBurnerRefresh!: () => void;
    mockRefreshSnapshot.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveBurnerRefresh = resolve;
        })
    );
    const burnerRefreshView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit6 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit6).toBeEnabled());
    fireEvent.click(submit6, { detail: 0 });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledTimes(1));
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });
    await act(async () => {
      resolveBurnerRefresh();
      await Promise.resolve();
    });
    expect(navigate).not.toHaveBeenCalled();
    burnerRefreshView.unmount();

    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({
        activeBurnerIndex: 0,
        builderFeeConsentedBps: 0,
        builderFeeConsentedByAddress: {}
      });
    });
    let rejectBurnerApprove!: (err: Error) => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectBurnerApprove = reject;
        })
    );
    const burnerErrView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit7 = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit7).toBeEnabled());
    fireEvent.click(submit7, { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
    act(() => {
      usePredictionsStore.setState({ activeBurnerIndex: 1 });
    });
    await act(async () => {
      rejectBurnerApprove(new Error('network blip'));
      await Promise.resolve();
    });
    expect(screen.queryByText('predictionsOrderSubmitFailed')).toBeNull();
    burnerErrView.unmount();
  });

  it.each([false, true])('invalidates pending builder approval on deactivation (resumed: %s)', async resume => {
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    let resolveApprove!: () => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveApprove = resolve;
        })
    );
    const page = (active: boolean) => (
      <PageActiveContext.Provider value={active}>
        <PredictionsOrderEntry outcomeId={101} />
      </PageActiveContext.Provider>
    );
    const { rerender } = render(page(true));
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    const submit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit, { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

    rerender(page(false));
    if (resume) rerender(page(true));
    await act(async () => {
      resolveApprove();
    });

    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('unsubscribes L2 orderBook WS on pageActive=false and re-fetches plus re-subscribes on resume (F33)', async () => {
    const { rerender, unmount } = render(
      <PageActiveContext.Provider value={true}>
        <PredictionsOrderEntry outcomeId={101} />
      </PageActiveContext.Provider>
    );

    await waitFor(() => expect(mockFetchMergedOrderBook).toHaveBeenCalledTimes(1));
    expect(mockSubscribeOutcomeBook).toHaveBeenCalledTimes(1);
    expect(mockUnsubOrderBook).not.toHaveBeenCalled();

    rerender(
      <PageActiveContext.Provider value={false}>
        <PredictionsOrderEntry outcomeId={101} />
      </PageActiveContext.Provider>
    );
    expect(mockUnsubOrderBook).toHaveBeenCalledTimes(1);

    rerender(
      <PageActiveContext.Provider value={true}>
        <PredictionsOrderEntry outcomeId={101} />
      </PageActiveContext.Provider>
    );
    await waitFor(() => expect(mockFetchMergedOrderBook).toHaveBeenCalledTimes(2));
    expect(mockSubscribeOutcomeBook).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('hides predictions-fee-tier-pill by default while approving ceiling and submitting discounted builder fee', async () => {
    const prevConfig = mockRuntime.predictionsConfig;
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    try {
      mockRuntime = { ...mockRuntime, predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 10 } };
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
        useRewardsStore.setState({
          state: { feeTierId: 'gold', tierId: 'gold' } as any,
          eligibility: { isMainnet: true } as any
        });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();

      const view = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.queryByTestId('predictions-fee-tier-pill')).not.toBeInTheDocument();

      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() =>
        expect(mockApproveBuilderFee).toHaveBeenCalledWith(
          'testnet',
          'mid1acct',
          0,
          expect.any(String),
          BASE_RUNTIME_CONFIG.builderAddress,
          10
        )
      );
      await waitFor(() =>
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({
            isBuy: true,
            builder: { address: BASE_RUNTIME_CONFIG.builderAddress, feeBps: 4 }
          })
        )
      );
      view.unmount();
    } finally {
      mockRuntime = { ...mockRuntime, predictionsConfig: prevConfig };
      useRewardsStore.getState().resetMemory();
    }
  });

  it('approves ceiling fee while passing seasonal discounted fee on buy, hides pill on sell & maxBuilderFeeBps=0', async () => {
    mockRewardsUiEnabled = true;
    const prevConfig = mockRuntime.predictionsConfig;
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    try {
      // 1. maxBuilderFeeBps = 0 hides fee pill completely
      mockRuntime = { ...mockRuntime, predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 0 } };
      act(() => {
        useRewardsStore.setState({
          state: { feeTierId: 'gold', tierId: 'gold' } as any,
          eligibility: { isMainnet: true } as any
        });
      });
      const vZero = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.queryByTestId('predictions-fee-tier-pill')).not.toBeInTheDocument();
      vZero.unmount();

      // 1b. maxBuilderFeeBps > 0 WITHOUT builderAddress hides fee pill & omits builder
      mockRuntime = {
        ...mockRuntime,
        predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 5, builderAddress: undefined }
      };
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();
      (navigate as jest.Mock).mockClear();

      const vNoAddr = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.queryByTestId('predictions-fee-tier-pill')).not.toBeInTheDocument();
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          isBuy: true,
          builder: null
        })
      );
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      vNoAddr.unmount();

      // 2. maxBuilderFeeBps = 10 + Gold (-60%) -> approves ceiling 10 bps, submits effective 4 bps, shows pill
      mockRuntime = { ...mockRuntime, predictionsConfig: { ...BASE_RUNTIME_CONFIG, maxBuilderFeeBps: 10 } };
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();

      const vGold = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.getByTestId('predictions-fee-tier-pill')).toHaveTextContent('-60%');
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() =>
        expect(mockApproveBuilderFee).toHaveBeenCalledWith(
          'testnet',
          'mid1acct',
          0,
          expect.any(String),
          BASE_RUNTIME_CONFIG.builderAddress,
          10
        )
      );
      await waitFor(() =>
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({
            isBuy: true,
            builder: { address: BASE_RUNTIME_CONFIG.builderAddress, feeBps: 4 }
          })
        )
      );
      vGold.unmount();

      // 3. action === 'sell' hides fee pill and omits builder cleanly
      mockOrderSearch = '?side=0&action=sell&px=0.60';
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();
      (navigate as jest.Mock).mockClear();

      const vSell = render(<PredictionsOrderEntry outcomeId={101} />);
      expect(screen.queryByTestId('predictions-fee-tier-pill')).not.toBeInTheDocument();
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
      expect(mockPlaceOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          isBuy: false,
          closeOnly: false,
          builder: null
        })
      );
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      vSell.unmount();

      // 4. Obsidian with obsidianOmitsBuilder omits builder AND skips approveBuilderFee on unconsented burner
      mockOrderSearch = '?side=0&action=buy';
      mockRuntime.snapshot = { config: { rewards: { enabled: true, obsidianOmitsBuilder: true } } };
      act(() => {
        usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
        useRewardsStore.setState({
          state: { feeTierId: 'obsidian', tierId: 'obsidian' } as any,
          eligibility: { isMainnet: true } as any
        });
      });
      mockApproveBuilderFee.mockClear();
      mockPlaceOrder.mockClear();

      const vObs = render(<PredictionsOrderEntry outcomeId={101} />);
      fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '25' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
      });
      await waitFor(() =>
        expect(mockPlaceOrder).toHaveBeenCalledWith(
          expect.objectContaining({
            isBuy: true,
            builder: null
          })
        )
      );
      expect(mockApproveBuilderFee).not.toHaveBeenCalled();
      vObs.unmount();
    } finally {
      mockRewardsUiEnabled = false;
      delete mockRuntime.snapshot;
      mockRuntime = { ...mockRuntime, predictionsConfig: prevConfig };
      useRewardsStore.getState().resetMemory();
    }
  });

  const renderPredictionsPage = (active: boolean) => (
    <PageActiveContext.Provider value={active}>
      <PredictionsOrderEntry outcomeId={101} />
    </PageActiveContext.Provider>
  );

  const armPredictionShares = async () => {
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    await waitFor(() => expect(screen.getByTestId('predictions-order-submit')).toBeEnabled());
  };

  it('dispatches no approval or order when the page is already inactive', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    render(renderPredictionsPage(false));
    await armPredictionShares();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    expect(mockApproveBuilderFee).not.toHaveBeenCalled();
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('passes the submission signal to the forced post-order refresh', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    render(<PredictionsOrderEntry outcomeId={101} />);
    await armPredictionShares();
    await act(async () => {
      fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0, expect.any(AbortSignal), { force: true }));
    expect(mockRefreshSnapshot.mock.calls.at(-1)?.[1].aborted).toBe(false);
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('stops consent, placement, refresh, navigation, and errors when approval is invalidated by page inactivity', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    let resolveApprove!: () => void;
    mockApproveBuilderFee.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveApprove = resolve;
        })
    );
    const { rerender } = render(renderPredictionsPage(true));
    await armPredictionShares();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));
    rerender(renderPredictionsPage(false));
    rerender(renderPredictionsPage(true));
    await act(async () => {
      resolveApprove();
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsOrderSubmitFailed')).not.toBeInTheDocument();
  });

  it('keeps the next pre-placeOrder submission locked when an older approval settles', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    act(() => {
      usePredictionsStore.setState({ builderFeeConsentedBps: 0, builderFeeConsentedByAddress: {} });
    });
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    mockApproveBuilderFee
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveSecond = resolve;
          })
      );
    const { rerender } = render(renderPredictionsPage(true));
    await armPredictionShares();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(1));

    rerender(renderPredictionsPage(false));
    rerender(renderPredictionsPage(true));
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockApproveBuilderFee).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().builderFeeConsentedByAddress).toEqual({});
    expect(mockPlaceOrder).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsOrderSubmitFailed')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-order-submit')).toHaveAttribute('aria-busy', 'true');

    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    expect(mockApproveBuilderFee).toHaveBeenCalledTimes(2);
    expect(mockPlaceOrder).not.toHaveBeenCalled();

    await act(async () => {
      resolveSecond();
    });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId('predictions-order-submit')).not.toHaveAttribute('aria-busy', 'true')
    );
  });

  it('holds a dispatched order across deactivation and lets the next owner submit after the venue responds', async () => {
    mockOrderSearch = '?side=0&action=buy&px=0.60';
    let resolvePlace!: (value: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlace = resolve;
        })
    );
    const { rerender } = render(renderPredictionsPage(true));
    await armPredictionShares();
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));

    rerender(renderPredictionsPage(false));
    rerender(renderPredictionsPage(true));
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('predictions-order-submit')).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      resolvePlace({ status: 'ok' });
      await Promise.resolve();
    });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(1);
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByText('predictionsOrderSubmitFailed')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('predictions-order-submit')).not.toHaveAttribute('aria-busy', 'true')
    );

    let resolveNext!: (value: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveNext = resolve;
        })
    );
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('predictions-order-submit')).toHaveAttribute('aria-busy', 'true');
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('predictions-order-submit'), { detail: 0 });
    expect(mockPlaceOrder).toHaveBeenCalledTimes(2);
    expect(mockApproveBuilderFee).not.toHaveBeenCalled();
    expect(screen.getByTestId('predictions-order-submit')).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      resolveNext({ status: 'ok' });
    });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0, expect.any(AbortSignal), { force: true }));
    expect(navigate).toHaveBeenCalledWith('/predictions');
    await waitFor(() =>
      expect(screen.getByTestId('predictions-order-submit')).not.toHaveAttribute('aria-busy', 'true')
    );
  });

  it('shows Skeleton while prefs hydrate and enforces fail-closed onboarding on Buy when terms are unaccepted', async () => {
    act(() => {
      usePredictionsStore.setState({
        acceptedTermsVersion: undefined,
        prefsScopeKey: TEST_PREFS_SCOPE_KEY,
        prefsHydratedScopeKey: null
      });
    });

    render(<PredictionsOrderEntry outcomeId={101} />);
    expect(screen.getByTestId('predictions-order-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();
    expect(screen.queryByTestId('predictions-order-submit')).not.toBeInTheDocument();

    await act(() => hydrateUnacceptedTerms());

    expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-order-submit')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-onboarding-consent'));
    expect(screen.queryByTestId('predictions-order-submit')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('predictions-onboarding-continue'));
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-order-submit')).toBeInTheDocument();
  });

  it('renders a clickable Buy/Sell button on Chrome/desktop and keeps SwipeToConfirm on mobile', async () => {
    expect((english as Record<string, string>).predictionsBuySide).toBe('Buy $side$');
    expect((english as Record<string, string>).predictionsSellSide).toBe('Sell $side$');

    let resolvePlace!: (value: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePlace = resolve;
        })
    );

    const desktopView = render(<PredictionsOrderEntry outcomeId={101} />);
    await act(async () => {});
    const desktopSubmit = screen.getByTestId('predictions-order-submit');
    expect(desktopSubmit).toHaveAccessibleName('predictionsBuySide');
    fireEvent.click(screen.getByRole('radio', { name: 'predictionsSell' }));
    expect(desktopSubmit).toHaveAccessibleName('predictionsSellSide');
    fireEvent.click(screen.getByRole('radio', { name: 'predictionsBuy' }));

    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    await waitFor(() => expect(desktopSubmit).toBeEnabled());
    fireEvent.click(desktopSubmit, { detail: 1 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(desktopSubmit).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument();

    await act(async () => {
      resolvePlace({ status: 'ok' });
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    desktopView.unmount();

    jest.clearAllMocks();
    jest.mocked(isMobile).mockReturnValue(true);
    let resolveMobilePlace!: (value: { status: string }) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMobilePlace = resolve;
        })
    );
    render(<PredictionsOrderEntry outcomeId={101} />);
    await act(async () => {});
    const mobileSubmit = screen.getByTestId('predictions-order-submit');
    expect(mobileSubmit).toHaveAccessibleName('predictionsSwipeToBuy');
    fireEvent.click(screen.getByRole('radio', { name: 'predictionsSell' }));
    expect(mobileSubmit).toHaveAccessibleName('predictionsSwipeToSell');
    fireEvent.click(screen.getByRole('radio', { name: 'predictionsBuy' }));

    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '20' } });
    await waitFor(() => expect(mobileSubmit).toBeEnabled());
    fireEvent.click(mobileSubmit, { detail: 1 });
    expect(mockPlaceOrder).not.toHaveBeenCalled();

    fireEvent.click(mobileSubmit, { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('flow-spinner')).toBeInTheDocument();

    await act(async () => {
      resolveMobilePlace({ status: 'ok' });
    });
    await waitFor(() => expect(screen.queryByTestId('flow-spinner')).not.toBeInTheDocument());
  });

  it('suppresses post-submit balance and share warnings while refreshing after a filled order and while exiting', async () => {
    const updateBurnerSnapshot = (
      patch: Partial<ReturnType<typeof usePredictionsStore.getState>['burnerSnapshots'][0]>
    ) => {
      const current = usePredictionsStore.getState().burnerSnapshots[0]!;
      act(() => {
        usePredictionsStore.setState({
          burnerSnapshots: { 0: { ...current, ...patch } }
        });
      });
    };

    // 1. Buy: post-fill Spot USDC drops below reservation ($14.64 -> $2.94 vs $11.76 order)
    mockOrderSearch = '?side=0&action=buy&px=0.42';
    updateBurnerSnapshot({
      spotUsdcUsd: '14.64',
      spotBalances: [{ coin: 'USDC', token: 0, total: '14.64', hold: '0' }]
    });
    let resolveBuyRefresh!: () => void;
    mockRefreshSnapshot.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          updateBurnerSnapshot({
            spotUsdcUsd: '2.94',
            spotBalances: [{ coin: 'USDC', token: 0, total: '2.94', hold: '0' }]
          });
          resolveBuyRefresh = resolve;
        })
    );

    const buyView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '28' } });
    const buySubmit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(buySubmit).toBeEnabled());
    fireEvent.click(buySubmit, { detail: 0 });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledTimes(1));

    expect(buySubmit).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText('predictionsInsufficientSpotTitle')).not.toBeInTheDocument();

    await act(async () => {
      resolveBuyRefresh();
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    await waitFor(() => expect(buySubmit).not.toHaveAttribute('aria-busy', 'true'));
    expect(screen.queryByText('predictionsInsufficientSpotTitle')).not.toBeInTheDocument();
    expect(buySubmit).toBeDisabled();
    buyView.unmount();

    // 2. Sell: post-fill shares drop to 0 without flashing insufficient-shares validation
    jest.clearAllMocks();
    mockOrderSearch = '?side=0&action=sell&px=0.60';
    let resolveSellRefresh!: () => void;
    mockRefreshSnapshot.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          updateBurnerSnapshot({ holdings: [] });
          resolveSellRefresh = resolve;
        })
    );

    const sellView = render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '28' } });
    const sellSubmit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(sellSubmit).toBeEnabled());
    fireEvent.click(sellSubmit, { detail: 0 });
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledTimes(1));

    expect(sellSubmit).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText('predictionsInsufficientSharesError')).not.toBeInTheDocument();

    await act(async () => {
      resolveSellRefresh();
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/predictions'));
    await waitFor(() => expect(sellSubmit).not.toHaveAttribute('aria-busy', 'true'));
    expect(screen.queryByText('predictionsInsufficientSharesError')).not.toBeInTheDocument();
    expect(sellSubmit).toBeDisabled();
    sellView.unmount();

    // 3. Failed order still surfaces insufficient balance once submission settles
    jest.clearAllMocks();
    mockOrderSearch = '?side=0&action=buy&px=0.42';
    updateBurnerSnapshot({
      spotUsdcUsd: '14.64',
      spotBalances: [{ coin: 'USDC', token: 0, total: '14.64', hold: '0' }]
    });
    let rejectOrder!: (err: Error) => void;
    mockPlaceOrder.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectOrder = reject;
        })
    );

    render(<PredictionsOrderEntry outcomeId={101} />);
    fireEvent.change(screen.getByTestId('predictions-shares-input'), { target: { value: '28' } });
    const failSubmit = screen.getByTestId('predictions-order-submit');
    await waitFor(() => expect(failSubmit).toBeEnabled());
    fireEvent.click(failSubmit, { detail: 0 });
    await waitFor(() => expect(mockPlaceOrder).toHaveBeenCalledTimes(1));

    updateBurnerSnapshot({
      spotUsdcUsd: '2.94',
      spotBalances: [{ coin: 'USDC', token: 0, total: '2.94', hold: '0' }]
    });
    expect(failSubmit).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText('predictionsInsufficientSpotTitle')).not.toBeInTheDocument();

    await act(async () => {
      rejectOrder(new Error('network blip'));
    });
    await waitFor(() => expect(failSubmit).not.toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByText('predictionsOrderSubmitFailed')).toBeInTheDocument();
    expect(screen.getByText('predictionsInsufficientSpotTitle')).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });
});
