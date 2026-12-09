import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { useCachedSpotSparklines } from 'lib/markets/kline-cache-read';
import type { SpotMarketRow } from 'lib/markets/types';
import { navigate } from 'lib/woozie';

import { MarketsSpotView } from './MarketsSpotView';

jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

jest.mock('lib/markets/kline-cache-read', () => ({
  useCachedSpotSparklines: jest.fn(() => undefined)
}));

const ROWS: SpotMarketRow[] = [
  {
    kind: 'spot',
    tokenId: 'faucet-miden',
    canonicalTokenId: 'faucet-miden',
    symbol: 'MIDEN',
    title: 'Miden',
    decimals: 6,
    priceSymbol: 'MIDEN',
    priceUsd: 1.5,
    change24hPct: 8.4,
    balance: 10,
    balanceUsd: 15,
    verified: true,
    swappable: true
  },
  {
    kind: 'spot',
    tokenId: 'faucet-eth',
    canonicalTokenId: 'faucet-eth',
    symbol: 'ETH',
    title: 'Ethereum',
    decimals: 8,
    priceSymbol: 'ETH',
    priceUsd: 3200,
    change24hPct: -3.2,
    balance: 0,
    balanceUsd: 0,
    verified: true,
    swappable: true
  }
];

describe('MarketsSpotView', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('filters held, gainers, losers and navigates to token detail on click', () => {
    render(<MarketsSpotView rows={ROWS} />);

    expect(screen.getByTestId('markets-spot-row-MIDEN')).toBeInTheDocument();
    expect(screen.getByTestId('markets-spot-row-ETH')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('markets-spot-filter-losers'));
    expect(screen.queryByTestId('markets-spot-row-MIDEN')).not.toBeInTheDocument();
    expect(screen.getByTestId('markets-spot-row-ETH')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('markets-spot-row-ETH'));
    expect(navigate).toHaveBeenCalledWith('/token-detail/faucet-eth?from=markets');
  });

  it('redacts balance when hideBalances is enabled', () => {
    render(<MarketsSpotView rows={ROWS} hideBalances />);
    expect(screen.getAllByText(/••••••/).length).toBeGreaterThanOrEqual(1);
  });

  it('supports desktop sorting, Unverified/NAV badges, unknown-scale dash, honest sparklines, watchlist filter, and quick Swap pill', async () => {
    (useCachedSpotSparklines as jest.Mock).mockReturnValue(
      new Map([
        [
          'MIDEN',
          {
            points: [
              { time: 1, value: 1.3 },
              { time: 2, value: 1.5 }
            ],
            stepMs: 3600000
          }
        ],
        [
          'USDC',
          {
            points: [
              { time: 1, value: 1.0 },
              { time: 2, value: 1.0001 }
            ],
            stepMs: 3600000
          }
        ]
      ])
    );

    const extraRows: SpotMarketRow[] = [
      ...ROWS,
      {
        kind: 'spot',
        tokenId: 'faucet-usdc',
        canonicalTokenId: 'faucet-usdc',
        symbol: 'USDCx',
        title: 'USD Basket',
        decimals: 6,
        priceSymbol: 'USDC',
        priceUsd: 1.0,
        change24hPct: 0.01,
        balance: 5,
        balanceUsd: 5,
        verified: true,
        swappable: false,
        isBasket: true
      },
      {
        kind: 'spot',
        tokenId: 'faucet-unk',
        canonicalTokenId: 'faucet-unk',
        symbol: 'UNK',
        title: 'Unknown Token',
        decimals: 0,
        priceSymbol: undefined,
        priceUsd: undefined,
        change24hPct: undefined,
        balance: 123,
        balanceUsd: null,
        verified: false,
        swappable: false,
        scaleKnown: false
      }
    ];

    render(<MarketsSpotView rows={extraRows} />);

    // Badges & unknown-scale dash (global jest i18n mock returns key strings)
    const unkRow = screen.getByTestId('markets-spot-row-UNK');
    expect(unkRow).toHaveTextContent('unverifiedToken');
    expect(unkRow).toHaveTextContent('—');

    const usdcRow = screen.getByTestId('markets-spot-row-USDCx');
    expect(usdcRow).toHaveTextContent('marketsSpotNavBadge');
    // USDC has cached kline points -> renders svg sparkline
    expect(usdcRow.querySelectorAll('svg').length).toBeGreaterThan(0);

    // ETH has no cached klines -> only 1 verified shield icon svg; USDCx has shield + sparkline svgs
    const ethRow = screen.getByTestId('markets-spot-row-ETH');
    expect(ethRow.querySelectorAll('svg').length).toBe(1);
    expect(usdcRow.querySelectorAll('svg').length).toBeGreaterThan(ethRow.querySelectorAll('svg').length);

    // Quick Swap pill navigates cleanly
    fireEvent.click(screen.getByTestId('markets-spot-swap-MIDEN'));
    expect(navigate).toHaveBeenCalledWith('/swap?to=faucet-miden');

    // Desktop sorting reorders rows (sort by change24h descending puts MIDEN +8.4% first)
    fireEvent.click(screen.getByTestId('markets-spot-sort-change'));
    const rowButtons = screen.getAllByTestId(/^markets-spot-row-/);
    expect(rowButtons[0]).toHaveAttribute('data-testid', 'markets-spot-row-MIDEN');

    fireEvent.click(screen.getByTestId('markets-spot-sort-price'));
    const byPriceDesc = screen.getAllByTestId(/^markets-spot-row-/);
    expect(byPriceDesc[0]).toHaveAttribute('data-testid', 'markets-spot-row-ETH');

    // Switching to Gainers filter resets stale price sort to gainers delta desc (MIDEN +8.4% before ETH +2.1%)
    fireEvent.click(screen.getByTestId('markets-spot-filter-gainers'));
    const gainersOrder = screen.getAllByTestId(/^markets-spot-row-/);
    expect(gainersOrder[0]).toHaveAttribute('data-testid', 'markets-spot-row-MIDEN');

    // Watchlist filter displays only starred spot tokens matching canonical faucet IDs
    const { useMarketsWatchlistStore } = await import('lib/markets/watchlist-store');
    await act(async () => {
      await useMarketsWatchlistStore.getState().toggleWatchlist('spot', 'faucet-eth');
    });
    fireEvent.click(screen.getByTestId('markets-spot-filter-watchlist'));
    const watched = screen.getAllByTestId(/^markets-spot-row-/);
    expect(watched.map(el => el.getAttribute('data-testid'))).toEqual(['markets-spot-row-ETH']);
  });
});
