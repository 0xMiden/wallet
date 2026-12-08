import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import type { PredictionOutcomeMarket } from 'lib/predictions/types';
import { navigate } from 'lib/woozie';

import { PredictionsRoot } from '../PredictionsRoot';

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
jest.mock('app/hooks/useBackWithFallback', () => ({
  useBackWithFallback: () => jest.fn()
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
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

let mockRuntime = {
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
  },
  accountPublicKey: 'mid1acct',
  venueClient: null,
  fundingAdapters: [],
  marketsLoading: false,
  marketsError: false,
  refreshSnapshot: jest.fn().mockResolvedValue(undefined),
  refreshMarkets: jest.fn().mockResolvedValue(undefined)
};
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

  beforeEach(() => {
    jest.clearAllMocks();
    mockPresentation = 'mobile';
    mockRuntime = { ...mockRuntime, closeOnly: false };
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
        watchlist: [],
        acceptedTermsVersion: undefined,
        feedStale: false
      });
    });
  });

  it('renders markets without nesting buttons and opens onboarding on first Buy click', () => {
    const { container } = render(<PredictionsRoot />);
    expect(screen.queryByTestId('page-back')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'predictions' })).toBeInTheDocument();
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

  it('resets filters and scrolls to top on predictions-tab-reset and renders SubPageLayout in command mode', () => {
    const scrollToSpy = jest.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollToSpy });
    const { unmount } = render(<PredictionsRoot />);

    fireEvent.change(screen.getByTestId('predictions-search-input'), { target: { value: 'btc' } });
    fireEvent.click(screen.getByTestId('predictions-cat-macro'));
    act(() => {
      window.dispatchEvent(new CustomEvent('predictions-tab-reset'));
    });

    expect(screen.getByTestId('predictions-search-input')).toHaveValue('');
    expect(screen.getByTestId('predictions-market-card-101')).toBeInTheDocument();
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    unmount();

    mockPresentation = 'command';
    render(<PredictionsRoot />);
    expect(screen.getByTestId('predictions-root')).toBeInTheDocument();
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

    const { waitFor } = await import('@testing-library/react');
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
        markets: groupedOutcomes,
        watchlist: [201, 202]
      });
    });

    const { rerender } = render(<PredictionsRoot />);
    expect(screen.getByTestId('predictions-stale-feed-banner')).toBeInTheDocument();
    expect(screen.getByText('predictionsBurnerLoadErrorTitle')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('predictions-cat-watchlist'));
    expect(screen.getByTestId('predictions-group-card-201')).toBeInTheDocument();

    // Unstarring group card clears all starred outcomes in group
    fireEvent.click(screen.getByLabelText('predictionsUnwatchAria'));
    expect(usePredictionsStore.getState().watchlist).toEqual([]);

    fireEvent.change(screen.getByTestId('predictions-search-input'), { target: { value: 'does-not-exist' } });
    expect(screen.getByText('predictionsWatchlistEmpty')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('predictions-cat-all'));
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
});
