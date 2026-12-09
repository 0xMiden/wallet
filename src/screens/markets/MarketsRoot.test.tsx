import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';

import { MarketsRoot } from './MarketsRoot';

const mockCatalog = {
  account: { publicKey: 'acct-1' },
  balancesLoading: false,
  spotRows: [
    {
      kind: 'spot' as const,
      tokenId: 'faucet-eth',
      canonicalTokenId: 'faucet-eth',
      symbol: 'ETH',
      title: 'Ethereum',
      decimals: 8,
      priceSymbol: 'ETH',
      priceUsd: 3500,
      change24hPct: 4.5,
      balance: 0,
      balanceUsd: 0,
      verified: true,
      swappable: true
    }
  ],
  tokenPrices: {},
  cachedQuotes: {},
  perpsMarkets: [
    {
      assetIndex: 0,
      coin: 'BTC',
      szDecimals: 4,
      maxLeverage: 50,
      onlyIsolated: false,
      markPx: '95000',
      oraclePx: '95000',
      midPx: '95000',
      prevDayPx: '94000',
      change24hPct: 1.06,
      dayNtlVlm: '1000000',
      openInterest: '10',
      fundingRate: '0.0001',
      nextFundingTime: 0
    }
  ],
  perpsMids: {},
  predictionMarkets: [],
  perpsAvailable: true,
  predictionsAvailable: true,
  hideBalances: false
};

jest.mock('lib/markets/hooks', () => ({
  useMarketsCatalog: () => mockCatalog,
  useMarketsPublicFeeds: jest.fn(),
  formatPrivateAmount: (v: string, hidden: boolean) => (hidden ? '••••••' : v)
}));

jest.mock('lib/markets/kline-cache-read', () => ({
  useCachedSpotSparklines: jest.fn(() => undefined)
}));

jest.mock('screens/perps/PerpsRoot', () => ({
  PerpsRoot: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="mock-perps-root" data-embedded={String(Boolean(embedded))} />
  )
}));

jest.mock('screens/predictions/PredictionsRoot', () => ({
  PredictionsRoot: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="mock-predictions-root" data-embedded={String(Boolean(embedded))} />
  )
}));

describe('MarketsRoot', () => {
  beforeEach(() => {
    useMarketsWatchlistStore.setState({ hydrated: true, items: [], recentSearches: [], activeLens: 'pulse' });
  });

  it('switches lenses via MarketsLensRail and collapses rail when Spot-only', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;

    const { rerender } = render(<MarketsRoot />);
    expect(screen.getByTestId('markets-lens-rail')).toBeInTheDocument();
    expect(screen.getByTestId('markets-pulse-view')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('markets-lens-perps'));
    expect(screen.getByTestId('mock-perps-root')).toHaveAttribute('data-embedded', 'true');

    // Spot-only geo collapse omits the lens rail cleanly
    mockCatalog.perpsAvailable = false;
    mockCatalog.predictionsAvailable = false;
    rerender(<MarketsRoot />);
    expect(screen.queryByTestId('markets-lens-rail')).not.toBeInTheDocument();
    expect(screen.getByTestId('markets-spot-view')).toBeInTheDocument();
  });

  it('activates unified cross-venue search and displays counts', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    render(<MarketsRoot />);

    fireEvent.click(screen.getByTestId('markets-search-toggle'));
    const input = screen.getByTestId('markets-search-input');
    fireEvent.change(input, { target: { value: 'btc' } });

    expect(screen.getByTestId('markets-search-overlay')).toBeInTheDocument();
    expect(screen.getByTestId('search-result-perps-BTC')).toBeInTheDocument();
  });

  it('allows switching away from initialLens via MarketsLensRail', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    render(<MarketsRoot initialLens="perps" />);

    expect(screen.getByTestId('mock-perps-root')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('markets-lens-spot'));
    expect(screen.getByTestId('markets-spot-view')).toBeInTheDocument();
  });
});
