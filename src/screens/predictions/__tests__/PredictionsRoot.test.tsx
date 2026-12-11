import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import type { PredictionsConfig } from 'lib/remote-config/schema';
import { navigate } from 'lib/woozie';

import { seedPredictionsBalancePrivacy } from '../../../../test/fixtures/predictions-screen-storage';
import { PredictionsRoot } from '../PredictionsRoot';

jest.mock('webextension-polyfill', () =>
  jest.requireActual('../../../../test/fixtures/predictions-screen-storage').makePredictionsScreenBrowserMock()
);

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, unknown>) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
    i18n: { resolvedLanguage: 'en' }
  })
}));
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  goBack: jest.fn()
}));
let mockPresentation: 'mobile' | 'command' = 'mobile';
jest.mock('components/flow/FlowPresentation', () => ({
  useFlowPresentation: () => mockPresentation,
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn(),
  useCommandWorkbenchSlots: (footer: React.ReactNode) => footer
}));
jest.mock('lib/telemetry', () => ({
  beginFlow: () => ({ complete: jest.fn() }),
  classifyError: jest.fn()
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn()
}));
const mockCreateBurner = jest.fn();
const mockRenameBurner = jest.fn();
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      predictionsCreateBurner: mockCreateBurner,
      predictionsRenameBurner: mockRenameBurner
    })
}));

jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: {
    open: boolean;
    onOpenChange?: (next: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div>
        <button type="button" data-testid="drawer-dismiss-trigger" onClick={() => onOpenChange?.(false)} />
        {children}
      </div>
    ) : null,
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockDefaultRuntime = {
  closeOnly: false,
  tradeAvailable: true,
  canOpenPredictions: true,
  snapshot: { status: 'ready', network: 'testnet', config: null, derived: null, lastFetch: null },
  predictionsConfig: {
    venue: 'hyperliquid-hip4' as const,
    apiUrl: 'https://api.example',
    wsBaseUrl: 'wss://ws.example',
    isTestnet: true,
    platforms: { ios: true, android: true, extension: true, desktop: true },
    maxBuilderFeeBps: 0,
    minOrderNotionalUsd: 1,
    termsVersion: '1'
  } as PredictionsConfig | null,
  accountPublicKey: 'mid1acct',
  venueClient: null,
  fundingAdapters: [],
  marketsLoading: false,
  marketsError: false,
  refreshSnapshot: jest.fn().mockResolvedValue(undefined),
  refreshMarkets: jest.fn().mockResolvedValue(undefined)
};
let mockRuntime = mockDefaultRuntime;
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => mockRuntime
}));

const SAMPLE_MARKETS: PredictionOutcomeMarket[] = [
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 101,
    title: 'Will BTC finish above $100k?',
    shortLabel: 'BTC > $100k',
    description: 'Resolves Yes if BTC settles above 100k.',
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
    yesPx: '0.64',
    noPx: '0.36',
    prevYesPx: '0.60',
    change24hPct: 4,
    dayNtlVlm: '1250000',
    midPx: '0.64',
    markPx: '0.64',
    settled: false
  },
  {
    venue: 'hyperliquid-hip4',
    outcomeId: 103,
    title: 'BTC Settlement Index',
    shortLabel: 'BTC Scalar',
    description: 'Linear scalar payout.',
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
    prevYesPx: '0.45',
    change24hPct: 1,
    dayNtlVlm: '420000',
    midPx: '0.46',
    markPx: '0.46',
    settled: false
  }
];

