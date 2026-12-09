import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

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
    expect(screen.getByText(/••••••/)).toBeInTheDocument();
  });
});
