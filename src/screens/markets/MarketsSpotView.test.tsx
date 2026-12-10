import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { useCachedSpotSparklines } from 'lib/markets/kline-cache-read';
import type { SpotMarketRow } from 'lib/markets/types';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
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
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-spot-test' } as never });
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

  it('shows a small known-scale holding as nonzero in the mobile and desktop balance displays', () => {
    const tiny = { ...ROWS[0]!, title: 'Miden Token', balance: 0.000001, balanceUsd: null };
    render(<MarketsSpotView rows={[tiny]} />);

    const row = screen.getByTestId('markets-spot-row-MIDEN');
    expect(row).toHaveTextContent('MIDEN • 0.000001');
    expect(row).toHaveTextContent('0.000001 MIDEN');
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
      ROWS[1]!,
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
        tokenId: 'faucet-sol',
        canonicalTokenId: 'faucet-sol',
        symbol: 'SOL',
        title: 'Solana',
        decimals: 8,
        priceSymbol: 'SOL',
        priceUsd: 210,
        change24hPct: 2.1,
        balance: 0,
        balanceUsd: 0,
        verified: true,
        swappable: true
      },
      ROWS[0]!,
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

    const rowSymbols = () =>
      screen
        .getAllByTestId(/^markets-spot-row-/)
        .map(el => el.getAttribute('data-testid')?.replace('markets-spot-row-', ''));
    const headerSort = (testId: string) => screen.getByTestId(testId).closest('[role="columnheader"]');

    // Default order starts with ETH (MIDEN is not index 0 before sorting)
    expect(rowSymbols()).toEqual(['ETH', 'USDCx', 'SOL', 'MIDEN', 'UNK']);
    expect(headerSort('markets-spot-sort-change')).toHaveAttribute('aria-sort', 'none');
    expect(headerSort('markets-spot-sort-price')).toHaveAttribute('aria-sort', 'none');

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

    // Desktop sorting reorders rows (sort by change24h descending moves MIDEN +8.4% ahead of SOL +2.1%)
    fireEvent.click(screen.getByTestId('markets-spot-sort-change'));
    expect(rowSymbols()).toEqual(['MIDEN', 'SOL', 'USDCx', 'ETH', 'UNK']);
    expect(headerSort('markets-spot-sort-change')).toHaveAttribute('aria-sort', 'descending');

    // Sort by price descending moves ETH ($3200) and SOL ($210) ahead of MIDEN ($1.5)
    fireEvent.click(screen.getByTestId('markets-spot-sort-price'));
    expect(rowSymbols()).toEqual(['ETH', 'SOL', 'MIDEN', 'USDCx', 'UNK']);
    expect(headerSort('markets-spot-sort-price')).toHaveAttribute('aria-sort', 'descending');
    expect(headerSort('markets-spot-sort-change')).toHaveAttribute('aria-sort', 'none');

    // Switching to Gainers filter resets stale price sort (which would keep SOL ahead of MIDEN) to gainers delta desc
    fireEvent.click(screen.getByTestId('markets-spot-filter-gainers'));
    expect(rowSymbols()).toEqual(['MIDEN', 'SOL', 'USDCx']);
    expect(headerSort('markets-spot-sort-price')).toHaveAttribute('aria-sort', 'none');
    expect(headerSort('markets-spot-sort-change')).toHaveAttribute('aria-sort', 'none');

    // Watchlist filter displays only starred spot tokens matching canonical faucet IDs
    const { useMarketsWatchlistStore } = await import('lib/markets/watchlist-store');
    await act(async () => {
      await useMarketsWatchlistStore.getState().toggleWatchlist('spot', 'faucet-eth');
    });
    fireEvent.click(screen.getByTestId('markets-spot-filter-watchlist'));
    const watched = screen.getAllByTestId(/^markets-spot-row-/);
    expect(watched.map(el => el.getAttribute('data-testid'))).toEqual(['markets-spot-row-ETH']);
  });

  it('keeps missing, non-finite, and unknown-scale rows last in both asc and desc sorts without unit mixing', () => {
    const edgeRows: SpotMarketRow[] = [
      {
        kind: 'spot',
        tokenId: 'faucet-undef-1',
        canonicalTokenId: 'faucet-undef-1',
        symbol: 'UND1',
        title: 'Undef One',
        decimals: 6,
        priceUsd: undefined,
        change24hPct: undefined,
        balance: null,
        balanceUsd: null,
        verified: false,
        swappable: false
      },
      {
        kind: 'spot',
        tokenId: 'faucet-inf',
        canonicalTokenId: 'faucet-inf',
        symbol: 'INF',
        title: 'Infinite Quote',
        decimals: 6,
        priceUsd: Number.POSITIVE_INFINITY,
        change24hPct: Number.POSITIVE_INFINITY,
        balance: Number.POSITIVE_INFINITY,
        balanceUsd: Number.POSITIVE_INFINITY,
        verified: false,
        swappable: false
      },
      {
        kind: 'spot',
        tokenId: 'faucet-unpriced',
        canonicalTokenId: 'faucet-unpriced',
        symbol: 'UNP',
        title: 'Unpriced Held',
        decimals: 6,
        priceUsd: undefined,
        change24hPct: undefined,
        balance: 500,
        balanceUsd: null,
        scaleKnown: true,
        verified: false,
        swappable: false
      },
      {
        kind: 'spot',
        tokenId: 'faucet-unk',
        canonicalTokenId: 'faucet-unk',
        symbol: 'UNK',
        title: 'Unknown Scale',
        decimals: 0,
        priceUsd: 2,
        change24hPct: 10,
        balance: 999,
        balanceUsd: null,
        scaleKnown: false,
        verified: false,
        swappable: false
      },
      {
        kind: 'spot',
        tokenId: 'faucet-eth',
        canonicalTokenId: 'faucet-eth',
        symbol: 'ETH',
        title: 'Ethereum',
        decimals: 8,
        priceUsd: 3200,
        change24hPct: -3.2,
        balance: 0,
        balanceUsd: 0,
        verified: true,
        swappable: true
      },
      {
        kind: 'spot',
        tokenId: 'faucet-miden',
        canonicalTokenId: 'faucet-miden',
        symbol: 'MIDEN',
        title: 'Miden',
        decimals: 6,
        priceUsd: 1.5,
        change24hPct: 8.4,
        balance: 10,
        balanceUsd: 15,
        verified: true,
        swappable: true
      }
    ];

    render(<MarketsSpotView rows={edgeRows} />);
    const rowSymbols = () =>
      screen
        .getAllByTestId(/^markets-spot-row-/)
        .map(el => el.getAttribute('data-testid')?.replace('markets-spot-row-', ''));

    // Price desc -> ETH, UNK, MIDEN first among finite-priced; UND1, INF, UNP last.
    fireEvent.click(screen.getByTestId('markets-spot-sort-price'));
    expect(rowSymbols().slice(0, 3)).toEqual(['ETH', 'UNK', 'MIDEN']);
    expect(rowSymbols().slice(3)).toEqual(['UND1', 'INF', 'UNP']);

    // Price asc -> MIDEN, UNK, ETH; missing/Infinity rows remain strictly last!
    fireEvent.click(screen.getByTestId('markets-spot-sort-price'));
    expect(rowSymbols().slice(0, 3)).toEqual(['MIDEN', 'UNK', 'ETH']);
    expect(rowSymbols().slice(3)).toEqual(['UND1', 'INF', 'UNP']);

    // Change desc & asc -> two undefined rows and Infinity stay strictly last without NaN comparator!
    fireEvent.click(screen.getByTestId('markets-spot-sort-change'));
    expect(rowSymbols().slice(0, 3)).toEqual(['UNK', 'MIDEN', 'ETH']);
    expect(rowSymbols().slice(3)).toEqual(['UND1', 'INF', 'UNP']);
    fireEvent.click(screen.getByTestId('markets-spot-sort-change'));
    expect(rowSymbols().slice(0, 3)).toEqual(['ETH', 'MIDEN', 'UNK']);
    expect(rowSymbols().slice(3)).toEqual(['UND1', 'INF', 'UNP']);

    // Balance desc -> MIDEN ($15) ahead of ETH ($0), ahead of unpriced raw UNP (500), with UNK/UND1/INF last.
    fireEvent.click(screen.getByTestId('markets-spot-sort-balance'));
    expect(rowSymbols().slice(0, 3)).toEqual(['MIDEN', 'ETH', 'UNP']);
    expect(rowSymbols().slice(3)).toEqual(['UND1', 'INF', 'UNK']);

    // Balance asc -> ETH ($0), MIDEN ($15), ahead of unpriced raw UNP (500), while UNK/missing/Infinity remain strictly last.
    fireEvent.click(screen.getByTestId('markets-spot-sort-balance'));
    expect(rowSymbols().slice(0, 3)).toEqual(['ETH', 'MIDEN', 'UNP']);
    expect(rowSymbols().slice(3)).toEqual(['UND1', 'INF', 'UNK']);
  });
});
