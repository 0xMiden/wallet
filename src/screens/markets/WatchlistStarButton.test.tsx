import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import {
  buildWatchlistStorageKey,
  MARKETS_WATCHLIST_STORAGE_KEY,
  useMarketsWatchlistStore
} from 'lib/markets/watchlist-store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { hapticLight } from 'lib/mobile/haptics';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { WatchlistStarButton } from './WatchlistStarButton';

const KEY_PREFIX = '__star_btn_kv__:';

const mockStorageProvider = {
  get: jest.fn(async (keys: string[]) => {
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const raw = localStorage.getItem(KEY_PREFIX + k);
      if (raw !== null) out[k] = JSON.parse(raw);
    }
    return out;
  }),
  set: jest.fn(async (items: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(items)) {
      localStorage.setItem(KEY_PREFIX + k, JSON.stringify(v));
    }
  }),
  remove: jest.fn(async (keys: string[]) => {
    for (const k of keys) localStorage.removeItem(KEY_PREFIX + k);
  }),
  clear: jest.fn(async () => {
    localStorage.clear();
  })
};

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => false,
  isDesktop: () => true,
  isMobile: () => false
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => mockStorageProvider
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));

describe('WatchlistStarButton', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-star-test' } as never });
    useMarketsWatchlistStore.setState({
      hydrated: true,
      storageKey: buildWatchlistStorageKey('acct-star-test', getEffectiveNetworkName()),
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
      storageKey: buildWatchlistStorageKey('acct-star-test', getEffectiveNetworkName()),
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

  it('hydrates scoped watchlist automatically when cold-mounted on a detail page', async () => {
    useMarketsWatchlistStore.getState().resetPrefs();
    const network = getEffectiveNetworkName();
    const scopedKey = buildWatchlistStorageKey('acct-detail', network);
    await getStorageProvider().set({
      [scopedKey]: {
        version: 1,
        items: [{ key: 'spot:faucet-eth', kind: 'spot', id: 'faucet-eth', addedAt: 1 }],
        recentSearches: [],
        migratedPredictions: true
      }
    });
    await getStorageProvider().remove([MARKETS_WATCHLIST_STORAGE_KEY]);

    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-detail' } as never
    });

    render(<WatchlistStarButton kind="spot" id="faucet-eth" label="ETH" />);

    const btn = screen.getByTestId('watchlist-star-spot-faucet-eth');
    await waitFor(() => {
      expect(btn).toHaveAttribute('aria-pressed', 'true');
    });

    await act(async () => {
      fireEvent.click(btn);
    });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    const unscoped = await getStorageProvider().get([MARKETS_WATCHLIST_STORAGE_KEY]);
    expect(unscoped[MARKETS_WATCHLIST_STORAGE_KEY]).toBeUndefined();
  });
});