describe('PredictionsRoot', () => {
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: jest.fn()
    });
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await seedPredictionsBalancePrivacy();
    jest.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    mockPresentation = 'mobile';
    mockRuntime = mockDefaultRuntime;
    act(() => {
      usePredictionsStore.setState({
        loaded: true,
        burnerLoadError: null,
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        activeBurnerIndex: 0,
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '100',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [],
            updatedAt: 1
          }
        },
        markets: SAMPLE_MARKETS,
        questionGroups: [],
        settledOutcomes: {},
        acceptedTermsVersion: undefined,
        prefsScopeKey: 'mid1acct:testnet',
        prefsHydratedScopeKey: 'mid1acct:testnet',
        feedStale: false
      });
      useMarketsWatchlistStore.setState({ items: [], recentSearches: [], hydrated: true });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders markets without nesting buttons or standalone chrome and opens onboarding on first Buy click', () => {
    const { container } = render(<PredictionsRoot />);
    expect(screen.queryByTestId('page-back')).not.toBeInTheDocument();
    expect(screen.queryByTestId('predictions-search-input')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'predictions' })).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-history-btn')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-portfolio-equity')).toHaveTextContent('$100.00');
    expect(screen.getByText('Will BTC finish above $100k?')).toBeInTheDocument();
    expect(screen.getByText('$98,400')).toBeInTheDocument();

    const nestedButtons = container.querySelectorAll('button button');
    expect(nestedButtons).toHaveLength(0);

    fireEvent.click(screen.getByTestId('predictions-quick-yes-101'));
    expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-onboarding-consent'));
    fireEvent.click(screen.getByTestId('predictions-onboarding-continue'));
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/101?side=0&action=buy');
  });

  it('shows exact equity only while balances are visible', async () => {
    const snapshot = usePredictionsStore.getState().burnerSnapshots[0]!;
    usePredictionsStore.setState({ burnerSnapshots: { 0: { ...snapshot, spotUsdcUsd: '100.125' } } });

    render(<PredictionsRoot />);
    const equity = screen.getByTestId('predictions-portfolio-equity');
    expect(equity).toHaveTextContent('$100.12');
    expect(equity).toHaveAttribute('title', '$100.125');

    await act(async () => {
      await seedPredictionsBalancePrivacy(true);
    });

    expect(screen.getByTestId('predictions-portfolio-equity')).not.toHaveAttribute('title');
    expect(screen.queryByTitle('$100.125')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-portfolio-equity')).not.toHaveTextContent('$100.12');
  });

  it('stays on Markets when enabling Predictions after dismissing a quick trade', () => {
    usePredictionsStore.setState({
      burners: [],
      burnerSnapshots: {},
      hasAnyExposure: false,
      hasRestoredBurners: false
    });
    render(<PredictionsRoot />);

    fireEvent.click(screen.getByTestId('predictions-quick-yes-101'));
    expect(screen.getByTestId('predictions-onboarding')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('drawer-dismiss-trigger'));
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-enable-trigger'));
    fireEvent.click(screen.getByTestId('predictions-onboarding-consent'));
    fireEvent.click(screen.getByTestId('predictions-onboarding-continue'));

    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not open onboarding prematurely on quick CTA before prefsHydrated settles', () => {
    act(() => {
      usePredictionsStore.setState({
        prefsScopeKey: 'mid1acct:testnet',
        prefsHydratedScopeKey: null,
        acceptedTermsVersion: undefined
      });
    });

    render(<PredictionsRoot />);
    expect(screen.queryByTestId('predictions-enable-banner')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-quick-yes-101'));
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/101?side=0&action=buy');
  });

  it('waits for burner discovery before showing the enable banner', () => {
    act(() => {
      usePredictionsStore.setState({
        loaded: false,
        burners: [],
        burnerSnapshots: {},
        acceptedTermsVersion: undefined,
        prefsHydratedScopeKey: 'mid1acct:testnet'
      });
    });
    const { rerender } = render(<PredictionsRoot />);

    expect(screen.getByTestId('predictions-cash-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-enable-banner')).not.toBeInTheDocument();

    act(() => usePredictionsStore.setState({ loaded: true }));
    rerender(<PredictionsRoot />);
    expect(screen.getByTestId('predictions-enable-banner')).toBeInTheDocument();
  });

  it('waits for seeded Burner #0 snapshot before showing enable banner for unactivated accounts', () => {
    act(() => {
      usePredictionsStore.setState({
        loaded: true,
        prefsScopeKey: 'mid1acct:testnet',
        prefsHydratedScopeKey: 'mid1acct:testnet',
        acceptedTermsVersion: undefined,
        hasAnyExposure: false,
        hasRestoredBurners: false,
        burners: [{ index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 }],
        burnerSnapshots: {}
      });
    });
    const { rerender } = render(<PredictionsRoot />);

    expect(screen.getByTestId('predictions-cash-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-enable-banner')).not.toBeInTheDocument();

    act(() => {
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: false,
            spotUsdcUsd: '0',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [],
            updatedAt: 1
          }
        }
      });
    });
    rerender(<PredictionsRoot />);
    expect(screen.getByTestId('predictions-enable-banner')).toBeInTheDocument();

    act(() => {
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '0',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '0',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [],
            updatedAt: 2
          }
        }
      });
    });
    rerender(<PredictionsRoot />);
    expect(screen.queryByTestId('predictions-enable-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-portfolio-equity')).toHaveTextContent('$0.00');
  });

  it('resets filters and sort and scrolls parent overflow container to top on markets-tab-reset across presentations', () => {
    const scrollToSpy = jest.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollToSpy });
    const { unmount } = render(
      <div className="overflow-y-auto" data-testid="predictions-scroll-host">
        <PredictionsRoot />
      </div>
    );

    fireEvent.click(screen.getByTestId('predictions-cat-macro'));
    fireEvent.click(screen.getByTestId('predictions-sort-toggle'));
    expect(screen.queryByTestId('predictions-market-card-101')).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new CustomEvent('markets-tab-reset'));
    });

    expect(screen.getByTestId('predictions-market-card-101')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-sort-toggle')).toHaveTextContent('predictionsSortVolume');
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    unmount();

    mockPresentation = 'command';
    render(<PredictionsRoot />);
    expect(screen.getByTestId('predictions-root')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-search-input')).not.toBeInTheDocument();
  });

  it('enforces Close-Only Safe Mode banner and hides Deposit while preserving Withdraw', () => {
    mockRuntime = { ...mockRuntime, closeOnly: true };
    render(<PredictionsRoot />);

    expect(screen.getByTestId('predictions-close-only-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('predictions-deposit-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-withdraw-btn')).toBeInTheDocument();
  });

  it('filters markets by category and watchlist star', () => {
    render(<PredictionsRoot />);
    fireEvent.click(screen.getByTestId('predictions-cat-macro'));
    expect(screen.queryByTestId('predictions-market-card-101')).not.toBeInTheDocument();
    expect(screen.getByTestId('predictions-market-card-103')).toBeInTheDocument();
  });

  it('displays unified perpAccountValueUsd equity, handles failed open-order cancel, and handles address switcher actions + errors', async () => {
    const mockCancelOrders = jest.fn().mockRejectedValueOnce(new Error('HTTP 500'));
    mockRuntime = {
      ...mockRuntime,
      venueClient: { cancelOrders: mockCancelOrders } as unknown as null
    };
    act(() => {
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            spotUsdcUsd: '100',
            perpWithdrawableUsd: '0',
            perpAccountValueUsd: '25',
            outcomeSharesValueUsd: '0',
            clearinghouse: null,
            spotBalances: [],
            holdings: [],
            openOrders: [{ coin: '#1010', limitPx: '0.55', oid: 77, side: 'B', sz: '10', origSz: '10', timestamp: 1 }],
            updatedAt: 1
          }
        }
      });
    });

    render(<PredictionsRoot />);

    // Uses perpAccountValueUsd (25) + spot (100) = $125.00 consistently
    expect(screen.getByTestId('predictions-portfolio-equity')).toHaveTextContent('$125.00');

    // Open orders drawer shows localized ErrorLine when cancelOrders fails
    fireEvent.click(screen.getByTestId('predictions-open-orders-trigger'));
    fireEvent.click(screen.getByText('predictionsCancelOrder'));
    await waitFor(() => expect(screen.getByText('predictionsCancelOrderFailed')).toBeInTheDocument());

    // Trading address switcher rename error & stale-safe burner creation
    fireEvent.click(screen.getByTestId('predictions-burner-address'));
    expect(screen.getByTestId('predictions-trading-address-switcher')).toBeInTheDocument();

    mockRenameBurner.mockRejectedValueOnce(new Error('rename failed'));
    fireEvent.click(screen.getByLabelText('predictionsRenameAddressAria'));
    fireEvent.click(screen.getByText('confirm'));
    await waitFor(() => expect(screen.getByText('predictionsPositionActionFailed')).toBeInTheDocument());

    mockCreateBurner.mockResolvedValueOnce({
      index: 1,
      address: '0x2222222222222222222222222222222222222222',
      alias: 'Alpha',
      createdAt: 2
    });
    fireEvent.click(screen.getByTestId('predictions-create-address-btn'));
    fireEvent.click(screen.getByTestId('predictions-create-burner-confirm'));
    await waitFor(() => expect(usePredictionsStore.getState().burners).toHaveLength(2));
    expect(usePredictionsStore.getState().activeBurnerIndex).toBe(1);
  });

  it('exercises search, sort, Saved pill, multi-outcome unstar, cap notice, loading/error/stale banners', () => {
    const groupedOutcomes = SAMPLE_MARKETS.map((m, idx) => ({ ...m, questionId: 50, outcomeId: 201 + idx }));
    act(() => {
      usePredictionsStore.setState({
        feedStale: true,
        burnerLoadError: 'no-evm-key',
        burners: Array.from({ length: 5 }, (_, i) => ({
          index: i,
          address: `0x${String(i + 1).repeat(40)}`,
          alias: `Burner ${i + 1}`,
          createdAt: i + 1
        })),
        burnerSnapshots: {},
        questionGroups: [
          {
            groupKey: 'q:50',
            questionId: 50,
            title: 'Grouped BTC Outcomes',
            category: 'crypto',
            outcomes: groupedOutcomes,
            totalDayNtlVlm: 500000,
            settled: false
          }
        ],
        markets: groupedOutcomes
      });
      useMarketsWatchlistStore.setState({
        items: [
          { kind: 'predictions', id: '201', key: 'predictions:201', addedAt: 1 },
          { kind: 'predictions', id: '202', key: 'predictions:202', addedAt: 2 }
        ],
        recentSearches: [],
        hydrated: true
      });
    });

    const { rerender } = render(<PredictionsRoot />);
    expect(screen.getByTestId('predictions-stale-feed-banner')).toBeInTheDocument();
    expect(screen.getByText('predictionsBurnerLoadErrorTitle')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-cat-watchlist'));
    expect(screen.getByTestId('predictions-group-card-201')).toBeInTheDocument();

    // Unstarring group card clears all starred outcomes in group
    fireEvent.click(screen.getByTestId('predictions-watchlist-toggle-201'));
    expect(useMarketsWatchlistStore.getState().items).toEqual([]);
    expect(screen.getByText('predictionsWatchlistEmpty')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-cat-all'));
    act(() => {
      usePredictionsStore.setState({ questionGroups: [], markets: [] });
    });
    expect(screen.getByText('predictionsMarketsEmpty')).toBeInTheDocument();

    // Address switcher shows 5-unfunded cap notice
    fireEvent.click(screen.getByTestId('predictions-burner-address'));
    expect(screen.getByText('predictionsUnfundedCapReached')).toBeInTheDocument();
    expect(screen.getByTestId('predictions-create-address-btn')).toBeDisabled();

    // Markets error retry CTA
    mockRuntime = { ...mockRuntime, marketsError: true, marketsLoading: false };
    rerender(<PredictionsRoot />);
    fireEvent.click(screen.getByText('retry'));
    expect(mockRuntime.refreshMarkets).toHaveBeenCalled();
  });

  it('clears the address creation cap when a trailing burner holds Predictions value', () => {
    const { burnerSnapshots } = usePredictionsStore.getState();
    const funded = burnerSnapshots[0]!;
    const burners = Array.from({ length: 6 }, (_, i) => ({
      index: i,
      address: `0x${String(i + 1).repeat(40)}` as `0x${string}`,
      alias: `Burner ${i + 1}`,
      createdAt: i + 1
    }));
    const last = {
      ...funded,
      burnerIndex: 5,
      address: burners[5]!.address,
      activated: false,
      spotUsdcUsd: '0',
      perpAccountValueUsd: '0',
      perpWithdrawableUsd: '0',
      outcomeSharesValueUsd: '0'
    };

    act(() => usePredictionsStore.setState({ burners, burnerSnapshots: { 0: funded, 5: last } }));
    render(<PredictionsRoot />);
    fireEvent.click(screen.getByTestId('predictions-burner-address'));
    const create = screen.getByTestId('predictions-create-address-btn');
    expect(screen.getByText('predictionsUnfundedCapReached')).toBeInTheDocument();
    expect(create).toBeDisabled();
    fireEvent.click(create);
    expect(mockCreateBurner).not.toHaveBeenCalled();

    for (const balance of [
      'spotUsdcUsd',
      'perpAccountValueUsd',
      'perpWithdrawableUsd',
      'outcomeSharesValueUsd'
    ] as const) {
      act(() => usePredictionsStore.setState({ burnerSnapshots: { 0: funded, 5: { ...last, [balance]: '1' } } }));
      expect(screen.queryByText('predictionsUnfundedCapReached')).not.toBeInTheDocument();
      expect(create).toBeEnabled();
    }

    act(() => usePredictionsStore.setState({ burnerSnapshots: { 0: funded, 5: last } }));
    expect(create).toBeDisabled();
  });

  it('rounds portfolio equity and available Spot cash down cleanly without .toFixed(2) inflation', async () => {
    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            ...snap,
            spotUsdcUsd: '99.999',
            spotUsdcAvailableUsd: '99.999',
            perpAccountValueUsd: '26.000',
            outcomeSharesValueUsd: '32.009',
            holdings: [
              {
                outcomeId: 999,
                side: 0,
                encoding: 9990,
                balanceCoin: '+9990',
                coin: '#9990',
                assetId: 100_099_990,
                shares: '100',
                holdShares: '0',
                availableShares: '100',
                markPx: '0.32009',
                entryNtlUsd: '25',
                marketValueUsd: '32.009'
              }
            ]
          }
        }
      });
    });

    render(<PredictionsRoot />);
    expect(screen.getByTestId('predictions-portfolio-equity')).toHaveTextContent('$158.00');
    expect(screen.getByText(/"amount":"\$99\.99"/)).toBeInTheDocument();
    expect(screen.getByTestId('predictions-positions-compact-toggle')).toHaveTextContent('$32.00');
    const position = screen.getByTestId('predictions-position-row-9990');
    expect(position).toHaveTextContent('$32.00');
    expect(position.querySelector('[title="$32.009"]')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-burner-address'));
    expect(screen.getByTestId('predictions-trading-address-switcher')).toHaveTextContent('$158.00');

    await act(async () => {
      await seedPredictionsBalancePrivacy(true);
    });
    expect(position).not.toHaveTextContent('$32.00');
    expect(position.querySelector('[title="$32.009"]')).not.toBeInTheDocument();
  });

  it('sorts grouped markets, finds individual outcomes, and navigates without entering trades in close-only mode', async () => {
    const binary = SAMPLE_MARKETS[0]!;
    const latest = Date.now() + 60 * 60 * 1000;
    const outcomes = ['Under 80', '80 to 90', '90 to 100', 'Over 100', 'Over 110'].map((title, i) => ({
      ...binary,
      outcomeId: 201 + i,
      title,
      shortLabel: i === 0 ? '' : title,
      yesPx: String(0.5 - i * 0.09),
      closeTime: latest + i * 60_000
    }));
    const settledBinary = {
      ...binary,
      settled: true,
      dayNtlVlm: '',
      sideSpecs: [
        { ...binary.sideSpecs[0]!, shortLabel: '' },
        { ...binary.sideSpecs[1]!, shortLabel: '' }
      ]
    } satisfies PredictionOutcomeMarket;
    const groups = [
      {
        groupKey: 'q:201',
        title: 'BTC ranges',
        category: binary.category,
        outcomes,
        totalDayNtlVlm: 100,
        settled: false
      },
      {
        groupKey: 'empty',
        title: 'Empty group',
        category: binary.category,
        outcomes: [],
        totalDayNtlVlm: 1,
        settled: false
      },
      {
        groupKey: 'outcome:101',
        title: settledBinary.title,
        category: binary.category,
        outcomes: [settledBinary],
        totalDayNtlVlm: 1000,
        settled: true
      }
    ];
    act(() => usePredictionsStore.setState({ questionGroups: groups, markets: [settledBinary, ...outcomes] }));

    const view = render(<PredictionsRoot />);
    expect(screen.getAllByTestId(/predictions-(?:group|market)-card-/).map(card => card.dataset.testid)).toEqual([
      'predictions-market-card-101',
      'predictions-group-card-201'
    ]);
    const settledCard = within(screen.getByTestId('predictions-market-card-101'));
    expect(settledCard.getByText('predictionsSettledBadge')).toBeInTheDocument();
    expect(settledCard.getByTestId('predictions-quick-yes-101')).toBeDisabled();
    expect(settledCard.getByTestId('predictions-quick-no-101')).toHaveTextContent('predictionsNo');
    expect(settledCard.getByTestId('predictions-quick-no-101')).toBeDisabled();

    const sort = screen.getByTestId('predictions-sort-toggle');
    expect(sort).toHaveTextContent('predictionsSortVolume');
    fireEvent.click(sort);
    expect(screen.getAllByTestId(/predictions-(?:group|market)-card-/)[0]).toHaveAttribute(
      'data-testid',
      'predictions-group-card-201'
    );
    expect(sort).toHaveTextContent('predictionsSortEndingSoon');
    fireEvent.click(sort);
    expect(screen.getAllByTestId(/predictions-(?:group|market)-card-/)[0]).toHaveAttribute(
      'data-testid',
      'predictions-market-card-101'
    );

    const group = within(screen.getByTestId('predictions-group-card-201'));
    expect(group.getByText('Under 80')).toBeInTheDocument();
    expect(group.queryByText('Over 110')).not.toBeInTheDocument();
    fireEvent.click(group.getByText(/predictionsMoreOutcomes:/));
    expect(navigate).toHaveBeenLastCalledWith('/predictions/event/201');
    fireEvent.click(group.getByText('80 to 90'));
    expect(navigate).toHaveBeenLastCalledWith('/predictions/event/202');
    fireEvent.click(group.getByTestId('predictions-watchlist-toggle-201'));
    await waitFor(() =>
      expect(useMarketsWatchlistStore.getState().items.map(item => item.key)).toEqual(['predictions:201'])
    );
    fireEvent.click(screen.getByTestId('predictions-cat-watchlist'));
    expect(screen.queryByTestId('predictions-market-card-101')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('predictions-cat-all'));

    act(() => usePredictionsStore.setState({ questionGroups: [], markets: [binary] }));
    mockRuntime = { ...mockRuntime, closeOnly: true };
    view.rerender(<PredictionsRoot />);
    jest.mocked(navigate).mockClear();
    fireEvent.click(screen.getByTestId('predictions-quick-yes-101'));
    fireEvent.click(screen.getByTestId('predictions-quick-no-101'));
    expect(navigate).toHaveBeenNthCalledWith(1, '/predictions/event/101');
    expect(navigate).toHaveBeenNthCalledWith(2, '/predictions/event/101');
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();
  });

  it('keeps portfolio loading distinct from zero and values live, settled and cached positions when the burner loads', () => {
    mockRuntime = { ...mockRuntime, marketsLoading: true, predictionsConfig: null };
    const { burners, burnerSnapshots } = usePredictionsStore.getState();
    const snapshot = burnerSnapshots[0]!;
    const holdings: typeof snapshot.holdings = [
      {
        outcomeId: 101,
        side: 1,
        encoding: 1011,
        coin: '#1011',
        balanceCoin: '+1011',
        assetId: 100_001_011,
        shares: '8',
        availableShares: '8',
        holdShares: '0',
        markPx: '0.1',
        marketValueUsd: '1',
        entryNtlUsd: '5'
      },
      {
        outcomeId: 103,
        side: 1,
        encoding: 1031,
        coin: '#1031',
        balanceCoin: '+1031',
        assetId: 100_001_031,
        shares: '10',
        availableShares: '10',
        holdShares: '0',
        markPx: '0.54',
        marketValueUsd: '5.40',
        entryNtlUsd: '4'
      },
      {
        outcomeId: 104,
        side: 1,
        encoding: 1041,
        coin: '#1041',
        balanceCoin: '+1041',
        assetId: 100_001_041,
        shares: '10',
        availableShares: '10',
        holdShares: '0',
        markPx: 'unavailable',
        marketValueUsd: '4.25'
      }
    ];
    act(() => usePredictionsStore.setState({ loaded: false, burners: [], burnerSnapshots: {}, markets: [] }));
    const view = render(<PredictionsRoot />);
    expect(screen.queryByTestId('predictions-portfolio-equity')).not.toBeInTheDocument();
    expect(screen.queryByTestId('predictions-burner-address')).not.toBeInTheDocument();
    expect(screen.queryByText('predictionsMarketsEmpty')).not.toBeInTheDocument();

    act(() =>
      usePredictionsStore.setState({
        loaded: true,
        activeBurnerIndex: 99,
        burners: [{ ...burners[0]!, alias: '' }],
        burnerSnapshots: { 0: { ...snapshot, holdings, spotUsdcAvailableUsd: 'unavailable' } },
        markets: [{ ...SAMPLE_MARKETS[0]!, noPx: '0.375' }, SAMPLE_MARKETS[1]!],
        settledOutcomes: {
          103: { outcomeId: 103, settledPxBySide: ['0', '1'], settleFractionSide0: 0, winningSide: 1 }
        }
      })
    );
    expect(screen.getByTestId('predictions-market-card-101')).toBeInTheDocument();
    expect(screen.getByText(/"amount":"\$0\.00"/)).toBeInTheDocument();
    expect(screen.getByTestId('predictions-position-row-1011')).toHaveTextContent('$3.00');
    expect(screen.getByTestId('predictions-position-row-1011')).toHaveTextContent('-$2.00');
    expect(screen.getByTestId('predictions-position-row-1031')).toHaveTextContent('predictionsSettledBadge');
    expect(screen.getByTestId('predictions-position-row-1031')).toHaveTextContent('+$6.00');
    const cached = screen.getByTestId('predictions-position-row-1041');
    expect(cached).toHaveTextContent('predictionsOutcomeFallbackTitle');
    expect(cached).toHaveTextContent('predictionsNo');
    expect(cached).toHaveTextContent('$4.25');
    fireEvent.click(cached);
    expect(navigate).toHaveBeenLastCalledWith('/predictions/position/1041');

    fireEvent.click(screen.getByTestId('predictions-burner-address'));
    const burnerRow = screen.getByTestId('predictions-burner-row-0');
    expect(burnerRow).toHaveTextContent('predictionsDefaultAddressName');
    expect(burnerRow).toHaveTextContent('predictionsPositionsCount:{"count":3}');
    fireEvent.click(burnerRow);
    expect(screen.queryByTestId('predictions-trading-address-switcher')).not.toBeInTheDocument();

    mockRuntime = { ...mockRuntime, marketsLoading: false };
    view.rerender(<PredictionsRoot />);
    act(() => usePredictionsStore.setState({ acceptedTermsVersion: 'v1' }));
    fireEvent.click(screen.getByTestId('predictions-deposit-btn'));
    expect(navigate).toHaveBeenLastCalledWith('/predictions/deposit');
    expect(screen.queryByTestId('predictions-onboarding')).not.toBeInTheDocument();
  });

  it('labels an order whose market is unavailable and drops the drawer rows when the account loses its snapshot', () => {
    const mockCancelOrders = jest.fn();
    mockRuntime = { ...mockRuntime, venueClient: { cancelOrders: mockCancelOrders } as unknown as null };
    const snapshot = usePredictionsStore.getState().burnerSnapshots[0]!;
    act(() =>
      usePredictionsStore.setState({
        burnerSnapshots: {
          0: {
            ...snapshot,
            openOrders: [
              { coin: '#1051', side: 'A', limitPx: '0.25', sz: '3', origSz: '3', oid: 5, timestamp: 1 },
              { coin: 'BTC', side: 'B', limitPx: '0.5', sz: '8', origSz: '8', oid: 6, timestamp: 1 }
            ]
          }
        }
      })
    );
    const view = render(<PredictionsRoot />);
    fireEvent.click(screen.getByTestId('predictions-open-orders-trigger'));
    const drawer = within(screen.getByTestId('predictions-open-orders-drawer'));
    expect(drawer.getByText('#1051')).toBeInTheDocument();
    expect(drawer.getByText('predictionsSell predictionsNo · 3 @ 25¢')).toBeInTheDocument();
    fireEvent.click(drawer.getAllByRole('button', { name: 'predictionsCancelOrder' })[1]!);
    expect(mockCancelOrders).not.toHaveBeenCalled();

    mockRuntime = { ...mockRuntime, accountPublicKey: '' };
    view.rerender(<PredictionsRoot />);
    fireEvent.click(drawer.getAllByRole('button', { name: 'predictionsCancelOrder' })[0]!);
    expect(mockCancelOrders).not.toHaveBeenCalled();

    act(() => usePredictionsStore.setState({ burnerSnapshots: {} }));
    expect(drawer.getByText('predictionsNoOpenOrders')).toBeInTheDocument();
    expect(drawer.queryByText('#1051')).not.toBeInTheDocument();
  });

  it('keeps empty renames local and recovers address creation without duplicating an index hydrated while waiting', async () => {
    mockCreateBurner.mockRejectedValueOnce(new Error('Prediction address creation temporarily unavailable'));
    const { burners } = usePredictionsStore.getState();
    const pending = {
      index: 1,
      address: '0x2222222222222222222222222222222222222222' as const,
      alias: 'Loading',
      createdAt: 2
    };
    const confirmed = { ...pending, alias: 'New address' };
    let resolveCreate!: (burner: typeof confirmed) => void;
    mockCreateBurner.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveCreate = resolve;
        })
    );
    render(<PredictionsRoot />);
    fireEvent.click(screen.getByTestId('predictions-burner-address'));
    fireEvent.click(screen.getByLabelText('predictionsRenameAddressAria'));
    const alias = screen.getByDisplayValue('Main');
    fireEvent.change(alias, { target: { value: '   ' } });
    fireEvent.keyDown(alias, { key: 'Enter' });
    expect(mockRenameBurner).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue('   ')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-create-address-btn'));
    fireEvent.click(screen.getByTestId('predictions-create-burner-cancel'));
    expect(mockCreateBurner).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('predictions-create-address-btn'));
    fireEvent.click(screen.getByTestId('predictions-create-burner-confirm'));
    await screen.findByText('predictionsPositionActionFailed');
    expect(screen.getByTestId('predictions-trading-address-switcher')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-create-address-btn'));
    fireEvent.click(screen.getByTestId('predictions-create-burner-confirm'));
    expect(mockCreateBurner).toHaveBeenCalledTimes(2);
    act(() => usePredictionsStore.setState({ burners: [...burners, pending] }));
    await act(async () => {
      resolveCreate(confirmed);
    });
    await waitFor(() => expect(screen.queryByTestId('predictions-trading-address-switcher')).not.toBeInTheDocument());
    expect(usePredictionsStore.getState().burners).toEqual([...burners, confirmed]);
    expect(screen.getByTestId('predictions-burner-address')).toHaveAttribute('data-address', confirmed.address);
  });

  it('locks concurrent/duplicate cancel & switcher mutations, blocks mid-rename row/drawer switches, isolates refresh errors, and ignores stale completions', async () => {
    const mockCancelOrders = jest.fn();
    const refreshSpy = jest.fn().mockRejectedValue(new Error('refresh down'));
    mockRuntime = {
      ...mockRuntime,
      refreshSnapshot: refreshSpy,
      venueClient: { cancelOrders: mockCancelOrders } as unknown as null
    };
    act(() => {
      const snap = usePredictionsStore.getState().burnerSnapshots[0]!;
      usePredictionsStore.setState({
        burners: [
          { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
          { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Alt', createdAt: 2 }
        ],
        burnerSnapshots: {
          0: {
            ...snap,
            openOrders: [
              { coin: '#1010', limitPx: '0.55', oid: 77, side: 'B', sz: '10', origSz: '10', timestamp: 1 },
              { coin: '#1010', limitPx: '0.52', oid: 78, side: 'B', sz: '5', origSz: '5', timestamp: 2 }
            ]
          }
        }
      });
    });

    let resolve77!: (res: Array<{ status: string }>) => void;
    let resolve78!: (res: Array<{ status: string }>) => void;
    mockCancelOrders
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolve77 = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolve78 = resolve;
          })
      );

    const { rerender } = render(<PredictionsRoot />);
    fireEvent.click(screen.getByTestId('predictions-open-orders-trigger'));
    const cancelBtns = screen.getAllByText('predictionsCancelOrder').map(el => el.closest('button')!);
    expect(cancelBtns).toHaveLength(2);

    fireEvent.click(cancelBtns[0]!);
    fireEvent.click(cancelBtns[0]!);
    fireEvent.click(cancelBtns[1]!);
    expect(mockCancelOrders).toHaveBeenCalledTimes(2);
    expect(cancelBtns[0]).toHaveAttribute('aria-busy', 'true');
    expect(cancelBtns[1]).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      resolve77([{ status: 'ok' }]);
      await Promise.resolve();
    });
    expect(cancelBtns[0]).not.toHaveAttribute('aria-busy');
    expect(cancelBtns[1]).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText('predictionsCancelOrderFailed')).not.toBeInTheDocument();

    await act(async () => {
      resolve78([{ status: 'ok' }]);
      await Promise.resolve();
    });
    expect(cancelBtns[1]).not.toHaveAttribute('aria-busy');
    expect(screen.queryByText('predictionsCancelOrderFailed')).not.toBeInTheDocument();

    // Cancel stale completion after account switch ignores refreshSnapshot and error state
    refreshSpy.mockClear();
    let rejectStaleCancel!: (err: Error) => void;
    mockCancelOrders.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStaleCancel = reject;
        })
    );
    fireEvent.click(cancelBtns[0]!);
    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1other' };
    rerender(<PredictionsRoot />);
    await act(async () => {
      rejectStaleCancel(new Error('stale cancel err'));
      await Promise.resolve();
    });
    expect(screen.queryByText('predictionsCancelOrderFailed')).not.toBeInTheDocument();
    expect(refreshSpy).not.toHaveBeenCalled();

    // Switch back to mid1acct, close orders drawer, and verify switcher rename & create locks + stale completion guards
    fireEvent.click(screen.getByTestId('drawer-dismiss-trigger'));
    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1acct' };
    rerender(<PredictionsRoot />);
    fireEvent.click(screen.getByTestId('predictions-burner-address'));

    let resolveRename!: (rows: Array<Record<string, unknown>>) => void;
    mockRenameBurner.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRename = resolve;
        })
    );
    fireEvent.click(screen.getAllByLabelText('predictionsRenameAddressAria')[0]!);
    const renameInput = screen.getByDisplayValue('Main');
    fireEvent.change(renameInput, { target: { value: 'MainRenamed' } });
    fireEvent.click(screen.getByText('confirm'));
    fireEvent.click(screen.getByText('confirm'));
    expect(mockRenameBurner).toHaveBeenCalledTimes(1);

    // Mid-rename: clicking another burner row or dismissing drawer does NOT switch active burner or close rename input
    fireEvent.click(screen.getByTestId('predictions-burner-row-1'));
    fireEvent.click(screen.getByTestId('drawer-dismiss-trigger'));
    expect(usePredictionsStore.getState().activeBurnerIndex).toBe(0);
    expect(screen.getByDisplayValue('MainRenamed')).toBeInTheDocument();

    // Switching account while rename is pending drops stale rename result and closes rename editor
    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1other' };
    rerender(<PredictionsRoot />);
    await act(async () => {
      resolveRename([
        { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'MainRenamed', createdAt: 1 },
        { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Alt', createdAt: 2 }
      ]);
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().burners[0]?.alias).toBe('Main');

    // Re-open switcher on mid1acct, double-click create confirmation -> once, and test stale create after account switch
    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1acct' };
    rerender(<PredictionsRoot />);
    fireEvent.click(screen.getByTestId('predictions-burner-address'));
    let resolveCreate!: (created: Record<string, unknown>) => void;
    mockCreateBurner.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveCreate = resolve;
        })
    );
    fireEvent.click(screen.getByTestId('predictions-create-address-btn'));
    fireEvent.click(screen.getByTestId('predictions-create-burner-confirm'));
    fireEvent.click(screen.getByTestId('predictions-create-burner-confirm'));
    expect(mockCreateBurner).toHaveBeenCalledTimes(1);

    mockRuntime = { ...mockRuntime, accountPublicKey: 'mid1other' };
    rerender(<PredictionsRoot />);
    await act(async () => {
      resolveCreate({
        index: 2,
        address: '0x3333333333333333333333333333333333333333',
        alias: 'Gamma',
        createdAt: 3
      });
      await Promise.resolve();
    });
    expect(usePredictionsStore.getState().burners).toHaveLength(2);
    expect(usePredictionsStore.getState().activeBurnerIndex).toBe(0);
  });

  it('orders groups by finite totalDayNtlVlm and outcomes by finite yesPx ahead of invalid and Infinity values', () => {
    const baseMarket = SAMPLE_MARKETS[0]!;
    act(() => {
      usePredictionsStore.setState({
        questionGroups: [
          {
            groupKey: 'g-bad-vol',
            title: 'Bad Vol Group',
            category: 'crypto',
            totalDayNtlVlm: Number.NaN,
            settled: false,
            outcomes: [{ ...baseMarket, outcomeId: 501, shortLabel: 'BadVol', yesPx: '0.50' }]
          },
          {
            groupKey: 'g-inf-vol',
            title: 'Inf Vol Group',
            category: 'crypto',
            totalDayNtlVlm: Number.POSITIVE_INFINITY,
            settled: false,
            outcomes: [{ ...baseMarket, outcomeId: 502, shortLabel: 'InfVol', yesPx: '0.50' }]
          },
          {
            groupKey: 'g-fin-vol',
            title: 'Finite Vol Group',
            category: 'crypto',
            totalDayNtlVlm: 5000,
            settled: false,
            outcomes: [
              { ...baseMarket, outcomeId: 503, shortLabel: 'BadPx', yesPx: 'bad' },
              { ...baseMarket, outcomeId: 504, shortLabel: 'InfPx', yesPx: 'Infinity' },
              { ...baseMarket, outcomeId: 505, shortLabel: 'Px25', yesPx: '0.25' },
              { ...baseMarket, outcomeId: 506, shortLabel: 'Px75', yesPx: '0.75' }
            ]
          }
        ]
      });
    });

    render(<PredictionsRoot />);

    const cardIds = screen
      .getAllByTestId(/^predictions-(?:market|group)-card-/)
      .map(el => el.getAttribute('data-testid'));
    expect(cardIds).toEqual([
      'predictions-group-card-503',
      'predictions-market-card-501',
      'predictions-market-card-502'
    ]);

    const groupCard = screen.getByTestId('predictions-group-card-503');
    const outcomeLabels = Array.from(groupCard.querySelectorAll('button .text-body-sm')).map(el =>
      el.textContent?.trim()
    );
    expect(outcomeLabels).toEqual(['Px75', 'Px25', 'BadPx']);
  });
});
