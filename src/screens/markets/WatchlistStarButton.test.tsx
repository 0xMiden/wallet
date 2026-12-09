import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { hapticLight } from 'lib/mobile/haptics';

import { WatchlistStarButton } from './WatchlistStarButton';

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));

describe('WatchlistStarButton', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useMarketsWatchlistStore.setState({
      hydrated: true,
      items: [],
      recentSearches: [],
      activeLens: 'pulse'
    });
  });

  it('toggles single watchlist item, stops propagation, and triggers light haptic', () => {
    const parentClick = jest.fn();
    render(
      <div onClick={parentClick}>
        <WatchlistStarButton kind="spot" id="faucet-eth" label="ETH" />
      </div>
    );

    const btn = screen.getByTestId('watchlist-star-spot-faucet-eth');
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(btn).toHaveAttribute('aria-label', 'marketsWatchAria');

    fireEvent.click(btn);
    expect(parentClick).not.toHaveBeenCalled();
    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(btn).toHaveAttribute('aria-pressed', 'true');
    expect(btn).toHaveAttribute('aria-label', 'marketsUnwatchAria');

    fireEvent.click(btn);
    expect(btn).toHaveAttribute('aria-pressed', 'false');
  });

  it('supports grouped alias ids and removes all matching aliases when starred', () => {
    useMarketsWatchlistStore.setState({
      hydrated: true,
      items: [
        { key: 'predictions:101', kind: 'predictions', id: '101', addedAt: 1 },
        { key: 'predictions:102', kind: 'predictions', id: '102', addedAt: 2 }
      ],
      recentSearches: [],
      activeLens: 'pulse'
    });

    render(
      <WatchlistStarButton
        kind="predictions"
        id="101"
        ids={['101', '102']}
        label="Grouped Event"
        data-testid="custom-star"
      />
    );

    const btn = screen.getByTestId('custom-star');
    expect(btn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(btn);
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    expect(useMarketsWatchlistStore.getState().isWatchlisted('predictions', '101')).toBe(false);
    expect(useMarketsWatchlistStore.getState().isWatchlisted('predictions', '102')).toBe(false);
  });
});
