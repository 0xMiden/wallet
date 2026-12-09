import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { SpotMarketRow } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';

import { MarketsPulseView } from './MarketsPulseView';

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

jest.mock('lib/markets/kline-cache-read', () => ({
  useCachedSpotSparklines: jest.fn(() => undefined)
}));

const SPOT: SpotMarketRow[] = [
  {
    kind: 'spot',
    tokenId: 'faucet-eth',
    canonicalTokenId: 'faucet-eth',
    symbol: 'ETH',
    title: 'Ethereum',
    decimals: 8,
    priceSymbol: 'ETH',
    priceUsd: 3500,
    change24hPct: 5.5,
    balance: 0,
    balanceUsd: 0,
    verified: true,
    swappable: true
  }
];

describe('MarketsPulseView', () => {
  beforeEach(() => {
    useMarketsWatchlistStore.getState().resetPrefs();
  });

  it('seeds starter watchlist in 1 tap and hides restricted venues when unavailable', async () => {
    const onSelectLens = jest.fn();
    render(
      <MarketsPulseView
        spotRows={SPOT}
        perpsMarkets={[]}
        predictionMarkets={[]}
        perpsAvailable={false}
        predictionsAvailable={false}
        onSelectLens={onSelectLens}
      />
    );

    expect(screen.queryByTestId('pulse-jump-perps')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pulse-jump-predictions')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('markets-build-starter-watchlist'));
    await waitFor(() => expect(useMarketsWatchlistStore.getState().items.length).toBeGreaterThan(0));
  });
});
